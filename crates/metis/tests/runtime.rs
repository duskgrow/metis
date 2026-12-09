//! Process-level runtime tests. These deliberately use real operating-system
//! processes: mocking the supervisor would not verify pipe closure, process
//! groups, job objects, or descendant cleanup.

mod support;

use std::{
    env, fs,
    io::{self, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Barrier, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant, UNIX_EPOCH},
};

use metis::runtime::SystemPlatform;
#[cfg(target_os = "linux")]
use metis::runtime::{ProcessContainment, RuntimePlatform};
#[cfg(target_os = "linux")]
use process_wrap::std::ChildWrapper;
#[cfg(target_os = "linux")]
use std::net::SocketAddr;

use metis::{
    Error,
    client::{
        ApprovalOutcome, ApprovalRequest, ClientError, DshClient, DshClientConfig, DshStream,
        HostEvent, JobChunkChannel, JobFollowFrame, JobKillOutcome, JobStatus,
        ModelDiscoveryRequest, ModelRoute, ModelSelection, SettingsPathOp, UserQuestionAnswer,
        UserQuestionErrorCode, UserQuestionIntent, UserQuestionOutcome, UserQuestionRequest,
    },
    headless::{
        CONNECTION_FILE_NAME, Headless, HeadlessConfig, HostMode, HostStateRoot, stop_with_root,
    },
    journal::SessionJournal,
    runtime::{DshRuntimeConfig, DshSupervisor},
    session_transport::{
        LocalHostOwnership, LocalHostRegistry, LocalSession, LocalSessionConfig, LocalSessionError,
        SessionTransport, TransportCommand, TransportEvent,
    },
};
use support::{
    TestDirectory, approval_runtime_config, create_session_at, fixture_runtime_config,
    real_dsh_entrypoint, runtime_config, workspace_root,
};

const CRASH_FIXTURE_ENV: &str = "METIS_TEST_CRASH_FIXTURE";
const CRASH_HOME_ENV: &str = "METIS_TEST_CRASH_HOME";
const PROCESS_PROBE: &str = r#"
const fs = require("node:fs");
let alive = false;
for (const argument of process.argv.slice(1)) {
  const pid = Number(argument);
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") continue;
    throw error;
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const end = stat.lastIndexOf(")");
      if (stat.slice(end + 2).startsWith("Z")) continue;
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
  }
  alive = true;
}
process.exitCode = alive ? 1 : 0;
"#;

const FAKE_WEB_SERVER: &str = r#"
const webServer = require("node:net").createServer();
webServer.listen(0, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${webServer.address().port}/`;
  process.stdout.write(`METIS_READY\t${url}\t${url}connect?token=test-token\t1\n`);
});
"#;

const FAKE_HOST_CONTROL: &str = r#"
let controlInput = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  controlInput += chunk;
  if (controlInput.includes("METIS_SHUTDOWN\n")) process.kill(process.pid, "SIGTERM");
});
process.stdin.on("end", () => process.kill(process.pid, "SIGTERM"));
process.stdin.resume();
"#;

fn with_host_control(script: &str) -> String {
    format!("{FAKE_HOST_CONTROL}\n{script}")
}

fn with_web_server(script: &str) -> String {
    with_host_control(&format!("{FAKE_WEB_SERVER}\n{script}"))
}

#[cfg(target_os = "linux")]
struct CleanupGatePlatform {
    system: SystemPlatform,
    armed: AtomicBool,
    entered: AtomicBool,
    released: AtomicBool,
    abort_next_accept: AtomicBool,
}

#[cfg(target_os = "linux")]
impl CleanupGatePlatform {
    fn new() -> Self {
        Self {
            system: SystemPlatform,
            armed: AtomicBool::new(false),
            entered: AtomicBool::new(false),
            released: AtomicBool::new(false),
            abort_next_accept: AtomicBool::new(false),
        }
    }
}

#[cfg(target_os = "linux")]
impl RuntimePlatform for CleanupGatePlatform {
    fn now(&self) -> Instant {
        if self.armed.load(Ordering::Acquire) && !self.entered.swap(true, Ordering::AcqRel) {
            while !self.released.load(Ordering::Acquire) {
                thread::sleep(Duration::from_millis(5));
            }
        }
        self.system.now()
    }

    fn sleep(&self, duration: Duration) {
        self.system.sleep(duration);
    }

    fn create_dir_all(&self, path: &Path) -> io::Result<()> {
        self.system.create_dir_all(path)
    }

    fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        self.system.read(path)
    }

    fn read_dir(&self, path: &Path) -> io::Result<Vec<PathBuf>> {
        self.system.read_dir(path)
    }

    fn write(&self, path: &Path, contents: &[u8]) -> io::Result<()> {
        self.system.write(path, contents)
    }

    fn remove_file(&self, path: &Path) -> io::Result<()> {
        self.system.remove_file(path)
    }

    fn bind_control(&self) -> io::Result<TcpListener> {
        self.system.bind_control()
    }

    fn connect_control(&self, address: SocketAddr, timeout: Duration) -> io::Result<TcpStream> {
        self.system.connect_control(address, timeout)
    }

    fn accept_control(&self, listener: &TcpListener) -> io::Result<(TcpStream, SocketAddr)> {
        if self.abort_next_accept.swap(false, Ordering::AcqRel) {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionAborted,
                "injected control accept abort",
            ));
        }
        self.system.accept_control(listener)
    }

    fn spawn(
        &self,
        command: Command,
        containment: ProcessContainment,
    ) -> io::Result<Box<dyn ChildWrapper>> {
        self.system.spawn(command, containment)
    }
}

fn assert_connection(path: &Path, mode: &str, started_at: Option<u64>) -> serde_json::Value {
    let value: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(path).expect("read Host connection file"))
            .expect("parse Host connection file");
    assert_eq!(value["mode"], mode);
    assert!(
        value["controlAddress"]
            .as_str()
            .is_some_and(|address| address.starts_with("127.0.0.1:"))
    );
    assert_eq!(value["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(value["protocol"], 1);
    assert!(value["pid"].as_u64().is_some_and(|pid| pid > 0));
    assert!(
        value["instance"]
            .as_u64()
            .is_some_and(|instance| instance > 0)
    );
    match started_at {
        Some(expected) => assert_eq!(value["startedAt"], expected),
        None => assert!(
            value["startedAt"]
                .as_u64()
                .is_some_and(|started_at| started_at > 0)
        ),
    }
    assert!(
        value["webUrl"]
            .as_str()
            .is_some_and(|url| url.starts_with("http://127.0.0.1:"))
    );
    assert!(
        value["authUrl"]
            .as_str()
            .is_some_and(|url| url.contains("/connect?token="))
    );
    value
}

fn connection_process_ids(value: &serde_json::Value) -> (u32, u32) {
    let host = u32::try_from(value["pid"].as_u64().expect("Host PID")).expect("Host PID fits u32");
    let watchdog = u32::try_from(value["instance"].as_u64().expect("watchdog PID"))
        .expect("watchdog PID fits u32");
    (host, watchdog)
}

fn assert_fixed_layout(root: &Path, home: &Path) {
    assert!(root.join("host.lock").is_file());
    assert!(root.join(".metis-state-root").is_file());
    assert!(!home.join(".host.lock").exists());
    assert!(home.join("host-profile").is_dir());
    assert!(home.join("storages").join("workspace.json").is_file());
    assert!(home.join("cache").is_dir());
    assert!(!home.join("cache").join("workspace.json").exists());
    assert!(root.join("credentials.yaml").is_file());
    assert!(!home.join(".credentials.yaml").exists());
    assert!(
        fs::read_dir(root.join("sessions"))
            .expect("read canonical session root")
            .next()
            .is_some()
    );
    assert!(!home.join("sessions").exists());
    assert!(!root.join("runs").exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        for path in [root.join("host.lock"), root.join("credentials.yaml")] {
            assert_eq!(
                fs::metadata(&path)
                    .expect("private state metadata")
                    .permissions()
                    .mode()
                    & 0o777,
                0o600,
                "expected 0600 on {}",
                path.display()
            );
        }
    }
}

fn stop_host_via_cli(state_root: &Path) {
    let output = Command::new(env!("CARGO_BIN_EXE_metis"))
        .args(["host", "stop"])
        .env("METIS_HOME", state_root)
        .output()
        .expect("run metis host stop");
    assert!(
        output.status.success(),
        "host stop failed: {status}\n{stdout}{stderr}",
        status = output.status,
        stdout = String::from_utf8_lossy(&output.stdout),
        stderr = String::from_utf8_lossy(&output.stderr)
    );
}

fn wait_for_child_success(child: &mut Child, description: &str) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(status) = child.try_wait().expect("poll child process") {
            assert!(status.success(), "{description} failed: {status}");
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {description}"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(windows)]
fn assert_current_user_only_acl(path: &Path) {
    assert_windows_acl(path, false);
}

#[cfg(windows)]
fn assert_private_inheritance_root(path: &Path) {
    assert_windows_acl(path, true);
}

#[cfg(windows)]
fn assert_windows_acl(path: &Path, inheritance_root: bool) {
    const SCRIPT: &str = r"
$ErrorActionPreference = 'Stop'
$acl = Get-Acl -LiteralPath $env:METIS_TEST_ACL_TARGET
$rules = @($acl.Access)
$current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$inheritanceRoot = $env:METIS_TEST_ACL_INHERITANCE_ROOT -eq '1'
if ($rules.Count -ne 1) { exit 1 }
if ($inheritanceRoot -and (-not $acl.AreAccessRulesProtected -or $rules[0].IsInherited)) { exit 1 }
$identity = $rules[0].IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
$fullControl = [System.Security.AccessControl.FileSystemRights]::FullControl
if ($identity -ne $current -or $rules[0].AccessControlType -ne 'Allow') { exit 1 }
if (($rules[0].FileSystemRights -band $fullControl) -ne $fullControl) { exit 1 }
if ($inheritanceRoot) {
    $expected = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    if ($rules[0].InheritanceFlags -ne $expected) { exit 1 }
}
";
    let output = Command::new("powershell.exe")
        .env_remove("PSModulePath")
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            SCRIPT,
        ])
        .env("METIS_TEST_ACL_TARGET", path)
        .env(
            "METIS_TEST_ACL_INHERITANCE_ROOT",
            if inheritance_root { "1" } else { "0" },
        )
        .output()
        .expect("read Windows private-file ACL");
    assert!(
        output.status.success(),
        "{} does not have the expected private ACL: {}",
        path.display(),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[cfg(target_os = "linux")]
fn start_controlled_job(directory: &TestDirectory, local: &LocalSession) -> u32 {
    let async_runtime = tokio::runtime::Runtime::new().expect("create test async runtime");
    let auth_url = local.runtime().auth_url().to_owned();
    let client = async_runtime
        .block_on(DshClient::connect(&auth_url, DshClientConfig::default()))
        .expect("connect private-Host client");
    async_runtime
        .block_on(client.prompt(
            local.session_id().expect("initial session"),
            "private-exit-cleanup-request",
            "METIS_RESTART_LIVE",
        ))
        .expect("start live Agent work before private Host exit");
    let job = wait_for_job_pid(&directory.path, || local.runtime().output_snapshot());
    wait_until(
        || {
            local
                .runtime()
                .output_snapshot()
                .contains("[metis-test] assistant stream held open")
        },
        "private-Host assistant stream",
    );
    async_runtime
        .block_on(client.close())
        .expect("close controlled-job client");
    job
}

#[cfg(windows)]
fn acl_sddl(path: &Path) -> String {
    let output = Command::new("powershell.exe")
        .env_remove("PSModulePath")
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "(Get-Acl -LiteralPath $env:METIS_TEST_ACL_TARGET).Sddl",
        ])
        .env("METIS_TEST_ACL_TARGET", path)
        .output()
        .expect("read Windows ACL SDDL");
    assert!(
        output.status.success(),
        "read Windows ACL SDDL for {} failed: {}",
        path.display(),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

#[test]
fn real_dsh_loads_plugin_and_stops() {
    let directory = TestDirectory::new("real-dsh");
    let config = runtime_config(&directory, real_dsh_entrypoint());
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start the pinned dsh with the Metis plugin");
    let auth_url = runtime.auth_url().to_owned();
    assert!(auth_url.starts_with(&format!("{}connect?token=", runtime.web_url())));
    assert!(!runtime.output_snapshot().contains(&auth_url));
    assert!(!runtime.output_snapshot().contains("METIS_READY"));

    wait_until(
        || {
            runtime
                .output_snapshot()
                .contains("[metis] host plugin loaded")
        },
        "dsh plugin load marker",
    );
    let address = runtime
        .web_url()
        .strip_prefix("http://")
        .and_then(|url| url.split('/').next())
        .expect("runtime exposes a loopback URL")
        .to_owned();
    let watchdog = runtime.id();
    let _cleanup = TestTreeGuard::containing(watchdog, &[watchdog]);
    TcpStream::connect(&address).expect("the reported Host listener accepts connections");
    runtime.shutdown().expect("stop the dsh process tree");
    runtime.shutdown().expect("shutdown is idempotent");
    wait_until(
        || processes_have_exited(&[watchdog]),
        "watchdog shutdown after real dsh test",
    );
    assert!(
        TcpStream::connect(address).is_err(),
        "the dsh listener must close with its runtime"
    );
}

#[tokio::test]
async fn headless_exit_retires_connection_file() {
    let directory = TestDirectory::new("headless-exit");
    let script = directory.write(
        "exit-after-ready.cjs",
        &with_web_server("setTimeout(() => process.exit(0), 100);"),
    );
    let home = directory.path.join("dsh-home");
    let running = Headless::start(
        &DshSupervisor::system(),
        &HeadlessConfig {
            runtime: runtime_config(&directory, script),
            started_at: UNIX_EPOCH,
            poll_interval: Duration::from_millis(5),
        },
    )
    .expect("start persistent Host");
    let connection_file = home.join(CONNECTION_FILE_NAME);
    assert_eq!(
        fs::canonicalize(running.connection_file()).expect("canonical actual connection file"),
        fs::canonicalize(&connection_file).expect("canonical expected connection file"),
    );
    #[cfg(windows)]
    assert!(
        !running
            .connection_file()
            .to_string_lossy()
            .starts_with(r"\\?\")
    );
    let error = running
        .wait(std::future::pending::<std::io::Result<()>>())
        .await
        .expect_err("Host exit while its owner is alive must fail");
    assert!(matches!(error, Error::RuntimeDshExit(_)));
    assert!(!connection_file.exists());
}

#[cfg(windows)]
#[test]
fn host_state_dedicated_home_preserves_parent_acl_across_credentials_replacement() {
    let directory = TestDirectory::new("host-state-existing-parent-acl");
    let parent = directory.path.join("existing-parent");
    let home = parent.join("custom-host");
    fs::create_dir_all(&parent).expect("create pre-existing parent");
    let before = acl_sddl(&parent);
    let mut runtime = runtime_config(&directory, real_dsh_entrypoint());
    runtime.home.clone_from(&home);
    let running = Headless::start_with_root(
        &DshSupervisor::system(),
        &HeadlessConfig {
            runtime,
            started_at: UNIX_EPOCH,
            poll_interval: Duration::from_millis(5),
        },
        HostStateRoot::DedicatedHome,
    )
    .expect("start Host in a dedicated home below an existing parent");
    assert_eq!(acl_sddl(&parent), before);
    assert_private_inheritance_root(&home);
    assert!(
        !running
            .connection_file()
            .to_string_lossy()
            .starts_with(r"\\?\")
    );

    let credentials = home.join("credentials.yaml");
    let original = fs::read(&credentials).expect("read first dsh credentials");
    assert_current_user_only_acl(&credentials);

    // dsh writes a temporary sibling and replaces the document. The new file
    // has no explicit ACE, so only the verified root inheritance protects it.
    let temporary = home.join(".credentials.yaml.acl-test.tmp");
    fs::write(&temporary, &original).expect("write credentials replacement");
    fs::remove_file(&credentials).expect("retire old credentials before Windows rename");
    fs::rename(&temporary, &credentials).expect("atomically install credentials replacement");
    assert_eq!(
        fs::read(&credentials).expect("read replaced credentials"),
        original
    );
    assert_current_user_only_acl(&credentials);
    assert_eq!(acl_sddl(&parent), before);

    drop(running);
    assert_eq!(acl_sddl(&parent), before);
}

#[test]
fn host_state_service_and_private_share_lock_and_durable_home() {
    let directory = TestDirectory::new("host-state-ownership");
    let root = directory.path.join("state");
    let home = root.join("host");
    let mut service_runtime = runtime_config(&directory, real_dsh_entrypoint());
    service_runtime.home.clone_from(&home);
    let service_config = HeadlessConfig {
        runtime: service_runtime.clone(),
        started_at: UNIX_EPOCH + Duration::from_secs(2),
        poll_interval: Duration::from_millis(5),
    };
    let private_config = LocalSessionConfig::local_path(
        DshRuntimeConfig {
            host_entrypoint: real_dsh_entrypoint(),
            ..service_runtime
        },
        &directory.path,
        DshClientConfig::default(),
        UNIX_EPOCH + Duration::from_secs(1),
    )
    .expect("UTF-8 test directory");
    let connection_file = home.join(CONNECTION_FILE_NAME);

    let mut private = LocalSession::start_ephemeral(&DshSupervisor::system(), &private_config)
        .expect("start canonical private Host");
    assert_connection(&connection_file, "private", Some(1_000));
    assert_fixed_layout(&root, &home);

    #[cfg(windows)]
    {
        assert_private_inheritance_root(&root);
        assert_current_user_only_acl(&root.join("credentials.yaml"));
        assert_current_user_only_acl(&connection_file);
    }

    let Err(error) = Headless::start(&DshSupervisor::system(), &service_config) else {
        panic!("service must not replace a private Host");
    };
    assert!(matches!(error, Error::RuntimeAlreadyRunning { .. }));

    let durable = home.join("host-profile").join("durable-marker");
    fs::write(&durable, "preserve across owners").expect("write durable marker");
    private.shutdown().expect("stop private Host");
    assert!(!connection_file.exists());
    assert!(durable.is_file());

    let service = Headless::start(&DshSupervisor::system(), &service_config)
        .expect("private shutdown releases the fixed Host lock");
    assert!(durable.is_file());
    assert_connection(&connection_file, "service", Some(2_000));
    #[cfg(windows)]
    assert_current_user_only_acl(&connection_file);

    #[cfg(unix)]
    {
        let alias = root.join("alias");
        std::os::unix::fs::symlink(&home, &alias).expect("create Host home alias");
        let mut alias_config = service_config.clone();
        alias_config.runtime.home = alias;
        let live_connection = fs::read(&connection_file).expect("read live connection");
        let Err(error) = Headless::start(&DshSupervisor::system(), &alias_config) else {
            panic!("symlink alias must not bypass Host ownership");
        };
        assert!(matches!(error, Error::RuntimeAlreadyRunning { .. }));
        assert_eq!(
            fs::read(&connection_file).expect("live connection survives alias attempt"),
            live_connection
        );
    }

    let mut attached = LocalSession::start_ephemeral(&DshSupervisor::system(), &private_config)
        .expect("desktop attaches to the existing service Host");
    assert_eq!(
        attached.ownership(),
        LocalHostOwnership::Attached(metis::headless::HostMode::Service)
    );
    assert_connection(&connection_file, "service", Some(2_000));
    attached
        .shutdown()
        .expect("detach without stopping the service Host");
    assert_connection(&connection_file, "service", Some(2_000));

    drop(private);
    assert_connection(&connection_file, "service", Some(2_000));
    drop(service);
    assert!(!connection_file.exists());
    assert!(durable.is_file());
}

#[test]
fn host_daemon_cli_stops_service_then_private_and_releases_lock() {
    let directory = TestDirectory::new("host-daemon-cli-stop");
    let root = directory.path.join("state");
    let home = root.join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let script = directory.write(
        "host-daemon-service.cjs",
        &with_web_server("setInterval(() => {}, 1000);"),
    );
    let mut service = ProcessGuard(
        Command::new(env!("CARGO_BIN_EXE_metis"))
            .arg("host")
            .arg("--node")
            .arg("node")
            .arg("--host-entrypoint")
            .arg(&script)
            .env("METIS_HOME", &root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn service-owned Host CLI"),
    );
    wait_until(|| connection.is_file(), "service connection publication");
    let published = assert_connection(&connection, "service", None);
    let (service_host, service_watchdog) = connection_process_ids(&published);
    let _service_cleanup =
        TestTreeGuard::containing(service_watchdog, &[service_watchdog, service_host]);

    stop_host_via_cli(&root);
    wait_for_child_success(&mut service.0, "service CLI shutdown");
    wait_until(
        || processes_have_exited(&[service_watchdog, service_host]),
        "service Host and watchdog shutdown",
    );
    assert!(!connection.exists());

    let mut private_runtime = runtime_config(&directory, real_dsh_entrypoint());
    private_runtime.home.clone_from(&home);
    let private = LocalSession::start_ephemeral(
        &DshSupervisor::system(),
        &LocalSessionConfig::local_path(
            private_runtime,
            &directory.path,
            DshClientConfig::default(),
            UNIX_EPOCH + Duration::from_secs(40),
        )
        .expect("UTF-8 test directory"),
    )
    .expect("private Host acquires the lock released by service CLI stop");
    let published = assert_connection(&connection, "private", Some(40_000));
    let private_watchdog = private.runtime().id();
    let private_host = private
        .runtime()
        .host_process_id()
        .expect("private Host PID");
    assert_eq!(published["instance"], private_watchdog);
    let _private_cleanup =
        TestTreeGuard::containing(private_watchdog, &[private_watchdog, private_host]);

    stop_host_via_cli(&root);
    wait_until(
        || processes_have_exited(&[private_watchdog, private_host]),
        "private Host and watchdog shutdown",
    );
    assert!(!connection.exists());

    let mut service_runtime = runtime_config(&directory, script);
    service_runtime.home.clone_from(&home);
    let service = Headless::start(
        &DshSupervisor::system(),
        &HeadlessConfig {
            runtime: service_runtime,
            started_at: UNIX_EPOCH + Duration::from_secs(50),
            poll_interval: Duration::from_millis(5),
        },
    )
    .expect("service reacquires the lock released by private CLI stop");
    assert_connection(&connection, "service", Some(50_000));
    drop(private);
    assert_connection(&connection, "service", Some(50_000));
    drop(service);
    assert!(!connection.exists());
}

#[cfg(target_os = "linux")]
#[test]
fn host_daemon_aborted_control_accept_keeps_later_stop_working() {
    let directory = TestDirectory::new("host-daemon-aborted-control-accept");
    let root = directory.path.join("state");
    let home = root.join("host");
    let platform = Arc::new(CleanupGatePlatform::new());
    platform.abort_next_accept.store(true, Ordering::Release);
    let mut runtime = runtime_config(&directory, real_dsh_entrypoint());
    runtime.home.clone_from(&home);
    let private = LocalSession::start_ephemeral(
        &DshSupervisor::new(platform.clone()),
        &LocalSessionConfig::local_path(
            runtime,
            &directory.path,
            DshClientConfig::default(),
            UNIX_EPOCH + Duration::from_secs(55),
        )
        .expect("UTF-8 test directory"),
    )
    .expect("start private Host with an injected control accept abort");
    let connection = home.join(CONNECTION_FILE_NAME);
    let published = assert_connection(&connection, "private", Some(55_000));
    let (host, watchdog) = connection_process_ids(&published);
    let _cleanup = TestTreeGuard::containing(watchdog, &[watchdog, host]);
    wait_until(
        || !platform.abort_next_accept.load(Ordering::Acquire),
        "injected control accept abort",
    );

    stop_with_root(
        &SystemPlatform,
        &home,
        HostStateRoot::DedicatedParent,
        Duration::from_secs(5),
    )
    .expect("a later authenticated stop survives an aborted accept");
    wait_until(
        || processes_have_exited(&[watchdog, host]),
        "private runtime shutdown after control accept abort",
    );
    assert!(!connection.exists());
    drop(private);
}

#[test]
fn host_daemon_simultaneous_service_and_private_start_has_one_owner() {
    let directory = TestDirectory::new("host-daemon-simultaneous-start");
    let root = directory.path.join("state");
    let home = root.join("host");
    let mut service_runtime = runtime_config(&directory, real_dsh_entrypoint());
    service_runtime.home.clone_from(&home);
    let service_config = HeadlessConfig {
        runtime: service_runtime.clone(),
        started_at: UNIX_EPOCH + Duration::from_secs(60),
        poll_interval: Duration::from_millis(5),
    };
    let private_config = LocalSessionConfig::local_path(
        DshRuntimeConfig {
            host_entrypoint: real_dsh_entrypoint(),
            ..service_runtime
        },
        &directory.path,
        DshClientConfig::default(),
        UNIX_EPOCH + Duration::from_secs(61),
    )
    .expect("UTF-8 test directory");
    let barrier = Arc::new(Barrier::new(3));
    let service = {
        let barrier = Arc::clone(&barrier);
        thread::spawn(move || {
            barrier.wait();
            Headless::start(&DshSupervisor::system(), &service_config)
        })
    };
    let private = {
        let barrier = Arc::clone(&barrier);
        thread::spawn(move || {
            barrier.wait();
            LocalSession::start_ephemeral(&DshSupervisor::system(), &private_config)
        })
    };
    barrier.wait();
    let service = service.join().expect("join service start");
    let private = private.join().expect("join private start");
    let connection = home.join(CONNECTION_FILE_NAME);
    match (service, private) {
        (Ok(service), Ok(mut attached)) => {
            assert_eq!(
                attached.ownership(),
                LocalHostOwnership::Attached(metis::headless::HostMode::Service)
            );
            assert_connection(&connection, "service", Some(60_000));
            attached
                .shutdown()
                .expect("detach from the winning service Host");
            assert!(connection.is_file());
            drop(service);
        }
        (Err(Error::RuntimeAlreadyRunning { .. }), Ok(mut private)) => {
            assert_eq!(private.ownership(), LocalHostOwnership::DesktopPrivate);
            assert_connection(&connection, "private", Some(61_000));
            private.shutdown().expect("stop winning private Host");
        }
        (Err(service), Err(private)) => {
            panic!("neither lifecycle owner started: service={service}; private={private}")
        }
        (Err(service), Ok(_private)) => panic!("service startup failed: {service}"),
        (Ok(_service), Err(private)) => panic!("desktop did not attach: {private}"),
    }
    assert!(!connection.exists());
}

#[test]
fn host_daemon_stop_rejects_successor_and_different_home_identities() {
    let directory = TestDirectory::new("host-daemon-stop-identity");
    let root = directory.path.join("state");
    let home = root.join("host");
    let script = directory.write(
        "host-daemon-stop-identity.cjs",
        &with_web_server("setInterval(() => {}, 1000);"),
    );
    let config = |started_at| {
        let mut runtime = runtime_config(&directory, script.clone());
        runtime.home.clone_from(&home);
        HeadlessConfig {
            runtime,
            started_at: UNIX_EPOCH + Duration::from_secs(started_at),
            poll_interval: Duration::from_millis(5),
        }
    };
    let connection = home.join(CONNECTION_FILE_NAME);
    let first =
        Headless::start(&DshSupervisor::system(), &config(70)).expect("start original Host");
    let original: serde_json::Value =
        serde_json::from_slice(&fs::read(&connection).expect("read original connection metadata"))
            .expect("parse original connection metadata");
    drop(first);

    let successor =
        Headless::start(&DshSupervisor::system(), &config(71)).expect("start successor Host");
    let current: serde_json::Value =
        serde_json::from_slice(&fs::read(&connection).expect("read successor connection metadata"))
            .expect("parse successor connection metadata");
    let (successor_host, successor_watchdog) = connection_process_ids(&current);
    let mut stale = original;
    stale["controlAddress"] = current["controlAddress"].clone();
    fs::write(
        &connection,
        serde_json::to_vec(&stale).expect("serialize stale metadata"),
    )
    .expect("publish stale identity beside successor listener");
    let error = stop_with_root(
        &SystemPlatform,
        &home,
        HostStateRoot::DedicatedParent,
        Duration::from_secs(1),
    )
    .expect_err("stale process identities must not stop the successor");
    assert!(matches!(error, Error::RuntimeShutdownRequest(_)));
    assert!(!processes_have_exited(&[
        successor_watchdog,
        successor_host
    ]));
    drop(successor);

    let first =
        Headless::start(&DshSupervisor::system(), &config(72)).expect("restart first state root");
    let first_metadata: serde_json::Value = serde_json::from_slice(
        &fs::read(&connection).expect("read first-home connection metadata"),
    )
    .expect("parse first-home connection metadata");
    let (first_host, first_watchdog) = connection_process_ids(&first_metadata);
    let other_root = directory.path.join("other-state");
    let other_home = other_root.join("host");
    let mut other_runtime = runtime_config(&directory, script);
    other_runtime.home.clone_from(&other_home);
    let other = Headless::start(
        &DshSupervisor::system(),
        &HeadlessConfig {
            runtime: other_runtime,
            started_at: UNIX_EPOCH + Duration::from_secs(73),
            poll_interval: Duration::from_millis(5),
        },
    )
    .expect("start a different METIS_HOME");
    let other_connection = other_home.join(CONNECTION_FILE_NAME);
    let other_metadata = fs::read(&other_connection).expect("read other-home metadata");
    let other_value: serde_json::Value =
        serde_json::from_slice(&other_metadata).expect("parse other-home metadata");
    let (other_host, other_watchdog) = connection_process_ids(&other_value);
    fs::write(&connection, other_metadata).expect("inject cross-home metadata");
    let error = stop_with_root(
        &SystemPlatform,
        &home,
        HostStateRoot::DedicatedParent,
        Duration::from_secs(1),
    )
    .expect_err("metadata from another METIS_HOME must not authorize stop");
    assert!(matches!(error, Error::RuntimeShutdownRequest(_)));
    assert!(!processes_have_exited(&[
        first_watchdog,
        first_host,
        other_watchdog,
        other_host,
    ]));
    drop(first);
    drop(other);
}

#[cfg(unix)]
#[test]
fn host_daemon_private_owner_crash_cleans_tree_and_allows_service_restart() {
    if env::var_os(CRASH_FIXTURE_ENV).is_some() {
        run_host_daemon_private_crash_fixture();
        return;
    }
    let directory = TestDirectory::new("host-daemon-private-owner-crash");
    let fixture = restart_runtime_config(&directory);
    let patch = fs::read(fixture.home.join("cordis.patch.yml")).expect("read Agent fixture patch");
    let root = directory.path.join("state");
    let home = root.join("host");
    fs::create_dir_all(&home).expect("create canonical private Host home");
    fs::write(home.join("cordis.patch.yml"), patch).expect("install Agent fixture patch");
    let mut owner = ProcessGuard(
        Command::new(env::current_exe().expect("current integration-test executable"))
            .args([
                "host_daemon_private_owner_crash_cleans_tree_and_allows_service_restart",
                "--exact",
            ])
            .env(CRASH_FIXTURE_ENV, "host-daemon-private")
            .env(CRASH_HOME_ENV, &directory.path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn private desktop-owner fixture"),
    );
    let deadline = Instant::now() + Duration::from_secs(30);
    while !directory.path.join("ready").is_file() {
        if let Some(status) = owner.0.try_wait().expect("poll private owner fixture") {
            panic!("private owner fixture exited before becoming ready: {status}");
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for private owner startup and live Agent work"
        );
        thread::sleep(Duration::from_millis(20));
    }
    let connection = home.join(CONNECTION_FILE_NAME);
    let published = assert_connection(&connection, "private", Some(80_000));
    let (host, connection_watchdog) = connection_process_ids(&published);
    let watchdog = read_pid(&directory.path.join("ready"));
    assert_eq!(watchdog, connection_watchdog);
    let job = read_pid(&directory.path.join("metis-test-job.pid"));
    let _cleanup = TestTreeGuard::containing(watchdog, &[watchdog, host, job]);
    assert!(!processes_have_exited(&[watchdog, host, job]));

    owner.0.kill().expect("force-kill private desktop owner");
    owner.0.wait().expect("reap private desktop owner");
    wait_until(
        || processes_have_exited(&[watchdog, host, job]),
        "private Host, watchdog and Agent cleanup after desktop crash",
    );

    let script = directory.write(
        "host-daemon-after-private-crash.cjs",
        &with_web_server("setInterval(() => {}, 1000);"),
    );
    let mut service_runtime = runtime_config(&directory, script);
    service_runtime.home.clone_from(&home);
    let service = Headless::start(
        &DshSupervisor::system(),
        &HeadlessConfig {
            runtime: service_runtime,
            started_at: UNIX_EPOCH + Duration::from_secs(81),
            poll_interval: Duration::from_millis(5),
        },
    )
    .expect("service recovers the released lock and stale connection after private crash");
    assert_connection(&connection, "service", Some(81_000));
    assert!(processes_have_exited(&[watchdog, host, job]));
    drop(service);
    assert!(!connection.exists());
}

#[cfg(target_os = "linux")]
#[test]
fn host_state_failed_private_shutdown_retains_lock_for_retry() {
    let directory = TestDirectory::new("host-state-private-shutdown-failure");
    let root = directory.path.join("state");
    let home = root.join("host");
    let mut private_runtime = unresponsive_runtime_config(&directory);
    private_runtime.home.clone_from(&home);
    private_runtime.shutdown_timeout = Duration::ZERO;
    let private_config = LocalSessionConfig::local_path(
        private_runtime,
        &directory.path,
        DshClientConfig::default(),
        UNIX_EPOCH,
    )
    .expect("UTF-8 test directory");
    let mut private = LocalSession::start(&DshSupervisor::system(), &private_config)
        .expect("start private Host for shutdown failure");
    let error = private.shutdown().expect_err("inject shutdown timeout");
    assert!(matches!(error, Error::RuntimeShutdownTimeout(_)));
    assert!(!home.join(CONNECTION_FILE_NAME).exists());

    let script = directory.write(
        "host-state-shutdown-failure-competitor.cjs",
        &with_web_server("setInterval(() => {}, 1000);"),
    );
    let mut service_runtime = runtime_config(&directory, script);
    service_runtime.home = home;
    let service_config = HeadlessConfig {
        runtime: service_runtime,
        started_at: UNIX_EPOCH,
        poll_interval: Duration::from_millis(5),
    };
    let Err(error) = Headless::start(&DshSupervisor::system(), &service_config) else {
        panic!("successor acquired the lock after failed private shutdown");
    };
    assert!(matches!(error, Error::RuntimeAlreadyRunning { .. }));
}

#[cfg(target_os = "linux")]
#[test]
fn host_state_failed_private_drop_retains_ownership() {
    let directory = TestDirectory::new("host-state-private-drop-failure");
    let root = directory.path.join("state");
    let home = root.join("host");
    let mut private_runtime = unresponsive_runtime_config(&directory);
    let patch =
        fs::read(private_runtime.home.join("cordis.patch.yml")).expect("read fixture patch");
    private_runtime.home.clone_from(&home);
    private_runtime.shutdown_timeout = Duration::ZERO;
    fs::create_dir_all(&home).expect("create private drop-failure home");
    fs::write(home.join("cordis.patch.yml"), patch).expect("install fixture patch");
    let private_config = LocalSessionConfig::local_path(
        private_runtime,
        &directory.path,
        DshClientConfig::default(),
        UNIX_EPOCH,
    )
    .expect("UTF-8 test directory");
    let private = LocalSession::start(&DshSupervisor::system(), &private_config)
        .expect("start private Host for failed drop");
    let connection = home.join(CONNECTION_FILE_NAME);
    let published = fs::read(&connection).expect("read private connection");
    drop(private);

    let script = directory.write(
        "host-state-private-drop-failure-competitor.cjs",
        &with_web_server("setInterval(() => {}, 1000);"),
    );
    let mut service_runtime = runtime_config(&directory, script);
    service_runtime.home = home;
    let service_config = HeadlessConfig {
        runtime: service_runtime,
        started_at: UNIX_EPOCH,
        poll_interval: Duration::from_millis(5),
    };
    let Err(error) = Headless::start(&DshSupervisor::system(), &service_config) else {
        panic!("successor acquired the lock after failed private drop");
    };
    assert!(matches!(error, Error::RuntimeAlreadyRunning { .. }));
    assert_eq!(
        fs::read(&connection).expect("failed private drop preserves stale connection"),
        published
    );
}

#[cfg(unix)]
#[test]
fn host_state_failed_headless_drop_retains_ownership() {
    let directory = TestDirectory::new("host-state-headless-drop-failure");
    let root = directory.path.join("state");
    let home = root.join("host");
    let script = directory.write(
        "host-state-headless-drop-failure.cjs",
        &with_web_server(UNRESPONSIVE_TREE_SCRIPT),
    );
    let mut runtime = runtime_config(&directory, script);
    runtime.home.clone_from(&home);
    runtime.shutdown_timeout = Duration::ZERO;
    let config = HeadlessConfig {
        runtime,
        started_at: UNIX_EPOCH,
        poll_interval: Duration::from_millis(5),
    };
    let running = Headless::start(&DshSupervisor::system(), &config)
        .expect("start Host for failed-drop test");
    let connection = home.join(CONNECTION_FILE_NAME);
    let published = fs::read(&connection).expect("read published connection");
    drop(running);

    let Err(error) = Headless::start(&DshSupervisor::system(), &config) else {
        panic!("successor acquired the lock after failed Headless drop");
    };
    assert!(matches!(error, Error::RuntimeAlreadyRunning { .. }));
    assert_eq!(
        fs::read(&connection).expect("failed-drop connection survives competition"),
        published
    );
}

#[cfg(target_os = "linux")]
#[test]
fn host_state_private_exit_releases_only_after_runtime_cleanup() {
    let directory = TestDirectory::new("host-state-private-exit");
    let root = directory.path.join("state");
    let home = root.join("host");
    let mut private_runtime = restart_runtime_config(&directory);
    let fixture_patch =
        fs::read(private_runtime.home.join("cordis.patch.yml")).expect("read fixture patch");
    private_runtime.home.clone_from(&home);
    fs::create_dir_all(&home).expect("create stable fixture home");
    fs::write(home.join("cordis.patch.yml"), fixture_patch).expect("install fixture patch");
    let private_config = LocalSessionConfig::local_path(
        private_runtime,
        &directory.path,
        DshClientConfig::default(),
        UNIX_EPOCH + Duration::from_secs(4),
    )
    .expect("UTF-8 test directory");
    let private = LocalSession::start_ephemeral(&DshSupervisor::system(), &private_config)
        .expect("start private Host for abnormal-exit test");
    let connection_file = home.join(CONNECTION_FILE_NAME);
    assert_connection(&connection_file, "private", Some(4_000));
    let (watchdog, host) = {
        let runtime = private.runtime();
        (
            runtime.id(),
            runtime.host_process_id().expect("private Host process id"),
        )
    };
    let job = start_controlled_job(&directory, &private);
    let _cleanup = TestTreeGuard::containing(watchdog, &[watchdog, host, job]);
    let scope = detached_scope_unit(watchdog, host, job);

    let script = directory.write(
        "host-state-after-private-exit.cjs",
        &with_web_server("setInterval(() => {}, 1000);"),
    );
    let mut service_runtime = runtime_config(&directory, script);
    service_runtime.home.clone_from(&home);
    let service_config = HeadlessConfig {
        runtime: service_runtime,
        started_at: UNIX_EPOCH + Duration::from_secs(5),
        poll_interval: Duration::from_millis(5),
    };

    // Node exits first; the successor must remain excluded while the watchdog
    // is still writing status and cleaning the old Agent/process group.
    nix::sys::signal::kill(
        nix::unistd::Pid::from_raw(host.try_into().expect("Host PID fits in i32")),
        nix::sys::signal::Signal::SIGKILL,
    )
    .expect("force private Host exit");
    let Err(error) = Headless::start(&DshSupervisor::system(), &service_config) else {
        panic!("successor started while the old Agent/watchdog were alive");
    };
    assert!(matches!(error, Error::RuntimeAlreadyRunning { .. }));
    wait_until(
        || processes_have_exited(&[watchdog, job]),
        "old watchdog and Agent cleanup",
    );

    let deadline = Instant::now() + Duration::from_secs(30);
    let service = loop {
        match Headless::start(&DshSupervisor::system(), &service_config) {
            Ok(service) => break service,
            Err(Error::RuntimeAlreadyRunning { .. }) => {
                assert!(
                    Instant::now() < deadline,
                    "cleaned private runtime retained its lock while its owner was alive"
                );
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => panic!("unexpected replacement failure: {error}"),
        }
    };
    assert!(processes_have_exited(&[watchdog, host, job]));
    assert_scope_absent(&scope);
    assert_connection(&connection_file, "service", Some(5_000));
    assert!(home.join("host-profile").is_dir());

    drop(private);
    assert_connection(&connection_file, "service", Some(5_000));
    drop(service);
    assert!(!connection_file.exists());
    assert!(home.join("host-profile").is_dir());
}

#[cfg(target_os = "linux")]
#[test]
fn host_state_watchdog_kill_waits_for_forced_tree_cleanup() {
    let directory = TestDirectory::new("host-state-watchdog-kill");
    let root = directory.path.join("state");
    let home = root.join("host");
    let platform = Arc::new(CleanupGatePlatform::new());
    let supervisor = DshSupervisor::new(platform.clone());
    let mut private_runtime = unresponsive_runtime_config(&directory);
    let patch =
        fs::read(private_runtime.home.join("cordis.patch.yml")).expect("read fixture patch");
    private_runtime.home.clone_from(&home);
    fs::create_dir_all(&home).expect("create watchdog-kill fixture home");
    fs::write(home.join("cordis.patch.yml"), patch).expect("install fixture patch");
    let private_config = LocalSessionConfig::local_path(
        private_runtime,
        &directory.path,
        DshClientConfig::default(),
        UNIX_EPOCH + Duration::from_secs(6),
    )
    .expect("UTF-8 test directory");
    let private = LocalSession::start(&supervisor, &private_config)
        .expect("start private Host for watchdog-kill test");
    let connection_file = home.join(CONNECTION_FILE_NAME);
    assert_connection(&connection_file, "private", Some(6_000));
    let job = start_controlled_job(&directory, &private);
    let (watchdog, host) = {
        let runtime = private.runtime();
        (
            runtime.id(),
            runtime.host_process_id().expect("private Host process id"),
        )
    };
    let _cleanup = TestTreeGuard::containing(watchdog, &[watchdog, host, job]);
    let scope = detached_scope_unit(watchdog, host, job);

    let script = directory.write(
        "host-state-watchdog-kill-competitor.cjs",
        &with_web_server("setInterval(() => {}, 1000);"),
    );
    let mut service_runtime = runtime_config(&directory, script);
    service_runtime.home.clone_from(&home);
    let service_config = HeadlessConfig {
        runtime: service_runtime,
        started_at: UNIX_EPOCH + Duration::from_secs(7),
        poll_interval: Duration::from_millis(5),
    };

    platform.armed.store(true, Ordering::Release);
    nix::sys::signal::kill(
        nix::unistd::Pid::from_raw(watchdog.try_into().expect("watchdog PID fits in i32")),
        nix::sys::signal::Signal::SIGKILL,
    )
    .expect("force watchdog abnormal death");
    wait_until(
        || platform.entered.load(Ordering::Acquire),
        "supervisor observed watchdog death before forced cleanup",
    );
    assert!(
        !processes_have_exited(&[host, job]),
        "gate must hold old Host/Agent alive before forced cleanup"
    );
    let Err(error) = Headless::start(&DshSupervisor::system(), &service_config) else {
        panic!("successor started before forced runtime cleanup");
    };
    assert!(matches!(error, Error::RuntimeAlreadyRunning { .. }));
    assert!(connection_file.is_file());
    platform.released.store(true, Ordering::Release);

    let deadline = Instant::now() + Duration::from_secs(30);
    let service = loop {
        match Headless::start(&DshSupervisor::system(), &service_config) {
            Ok(service) => break service,
            Err(Error::RuntimeAlreadyRunning { .. }) => {
                assert!(
                    Instant::now() < deadline,
                    "forced runtime cleanup never handed off ownership"
                );
                thread::sleep(Duration::from_millis(5));
            }
            Err(error) => panic!("unexpected replacement failure: {error}"),
        }
    };
    assert!(processes_have_exited(&[watchdog, host, job]));
    assert_scope_absent(&scope);
    assert_connection(&connection_file, "service", Some(7_000));
    drop(private);
    assert_connection(&connection_file, "service", Some(7_000));
    drop(service);
}

#[cfg(unix)]
#[test]
fn host_state_startup_ready_and_cleanup_failure_retains_lock() {
    let directory = TestDirectory::new("host-state-startup-cleanup-failure");
    let root = directory.path.join("state");
    let home = root.join("host");
    let script = directory.write(
        "host-state-startup-never-ready.cjs",
        &with_host_control("setInterval(() => {}, 1000);"),
    );
    let mut runtime = runtime_config(&directory, script);
    runtime.home.clone_from(&home);
    runtime.startup_timeout = Duration::from_millis(50);
    runtime.shutdown_timeout = Duration::ZERO;
    let config = HeadlessConfig {
        runtime,
        started_at: UNIX_EPOCH,
        poll_interval: Duration::from_millis(5),
    };
    let Err(error) = Headless::start(&DshSupervisor::system(), &config) else {
        panic!("never-ready Host unexpectedly started");
    };
    match error {
        Error::RuntimeStartupTimeout { output, .. } => assert!(
            output.contains("Host startup cleanup was not proven complete"),
            "startup error must expose cleanup failure: {output}"
        ),
        error => panic!("unexpected startup error: {error}"),
    }
    assert!(!home.join(CONNECTION_FILE_NAME).exists());
    let Err(error) = Headless::start(&DshSupervisor::system(), &config) else {
        panic!("successor acquired the lock after startup cleanup failure");
    };
    assert!(matches!(error, Error::RuntimeAlreadyRunning { .. }));
}

#[tokio::test]
async fn host_state_stale_connection_lock_release_and_distinct_roots() {
    let directory = TestDirectory::new("host-state-recovery");
    let script = directory.write(
        "host-state-restart.cjs",
        &with_web_server("setInterval(() => {}, 1000);"),
    );
    let first_root = directory.path.join("first-state");
    let second_root = directory.path.join("second-state");
    let first_home = first_root.join("host");
    let second_home = second_root.join("host");
    fs::create_dir_all(&first_home).expect("create stale Host home");
    let first_connection = first_home.join(CONNECTION_FILE_NAME);
    fs::write(&first_connection, "stale credentials").expect("write stale connection");
    let mut first_runtime = runtime_config(&directory, script);
    first_runtime.home.clone_from(&first_home);
    let first_config = HeadlessConfig {
        runtime: first_runtime.clone(),
        started_at: UNIX_EPOCH + Duration::from_secs(10),
        poll_interval: Duration::from_millis(5),
    };
    let second_config = HeadlessConfig {
        runtime: DshRuntimeConfig {
            home: second_home.clone(),
            ..first_runtime
        },
        started_at: UNIX_EPOCH + Duration::from_secs(20),
        poll_interval: Duration::from_millis(5),
    };

    let first = Headless::start(&DshSupervisor::system(), &first_config)
        .expect("stale connection does not block a free lock");
    assert_connection(&first_connection, "service", Some(10_000));
    let second = Headless::start(&DshSupervisor::system(), &second_config)
        .expect("a different METIS_HOME has independent ownership");
    let second_connection = second_home.join(CONNECTION_FILE_NAME);
    let first_url = assert_connection(&first_connection, "service", Some(10_000))["webUrl"]
        .as_str()
        .expect("first webUrl")
        .to_owned();
    let second_url = assert_connection(&second_connection, "service", Some(20_000))["webUrl"]
        .as_str()
        .expect("second webUrl")
        .to_owned();
    assert_ne!(first_url, second_url);
    assert!(first_root.join("host.lock").is_file());
    assert!(second_root.join("host.lock").is_file());

    first
        .wait(std::future::ready(Ok::<(), std::io::Error>(())))
        .await
        .expect("stop first Host");
    assert!(!first_connection.exists());
    assert!(second_connection.is_file());

    let restart_config = HeadlessConfig {
        started_at: UNIX_EPOCH + Duration::from_secs(30),
        ..first_config
    };
    let restarted = Headless::start(&DshSupervisor::system(), &restart_config)
        .expect("normal shutdown releases the lock for a replacement");
    assert_connection(&first_connection, "service", Some(30_000));
    assert!(second_connection.is_file());
    second
        .wait(std::future::ready(Ok::<(), std::io::Error>(())))
        .await
        .expect("stopping one root leaves the other running");
    assert!(!second_connection.exists());
    assert!(first_connection.is_file());
    restarted
        .wait(std::future::ready(Ok::<(), std::io::Error>(())))
        .await
        .expect("stop restarted Host");
    assert!(!first_connection.exists());
}

fn host_attach_config(directory: &TestDirectory, home: PathBuf) -> LocalSessionConfig {
    let mut runtime = runtime_config(directory, real_dsh_entrypoint());
    runtime.home = home;
    LocalSessionConfig::local_path(
        runtime,
        &directory.path,
        DshClientConfig::default(),
        UNIX_EPOCH + Duration::from_secs(90),
    )
    .expect("UTF-8 test directory")
}

fn write_host_version_connection(path: &Path, value: &serde_json::Value) -> Vec<u8> {
    let contents = serde_json::to_vec(value).expect("serialize Host connection fixture");
    fs::write(path, &contents).expect("rewrite Host connection fixture");
    contents
}

struct HostVersionReplayStream {
    header: io::Cursor<Vec<u8>>,
    stream: TcpStream,
}

impl Read for HostVersionReplayStream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.header.position() < self.header.get_ref().len() as u64 {
            self.header.read(buffer)
        } else {
            self.stream.read(buffer)
        }
    }
}

impl Write for HostVersionReplayStream {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.stream.write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.stream.flush()
    }
}

fn read_host_version_http_head(stream: &mut TcpStream) -> io::Result<Vec<u8>> {
    let mut header = Vec::new();
    while !header.ends_with(b"\r\n\r\n") {
        let mut byte = [0];
        if stream.read(&mut byte)? == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "fake dsh request ended before its HTTP headers",
            ));
        }
        header.push(byte[0]);
        if header.len() > 16 * 1024 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "fake dsh HTTP headers exceeded the fixture limit",
            ));
        }
    }
    Ok(header)
}

fn serve_host_version_attach_gate(
    mut stream: TcpStream,
    authenticated: &mpsc::SyncSender<()>,
    release: &Arc<Mutex<mpsc::Receiver<()>>>,
    project_opened: &Arc<AtomicBool>,
) -> io::Result<()> {
    // macOS/BSD inherit O_NONBLOCK from the nonblocking listener.
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    let header = read_host_version_http_head(&mut stream)?;
    let request_line = std::str::from_utf8(&header)
        .ok()
        .and_then(|header| header.lines().next())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid fake dsh request"))?;
    if request_line.starts_with("GET /connect?") {
        stream.write_all(
            b"HTTP/1.1 302 Found\r\nSet-Cookie: dsh-auth=host-version-test; Path=/; HttpOnly\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )?;
        return stream.flush();
    }
    if request_line.starts_with("POST /api/project/open ") {
        project_opened.store(true, Ordering::Release);
        stream.write_all(
            b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )?;
        return stream.flush();
    }
    if !request_line.starts_with("GET /api/remote.mux ") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unexpected fake dsh request: {request_line}"),
        ));
    }

    let stream = HostVersionReplayStream {
        header: io::Cursor::new(header),
        stream,
    };
    let mut socket = tokio_tungstenite::tungstenite::accept(stream).map_err(io::Error::other)?;
    let opening = socket.read().map_err(io::Error::other)?;
    let opening: serde_json::Value = serde_json::from_str(
        opening
            .to_text()
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?,
    )
    .map_err(io::Error::other)?;
    if opening["type"] != "open" || opening["endpoint"] != "$events" {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("unexpected fake dsh stream opening: {opening}"),
        ));
    }
    let stream_id = opening["streamId"].as_str().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidData, "fake dsh stream id is missing")
    })?;
    authenticated
        .send(())
        .map_err(|error| io::Error::new(io::ErrorKind::BrokenPipe, error))?;
    release
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .recv_timeout(Duration::from_secs(5))
        .map_err(io::Error::other)?;
    socket
        .send(tokio_tungstenite::tungstenite::Message::Text(
            serde_json::json!({
                "type": "item",
                "streamId": stream_id,
                "value": { "type": "ready", "clientId": "host-version-attach-gate" },
            })
            .to_string()
            .into(),
        ))
        .map_err(io::Error::other)?;
    // Keep the authenticated transport alive until attach either rechecks the
    // snapshot and closes, or incorrectly proceeds to project/open.
    let _ = socket.read();
    Ok(())
}

struct HostVersionAttachGate {
    web_url: String,
    auth_url: String,
    stop: Arc<AtomicBool>,
    project_opened: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl HostVersionAttachGate {
    fn new(authenticated: mpsc::SyncSender<()>, release: Arc<Mutex<mpsc::Receiver<()>>>) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind fake dsh listener");
        let address = listener.local_addr().expect("fake dsh address");
        listener
            .set_nonblocking(true)
            .expect("make fake dsh listener nonblocking");
        let stop = Arc::new(AtomicBool::new(false));
        let project_opened = Arc::new(AtomicBool::new(false));
        let thread = thread::spawn({
            let stop = Arc::clone(&stop);
            let project_opened = Arc::clone(&project_opened);
            move || {
                let mut workers = Vec::new();
                while !stop.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let authenticated = authenticated.clone();
                            let release = Arc::clone(&release);
                            let project_opened = Arc::clone(&project_opened);
                            workers.push(thread::spawn(move || {
                                serve_host_version_attach_gate(
                                    stream,
                                    &authenticated,
                                    &release,
                                    &project_opened,
                                )
                                .expect("serve fake dsh connection");
                            }));
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(2));
                        }
                        Err(error) => panic!("fake dsh accept failed: {error}"),
                    }
                }
                for worker in workers {
                    worker.join().expect("join fake dsh connection");
                }
            }
        });
        Self {
            web_url: format!("http://{address}/"),
            auth_url: format!("http://{address}/connect?token=host-version-test"),
            stop,
            project_opened,
            thread: Some(thread),
        }
    }

    fn finish(mut self) {
        self.stop();
    }

    fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            thread.join().expect("join fake dsh listener");
        }
    }
}

impl Drop for HostVersionAttachGate {
    fn drop(&mut self) {
        if self.thread.is_some() {
            self.stop.store(true, Ordering::Release);
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
}

fn assert_host_version_error(
    config: &LocalSessionConfig,
    connection: &Path,
    original: &serde_json::Value,
    protocol: Option<&serde_json::Value>,
    mode: HostMode,
) {
    let mut incompatible = original.clone();
    incompatible["version"] = serde_json::json!("0.0.0-host-version-test");
    if let Some(value) = protocol {
        incompatible["protocol"] = value.clone();
    } else {
        incompatible
            .as_object_mut()
            .expect("connection object")
            .remove("protocol");
    }
    let published = write_host_version_connection(connection, &incompatible);

    let started = Instant::now();
    let Err(error) = LocalSession::start(&DshSupervisor::system(), config) else {
        panic!("incompatible protocol {protocol:?} unexpectedly attached or started")
    };
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "incompatible protocol {protocol:?} was not rejected immediately"
    );
    match (&error, protocol) {
        (
            LocalSessionError::LegacyHost {
                mode: actual_mode, ..
            },
            None,
        ) => assert_eq!(*actual_mode, mode),
        (
            LocalSessionError::UnsupportedHostProtocol {
                protocol: actual,
                mode: actual_mode,
                ..
            },
            Some(expected),
        ) => {
            let expected = expected
                .as_number()
                .map_or_else(|| "non-numeric".to_owned(), ToString::to_string);
            assert_eq!(actual, &expected);
            assert_eq!(*actual_mode, mode);
        }
        _ => panic!("protocol {protocol:?} was retried or misclassified: {error}"),
    }

    let diagnostic = error.to_string();
    assert_host_version_guidance(mode, protocol, &diagnostic);
    let auth_url = original["authUrl"].as_str().expect("original authUrl");
    let token = auth_url
        .split("token=")
        .nth(1)
        .expect("original launch token");
    for diagnostic in [diagnostic, format!("{error:?}")] {
        for secret in ["authUrl", "token", auth_url, token, "protocol-secret"] {
            assert!(
                !diagnostic.contains(secret),
                "diagnostic leaked {secret}: {diagnostic}"
            );
        }
    }
    assert_eq!(
        fs::read(connection).expect("read incompatible connection"),
        published,
        "a failed desktop must not replace or retire the old Host metadata"
    );
}

fn assert_host_version_guidance(
    mode: HostMode,
    protocol: Option<&serde_json::Value>,
    diagnostic: &str,
) {
    let expected_guidance = match (mode, protocol) {
        (HostMode::Private, None) => {
            "close the old Metis desktop that owns this private Host, then restart Metis"
        }
        (HostMode::Service, None) => {
            "the service owner must run `metis service install` to update the unit, then `metis service restart`"
        }
        (HostMode::Private, Some(value)) if value.as_u64() == Some(0) => {
            "close the old Metis desktop that owns this private Host, then restart Metis"
        }
        (HostMode::Service, Some(value)) if value.as_u64() == Some(0) => {
            "the service owner must run `metis service install` to update the unit, then `metis service restart`"
        }
        (HostMode::Private, Some(value)) if value.as_u64().is_some_and(|n| n > 1) => {
            "use the newer Metis desktop that owns this private Host, or close it before starting this older Metis desktop"
        }
        (HostMode::Service, Some(value)) if value.as_u64().is_some_and(|n| n > 1) => {
            "upgrade this Metis desktop to match the running service, or have the service owner switch the service release and run `metis service restart`"
        }
        (HostMode::Private, Some(_)) => {
            "close the existing Metis desktop that owns this private Host, then restart Metis"
        }
        (HostMode::Service, Some(_)) => {
            "the service owner must inspect the running service and align it with `metis service install` and `metis service restart`"
        }
    };
    assert!(
        diagnostic.ends_with(expected_guidance),
        "mode={mode:?} protocol={protocol:?} diagnostic: {diagnostic}"
    );
    match mode {
        HostMode::Private => {
            if protocol.is_some_and(|value| value.as_u64() != Some(0)) {
                assert!(
                    !diagnostic.contains("close the old Metis desktop"),
                    "non-older private Host should not say close the old Metis desktop: {diagnostic}"
                );
            }
            assert!(!diagnostic.contains("metis service install"));
            assert!(!diagnostic.contains("metis service restart"));
        }
        HostMode::Service => {
            if protocol.is_some_and(|value| value.as_u64().is_some_and(|n| n > 1)) {
                assert!(
                    !diagnostic.contains("metis service install"),
                    "newer service Host should not tell an older binary to run metis service install: {diagnostic}"
                );
                assert!(diagnostic.contains("`metis service restart`"));
            } else {
                let install = diagnostic
                    .find("`metis service install`")
                    .expect("service unit update guidance");
                let restart = diagnostic
                    .find("`metis service restart`")
                    .expect("service restart guidance");
                assert!(install < restart, "service guidance: {diagnostic}");
            }
        }
    }
}

#[test]
fn host_version_protocol_one_ignores_release_metadata_for_authenticated_attach() {
    let directory = TestDirectory::new("host-version-compatible-release");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let config = host_attach_config(&directory, home.clone());
    let service = Headless::start(
        &DshSupervisor::system(),
        &HeadlessConfig {
            runtime: config.local_runtime().expect("local runtime").clone(),
            started_at: UNIX_EPOCH + Duration::from_secs(91),
            poll_interval: Duration::from_millis(5),
        },
    )
    .expect("start protocol 1 service Host");
    let original = assert_connection(&connection, "service", Some(91_000));

    for version in [
        Some(serde_json::json!("0.0.0-same-protocol")),
        None,
        Some(serde_json::json!("")),
        Some(serde_json::json!({ "release": 7 })),
    ] {
        let mut metadata = original.clone();
        if let Some(value) = version {
            metadata["version"] = value;
        } else {
            metadata
                .as_object_mut()
                .expect("connection object")
                .remove("version");
        }
        let published = write_host_version_connection(&connection, &metadata);

        let mut attached = LocalSession::start(&DshSupervisor::system(), &config)
            .expect("protocol 1 attaches regardless of release metadata");
        assert_eq!(
            attached.ownership(),
            LocalHostOwnership::Attached(HostMode::Service)
        );
        let (project, session_id) = attached
            .project_client()
            .open_project(&directory.path.to_string_lossy())
            .expect("reuse the project and Session through another authenticated client");
        assert_eq!(
            project.project_id,
            attached.project().expect("initial project").project_id
        );
        assert_eq!(Some(session_id.as_str()), attached.session_id());
        assert_eq!(
            fs::read(&connection).expect("read release-mismatched connection"),
            published
        );

        attached.shutdown().expect("detach compatible client");
        assert!(connection.is_file(), "detach must not stop the service");
    }
    drop(service);
}

#[test]
fn host_version_attach_rechecks_snapshot_after_authentication() {
    let directory = TestDirectory::new("host-version-authenticated-snapshot-recheck");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let mut config = host_attach_config(&directory, home);
    config.client = DshClientConfig {
        request_timeout: Duration::from_secs(5),
        stream_open_timeout: Duration::from_secs(5),
    };
    config
        .local_runtime_mut()
        .expect("local runtime")
        .startup_timeout = Duration::from_secs(5);
    let mut owner = LocalSession::start(&DshSupervisor::system(), &config)
        .expect("start private Host for authenticated snapshot race");
    let original = assert_connection(&connection, "private", Some(90_000));

    // The authenticated signal and zero-capacity release form a bounded barrier.
    let (authenticated_sender, authenticated_receiver) = mpsc::sync_channel(1);
    let (release_sender, release_receiver) = mpsc::sync_channel(0);
    let server =
        HostVersionAttachGate::new(authenticated_sender, Arc::new(Mutex::new(release_receiver)));
    let mut snapshot = original;
    snapshot["webUrl"] = serde_json::json!(server.web_url);
    snapshot["authUrl"] = serde_json::json!(server.auth_url);
    write_host_version_connection(&connection, &snapshot);

    let (result_sender, result_receiver) = std::sync::mpsc::channel();
    let discovering = thread::spawn(move || {
        let result = LocalSession::start(&DshSupervisor::system(), &config);
        let _ = result_sender.send(result);
    });
    authenticated_receiver
        .recv_timeout(Duration::from_secs(5))
        .expect("reach authenticated snapshot barrier");
    let mut legacy = snapshot;
    legacy
        .as_object_mut()
        .expect("connection object")
        .remove("protocol");
    write_host_version_connection(&connection, &legacy);
    release_sender
        .send(())
        .expect("release authenticated snapshot barrier");

    let result = result_receiver
        .recv_timeout(Duration::from_secs(5))
        .expect("finish authenticated snapshot race");
    discovering.join().expect("join authenticated attach");
    assert!(
        !server.project_opened.load(Ordering::Acquire),
        "attach issued project/open before rechecking the authenticated snapshot"
    );
    let error = match result {
        Ok(mut attached) => {
            attached
                .shutdown()
                .expect("detach unexpectedly attached stale Host");
            panic!("stale snapshot survived authenticated attach")
        }
        Err(error) => error,
    };
    assert!(
        matches!(
            error,
            LocalSessionError::LegacyHost {
                mode: HostMode::Private,
                ..
            }
        ),
        "stale snapshot was not re-read as a legacy Host: {error}"
    );
    owner.shutdown().expect("stop original private Host");
    server.finish();
}

#[test]
fn host_version_incompatible_private_protocols_preserve_old_host() {
    let directory = TestDirectory::new("host-version-incompatible-private");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let config = host_attach_config(&directory, home);
    let mut owner =
        LocalSession::start(&DshSupervisor::system(), &config).expect("start the old private Host");
    let watchdog = owner.runtime().id();
    let original = assert_connection(&connection, "private", Some(90_000));

    for protocol in [
        None,
        Some(serde_json::json!(0)),
        Some(serde_json::json!(2)),
        Some(serde_json::json!(-1)),
        Some(serde_json::json!(1.0)),
        Some(serde_json::json!("token=protocol-secret")),
    ] {
        assert_host_version_error(
            &config,
            &connection,
            &original,
            protocol.as_ref(),
            HostMode::Private,
        );
    }

    write_host_version_connection(&connection, &original);
    let mut attached = LocalSession::start(&DshSupervisor::system(), &config)
        .expect("the rejected desktops must leave the old private Host attachable");
    assert_eq!(
        attached.ownership(),
        LocalHostOwnership::Attached(HostMode::Private)
    );
    assert_eq!(attached.session_id(), owner.session_id());
    attached.shutdown().expect("detach from old private Host");
    assert!(
        !processes_have_exited(&[watchdog]),
        "a new desktop killed the old private Host"
    );
    owner.shutdown().expect("stop old private Host");
}

#[test]
fn host_version_incompatible_service_protocols_are_actionable() {
    let directory = TestDirectory::new("host-version-incompatible-service");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let config = host_attach_config(&directory, home.clone());
    let service = Headless::start(
        &DshSupervisor::system(),
        &HeadlessConfig {
            runtime: config.local_runtime().expect("local runtime").clone(),
            started_at: UNIX_EPOCH + Duration::from_secs(91),
            poll_interval: Duration::from_millis(5),
        },
    )
    .expect("start old service Host");
    let original = assert_connection(&connection, "service", Some(91_000));

    for protocol in [
        None,
        Some(serde_json::json!(0)),
        Some(serde_json::json!(2)),
        Some(serde_json::json!(-1)),
        Some(serde_json::json!(1.0)),
        Some(serde_json::json!("token=protocol-secret")),
    ] {
        assert_host_version_error(
            &config,
            &connection,
            &original,
            protocol.as_ref(),
            HostMode::Service,
        );
    }

    write_host_version_connection(&connection, &original);
    let mut attached = LocalSession::start(&DshSupervisor::system(), &config)
        .expect("the rejected desktops must leave the service attachable");
    assert_eq!(
        attached.ownership(),
        LocalHostOwnership::Attached(HostMode::Service)
    );
    attached.shutdown().expect("detach from old service");
    drop(service);
}

#[test]
fn host_version_free_stale_incompatible_connections_start_private_without_leaks() {
    const STALE_SECRET: &str = "stale-host-version-secret";

    let directory = TestDirectory::new("host-version-free-stale-incompatible");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let config = host_attach_config(&directory, home.clone());
    fs::create_dir_all(&home).expect("create stale Host home");

    for protocol in [None, Some(serde_json::json!(2))] {
        let mut stale = serde_json::json!({
            "webUrl": "http://127.0.0.1:9/",
            "authUrl": format!("http://127.0.0.1:9/connect?token={STALE_SECRET}"),
            "controlAddress": "127.0.0.1:9",
            "version": STALE_SECRET,
            "pid": 1,
            "instance": 1,
            "mode": "private",
            "startedAt": 1,
        });
        if let Some(value) = protocol {
            stale["protocol"] = value;
        }
        write_host_version_connection(&connection, &stale);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            fs::set_permissions(&connection, fs::Permissions::from_mode(0o600))
                .expect("secure stale connection fixture");
        }

        let started = LocalSession::start(&DshSupervisor::system(), &config);
        if let Err(error) = &started {
            for diagnostic in [error.to_string(), format!("{error:?}")] {
                assert!(
                    !diagnostic.contains(STALE_SECRET),
                    "stale connection secret leaked: {diagnostic}"
                );
            }
        }
        let mut private = started.expect("free lock must ignore stale incompatible metadata");
        assert_eq!(private.ownership(), LocalHostOwnership::DesktopPrivate);
        let replacement = assert_connection(&connection, "private", Some(90_000));
        assert_eq!(replacement["protocol"], 1);
        assert!(
            !fs::read_to_string(&connection)
                .expect("read replacement connection")
                .contains(STALE_SECRET),
            "replacement connection retained stale credentials"
        );
        private.shutdown().expect("stop replacement private Host");
    }
}

#[test]
fn host_version_truncated_connection_recovers_and_stays_bounded() {
    let directory = TestDirectory::new("host-version-truncated-connection");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let mut config = host_attach_config(&directory, home.clone());
    let service = Headless::start(
        &DshSupervisor::system(),
        &HeadlessConfig {
            runtime: config.local_runtime().expect("local runtime").clone(),
            started_at: UNIX_EPOCH + Duration::from_secs(91),
            poll_interval: Duration::from_millis(5),
        },
    )
    .expect("start service for metadata recovery");
    assert_connection(&connection, "service", Some(91_000));
    let original = fs::read(&connection).expect("read complete connection");
    let truncated = &original[..original.len() / 2];

    fs::write(&connection, truncated).expect("truncate connection before discovery");
    config
        .local_runtime_mut()
        .expect("local runtime")
        .startup_timeout = Duration::from_secs(3);
    let (result_sender, result_receiver) = std::sync::mpsc::channel();
    let recovering = {
        let config = config.clone();
        thread::spawn(move || {
            let started = Instant::now();
            let result = LocalSession::start(&DshSupervisor::system(), &config);
            let _ = result_sender.send((result, started.elapsed()));
        })
    };
    assert!(
        matches!(
            result_receiver.recv_timeout(Duration::from_millis(150)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ),
        "discovery did not remain pending while metadata was truncated"
    );
    fs::write(&connection, &original).expect("restore complete connection");
    let (recovered, elapsed) = result_receiver
        .recv_timeout(Duration::from_secs(4))
        .expect("finish discovery after metadata restoration");
    let mut attached = recovered.expect("attach after transient truncation");
    recovering.join().expect("join recovering discovery");
    assert!(elapsed < Duration::from_secs(3), "recovery was not bounded");
    attached.shutdown().expect("detach recovered client");

    fs::write(&connection, truncated).expect("leave connection truncated");
    config
        .local_runtime_mut()
        .expect("local runtime")
        .startup_timeout = Duration::from_millis(150);
    let started = Instant::now();
    let Err(error) = LocalSession::start(&DshSupervisor::system(), &config) else {
        panic!("persistently truncated metadata unexpectedly attached")
    };
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "truncated metadata discovery exceeded its bound"
    );
    match error {
        LocalSessionError::DiscoveryTimeout {
            timeout, reason, ..
        } => {
            assert_eq!(timeout, Duration::from_millis(150));
            assert!(reason.contains("not complete JSON"), "{reason}");
        }
        other => panic!("truncated metadata became terminal: {other}"),
    }
    fs::write(&connection, &original).expect("restore connection before service stop");
    drop(service);
}

#[test]
fn host_attach_service_preserves_catalog_history_git_and_service_lifetime() {
    let directory = TestDirectory::new("host-attach-service");
    let project = &directory.path;
    fs::write(project.join("tracked.txt"), "before\n").expect("write tracked fixture");
    run_git(project, &["init", "--quiet"]);
    run_git(project, &["config", "user.name", "Metis Test"]);
    run_git(project, &["config", "user.email", "metis@example.invalid"]);
    run_git(project, &["add", "--", "tracked.txt"]);
    run_git(project, &["commit", "--quiet", "-m", "initial"]);
    fs::write(project.join("tracked.txt"), "after\n").expect("modify tracked fixture");

    let root = project.join("state");
    let home = root.join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let service = Headless::start(
        &DshSupervisor::system(),
        &HeadlessConfig {
            runtime: host_attach_config(&directory, home.clone())
                .local_runtime()
                .expect("local runtime")
                .clone(),
            started_at: UNIX_EPOCH + Duration::from_secs(91),
            poll_interval: Duration::from_millis(5),
        },
    )
    .expect("start service Host");
    let published = assert_connection(&connection, "service", Some(91_000));

    let config = host_attach_config(&directory, home);
    let mut first = LocalSession::start(&DshSupervisor::system(), &config)
        .expect("attach the first desktop client");
    assert_eq!(
        first.ownership(),
        LocalHostOwnership::Attached(metis::headless::HostMode::Service)
    );
    let mut second = LocalSession::start(&DshSupervisor::system(), &config)
        .expect("attach another desktop client");
    assert_eq!(second.session_id(), first.session_id());
    assert!(
        second
            .project()
            .expect("initial project")
            .recent_session_ids
            .contains(&first.session_id().expect("initial session").to_owned()),
        "attach must retain Session history"
    );

    let async_runtime = tokio::runtime::Runtime::new().expect("create attach test runtime");
    async_runtime.block_on(async {
        let client = DshClient::connect(
            published["authUrl"].as_str().expect("service authUrl"),
            DshClientConfig::default(),
        )
        .await
        .expect("connect to the attached service");
        let _catalog = client.model_catalog().await.expect("read model catalog");
        let status = client
            .git_status(&first.project().expect("initial project").project_id)
            .await
            .expect("read Git status through the attached Host");
        assert!(status.contains("tracked.txt"), "status: {status:?}");
        let patch = client
            .git_diff(&first.project().expect("initial project").project_id)
            .await
            .expect("read Git diff through the attached Host");
        assert!(patch.contains("+after"), "patch: {patch}");
        client.close().await.expect("close attach observer");
    });

    first.shutdown().expect("detach first client");
    second.shutdown().expect("detach second client");
    assert_connection(&connection, "service", Some(91_000));
    drop(service);
    assert!(!connection.exists());
}

#[test]
fn host_attach_shared_private_stops_only_with_the_last_window() {
    let directory = TestDirectory::new("host-attach-shared-private");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let config = host_attach_config(&directory, home);
    let registry = LocalHostRegistry::default();
    let mut first = LocalSession::start_shared(&DshSupervisor::system(), &config, &registry)
        .expect("start desktop private Host");
    let watchdog = first.runtime().id();
    let mut second = LocalSession::start_shared(&DshSupervisor::system(), &config, &registry)
        .expect("share the desktop private Host");
    assert_eq!(first.ownership(), LocalHostOwnership::DesktopPrivate);
    assert_eq!(second.ownership(), LocalHostOwnership::DesktopPrivate);
    assert_eq!(second.runtime().id(), watchdog);
    assert_eq!(second.session_id(), first.session_id());

    first.shutdown().expect("close the first window");
    assert_connection(&connection, "private", Some(90_000));
    second.shutdown().expect("close the last window");
    assert!(!connection.exists());
}

#[test]
fn host_attach_pending_lease_and_automatic_drop_share_the_live_owner() {
    let directory = TestDirectory::new("host-attach-pending-private");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let config = host_attach_config(&directory, home);
    let registry = LocalHostRegistry::default();
    let first = LocalSession::start_shared(&DshSupervisor::system(), &config, &registry)
        .expect("start initial private owner");
    let watchdog = first.runtime().id();
    let pending = LocalSession::prepare_shared(&config, &registry)
        .expect("reserve pending window before automatic drop");
    drop(first);
    assert_connection(&connection, "private", Some(90_000));
    let mut second = LocalSession::start_prepared(&DshSupervisor::system(), &config, pending)
        .expect("install the pending window lease");
    assert_eq!(second.ownership(), LocalHostOwnership::DesktopPrivate);
    assert_eq!(second.runtime().id(), watchdog);
    second.shutdown().expect("retire the final window");
    assert!(!connection.exists());
}

#[test]
fn host_attach_last_retirement_and_concurrent_discovery_are_serialized() {
    let directory = TestDirectory::new("host-attach-retirement-barrier");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let config = host_attach_config(&directory, home);
    let registry = LocalHostRegistry::default();
    let mut first = LocalSession::start_shared(&DshSupervisor::system(), &config, &registry)
        .expect("start private owner before retirement race");
    let old_watchdog = first.runtime().id();
    let entered = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));
    metis::session_transport::set_private_retire_hook_for_tests(Some({
        let entered = Arc::clone(&entered);
        let release = Arc::clone(&release);
        Arc::new(move || {
            entered.wait();
            release.wait();
        })
    }));
    let retiring = thread::spawn(move || first.shutdown());
    entered.wait();

    let (started_sender, started_receiver) = std::sync::mpsc::channel();
    let (result_sender, result_receiver) = std::sync::mpsc::channel();
    let discovering = {
        let config = config.clone();
        let registry = registry.clone();
        thread::spawn(move || {
            let _ = started_sender.send(());
            let result = LocalSession::start_shared(&DshSupervisor::system(), &config, &registry);
            let _ = result_sender.send(result);
        })
    };
    started_receiver
        .recv_timeout(Duration::from_secs(1))
        .expect("concurrent discovery started");
    assert!(
        matches!(
            result_receiver.recv_timeout(Duration::from_millis(100)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ),
        "discovery returned while the last owner was paused before runtime shutdown"
    );
    release.wait();
    retiring
        .join()
        .expect("join retiring window")
        .expect("retire old private Host");
    let mut successor = result_receiver
        .recv_timeout(Duration::from_secs(30))
        .expect("successor discovery completed")
        .expect("start successor after complete retirement");
    discovering.join().expect("join concurrent discovery");
    metis::session_transport::set_private_retire_hook_for_tests(None);
    assert_eq!(successor.ownership(), LocalHostOwnership::DesktopPrivate);
    assert_ne!(successor.runtime().id(), old_watchdog);
    assert!(!matches!(
        successor.ownership(),
        LocalHostOwnership::Attached(metis::headless::HostMode::Private)
    ));
    successor.shutdown().expect("stop successor private Host");
    assert!(!connection.exists());
}

#[test]
fn host_attach_pending_attached_lease_cannot_stop_the_service() {
    let directory = TestDirectory::new("host-attach-pending-service");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let config = host_attach_config(&directory, home);
    let service = Headless::start(
        &DshSupervisor::system(),
        &HeadlessConfig {
            runtime: config.local_runtime().expect("local runtime").clone(),
            started_at: UNIX_EPOCH + Duration::from_secs(92),
            poll_interval: Duration::from_millis(5),
        },
    )
    .expect("start service for pending close race");
    let registry = LocalHostRegistry::default();
    let attached = LocalSession::start_shared(&DshSupervisor::system(), &config, &registry)
        .expect("attach before reserving another window");
    let pending = LocalSession::prepare_shared(&config, &registry)
        .expect("reserve attached cold-start pending lease");
    drop(attached);
    drop(pending);
    assert_connection(&connection, "service", Some(92_000));
    drop(service);
    assert!(!connection.exists());
}

#[test]
fn host_attach_concurrent_windows_use_one_private_owner() {
    let directory = TestDirectory::new("host-attach-concurrent-private");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let config = host_attach_config(&directory, home);
    let registry = LocalHostRegistry::default();
    let barrier = Arc::new(Barrier::new(3));
    let start = |config: LocalSessionConfig, registry: LocalHostRegistry| {
        let barrier = Arc::clone(&barrier);
        thread::spawn(move || {
            barrier.wait();
            LocalSession::start_shared(&DshSupervisor::system(), &config, &registry)
        })
    };
    let first = start(config.clone(), registry.clone());
    let second = start(config, registry);
    barrier.wait();
    let mut first = first
        .join()
        .expect("join first window")
        .expect("first Host");
    let mut second = second
        .join()
        .expect("join second window")
        .expect("second Host");
    assert_eq!(first.runtime().id(), second.runtime().id());
    assert_eq!(first.ownership(), LocalHostOwnership::DesktopPrivate);
    assert_eq!(second.ownership(), LocalHostOwnership::DesktopPrivate);
    first.shutdown().expect("close one concurrent window");
    assert!(connection.is_file());
    second.shutdown().expect("close the final window");
    assert!(!connection.exists());
}

#[test]
fn host_attach_existing_private_is_not_owned_by_the_attaching_client() {
    let directory = TestDirectory::new("host-attach-existing-private");
    let home = directory.path.join("state").join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let config = host_attach_config(&directory, home);
    let mut owner = LocalSession::start(&DshSupervisor::system(), &config)
        .expect("start the original private owner");
    let mut attached = LocalSession::start(&DshSupervisor::system(), &config)
        .expect("attach to the original private Host");
    assert_eq!(
        attached.ownership(),
        LocalHostOwnership::Attached(metis::headless::HostMode::Private)
    );
    attached.shutdown().expect("detach private client");
    assert!(connection.is_file());
    owner.shutdown().expect("stop original private owner");
    assert!(!connection.exists());
}

#[test]
fn host_attach_free_lock_replaces_stale_connection_without_run_directories() {
    let directory = TestDirectory::new("host-attach-stale");
    let home = directory.path.join("state").join("host");
    fs::create_dir_all(&home).expect("create stale Host home");
    let connection = home.join(CONNECTION_FILE_NAME);
    fs::write(&connection, "stale credentials").expect("write stale connection");
    let mut session = LocalSession::start(
        &DshSupervisor::system(),
        &host_attach_config(&directory, home.clone()),
    )
    .expect("replace stale connection with desktop private Host");
    assert_eq!(session.ownership(), LocalHostOwnership::DesktopPrivate);
    assert_connection(&connection, "private", Some(90_000));
    assert!(
        fs::read_dir(&home)
            .expect("read stable Host home")
            .all(|entry| !entry
                .expect("Host home entry")
                .file_name()
                .to_string_lossy()
                .starts_with("run-"))
    );
    session.shutdown().expect("stop private Host");
}

#[test]
fn host_attach_live_lock_without_ready_host_times_out_without_starting_another() {
    let directory = TestDirectory::new("host-attach-live-lock");
    let root = directory.path.join("state");
    let home = root.join("host");
    fs::create_dir_all(&home).expect("create locked Host home");
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let lock = options
        .open(root.join("host.lock"))
        .expect("create external Host lock");
    lock.try_lock().expect("hold external Host lock");
    let marker = directory.path.join("unexpected-private-start");
    let script = directory.write(
        "host-attach-must-not-start.cjs",
        &format!(
            "require('node:fs').writeFileSync({}, 'started');",
            serde_json::to_string(&marker).expect("marker path JSON")
        ),
    );
    let mut config = host_attach_config(&directory, home);
    let runtime = config.local_runtime_mut().expect("local runtime");
    runtime.host_entrypoint = script;
    runtime.startup_timeout = Duration::from_millis(80);
    let Err(error) = LocalSession::start(&DshSupervisor::system(), &config) else {
        panic!("a live lock without a ready Host must not start a competitor");
    };
    assert!(matches!(error, LocalSessionError::DiscoveryTimeout { .. }));
    assert!(!marker.exists());
}

#[test]
fn startup_timeout_cleans_up_the_dsh_process() {
    let directory = TestDirectory::new("startup-timeout");
    let script = directory.write(
        "never-ready.cjs",
        &with_host_control(
            r#"
const fs = require("node:fs");
fs.writeFileSync(require("node:path").join(process.env.DSH_HOME, "dsh.pid"), String(process.pid));
console.log("fake dsh started without a listener");
setInterval(() => {}, 1000);
"#,
        ),
    );
    let mut config = runtime_config(&directory, script);
    config.startup_timeout = Duration::from_secs(2);

    let error = DshSupervisor::system()
        .start(&config)
        .err()
        .expect("a runtime without a listener must time out");
    assert!(
        matches!(&error, Error::RuntimeStartupTimeout { .. }),
        "unexpected startup error: {error:?}"
    );
    let dsh = read_pid(&directory.path.join("dsh-home/dsh.pid"));
    let _cleanup = TestTreeGuard::new(&[dsh]);
    wait_until(
        || processes_have_exited(&[dsh]),
        "dsh cleanup after startup timeout",
    );
}

#[test]
fn startup_exit_preserves_dsh_status_output_and_cleans_tree() {
    let directory = TestDirectory::new("startup-exit");
    let script = directory.write(
        "exit-with-agent.cjs",
        r#"
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const agent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
  stdio: "ignore",
});
agent.unref();
fs.writeFileSync(path.join(process.env.DSH_HOME, "watchdog.pid"), String(process.ppid));
fs.writeFileSync(path.join(process.env.DSH_HOME, "dsh.pid"), String(process.pid));
fs.writeFileSync(path.join(process.env.DSH_HOME, "agent.pid"), String(agent.pid));
process.stdout.write("dsh-final-stdout");
process.stderr.write("dsh-final-stderr");
process.exitCode = 7;
"#,
    );
    let config = runtime_config(&directory, script);

    let error = DshSupervisor::system()
        .start(&config)
        .err()
        .expect("dsh exits before its listener is ready");
    let watchdog = read_pid(&directory.path.join("dsh-home/watchdog.pid"));
    let dsh = read_pid(&directory.path.join("dsh-home/dsh.pid"));
    let agent = read_pid(&directory.path.join("dsh-home/agent.pid"));
    let _cleanup = TestTreeGuard::containing(watchdog, &[watchdog, dsh, agent]);
    wait_until(
        || processes_have_exited(&[watchdog, dsh, agent]),
        "tree cleanup after dsh startup exit",
    );

    match error {
        Error::RuntimeStartupExit { status, output } => {
            assert!(
                status.ends_with('7'),
                "preserve dsh's actual exit status: {status}"
            );
            assert!(
                output.contains("dsh-final-stdout"),
                "missing stdout: {output}"
            );
            assert!(
                output.contains("dsh-final-stderr"),
                "missing stderr: {output}"
            );
        }
        error => panic!("unexpected startup error: {error:?}"),
    }
}

#[cfg(unix)]
#[test]
fn shutdown_escalation_covers_the_shared_process_group() {
    let directory = TestDirectory::new("shutdown-escalation");
    let script = directory.write(
        "unresponsive-runtime.cjs",
        &with_web_server(UNRESPONSIVE_TREE_SCRIPT),
    );
    let mut config = runtime_config(&directory, script);
    config.shutdown_timeout = Duration::from_millis(100);
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start the unresponsive fixture");
    let watchdog = runtime.id();
    let dsh = read_pid(&directory.path.join("dsh-home/dsh.pid"));
    let agent = read_pid(&directory.path.join("dsh-home/agent.pid"));
    let _cleanup = TestTreeGuard::containing(watchdog, &[watchdog, dsh, agent]);

    let started = Instant::now();
    let error = runtime.shutdown().expect_err("shutdown must escalate");
    assert!(
        matches!(error, Error::RuntimeShutdownTimeout(_)),
        "unexpected shutdown error: {error:?}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "the outer group kill must not wait for the watchdog's internal grace period"
    );
    wait_until(
        || processes_have_exited(&[watchdog, dsh, agent]),
        "shared-group cleanup after shutdown escalation",
    );
}

#[cfg(unix)]
#[test]
fn shutdown_drains_output_written_by_the_signal_handler() {
    let directory = TestDirectory::new("shutdown-output");
    let script = directory.write(
        "shutdown-output.cjs",
        &with_web_server(
            r#"
const fs = require("node:fs");
const path = require("node:path");
process.once("SIGTERM", () => {
  process.stdout.write("shutdown-final-stdout", () => {
    process.stderr.write("shutdown-final-stderr", () => process.exit(0));
  });
});
fs.writeFileSync(path.join(process.env.DSH_HOME, "dsh.pid"), String(process.pid));
setInterval(() => {}, 1000);
"#,
        ),
    );
    let config = runtime_config(&directory, script);
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start the shutdown-output fixture");
    let watchdog = runtime.id();
    let dsh = read_pid(&directory.path.join("dsh-home/dsh.pid"));
    let _cleanup = TestTreeGuard::containing(watchdog, &[watchdog, dsh]);

    runtime.shutdown().expect("stop the runtime");
    let output = runtime.output_snapshot();
    assert!(
        output.contains("shutdown-final-stdout"),
        "missing stdout: {output}"
    );
    assert!(
        output.contains("shutdown-final-stderr"),
        "missing stderr: {output}"
    );
}

#[cfg(unix)]
#[test]
fn detached_pipe_writers_cannot_outlive_the_outer_readers() {
    let directory = TestDirectory::new("detached-pipe-writer");
    let script = directory.write(
        "detached-pipe-writer.cjs",
        &with_web_server(
            r#"
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const agent = spawn(process.execPath, ["-e", `
  setTimeout(() => process.stdout.write("late-escaped-output"), 300);
  setInterval(() => {}, 1000);
`], {
  detached: true,
  stdio: "inherit",
});
process.once("SIGTERM", () => process.exit(0));
fs.writeFileSync(path.join(process.env.DSH_HOME, "dsh.pid"), String(process.pid));
fs.writeFileSync(path.join(process.env.DSH_HOME, "agent.pid"), String(agent.pid));
setInterval(() => {}, 1000);
"#,
        ),
    );
    let config = runtime_config(&directory, script);
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start the detached-pipe fixture");
    let watchdog = runtime.id();
    let dsh = read_pid(&directory.path.join("dsh-home/dsh.pid"));
    let agent = read_pid(&directory.path.join("dsh-home/agent.pid"));
    let _cleanup = TestTreeGuard::containing(watchdog, &[watchdog, dsh, agent]);

    runtime
        .shutdown()
        .expect("stop the runtime without joining the escaped writer");
    let final_output = runtime.output_snapshot();
    thread::sleep(Duration::from_millis(450));
    assert_eq!(runtime.output_snapshot(), final_output);
    assert!(!final_output.contains("late-escaped-output"));
}

#[test]
fn forced_parent_death_cleans_cooperative_tree_and_allows_restart() {
    if env::var_os(CRASH_FIXTURE_ENV).is_some() {
        run_crash_fixture_parent();
        return;
    }

    let directory = TestDirectory::new("forced-parent-death");
    let script = directory.write("runtime-with-agent.cjs", &with_web_server(FAKE_TREE_SCRIPT));
    let mut fixture = ProcessGuard(
        Command::new(env::current_exe().expect("current integration-test executable"))
            .args([
                "forced_parent_death_cleans_cooperative_tree_and_allows_restart",
                "--exact",
            ])
            .env(CRASH_FIXTURE_ENV, "1")
            .env(CRASH_HOME_ENV, &directory.path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn the fixture workbench process"),
    );

    wait_until(
        || directory.path.join("ready").is_file(),
        "fixture workbench startup",
    );
    let watchdog = read_pid(&directory.path.join("ready"));
    let mut cleanup = TestTreeGuard::containing(watchdog, &[watchdog]);
    let dsh = read_pid(&directory.path.join("dsh-home/dsh.pid"));
    cleanup.pids.push(dsh);
    let agent = read_pid(&directory.path.join("dsh-home/agent.pid"));
    cleanup.pids.push(agent);
    for pid in [watchdog, dsh, agent] {
        assert!(
            !processes_have_exited(&[pid]),
            "process {pid} must be alive before the forced workbench shutdown"
        );
    }

    fixture.0.kill().expect("force-kill the fixture workbench");
    fixture.0.wait().expect("reap the fixture workbench");
    wait_until(
        || processes_have_exited(&[watchdog, dsh, agent]),
        "watchdog, dsh, and agent cleanup after forced parent death",
    );

    let mut restarted = DshSupervisor::system()
        .start(&runtime_config(&directory, script))
        .expect("a fresh runtime starts after the previous workbench was killed");
    assert_ne!(restarted.id(), watchdog, "a new watchdog must be created");
    restarted.shutdown().expect("stop the restarted runtime");
}

#[cfg(unix)]
#[test]
fn forced_parent_death_cleans_real_host_agent_and_job() {
    if env::var_os(CRASH_FIXTURE_ENV).is_some() {
        run_real_crash_fixture_parent();
        return;
    }

    let directory = TestDirectory::new("forced-parent-death-real-host");
    let config = restart_runtime_config(&directory);
    let mut fixture = ProcessGuard(
        Command::new(env::current_exe().expect("current integration-test executable"))
            .args([
                "forced_parent_death_cleans_real_host_agent_and_job",
                "--exact",
            ])
            .env(CRASH_FIXTURE_ENV, "1")
            .env(CRASH_HOME_ENV, &directory.path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn the real-Host fixture workbench process"),
    );

    wait_until(
        || directory.path.join("ready").is_file(),
        "real-Host fixture workbench startup and live Agent work",
    );
    let watchdog = read_pid(&directory.path.join("ready"));
    let mut cleanup = TestTreeGuard::containing(watchdog, &[watchdog]);
    let host = read_pid(&config.home.join("metis-test-host.pid"));
    cleanup.pids.push(host);
    let job = read_pid(&directory.path.join("metis-test-job.pid"));
    cleanup.pids.push(job);
    for pid in [watchdog, host, job] {
        assert!(
            !processes_have_exited(&[pid]),
            "process {pid} must be alive before the forced workbench shutdown"
        );
    }

    fixture
        .0
        .kill()
        .expect("force-kill the real-Host workbench");
    fixture.0.wait().expect("reap the real-Host workbench");
    wait_until(
        || processes_have_exited(&[watchdog, host, job]),
        "watchdog, real Host, and live Agent job cleanup after forced parent death",
    );

    let mut restarted = DshSupervisor::system()
        .start(&config)
        .expect("a fresh real Host starts after the previous workbench was killed");
    assert_ne!(restarted.id(), watchdog, "a new watchdog must be created");
    restarted.shutdown().expect("stop the restarted real Host");
}

#[cfg(target_os = "linux")]
#[test]
fn forced_parent_death_cleans_unresponsive_host_and_detached_job() {
    if env::var_os(CRASH_FIXTURE_ENV).is_some() {
        run_real_crash_fixture_parent();
        return;
    }

    let directory = TestDirectory::new("forced-parent-death-unresponsive-host");
    let config = unresponsive_runtime_config(&directory);
    let mut fixture = ProcessGuard(
        Command::new(env::current_exe().expect("current integration-test executable"))
            .args([
                "forced_parent_death_cleans_unresponsive_host_and_detached_job",
                "--exact",
            ])
            .env(CRASH_FIXTURE_ENV, "1")
            .env(CRASH_HOME_ENV, &directory.path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn the unresponsive-Host fixture workbench process"),
    );

    wait_until(
        || directory.path.join("ready").is_file(),
        "unresponsive-Host fixture workbench startup and live Agent work",
    );
    let watchdog = read_pid(&directory.path.join("ready"));
    let mut cleanup = TestTreeGuard::containing(watchdog, &[watchdog]);
    let host = read_pid(&config.home.join("metis-test-host.pid"));
    cleanup.pids.push(host);
    let job = read_pid(&directory.path.join("metis-test-job.pid"));
    cleanup.pids.push(job);
    for pid in [watchdog, host, job] {
        assert!(
            !processes_have_exited(&[pid]),
            "process {pid} must be alive before the forced workbench shutdown"
        );
    }
    let scope = detached_scope_unit(watchdog, host, job);

    fixture
        .0
        .kill()
        .expect("force-kill the unresponsive-Host workbench");
    fixture
        .0
        .wait()
        .expect("reap the unresponsive-Host workbench");
    wait_until(
        || processes_have_exited(&[watchdog, host, job]),
        "watchdog and detached Agent job cleanup after Host shutdown stops responding",
    );
    assert_scope_absent(&scope);

    let mut restarted = DshSupervisor::system()
        .start(&restart_runtime_config(&directory))
        .expect("a fresh real Host starts after unresponsive Host cleanup");
    assert_ne!(restarted.id(), watchdog, "a new watchdog must be created");
    restarted.shutdown().expect("stop the restarted real Host");
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn unresponsive_host_shutdown_cleans_detached_job() {
    let directory = TestDirectory::new("unresponsive-host-shutdown");
    let mut config = unresponsive_runtime_config(&directory);
    config.shutdown_timeout = Duration::from_millis(100);
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start unresponsive Host");
    let watchdog = runtime.id();
    let mut cleanup = TestTreeGuard::containing(watchdog, &[watchdog]);
    let client = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("connect unresponsive-Host client");
    let session_id = create_session_at(&client, &directory.path).await;
    client
        .prompt(
            &session_id,
            "unresponsive-host-shutdown-request",
            "METIS_RESTART_LIVE",
        )
        .await
        .expect("start live work before unresponsive Host shutdown");
    let job = wait_for_job_pid(&directory.path, || runtime.output_snapshot());
    wait_until(
        || {
            runtime
                .output_snapshot()
                .contains("[metis-test] assistant stream held open")
        },
        "unresponsive-Host assistant stream",
    );
    let host = read_pid(&config.home.join("metis-test-host.pid"));
    cleanup.pids.push(host);
    cleanup.pids.push(job);
    for pid in [watchdog, host, job] {
        assert!(
            !processes_have_exited(&[pid]),
            "process {pid} must be alive before unresponsive Host shutdown"
        );
    }
    let scope = detached_scope_unit(watchdog, host, job);

    let error = runtime
        .shutdown()
        .expect_err("outer shutdown deadline must expire while the Host is unresponsive");
    assert!(
        matches!(error, Error::RuntimeShutdownTimeout(_)),
        "unexpected shutdown error: {error:?}"
    );
    wait_until(
        || processes_have_exited(&[watchdog, host, job]),
        "detached Agent job cleanup after outer shutdown escalation",
    );
    assert_scope_absent(&scope);

    let mut restarted = DshSupervisor::system()
        .start(&restart_runtime_config(&directory))
        .expect("a fresh real Host starts after outer shutdown escalation");
    assert_ne!(restarted.id(), watchdog, "a new watchdog must be created");
    restarted.shutdown().expect("stop the restarted real Host");
}

const FAKE_TREE_SCRIPT: &str = r#"
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const agent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
  detached: true,
  stdio: "ignore",
});
// Model dsh's documented host-exit cleanup for its managed detached scopes.
process.once("SIGTERM", () => {
  try { process.kill(agent.pid, "SIGKILL"); } catch {}
  process.exit(0);
});
fs.writeFileSync(path.join(process.env.DSH_HOME, "dsh.pid"), String(process.pid));
fs.writeFileSync(path.join(process.env.DSH_HOME, "agent.pid"), String(agent.pid));
console.log("[metis] host plugin loaded");
setInterval(() => {}, 1000);
"#;

#[cfg(unix)]
const UNRESPONSIVE_TREE_SCRIPT: &str = r#"
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
// Keep this agent in the shared group: this test isolates outer PGID escalation.
const agent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
  stdio: "ignore",
});
process.on("SIGTERM", () => {});
fs.writeFileSync(path.join(process.env.DSH_HOME, "dsh.pid"), String(process.pid));
fs.writeFileSync(path.join(process.env.DSH_HOME, "agent.pid"), String(agent.pid));
setInterval(() => {}, 1000);
"#;

fn run_crash_fixture_parent() {
    let directory = PathBuf::from(env::var_os(CRASH_HOME_ENV).expect("crash fixture home"));
    let script = directory.join("runtime-with-agent.cjs");
    let runtime = DshSupervisor::system()
        .start(&DshRuntimeConfig {
            metis_executable: PathBuf::from(env!("CARGO_BIN_EXE_metis")),
            node_executable: PathBuf::from("node"),
            host_entrypoint: script,
            home: directory.join("dsh-home"),
            startup_timeout: Duration::from_secs(10),
            shutdown_timeout: Duration::from_secs(15),
        })
        .expect("fixture workbench starts its runtime");
    publish_watchdog_pid(&directory, runtime.id());

    // Keep Drop from running: the outer test terminates this process directly.
    // Keeping the runtime binding alive is intentional.
    loop {
        thread::park();
    }
}

#[cfg(unix)]
fn run_host_daemon_private_crash_fixture() {
    let directory = PathBuf::from(env::var_os(CRASH_HOME_ENV).expect("crash fixture home"));
    let config = DshRuntimeConfig {
        metis_executable: PathBuf::from(env!("CARGO_BIN_EXE_metis")),
        node_executable: PathBuf::from("node"),
        host_entrypoint: real_dsh_entrypoint(),
        home: directory.join("state").join("host"),
        startup_timeout: Duration::from_secs(30),
        shutdown_timeout: Duration::from_secs(15),
    };
    let private = LocalSession::start_ephemeral(
        &DshSupervisor::system(),
        &LocalSessionConfig::local_path(
            config,
            &directory,
            DshClientConfig::default(),
            UNIX_EPOCH + Duration::from_secs(80),
        )
        .expect("UTF-8 test directory"),
    )
    .expect("start private Host with canonical ownership");
    let tokio = tokio::runtime::Runtime::new().expect("create private crash fixture runtime");
    let client = tokio.block_on(async {
        let client = DshClient::connect(private.runtime().auth_url(), DshClientConfig::default())
            .await
            .expect("connect private crash fixture client");
        client
            .prompt(
                private.session_id().expect("initial session"),
                "host-daemon-private-owner-crash",
                "METIS_RESTART_LIVE",
            )
            .await
            .expect("start Agent work before desktop owner crash");
        let _ = wait_for_job_pid(&directory, || private.runtime().output_snapshot());
        wait_until(
            || {
                private
                    .runtime()
                    .output_snapshot()
                    .contains("[metis-test] assistant stream held open")
            },
            "private-owner Agent assistant stream",
        );
        client
    });
    publish_watchdog_pid(&directory, private.runtime().id());

    // The outer test kills this process directly, so none of these owners run Drop.
    let _keep_alive = (tokio, private, client);
    loop {
        thread::park();
    }
}

#[cfg(unix)]
fn run_real_crash_fixture_parent() {
    let directory = PathBuf::from(env::var_os(CRASH_HOME_ENV).expect("crash fixture home"));
    let config = DshRuntimeConfig {
        metis_executable: PathBuf::from(env!("CARGO_BIN_EXE_metis")),
        node_executable: PathBuf::from("node"),
        host_entrypoint: real_dsh_entrypoint(),
        home: directory.join("dsh-home"),
        startup_timeout: Duration::from_secs(30),
        shutdown_timeout: Duration::from_secs(15),
    };
    let tokio = tokio::runtime::Runtime::new().expect("create crash fixture async runtime");
    let (runtime, client) = tokio.block_on(async {
        let runtime = DshSupervisor::system()
            .start(&config)
            .expect("start real Host in the fixture workbench");
        let client = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
            .await
            .expect("connect real-Host crash fixture client");
        let session_id = create_session_at(&client, &directory).await;
        client
            .prompt(
                &session_id,
                "controlled-parent-death-request",
                "METIS_RESTART_LIVE",
            )
            .await
            .expect("start real Agent work before the workbench crash");
        let _ = wait_for_job_pid(&directory, || runtime.output_snapshot());
        wait_until(
            || {
                runtime
                    .output_snapshot()
                    .contains("[metis-test] assistant stream held open")
            },
            "real Agent assistant stream",
        );
        let running = client
            .state(&session_id)
            .await
            .expect("read real Agent state before the workbench crash");
        assert_eq!(running["running"], true);
        (runtime, client)
    });
    publish_watchdog_pid(&directory, runtime.id());

    // The outer test kills this process directly, so none of these owners run Drop.
    let _keep_alive = (tokio, runtime, client);
    loop {
        thread::park();
    }
}

#[cfg(unix)]
fn restart_runtime_config(directory: &TestDirectory) -> DshRuntimeConfig {
    fixture_runtime_config(directory, "restart-fixture.js")
}

#[cfg(target_os = "linux")]
fn unresponsive_runtime_config(directory: &TestDirectory) -> DshRuntimeConfig {
    fixture_runtime_config(directory, "unresponsive-host-fixture.js")
}

fn read_pid(path: &Path) -> u32 {
    fs::read_to_string(path)
        .unwrap_or_else(|error| panic!("read {}: {error}", path.display()))
        .trim()
        .parse()
        .expect("PID file contains an integer")
}

#[cfg(unix)]
fn related_processes(directory: &Path) -> String {
    #[cfg(target_os = "linux")]
    {
        let directory = directory.to_string_lossy();
        let mut processes = Vec::new();
        for entry in fs::read_dir("/proc").expect("read process table").flatten() {
            let path = entry.path();
            let Ok(command) = fs::read(path.join("cmdline")) else {
                continue;
            };
            let command = String::from_utf8_lossy(&command);
            if command.contains(directory.as_ref()) {
                processes.push(format!("{}: {command}", path.display()));
            }
        }
        if processes.is_empty() {
            "none".to_owned()
        } else {
            processes.join("\n")
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = directory;
        "unavailable".to_owned()
    }
}

#[cfg(unix)]
fn wait_for_job_pid(directory: &Path, diagnostics: impl Fn() -> String) -> u32 {
    let pid_path = directory.join("metis-test-job.pid");
    let error_path = directory.join("metis-test-job.error");
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Ok(error) = fs::read_to_string(&error_path) {
            panic!(
                "controlled bash job failed: {error}\nHost output:\n{}",
                diagnostics()
            );
        }
        if let Ok(done) = fs::read_to_string(directory.join("metis-test-job.done")) {
            panic!(
                "controlled bash exited without a usable PID: {done}\nHost output:\n{}",
                diagnostics()
            );
        }
        if let Ok(pid) = fs::read_to_string(&pid_path)
            && let Ok(pid) = pid.trim().parse()
        {
            let cwd = fs::read_to_string(directory.join("metis-test-job.cwd"))
                .expect("read controlled bash working directory");
            let actual = fs::canonicalize(cwd.trim()).expect("resolve controlled bash cwd");
            let expected = fs::canonicalize(directory).expect("resolve Session cwd");
            assert_eq!(actual, expected, "bash must run in the Session directory");
            return pid;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for controlled bash PID file\nHost output:\n{}\nRelated processes:\n{}",
            diagnostics(),
            related_processes(directory)
        );
        thread::sleep(Duration::from_millis(20));
    }
}

fn publish_watchdog_pid(directory: &Path, pid: u32) {
    let pending = directory.join("ready.pending");
    fs::write(&pending, pid.to_string()).expect("write pending watchdog PID");
    fs::rename(&pending, directory.join("ready")).expect("atomically publish watchdog PID");
}

#[cfg(target_os = "linux")]
fn detached_scope_unit(watchdog: u32, host: u32, job: u32) -> String {
    let stat =
        fs::read_to_string(format!("/proc/{job}/stat")).expect("read Agent job process stat");
    let end = stat.rfind(')').expect("process stat contains its command");
    let process_group = stat[end + 2..]
        .split_whitespace()
        .nth(2)
        .and_then(|value| value.parse::<u32>().ok())
        .expect("process stat contains a process group");
    assert_ne!(
        process_group, watchdog,
        "Agent job must be detached from the watchdog process group"
    );

    let cgroup = fs::read_to_string(format!("/proc/{job}/cgroup"))
        .expect("read Agent job cgroup membership");
    let unit = cgroup
        .lines()
        .find_map(|line| line.split_once("::/").map(|(_, path)| path))
        .and_then(|path| path.rsplit('/').next())
        .filter(|unit| unit.strip_suffix(".scope").is_some())
        .expect("Agent job must belong to a systemd scope");
    let prefix = format!("dsh-subprocess-{host}-");
    let suffix = unit
        .strip_prefix(&prefix)
        .expect("Agent job scope must be owned by the current Host");
    assert!(
        suffix.strip_suffix(".scope").is_some_and(|name| {
            name.len() == 12 && name.chars().all(|character| character.is_ascii_hexdigit())
        }),
        "unexpected Agent job scope: {unit}"
    );
    unit.to_owned()
}

#[cfg(target_os = "linux")]
fn assert_scope_absent(unit: &str) {
    let output = Command::new("systemctl")
        .args(["--user", "show", unit])
        .output()
        .expect("verify scope removal with systemctl");
    let details = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        details.contains("LoadState=not-found")
            || details.contains("NoSuchUnit")
            || (!output.status.success()
                && (details.contains("could not be found")
                    || details.contains("not found")
                    || details.contains("not loaded"))),
        "scope {unit} still exists or could not be checked: {details}"
    );
}

fn processes_have_exited(pids: &[u32]) -> bool {
    let mut command = Command::new("node");
    command.arg("-e").arg(PROCESS_PROBE);
    for pid in pids {
        command.arg(pid.to_string());
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("run the cross-platform Node.js process probe")
        .success()
}

fn wait_until(mut condition: impl FnMut() -> bool, description: &str) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !condition() {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {description}"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

const PROCESS_KILL: &str = r#"
if (process.platform !== "win32" && process.env.METIS_TEST_KILL_GROUP) {
  try { process.kill(-Number(process.env.METIS_TEST_KILL_GROUP), "SIGKILL"); } catch {}
}
for (const argument of process.argv.slice(1)) {
  try { process.kill(Number(argument), "SIGKILL"); } catch {}
}
"#;

/// Last-resort cleanup owned by the test, independent of the supervisor under
/// test. On Unix the watchdog PID is also the shared process-group ID.
struct TestTreeGuard {
    group_leader: Option<u32>,
    pids: Vec<u32>,
}

impl TestTreeGuard {
    fn new(pids: &[u32]) -> Self {
        Self {
            group_leader: None,
            pids: pids.to_vec(),
        }
    }

    fn containing(group_leader: u32, pids: &[u32]) -> Self {
        Self {
            group_leader: Some(group_leader),
            pids: pids.to_vec(),
        }
    }
}

impl Drop for TestTreeGuard {
    fn drop(&mut self) {
        let mut command = Command::new("node");
        command.arg("-e").arg(PROCESS_KILL);
        for pid in &self.pids {
            command.arg(pid.to_string());
        }
        if let Some(group_leader) = self.group_leader {
            command.env("METIS_TEST_KILL_GROUP", group_leader.to_string());
        }
        let _ = command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

struct ProcessGuard(Child);

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn bash_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

fn run_git(project: &Path, args: &[&str]) {
    let output = Command::new("git")
        .args(args)
        .current_dir(project)
        .output()
        .expect("run test Git command");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

async fn next_stream_frame(stream: &mut DshStream) -> serde_json::Value {
    tokio::time::timeout(Duration::from_secs(10), stream.next())
        .await
        .expect("timed out waiting for Session stream")
        .expect("read Session stream")
        .expect("Session stream ended unexpectedly")
}

async fn next_snapshot(stream: &mut DshStream) -> serde_json::Value {
    let snapshot = next_stream_frame(stream).await;
    assert_eq!(snapshot["type"], "snapshot");
    snapshot
}

async fn apply_through(
    stream: &mut DshStream,
    journal: &mut SessionJournal,
    event_type: &str,
) -> Vec<serde_json::Value> {
    let mut delivered = Vec::new();
    loop {
        let frame = next_stream_frame(stream).await;
        let events = journal
            .apply(&frame)
            .expect("apply ordered Session frame")
            .into_events();
        let found = events
            .iter()
            .any(|event| event["type"].as_str() == Some(event_type));
        delivered.extend(events);
        if found {
            return delivered;
        }
    }
}

async fn next_approval(client: &mut DshClient) -> ApprovalRequest {
    loop {
        let event = tokio::time::timeout(Duration::from_secs(10), client.next_event())
            .await
            .expect("timed out waiting for Host approval")
            .expect("read Host event");
        if let HostEvent::Approval(approval) = event {
            return approval;
        }
    }
}

fn logical_prompt_message_ids(snapshot: &serde_json::Value, request_id: &str) -> Vec<String> {
    logical_prompt_event_ids(
        snapshot["records"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|record| &record["event"]),
        request_id,
    )
}

fn logical_prompt_event_ids<'a>(
    events: impl IntoIterator<Item = &'a serde_json::Value>,
    request_id: &str,
) -> Vec<String> {
    let mut ids = Vec::new();
    for event in events {
        let messages: Vec<&serde_json::Value> = match event["type"].as_str() {
            Some("user/message") => vec![&event["data"]],
            Some("agent/inbox/spliced") => event["data"]["inserted"]
                .as_array()
                .map_or_default(|messages| messages.iter().collect()),
            _ => Vec::new(),
        };
        for message in messages {
            if message
                .pointer("/source/rpcId")
                .and_then(|value| value.as_str())
                != Some(request_id)
            {
                continue;
            }
            let id = message["id"]
                .as_str()
                .expect("a prompt record must carry its message id")
                .to_owned();
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    ids
}

#[test]
fn prompt_dedup_counts_logical_messages_across_inbox_and_user_events() {
    let message = serde_json::json!({
        "id": "message-1",
        "source": { "kind": "user", "rpcId": "request-1" },
    });
    let snapshot = serde_json::json!({ "records": [
        { "event": { "type": "agent/inbox/spliced", "data": {
            "inserted": [message.clone()],
        }}},
        { "event": { "type": "user/message", "data": message }},
    ]});
    assert_eq!(
        logical_prompt_message_ids(&snapshot, "request-1"),
        vec!["message-1".to_owned()]
    );

    let mut duplicate = snapshot;
    duplicate["records"].as_array_mut().unwrap().push(
        serde_json::json!({ "event": { "type": "user/message", "data": {
            "id": "message-2",
            "source": { "kind": "user", "rpcId": "request-1" },
        }}}),
    );
    assert_eq!(logical_prompt_message_ids(&duplicate, "request-1").len(), 2);
}

#[tokio::test]
async fn public_web_client_works_against_real_host_without_a_model() {
    let directory = TestDirectory::new("public-web-client");
    let config = runtime_config(&directory, real_dsh_entrypoint());
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start real Host");
    let client_config = DshClientConfig {
        request_timeout: Duration::from_secs(20),
        stream_open_timeout: Duration::from_secs(20),
    };

    let invalid_token = "A".repeat(43);
    let invalid_auth = format!("{}connect?token={invalid_token}", runtime.web_url());
    let error = DshClient::connect(&invalid_auth, client_config)
        .await
        .err()
        .expect("invalid launch token must be rejected");
    assert!(matches!(
        error,
        ClientError::Authentication { status }
            if status == reqwest::StatusCode::UNAUTHORIZED
    ));
    let rendered = format!("{error:?} {error}");
    assert!(!rendered.contains(&invalid_token));
    assert!(!rendered.contains(&invalid_auth));

    let client = DshClient::connect(runtime.auth_url(), client_config)
        .await
        .expect("authenticate and receive $events ready");
    assert_ne!(client.client_id(), "");
    let session_id = create_session_at(&client, &directory.path).await;
    let mut follow = client
        .follow(&session_id)
        .await
        .expect("open Session follow stream");
    let snapshot = follow
        .next()
        .await
        .expect("read opening snapshot")
        .expect("snapshot precedes stream end");
    assert_eq!(snapshot["type"], "snapshot");
    assert_eq!(snapshot["header"]["id"], session_id);
    let state = client.state(&session_id).await.expect("read Session state");
    assert!(state.is_object());

    let missing = client.state("metis-session-that-does-not-exist").await;
    assert!(matches!(
        missing,
        Err(ClientError::Remote { ref code, .. }) if !code.is_empty()
    ));
    client
        .cancel(&session_id)
        .await
        .expect("Host accepts cancellation");
    follow.cancel();
    client.close().await.expect("close WebSocket task");

    let dropped_client = DshClient::connect(runtime.auth_url(), client_config)
        .await
        .expect("connect a client retained for Drop cleanup");
    let mut retained_follow = dropped_client
        .follow(&session_id)
        .await
        .expect("open follow that outlives its client");
    let snapshot = retained_follow
        .next()
        .await
        .expect("read retained follow snapshot");
    assert!(matches!(snapshot, Some(value) if value["type"] == "snapshot"));
    drop(dropped_client);
    let closed = tokio::time::timeout(Duration::from_secs(1), retained_follow.next()).await;
    assert!(
        matches!(closed, Ok(Err(ClientError::ConnectionClosed))),
        "dropping the client must terminate a retained follow stream"
    );
    runtime.shutdown().expect("stop real Host");
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn project_and_git_workflows_use_real_host() {
    let directory = TestDirectory::new("project-git");
    let project = directory.path.join("repo");
    fs::create_dir(&project).expect("create Git project");
    let nested = project.join("nested");
    fs::create_dir(&nested).expect("create nested project");
    fs::write(nested.join("inside.txt"), "before\n").expect("write nested tracked file");
    fs::write(project.join("tracked.txt"), "before\n").expect("write tracked file");
    fs::write(project.join("deleted.txt"), "delete me\n").expect("write deleted file");
    fs::write(project.join("rename-old.txt"), "rename me\n").expect("write renamed file");
    run_git(&project, &["init", "--quiet"]);
    run_git(&project, &["config", "user.name", "Metis Test"]);
    run_git(&project, &["config", "user.email", "metis@example.invalid"]);
    run_git(&project, &["add", "--", "."]);
    run_git(&project, &["commit", "--quiet", "-m", "initial"]);

    let outside = directory.write("outside.txt", "outside\n");
    let config = runtime_config(&directory, real_dsh_entrypoint());
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start real Host for project and Git calls");
    let client = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("connect project and Git client");

    let opened = client
        .open_project(&project.to_string_lossy())
        .await
        .expect("open real Git project");
    assert_eq!(Path::new(&opened.path).file_name().unwrap(), "repo");
    assert_eq!(opened.recent_session_ids, Vec::<String>::new());
    assert!(!opened.has_more_sessions);
    let reopened = client
        .open_project(&project.join(".").to_string_lossy())
        .await
        .expect("reopening a canonical project is idempotent");
    assert_eq!(reopened.project_id, opened.project_id);
    let current = client
        .get_project(&opened.project_id)
        .await
        .expect("get opened project");
    assert_eq!(current.project_id, opened.project_id);
    assert_eq!(
        client
            .git_status(&opened.project_id)
            .await
            .expect("clean status"),
        ""
    );
    assert_eq!(
        client
            .git_diff(&opened.project_id)
            .await
            .expect("clean diff"),
        ""
    );

    let file = client
        .read_project_file(&opened.project_id, "tracked.txt")
        .await
        .expect("read project file");
    assert_eq!(file, "before\n");
    client
        .write_project_file(&opened.project_id, "tracked.txt", "written by Host\n")
        .await
        .expect("write existing project file");
    assert_eq!(
        client
            .read_project_file(&opened.project_id, "tracked.txt")
            .await
            .expect("read Host-written project file"),
        "written by Host\n"
    );
    client
        .write_project_file(&opened.project_id, "tracked.txt", "before\n")
        .await
        .expect("restore project fixture through Host");
    let session_id = client
        .create_session(&opened.project_id)
        .await
        .expect("create Session attached to project");
    let current = client
        .get_project(&opened.project_id)
        .await
        .expect("get project with attached Session");
    assert_eq!(current.recent_session_ids, vec![session_id]);

    let outside_path = outside.to_string_lossy().into_owned();
    for path in ["../outside.txt", outside_path.as_str()] {
        let error = client
            .read_project_file(&opened.project_id, path)
            .await
            .expect_err("project escapes must be rejected");
        assert!(
            matches!(error, ClientError::Remote { ref code, .. } if code == "project/path-outside"),
            "unexpected path escape error: {error}"
        );
        let error = client
            .write_project_file(&opened.project_id, path, "changed\n")
            .await
            .expect_err("project write escapes must be rejected");
        assert!(
            matches!(error, ClientError::Remote { ref code, .. } if code == "project/path-outside"),
            "unexpected write escape error: {error}"
        );
    }
    assert_eq!(
        fs::read_to_string(&outside).expect("read outside fixture"),
        "outside\n"
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&outside, project.join("outside-link.txt"))
            .expect("create external symlink");
        let error = client
            .read_project_file(&opened.project_id, "outside-link.txt")
            .await
            .expect_err("external symlinks must be rejected");
        assert!(
            matches!(error, ClientError::Remote { ref code, .. } if code == "project/path-outside"),
            "unexpected symlink escape error: {error}"
        );
        let error = client
            .write_project_file(&opened.project_id, "outside-link.txt", "changed\n")
            .await
            .expect_err("external symlink writes must be rejected");
        assert!(
            matches!(error, ClientError::Remote { ref code, .. } if code == "project/path-outside"),
            "unexpected symlink write error: {error}"
        );
        assert_eq!(
            fs::read_to_string(&outside).expect("read outside fixture"),
            "outside\n"
        );
    }

    fs::remove_file(project.join("deleted.txt")).expect("delete tracked file");
    fs::rename(
        project.join("rename-old.txt"),
        project.join("rename-new.txt"),
    )
    .expect("rename tracked file");
    fs::write(project.join("added.txt"), "new file\n").expect("write new file");
    fs::write(project.join("tracked.txt"), "after\n").expect("stage tracked modification");
    run_git(&project, &["add", "-A"]);
    fs::write(project.join("tracked.txt"), "after\nstaged and unstaged\n")
        .expect("modify tracked file");

    let status = client
        .git_status(&opened.project_id)
        .await
        .expect("read real Git status");
    let entries: Vec<&str> = status.split('\0').collect();
    assert!(entries.contains(&"A  added.txt"), "status: {status:?}");
    assert!(entries.contains(&"D  deleted.txt"), "status: {status:?}");
    assert!(entries.contains(&"R  rename-new.txt"), "status: {status:?}");
    assert!(entries.contains(&"rename-old.txt"), "status: {status:?}");
    assert!(entries.contains(&"MM tracked.txt"), "status: {status:?}");

    let patch = client
        .git_diff(&opened.project_id)
        .await
        .expect("read real Git patch");
    assert!(patch.contains("new file mode"), "patch: {patch}");
    assert!(patch.contains("deleted file mode"), "patch: {patch}");
    assert!(
        patch.contains("rename from rename-old.txt"),
        "patch: {patch}"
    );
    assert!(patch.contains("rename to rename-new.txt"), "patch: {patch}");
    assert!(patch.contains("+staged and unstaged"), "patch: {patch}");

    fs::write(nested.join("inside.txt"), "after\n").expect("modify nested tracked file");
    let nested_project = client
        .open_project(&nested.to_string_lossy())
        .await
        .expect("open a nested directory as its own project");
    let nested_status = client
        .git_status(&nested_project.project_id)
        .await
        .expect("read nested project status");
    assert!(
        nested_status.contains("inside.txt"),
        "status: {nested_status:?}"
    );
    assert!(
        !nested_status.contains("tracked.txt"),
        "nested status exposed parent changes: {nested_status:?}"
    );
    let nested_patch = client
        .git_diff(&nested_project.project_id)
        .await
        .expect("read nested project patch");
    assert!(nested_patch.contains("inside.txt"), "patch: {nested_patch}");
    assert!(nested_patch.contains("+after"), "patch: {nested_patch}");
    assert!(
        !nested_patch.contains("tracked.txt"),
        "nested diff exposed parent changes: {nested_patch}"
    );

    let unborn = directory.path.join("unborn");
    fs::create_dir(&unborn).expect("create unborn Git project");
    run_git(&unborn, &["init", "--quiet"]);
    let unborn_project = client
        .open_project(&unborn.to_string_lossy())
        .await
        .expect("open unborn Git project");
    assert_eq!(
        client
            .git_status(&unborn_project.project_id)
            .await
            .expect("empty unborn status"),
        ""
    );
    assert_eq!(
        client
            .git_diff(&unborn_project.project_id)
            .await
            .expect("empty unborn diff"),
        ""
    );
    fs::write(unborn.join("first.txt"), "first\n").expect("write first unborn file");
    run_git(&unborn, &["add", "--", "first.txt"]);
    let patch = client
        .git_diff(&unborn_project.project_id)
        .await
        .expect("diff staged file against the empty tree");
    assert!(patch.contains("new file mode"), "patch: {patch}");
    assert!(patch.contains("+first"), "patch: {patch}");

    fs::write(project.join("too-large.txt"), vec![b'x'; 513 * 1024])
        .expect("write oversized text file");
    let error = client
        .read_project_file(&opened.project_id, "too-large.txt")
        .await
        .expect_err("oversized files must be rejected");
    assert!(
        matches!(error, ClientError::Remote { ref code, .. } if code == "project/budget-exceeded"),
        "unexpected oversized-file error: {error}"
    );
    let read_budget = error
        .text_budget_error()
        .expect("oversized read must expose structured text budget details");
    assert_eq!(read_budget.limit_bytes, 524_288);
    assert_eq!(read_budget.actual_bytes, Some(513 * 1024));
    assert_eq!(read_budget.path.as_deref(), Some("too-large.txt"));

    let error = client
        .write_project_file(&opened.project_id, "tracked.txt", &"x".repeat(513 * 1024))
        .await
        .expect_err("oversized writes must be rejected");
    assert!(
        matches!(error, ClientError::Remote { ref code, .. } if code == "project/budget-exceeded"),
        "unexpected oversized-write error: {error}"
    );
    let write_budget = error
        .text_budget_error()
        .expect("oversized write must expose structured text budget details");
    assert_eq!(write_budget.limit_bytes, 524_288);
    assert_eq!(write_budget.actual_bytes, Some(513 * 1024));
    assert_eq!(write_budget.path.as_deref(), Some("tracked.txt"));
    let error = client
        .write_project_file(&opened.project_id, "missing.txt", "missing\n")
        .await
        .expect_err("writes must not silently create missing files");
    assert!(
        matches!(error, ClientError::Remote { ref code, .. } if code == "project/write-failed"),
        "unexpected missing-file write error: {error}"
    );
    let error = client
        .write_project_file(&opened.project_id, "nested", "not a file\n")
        .await
        .expect_err("writes must reject non-regular files");
    assert!(
        matches!(error, ClientError::Remote { ref code, .. } if code == "project/write-failed"),
        "unexpected non-file write error: {error}"
    );

    #[cfg(unix)]
    {
        let fifo = project.join("fifo");
        let status = Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("create project FIFO");
        assert!(status.success());
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            client.read_project_file(&opened.project_id, "fifo"),
        )
        .await;
        assert!(
            matches!(result, Ok(Err(ClientError::Remote { ref code, .. })) if code == "project/read-failed"),
            "FIFO must reject promptly: {result:?}"
        );

        #[cfg(target_os = "linux")]
        {
            use std::{ffi::OsString, os::unix::ffi::OsStringExt as _};

            let invalid_name = OsString::from_vec(vec![b'f', 0xff]);
            fs::write(project.join(invalid_name), "invalid UTF-8 name\n")
                .expect("write non-UTF-8 filename");
            let error = client
                .git_status(&opened.project_id)
                .await
                .expect_err("non-UTF-8 Git output must not be lossy");
            assert!(
                matches!(error, ClientError::Remote { ref code, .. } if code == "git/command-failed"),
                "unexpected non-UTF-8 Git error: {error}"
            );
        }

        let replaced = directory.path.join("replaced");
        fs::create_dir(&replaced).expect("create replaceable project");
        let replaced_project = client
            .open_project(&replaced.to_string_lossy())
            .await
            .expect("open replaceable project");
        fs::rename(&replaced, directory.path.join("moved")).expect("move project root");
        std::os::unix::fs::symlink(&directory.path, &replaced)
            .expect("replace project root with an external symlink");
        let error = client
            .read_project_file(&replaced_project.project_id, "outside.txt")
            .await
            .expect_err("replacement project roots must be rejected");
        assert!(
            matches!(error, ClientError::Remote { ref code, .. } if code == "project/unavailable"),
            "unexpected replacement-root error: {error}"
        );
    }

    let error = client
        .git_status("missing-project")
        .await
        .expect_err("unknown projects must not reach Git");
    assert!(
        matches!(error, ClientError::Remote { ref code, .. } if code == "project/not-found"),
        "unexpected unknown-project error: {error}"
    );
    client.close().await.expect("close project and Git client");
    runtime.shutdown().expect("stop project and Git Host");
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn multi_client_reconnect_preserves_history_and_approval_order() {
    let directory = TestDirectory::new("multi-client-reconnect");
    let config = approval_runtime_config(&directory);
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start multi-client Host");
    let client_a = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("connect first client");
    let first_client_id = client_a.client_id().to_owned();
    let mut client_b = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("connect second client with the same launch URL");
    assert_ne!(client_a.client_id(), client_b.client_id());

    let project = client_a
        .open_project(&directory.path.to_string_lossy())
        .await
        .expect("open multi-client project");
    let session_id = client_a
        .create_session(&project.project_id)
        .await
        .expect("create multi-client Session");
    let mut follow_a = client_a.follow(&session_id).await.expect("follow with A");
    let mut follow_b = client_b.follow(&session_id).await.expect("follow with B");
    let mut journal_a = SessionJournal::new(&session_id);
    let mut journal_b = SessionJournal::new(&session_id);
    journal_a
        .apply(&next_snapshot(&mut follow_a).await)
        .expect("apply A baseline");
    journal_b
        .apply(&next_snapshot(&mut follow_b).await)
        .expect("apply B baseline");

    client_a
        .rename_session(&session_id, "one")
        .await
        .expect("write first durable title");
    let events_a = apply_through(&mut follow_a, &mut journal_a, "session/title").await;
    let events_b = apply_through(&mut follow_b, &mut journal_b, "session/title").await;
    assert_eq!(events_a.last().unwrap()["data"]["title"], "one");
    assert_eq!(events_b.last().unwrap()["data"]["title"], "one");
    assert_eq!(
        events_a.last().unwrap()["seq"],
        events_b.last().unwrap()["seq"]
    );
    let old_cursor = journal_a.cursor().unwrap();

    drop(follow_a);
    drop(client_a);
    client_b
        .rename_session(&session_id, "two")
        .await
        .expect("write first disconnected event");
    apply_through(&mut follow_b, &mut journal_b, "session/title").await;
    client_b
        .rename_session(&session_id, "three")
        .await
        .expect("write second disconnected event");
    apply_through(&mut follow_b, &mut journal_b, "session/title").await;

    let mut reconnected_a = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("reconnect A with a fresh Peer");
    assert_ne!(reconnected_a.client_id(), first_client_id);
    let mut reconnected_follow = reconnected_a
        .follow(&session_id)
        .await
        .expect("open A's replacement follow");
    let snapshot = next_snapshot(&mut reconnected_follow).await;
    let replacement = journal_a
        .apply(&snapshot)
        .expect("replace reconnect window")
        .into_events();
    let missed: Vec<_> = replacement
        .into_iter()
        .filter(|event| event["seq"].as_i64().unwrap() > old_cursor)
        .collect();
    assert_eq!(
        missed
            .iter()
            .map(|event| event["seq"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        vec![old_cursor + 1, old_cursor + 2]
    );
    assert_eq!(
        missed
            .iter()
            .map(|event| event["data"]["title"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["two", "three"]
    );
    let page = client_b
        .session_page(&session_id, old_cursor, None)
        .await
        .expect("read an explicit historical page");
    assert_eq!(page["cursor"], old_cursor);
    assert_eq!(
        page["records"].as_array().unwrap().last().unwrap()["event"]["seq"],
        old_cursor
    );

    client_b
        .rename_session(&session_id, "after-reconnect")
        .await
        .expect("write handoff event");
    let handoff_a = apply_through(&mut reconnected_follow, &mut journal_a, "session/title").await;
    let handoff_b = apply_through(&mut follow_b, &mut journal_b, "session/title").await;
    assert_eq!(
        handoff_a.last().unwrap()["seq"],
        handoff_b.last().unwrap()["seq"]
    );

    let request_id = "multi-client-approval-request";
    reconnected_a
        .prompt(&session_id, request_id, "METIS_TEST_APPROVAL_CANCEL")
        .await
        .expect("trigger deterministic approval");
    let (approval_a, approval_b) = tokio::time::timeout(Duration::from_secs(15), async {
        tokio::join!(
            next_approval(&mut reconnected_a),
            next_approval(&mut client_b)
        )
    })
    .await
    .expect("both clients receive the same approval");
    assert_eq!(approval_a.event_id, approval_b.event_id);
    assert_eq!(approval_a.agent_id, session_id);
    assert_eq!(approval_b.agent_id, session_id);
    reconnected_a
        .answer(&approval_a, ApprovalOutcome::AllowedOnce)
        .await
        .expect("first answer wins");
    let cancelled = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let HostEvent::Cancelled { event_id } = client_b
                .next_event()
                .await
                .expect("read approval cancellation")
            {
                break event_id;
            }
        }
    })
    .await
    .expect("losing client receives cancellation");
    assert_eq!(cancelled, approval_a.event_id);
    client_b
        .answer(&approval_b, ApprovalOutcome::Rejected)
        .await
        .expect("a late answer from the losing online client is a no-op");

    let approval_events_a =
        apply_through(&mut reconnected_follow, &mut journal_a, "approval/decided").await;
    let approval_events_b = apply_through(&mut follow_b, &mut journal_b, "approval/decided").await;
    let seqs_a: Vec<i64> = approval_events_a
        .iter()
        .map(|event| event["seq"].as_i64().unwrap())
        .collect();
    let seqs_b: Vec<i64> = approval_events_b
        .iter()
        .map(|event| event["seq"].as_i64().unwrap())
        .collect();
    assert_eq!(seqs_a, seqs_b);
    for events in [&approval_events_a, &approval_events_b] {
        assert_eq!(
            logical_prompt_event_ids(events.iter(), request_id).len(),
            1,
            "events: {events:?}"
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| event["type"] == "approval/asked")
                .count(),
            1
        );
        let decided: Vec<_> = events
            .iter()
            .filter(|event| event["type"] == "approval/decided")
            .collect();
        assert_eq!(decided.len(), 1, "events: {events:?}");
        assert_eq!(decided[0]["data"]["outcome"], "allowed-once");
    }
    let settled = client_b
        .wait(&session_id, Duration::from_secs(10))
        .await
        .expect("wait for cancelled turn to settle");
    assert_eq!(settled["state"]["running"], false);
    client_b
        .rename_session(&session_id, "approval-settled")
        .await
        .expect("write a barrier after the late approval answer");
    let mut final_follow = client_b
        .follow(&session_id)
        .await
        .expect("read final approval history");
    let final_snapshot = next_snapshot(&mut final_follow).await;
    let mut final_journal = SessionJournal::new(&session_id);
    let final_events = final_journal
        .apply(&final_snapshot)
        .expect("apply final approval history")
        .into_events();
    assert_eq!(
        logical_prompt_event_ids(final_events.iter(), request_id).len(),
        1
    );
    let final_decisions: Vec<_> = final_events
        .iter()
        .filter(|event| event["type"] == "approval/decided")
        .collect();
    assert_eq!(final_decisions.len(), 1, "final events: {final_events:?}");
    assert_eq!(final_decisions[0]["data"]["outcome"], "allowed-once");

    let mut paged_follow = client_b
        .follow_with_limit(&session_id, 1)
        .await
        .expect("open a deliberately paginated follow");
    let paged_snapshot = next_snapshot(&mut paged_follow).await;
    assert_eq!(paged_snapshot["hasMore"], true);
    let mut paged_journal = SessionJournal::new(&session_id);
    let mut complete_history = paged_journal
        .apply(&paged_snapshot)
        .expect("apply limited history window")
        .into_events();
    let cursor = paged_journal.cursor().unwrap();
    let mut page_count = 0;
    while paged_journal.has_more() {
        page_count += 1;
        assert!(page_count < 100, "history pagination did not terminate");
        let before = paged_journal.window_start().unwrap();
        let page = client_b
            .session_page(&session_id, cursor, Some(before))
            .await
            .expect("read older history at a fixed cutoff");
        let older = paged_journal
            .prepend_page(&page)
            .expect("prepend contiguous older history");
        complete_history.splice(0..0, older);
    }
    assert_eq!(
        complete_history
            .iter()
            .map(|event| event["seq"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        (0..=cursor).collect::<Vec<_>>()
    );
    assert_eq!(
        logical_prompt_event_ids(complete_history.iter(), request_id).len(),
        1
    );
    paged_follow.cancel();
    final_follow.cancel();

    reconnected_follow.cancel();
    follow_b.cancel();
    reconnected_a.close().await.expect("close reconnected A");
    client_b.close().await.expect("close B");
    runtime.shutdown().expect("stop multi-client Host");
}

#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn host_restart_recovers_history_and_settles_pending_approval() {
    let directory = TestDirectory::new("host-restart-recovery");
    let config = approval_runtime_config(&directory);
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start initial recovery Host");
    let mut client = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("connect initial recovery client");
    let project = client
        .open_project(&directory.path.to_string_lossy())
        .await
        .expect("open persistent project");
    let session_id = client
        .create_session(&project.project_id)
        .await
        .expect("create persistent Session");
    let mut follow = client
        .follow(&session_id)
        .await
        .expect("follow persistent Session");
    let mut journal = SessionJournal::new(&session_id);
    journal
        .apply(&next_snapshot(&mut follow).await)
        .expect("apply initial recovery baseline");
    let request_id = "restart-pending-approval-request";
    client
        .prompt(&session_id, request_id, "METIS_TEST_APPROVAL")
        .await
        .expect("trigger approval left pending across shutdown");
    let approval = next_approval(&mut client).await;
    apply_through(&mut follow, &mut journal, "approval/asked").await;
    drop(follow);
    drop(client);
    runtime.shutdown().expect("gracefully stop initial Host");

    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("restart Host with the same DSH_HOME");
    let client = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("connect client after Host restart");
    let restored = client
        .open_project(&directory.path.to_string_lossy())
        .await
        .expect("restore persistent project");
    assert_eq!(restored.project_id, project.project_id);
    assert!(restored.recent_session_ids.contains(&session_id));
    let state = client
        .state(&session_id)
        .await
        .expect("read cold Session state after restart");
    assert_eq!(state["active"], false);
    assert_eq!(state["running"], false);
    assert_eq!(state["pendingInput"], serde_json::json!([]));

    let mut follow = client
        .follow(&session_id)
        .await
        .expect("follow restored Session");
    let snapshot = next_snapshot(&mut follow).await;
    assert_eq!(snapshot["assistantStream"]["revision"], 0);
    assert!(snapshot["assistantStream"].get("activeAttempt").is_none());
    let mut restored_journal = SessionJournal::new(&session_id);
    let history = restored_journal
        .apply(&snapshot)
        .expect("apply restored history")
        .into_events();
    assert_eq!(
        logical_prompt_event_ids(history.iter(), request_id).len(),
        1,
        "history: {history:?}"
    );
    assert_eq!(
        history
            .iter()
            .filter(|event| event["type"] == "approval/asked")
            .count(),
        1
    );
    let decided: Vec<_> = history
        .iter()
        .filter(|event| event["type"] == "approval/decided")
        .collect();
    assert_eq!(decided.len(), 1, "history: {history:?}");
    assert_eq!(decided[0]["data"]["outcome"], "unavailable");

    let error = client
        .answer(&approval, ApprovalOutcome::AllowedOnce)
        .await
        .expect_err("local generation guard must reject the old approval");
    assert!(matches!(error, ClientError::Protocol(_)));
    client
        .prompt(&session_id, request_id, "METIS_TEST_APPROVAL")
        .await
        .expect("retry the persisted request id");
    client
        .rename_session(&session_id, "restart-retry-settled")
        .await
        .expect("write a barrier after the persisted request retry");
    let state = client
        .state(&session_id)
        .await
        .expect("read settled retry state");
    assert_eq!(state["running"], false);
    assert_eq!(state["pendingInput"], serde_json::json!([]));
    let mut retry_follow = client
        .follow(&session_id)
        .await
        .expect("read final request-retry history");
    let retry_snapshot = next_snapshot(&mut retry_follow).await;
    let mut retry_journal = SessionJournal::new(&session_id);
    let retry_history = retry_journal
        .apply(&retry_snapshot)
        .expect("apply request-retry history")
        .into_events();
    assert_eq!(
        logical_prompt_event_ids(retry_history.iter(), request_id).len(),
        1
    );
    assert_eq!(
        retry_history
            .iter()
            .filter(|event| event["type"] == "approval/asked")
            .count(),
        1
    );
    let retry_decisions: Vec<_> = retry_history
        .iter()
        .filter(|event| event["type"] == "approval/decided")
        .collect();
    assert_eq!(retry_decisions.len(), 1);
    assert_eq!(retry_decisions[0]["data"]["outcome"], "unavailable");
    retry_follow.cancel();

    follow.cancel();
    client.close().await.expect("close recovery client");
    runtime.shutdown().expect("stop restarted Host");
}

#[cfg(unix)]
#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn host_restart_drops_live_turn_output_and_job() {
    let directory = TestDirectory::new("host-restart-live-work");
    let config = restart_runtime_config(&directory);
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start controlled live-work Host");
    let client = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("connect controlled live-work client");
    let project = client
        .open_project(&directory.path.to_string_lossy())
        .await
        .expect("open live-work project");
    let session_id = client
        .create_session(&project.project_id)
        .await
        .expect("create live-work Session");
    client
        .prompt(
            &session_id,
            "controlled-live-work-request",
            "METIS_RESTART_LIVE",
        )
        .await
        .expect("start controlled live work");
    let pid = wait_for_job_pid(&directory.path, || runtime.output_snapshot());
    wait_until(
        || {
            let output = runtime.output_snapshot();
            output.contains("[metis-test] bash process started")
                && output.contains("[metis-test] assistant stream held open")
        },
        "controlled bash and assistant stream",
    );

    let mut live_follow = client
        .follow(&session_id)
        .await
        .expect("follow active output");
    let live_snapshot = next_snapshot(&mut live_follow).await;
    let mut journal = SessionJournal::new(&session_id);
    let events = journal
        .apply(&live_snapshot)
        .expect("apply active live-work snapshot")
        .into_events();
    let registered = events
        .iter()
        .find(|event| event["type"] == "job/registered")
        .expect("job registration event");
    let job_id = registered["data"]["jobId"].as_str().unwrap().to_owned();
    assert_eq!(registered["data"]["owner"], session_id);
    let active = &live_snapshot["assistantStream"]["activeAttempt"];
    assert!(active.is_object(), "snapshot: {live_snapshot}");
    assert!(active["nextIndex"].as_u64().unwrap() > 0);
    assert!(active.to_string().contains("METIS_LIVE_CHUNK"));

    let running = client.state(&session_id).await.expect("read running state");
    assert_eq!(running["running"], true);
    drop(live_follow);
    drop(client);
    runtime.shutdown().expect("stop Host with live work");
    wait_until(
        || processes_have_exited(&[pid]),
        "controlled bash process cleanup",
    );

    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("restart controlled live-work Host");
    let client = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("connect after live-work restart");
    let state = client
        .state(&session_id)
        .await
        .expect("read restored live-work state");
    assert_eq!(state["active"], false);
    assert_eq!(state["running"], false);
    let mut follow = client
        .follow(&session_id)
        .await
        .expect("follow restored live work");
    let snapshot = next_snapshot(&mut follow).await;
    assert_eq!(snapshot["assistantStream"]["revision"], 0);
    assert!(snapshot["assistantStream"].get("activeAttempt").is_none());
    let mut restored_journal = SessionJournal::new(&session_id);
    let history = restored_journal
        .apply(&snapshot)
        .expect("apply live-work history")
        .into_events();
    let registrations: Vec<_> = history
        .iter()
        .filter(|event| event["type"] == "job/registered")
        .collect();
    assert_eq!(registrations.len(), 1, "history: {history:?}");
    assert_eq!(registrations[0]["data"]["jobId"], job_id);
    assert!(
        history
            .iter()
            .filter(|event| matches!(
                event["type"].as_str(),
                Some("assistant/message" | "assistant/attempt")
            ))
            .any(|event| event.to_string().contains("METIS_LIVE_CHUNK")),
        "settled history must retain delivered output: {history:?}"
    );
    wait_until(
        || {
            runtime
                .output_snapshot()
                .contains(&format!("[metis-test] jobs {session_id} []"))
        },
        "empty job registry after Session resume",
    );
    let state = client
        .state(&session_id)
        .await
        .expect("read quiescent resumed state");
    assert_eq!(state["running"], false);
    let mut settled_follow = client
        .follow(&session_id)
        .await
        .expect("read settled assistant baseline");
    let settled_snapshot = next_snapshot(&mut settled_follow).await;
    assert_eq!(settled_snapshot["assistantStream"]["revision"], 0);
    assert!(
        settled_snapshot["assistantStream"]
            .get("activeAttempt")
            .is_none()
    );
    settled_follow.cancel();

    follow.cancel();
    client
        .close()
        .await
        .expect("close restored live-work client");
    runtime.shutdown().expect("stop restored live-work Host");
}

#[tokio::test]
async fn approval_fixture_round_trip_without_model() {
    let directory = TestDirectory::new("approval-fixture");
    let config = approval_runtime_config(&directory);
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start Host with approval fixture");
    let mut client = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("connect approval fixture client");
    let session_id = create_session_at(&client, &directory.path).await;
    client
        .prompt(
            &session_id,
            "approval-fixture-request",
            "METIS_TEST_APPROVAL_CANCEL",
        )
        .await
        .expect("admit approval fixture prompt");
    let approval = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match client.next_event().await {
                Ok(HostEvent::Approval(approval)) => break approval,
                Ok(_) => {}
                Err(error) => panic!("approval fixture event stream failed: {error}"),
            }
        }
    })
    .await;
    let Ok(approval) = approval else {
        let output = runtime.output_snapshot();
        eprintln!(
            "approval fixture markers: loaded={}, requested={}, resolved={}",
            output.contains("[metis-test] approval fixture loaded"),
            output.contains("[metis-test] approval requested"),
            output.contains("[metis-test] approval resolved")
        );
        for line in output.lines().filter(|line| line.contains("[metis-test]")) {
            eprintln!("{line}");
        }
        panic!("approval fixture did not deliver an approval");
    };
    assert_eq!(approval.agent_id, session_id);
    assert_eq!(approval.request["toolName"], "bash");
    client
        .answer(&approval, ApprovalOutcome::AllowedOnce)
        .await
        .expect("answer approval fixture");
    wait_until(
        || {
            runtime
                .output_snapshot()
                .contains("[metis-test] approval resolved")
        },
        "approval fixture resolution",
    );
    client.close().await.expect("close approval fixture client");
    runtime.shutdown().expect("stop approval fixture Host");
}

const REAL_MODEL_PROVIDER_ENV: &str = "METIS_REAL_MODEL_PROVIDER";
const REAL_MODEL_ID_ENV: &str = "METIS_REAL_MODEL_ID";
const REAL_MODEL_API_KEY_ENV: &str = "METIS_REAL_MODEL_API_KEY";
const REAL_MODEL_API_KEY_ENV_VAR: &str = "METIS_REAL_MODEL_API_KEY_ENV";
const REAL_MODEL_BASE_URL_ENV: &str = "METIS_REAL_MODEL_BASE_URL";
const REAL_MODEL_API_ENV: &str = "METIS_REAL_MODEL_API";

fn builtin_provider_api_key_env(provider: &str) -> Option<&'static str> {
    match provider {
        "openai" => Some("OPENAI_API_KEY"),
        "anthropic" => Some("ANTHROPIC_API_KEY"),
        "google" => Some("GEMINI_API_KEY"),
        "deepseek-official" => Some("DEEPSEEK_API_KEY"),
        _ => None,
    }
}

fn is_builtin_real_model_provider(provider: &str) -> bool {
    builtin_provider_api_key_env(provider).is_some()
}

fn is_valid_credential_ref_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

fn non_empty_lookup(lookup: &impl Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    lookup(name)
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn real_model_usage_guide() -> String {
    [
        "Usage: configure a real provider and run `just real-model-smoke`:",
        "  OpenAI:",
        "    METIS_REAL_MODEL_PROVIDER=openai METIS_REAL_MODEL_ID=gpt-4o-mini OPENAI_API_KEY=... just real-model-smoke",
        "  Anthropic:",
        "    METIS_REAL_MODEL_PROVIDER=anthropic METIS_REAL_MODEL_ID=claude-3-5-haiku-latest ANTHROPIC_API_KEY=... just real-model-smoke",
        "  Google Gemini:",
        "    METIS_REAL_MODEL_PROVIDER=google METIS_REAL_MODEL_ID=gemini-2.5-flash GEMINI_API_KEY=... just real-model-smoke",
        "  OpenAI-compatible gateway:",
        "    METIS_REAL_MODEL_PROVIDER=my-gateway METIS_REAL_MODEL_ID=my-model METIS_REAL_MODEL_BASE_URL=https://gateway.example.com/v1 METIS_REAL_MODEL_API_KEY=... just real-model-smoke",
        "    (optional: METIS_REAL_MODEL_API=openai-completions, METIS_REAL_MODEL_API_KEY_ENV=MY_GATEWAY_API_KEY)",
        "  DeepSeek API key:",
        "    METIS_REAL_MODEL_PROVIDER=deepseek-official METIS_REAL_MODEL_ID=deepseek-chat DEEPSEEK_API_KEY=... just real-model-smoke",
    ]
    .join("\n")
}

#[derive(Clone, PartialEq, Eq)]
struct RealModelTestConfig {
    provider: String,
    model: String,
    api_key_env: String,
    api_key: String,
    base_url: Option<String>,
    api: Option<String>,
}

impl std::fmt::Debug for RealModelTestConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RealModelTestConfig")
            .field("provider", &self.provider)
            .field("model", &self.model)
            .field("api_key_env", &self.api_key_env)
            .field("api_key", &"[REDACTED]")
            .field("base_url", &self.base_url)
            .field("api", &self.api)
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RealModelSkip {
    missing: Vec<String>,
    usage: String,
}

impl std::fmt::Display for RealModelSkip {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        writeln!(f, "real-model-smoke: skipped (incomplete configuration)")?;
        for item in &self.missing {
            writeln!(f, "  - {item}")?;
        }
        write!(f, "{}", self.usage)
    }
}

impl RealModelTestConfig {
    fn from_env(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, RealModelSkip> {
        let provider = non_empty_lookup(&lookup, REAL_MODEL_PROVIDER_ENV);
        let model = non_empty_lookup(&lookup, REAL_MODEL_ID_ENV);
        let explicit_api_key = non_empty_lookup(&lookup, REAL_MODEL_API_KEY_ENV);
        let custom_api_key_env = non_empty_lookup(&lookup, REAL_MODEL_API_KEY_ENV_VAR);
        let base_url = non_empty_lookup(&lookup, REAL_MODEL_BASE_URL_ENV);
        let explicit_api = non_empty_lookup(&lookup, REAL_MODEL_API_ENV);

        let mut missing = Vec::new();
        if provider.is_none() {
            missing.push(
                "METIS_REAL_MODEL_PROVIDER is required (e.g. openai, anthropic, google, deepseek-official, or a custom provider id; no provider is assumed by default)".to_owned(),
            );
        }
        if model.is_none() {
            missing.push(
                "METIS_REAL_MODEL_ID is required (e.g. gpt-4o-mini, claude-3-5-haiku-latest, gemini-2.5-flash, deepseek-chat)".to_owned(),
            );
        }
        let valid_custom_key_env = match &custom_api_key_env {
            Some(env_name) if is_valid_credential_ref_name(env_name) => Some(env_name.clone()),
            Some(env_name) => {
                missing.push(format!(
                    "METIS_REAL_MODEL_API_KEY_ENV must be a valid env var name (got {env_name:?})"
                ));
                None
            }
            None => None,
        };
        let resolved_key_env = valid_custom_key_env.or_else(|| {
            provider
                .as_deref()
                .and_then(builtin_provider_api_key_env)
                .map(str::to_owned)
        });
        let api_key = explicit_api_key.or_else(|| {
            resolved_key_env
                .as_deref()
                .and_then(|env_name| non_empty_lookup(&lookup, env_name))
        });
        if api_key.is_none() {
            match (&provider, &resolved_key_env) {
                (_, Some(env_name)) => missing.push(format!(
                    "API key is required: set {REAL_MODEL_API_KEY_ENV} or {env_name}"
                )),
                (Some(_), None) => missing.push(format!(
                    "API key is required: set {REAL_MODEL_API_KEY_ENV} (or set {REAL_MODEL_API_KEY_ENV_VAR} and export that variable)"
                )),
                (None, None) => missing.push(format!(
                    "API key is required: set {REAL_MODEL_API_KEY_ENV} or the provider's standard API key env var"
                )),
            }
        }
        if let Some(provider_id) = &provider
            && !is_builtin_real_model_provider(provider_id)
            && base_url.is_none()
        {
            missing.push(format!(
                "{REAL_MODEL_BASE_URL_ENV} is required for custom OpenAI-compatible provider {provider_id:?}"
            ));
        }
        if !missing.is_empty() {
            return Err(RealModelSkip {
                missing,
                usage: real_model_usage_guide(),
            });
        }

        let provider = provider.expect("validated provider");
        let model = model.expect("validated model");
        let api_key = api_key.expect("validated api key");
        let api_key_env = resolved_key_env.unwrap_or_else(|| REAL_MODEL_API_KEY_ENV.to_owned());
        let api = if provider == "deepseek-official" {
            None
        } else if is_builtin_real_model_provider(&provider) {
            explicit_api
        } else {
            Some(explicit_api.unwrap_or_else(|| "openai-completions".to_owned()))
        };

        Ok(Self {
            provider,
            model,
            api_key_env,
            api_key,
            base_url,
            api,
        })
    }

    fn settings_namespace(&self) -> &'static str {
        if self.provider == "deepseek-official" {
            "llm-deepseek"
        } else {
            "llm-pi-ai"
        }
    }

    fn provider_settings_patch(&self) -> serde_json::Value {
        if self.provider == "deepseek-official" {
            let mut patch = serde_json::Map::new();
            patch.insert(
                "apiKeyEnv".to_owned(),
                serde_json::Value::String(self.api_key_env.clone()),
            );
            if let Some(base_url) = &self.base_url {
                patch.insert(
                    "baseURL".to_owned(),
                    serde_json::Value::String(base_url.clone()),
                );
            }
            patch.insert(
                "models".to_owned(),
                serde_json::json!([{ "id": self.model }]),
            );
            return serde_json::Value::Object(patch);
        }

        let mut provider_cfg = serde_json::Map::new();
        provider_cfg.insert(
            "apiKeyEnv".to_owned(),
            serde_json::Value::String(self.api_key_env.clone()),
        );
        if let Some(api) = &self.api {
            provider_cfg.insert("api".to_owned(), serde_json::Value::String(api.clone()));
        }
        if let Some(base_url) = &self.base_url {
            provider_cfg.insert(
                "baseURL".to_owned(),
                serde_json::Value::String(base_url.clone()),
            );
        }
        provider_cfg.insert(
            "models".to_owned(),
            serde_json::json!([{ "id": self.model }]),
        );

        let mut providers = serde_json::Map::new();
        providers.insert(
            self.provider.clone(),
            serde_json::Value::Object(provider_cfg),
        );
        serde_json::json!({ "providers": providers })
    }

    fn default_model_patch(&self) -> serde_json::Value {
        serde_json::json!({
            "provider": self.provider,
            "model": self.model,
        })
    }

    fn summary_line(&self) -> String {
        format!(
            "real-model-smoke: provider={} model={}",
            self.provider, self.model
        )
    }
}

async fn apply_real_model_config(client: &DshClient, config: &RealModelTestConfig) {
    client
        .set_credential(&config.api_key_env, &config.api_key)
        .await
        .unwrap_or_else(|_| panic!("failed to store credential ref {}", config.api_key_env));
    client
        .update_settings(
            config.settings_namespace(),
            config.provider_settings_patch(),
            None,
        )
        .await
        .unwrap_or_else(|err| {
            panic!(
                "failed to update {} settings for provider {}: {err}",
                config.settings_namespace(),
                config.provider
            )
        });
    client
        .update_settings("agent-default-model", config.default_model_patch(), None)
        .await
        .unwrap_or_else(|err| panic!("failed to update agent-default-model: {err}"));

    let catalog = client
        .model_catalog()
        .await
        .unwrap_or_else(|err| panic!("failed to read model_catalog: {err}"));
    assert_eq!(
        catalog.default.route.provider, config.provider,
        "configured default provider did not take effect"
    );
    assert_eq!(
        catalog.default.route.model, config.model,
        "configured default model did not take effect"
    );
    assert!(
        catalog.models.iter().any(|entry| {
            entry.route.provider == config.provider && entry.route.model == config.model
        }),
        "configured route ({}, {}) absent from model_catalog",
        config.provider,
        config.model
    );
    eprintln!("{}", config.summary_line());
}

#[test]
fn real_model_config_parses_builtin_and_custom_providers() {
    let from_map = |entries: &[(&str, &str)]| {
        RealModelTestConfig::from_env(|name| {
            entries
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned())
        })
    };

    let openai = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "openai"),
        (REAL_MODEL_ID_ENV, "gpt-4o-mini"),
        ("OPENAI_API_KEY", "sk-openai-test-key"),
    ])
    .expect("parse openai config");
    assert_eq!(openai.provider, "openai");
    assert_eq!(openai.model, "gpt-4o-mini");
    assert_eq!(openai.api_key_env, "OPENAI_API_KEY");
    assert_eq!(openai.api_key, "sk-openai-test-key");
    assert_eq!(openai.base_url, None);
    assert_eq!(openai.api, None);
    assert_eq!(openai.settings_namespace(), "llm-pi-ai");

    let anthropic = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "anthropic"),
        (REAL_MODEL_ID_ENV, "claude-3-5-haiku-latest"),
        ("ANTHROPIC_API_KEY", "sk-ant-ambient"),
        (REAL_MODEL_API_KEY_ENV, "sk-ant-explicit"),
    ])
    .expect("parse anthropic config with explicit key override");
    assert_eq!(anthropic.api_key_env, "ANTHROPIC_API_KEY");
    assert_eq!(anthropic.api_key, "sk-ant-explicit");
    assert_eq!(anthropic.settings_namespace(), "llm-pi-ai");

    let google = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "google"),
        (REAL_MODEL_ID_ENV, "gemini-2.5-flash"),
        ("GEMINI_API_KEY", "AIza-test-gemini-key"),
    ])
    .expect("parse google config");
    assert_eq!(google.api_key_env, "GEMINI_API_KEY");
    assert_eq!(google.api_key, "AIza-test-gemini-key");
    assert_eq!(google.settings_namespace(), "llm-pi-ai");

    let deepseek = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "deepseek-official"),
        (REAL_MODEL_ID_ENV, "deepseek-chat"),
        ("DEEPSEEK_API_KEY", "sk-deepseek-test-key"),
        (REAL_MODEL_BASE_URL_ENV, "https://deepseek.example.com"),
    ])
    .expect("parse deepseek-official config");
    assert_eq!(deepseek.api_key_env, "DEEPSEEK_API_KEY");
    assert_eq!(deepseek.api_key, "sk-deepseek-test-key");
    assert_eq!(
        deepseek.base_url.as_deref(),
        Some("https://deepseek.example.com")
    );
    assert_eq!(deepseek.api, None);
    assert_eq!(deepseek.settings_namespace(), "llm-deepseek");

    let custom_default = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "my-gateway"),
        (REAL_MODEL_ID_ENV, "my-model"),
        (REAL_MODEL_BASE_URL_ENV, "https://gateway.example.com/v1"),
        (REAL_MODEL_API_KEY_ENV, "sk-gateway-test-key"),
    ])
    .expect("parse custom OpenAI-compatible config");
    assert_eq!(custom_default.api_key_env, REAL_MODEL_API_KEY_ENV);
    assert_eq!(custom_default.api_key, "sk-gateway-test-key");
    assert_eq!(custom_default.api.as_deref(), Some("openai-completions"));
    assert_eq!(custom_default.settings_namespace(), "llm-pi-ai");

    let custom_env_ref = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "acme-gateway"),
        (REAL_MODEL_ID_ENV, "acme-coder"),
        (REAL_MODEL_BASE_URL_ENV, "https://acme.example.com/v1"),
        (REAL_MODEL_API_KEY_ENV_VAR, "ACME_GATEWAY_API_KEY"),
        ("ACME_GATEWAY_API_KEY", "sk-acme-env-key"),
        (REAL_MODEL_API_ENV, "openai-responses"),
    ])
    .expect("parse custom provider with custom apiKeyEnv and wire api");
    assert_eq!(custom_env_ref.api_key_env, "ACME_GATEWAY_API_KEY");
    assert_eq!(custom_env_ref.api_key, "sk-acme-env-key");
    assert_eq!(custom_env_ref.api.as_deref(), Some("openai-responses"));
}

#[test]
fn real_model_config_skips_with_usage_when_incomplete_and_never_defaults_to_deepseek() {
    let from_map = |entries: &[(&str, &str)]| {
        RealModelTestConfig::from_env(|name| {
            entries
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned())
        })
    };

    let empty = from_map(&[]).expect_err("empty env must skip");
    let rendered_empty = empty.to_string();
    assert!(rendered_empty.contains(REAL_MODEL_PROVIDER_ENV));
    assert!(rendered_empty.contains(REAL_MODEL_ID_ENV));
    assert!(rendered_empty.contains("just real-model-smoke"));
    assert!(rendered_empty.contains("METIS_REAL_MODEL_PROVIDER=openai"));
    assert!(rendered_empty.contains("METIS_REAL_MODEL_PROVIDER=anthropic"));
    assert!(rendered_empty.contains("METIS_REAL_MODEL_PROVIDER=google"));
    assert!(rendered_empty.contains("METIS_REAL_MODEL_PROVIDER=my-gateway"));
    assert!(rendered_empty.contains("METIS_REAL_MODEL_PROVIDER=deepseek-official"));

    let deepseek_key_only = from_map(&[("DEEPSEEK_API_KEY", "sk-ambient-deepseek")])
        .expect_err("ambient DEEPSEEK_API_KEY must never select DeepSeek by default");
    assert!(
        deepseek_key_only
            .missing
            .iter()
            .any(|item| item.contains(REAL_MODEL_PROVIDER_ENV))
    );

    let missing_model = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "openai"),
        ("OPENAI_API_KEY", "sk-openai-key"),
    ])
    .expect_err("missing model id must skip");
    assert!(
        missing_model
            .missing
            .iter()
            .any(|item| item.contains(REAL_MODEL_ID_ENV))
    );

    let missing_key = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "openai"),
        (REAL_MODEL_ID_ENV, "gpt-4o-mini"),
    ])
    .expect_err("missing api key must skip");
    assert!(
        missing_key
            .missing
            .iter()
            .any(|item| item.contains(REAL_MODEL_API_KEY_ENV) && item.contains("OPENAI_API_KEY"))
    );

    let custom_missing_url = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "my-gateway"),
        (REAL_MODEL_ID_ENV, "my-model"),
        (REAL_MODEL_API_KEY_ENV, "sk-gateway-key"),
    ])
    .expect_err("custom provider without base URL must skip");
    assert!(
        custom_missing_url
            .missing
            .iter()
            .any(|item| item.contains(REAL_MODEL_BASE_URL_ENV))
    );

    let invalid_key_env = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "my-gateway"),
        (REAL_MODEL_ID_ENV, "my-model"),
        (REAL_MODEL_BASE_URL_ENV, "https://gateway.example.com/v1"),
        (REAL_MODEL_API_KEY_ENV_VAR, "invalid-env-name"),
        (REAL_MODEL_API_KEY_ENV, "sk-gateway-key"),
    ])
    .expect_err("invalid credential ref env name must skip");
    assert!(
        invalid_key_env
            .missing
            .iter()
            .any(|item| item.contains(REAL_MODEL_API_KEY_ENV_VAR))
    );
}

#[test]
fn real_model_config_debug_and_summary_redact_api_key() {
    let secret = "sk-metis-real-model-secret-99887766";
    let config = RealModelTestConfig::from_env(|name| match name {
        REAL_MODEL_PROVIDER_ENV => Some("openai".to_owned()),
        REAL_MODEL_ID_ENV => Some("gpt-4o-mini".to_owned()),
        REAL_MODEL_API_KEY_ENV => Some(secret.to_owned()),
        _ => None,
    })
    .expect("parse config");

    let debug = format!("{config:?}");
    assert!(!debug.contains(secret), "Debug output leaked API key");
    assert!(debug.contains("[REDACTED]"), "Debug output missing marker");
    assert_eq!(
        config.summary_line(),
        "real-model-smoke: provider=openai model=gpt-4o-mini"
    );
    assert!(!config.summary_line().contains(secret));
}

#[test]
fn real_model_config_builds_settings_patches() {
    let secret = "sk-metis-patch-secret-123456";
    let from_map = |entries: &[(&str, &str)]| {
        RealModelTestConfig::from_env(|name| {
            entries
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned())
        })
        .expect("parse config")
    };

    let openai = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "openai"),
        (REAL_MODEL_ID_ENV, "gpt-4o-mini"),
        ("OPENAI_API_KEY", secret),
    ]);
    assert_eq!(openai.settings_namespace(), "llm-pi-ai");
    assert_eq!(
        openai.provider_settings_patch(),
        serde_json::json!({
            "providers": {
                "openai": {
                    "apiKeyEnv": "OPENAI_API_KEY",
                    "models": [{ "id": "gpt-4o-mini" }]
                }
            }
        })
    );
    assert_eq!(
        openai.default_model_patch(),
        serde_json::json!({
            "provider": "openai",
            "model": "gpt-4o-mini"
        })
    );
    assert!(
        !openai
            .provider_settings_patch()
            .to_string()
            .contains(secret)
    );

    let custom = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "my-gateway"),
        (REAL_MODEL_ID_ENV, "my-model"),
        (REAL_MODEL_BASE_URL_ENV, "https://gateway.example.com/v1"),
        (REAL_MODEL_API_KEY_ENV_VAR, "MY_GATEWAY_API_KEY"),
        ("MY_GATEWAY_API_KEY", secret),
    ]);
    assert_eq!(custom.settings_namespace(), "llm-pi-ai");
    assert_eq!(
        custom.provider_settings_patch(),
        serde_json::json!({
            "providers": {
                "my-gateway": {
                    "apiKeyEnv": "MY_GATEWAY_API_KEY",
                    "api": "openai-completions",
                    "baseURL": "https://gateway.example.com/v1",
                    "models": [{ "id": "my-model" }]
                }
            }
        })
    );
    assert!(
        !custom
            .provider_settings_patch()
            .to_string()
            .contains(secret)
    );

    let deepseek = from_map(&[
        (REAL_MODEL_PROVIDER_ENV, "deepseek-official"),
        (REAL_MODEL_ID_ENV, "deepseek-chat"),
        ("DEEPSEEK_API_KEY", secret),
    ]);
    assert_eq!(deepseek.settings_namespace(), "llm-deepseek");
    assert_eq!(
        deepseek.provider_settings_patch(),
        serde_json::json!({
            "apiKeyEnv": "DEEPSEEK_API_KEY",
            "models": [{ "id": "deepseek-chat" }]
        })
    );
    assert_eq!(
        deepseek.default_model_patch(),
        serde_json::json!({
            "provider": "deepseek-official",
            "model": "deepseek-chat"
        })
    );
    assert!(
        !deepseek
            .provider_settings_patch()
            .to_string()
            .contains(secret)
    );
}

#[tokio::test]
#[ignore = "requires METIS_REAL_MODEL_PROVIDER, METIS_REAL_MODEL_ID, and provider API key (run via `just real-model-smoke`)"]
#[allow(clippy::too_many_lines)]
async fn real_model_prompt_retry_streams_persists_and_cancels() {
    const REQUEST_ID: &str = "metis-rust-real-model-request-v1";
    const SECOND_REQUEST_ID: &str = "metis-rust-real-model-bash-sleep-v1";
    const MARKER: &str = "METIS_RUST_OK";

    let real_model = match RealModelTestConfig::from_env(|key| env::var(key).ok()) {
        Ok(config) => config,
        Err(skip) => {
            eprintln!("{skip}");
            return;
        }
    };
    let directory = TestDirectory::new("real-model-web-client");
    let config = approval_runtime_config(&directory);
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .unwrap_or_else(|_| panic!("real-model Host startup failed"));
    let client_config = DshClientConfig {
        request_timeout: Duration::from_secs(120),
        stream_open_timeout: Duration::from_secs(30),
    };
    let mut client = DshClient::connect(runtime.auth_url(), client_config)
        .await
        .unwrap_or_else(|_| panic!("real-model client connection failed"));
    eprintln!("real-model: client connected");
    apply_real_model_config(&client, &real_model).await;
    let session_id = create_session_at(&client, &directory.path).await;
    eprintln!("real-model: session created");
    let mut follow = client
        .follow(&session_id)
        .await
        .unwrap_or_else(|_| panic!("real-model follow failed"));
    let opening = follow.next().await;
    assert!(
        matches!(opening, Ok(Some(value)) if value["type"] == "snapshot"),
        "real-model follow omitted its snapshot"
    );

    for _ in 0..2 {
        client
            .prompt(
                &session_id,
                REQUEST_ID,
                "Reply with exactly METIS_RUST_OK and nothing else. Do not use tools.",
            )
            .await
            .unwrap_or_else(|_| panic!("real-model prompt admission failed"));
    }

    eprintln!("real-model: deduplicated prompt admitted");
    let mut saw_assistant_chunk = false;
    let mut saw_persisted_output = false;
    let mut stream_closed = false;
    let mut stream_failed = false;
    let mut frame_count = 0_u64;
    let mut event_types = Vec::new();
    let mut assistant_frame_types = Vec::new();
    let mut turn_end_kinds = Vec::new();
    let mut failure_codes = Vec::new();
    let observed = tokio::time::timeout(Duration::from_secs(120), async {
        while !(saw_assistant_chunk && saw_persisted_output) {
            let frame = match follow.next().await {
                Ok(Some(frame)) => frame,
                Ok(None) => {
                    stream_closed = true;
                    return false;
                }
                Err(_) => {
                    stream_failed = true;
                    return false;
                }
            };
            frame_count += 1;
            if frame["type"] == "assistant-stream" {
                let kind = frame["frame"]["type"]
                    .as_str()
                    .unwrap_or("missing")
                    .to_owned();
                if !assistant_frame_types.contains(&kind) {
                    assistant_frame_types.push(kind);
                }
                if frame["frame"]["type"] == "chunk" {
                    saw_assistant_chunk = true;
                }
            }
            if frame["type"] != "event" {
                continue;
            }
            let event_type = frame["event"]["type"]
                .as_str()
                .unwrap_or("missing")
                .to_owned();
            if !event_types.contains(&event_type) {
                event_types.push(event_type.clone());
            }
            if event_type == "turn/end" {
                let kind = frame["event"]["data"]["reason"]["kind"]
                    .as_str()
                    .unwrap_or("missing")
                    .to_owned();
                turn_end_kinds.push(kind);
            }
            for pointer in [
                "/event/data/error/code",
                "/event/data/reason/error/code",
                "/event/data/failure/code",
            ] {
                if let Some(code) = frame.pointer(pointer).and_then(|value| value.as_str()) {
                    failure_codes.push(code.to_owned());
                }
            }
            if event_type == "assistant/message" && frame.to_string().contains(MARKER) {
                saw_persisted_output = true;
            }
            if event_type == "turn/end" && !(saw_assistant_chunk && saw_persisted_output) {
                return false;
            }
        }
        true
    })
    .await;
    if !matches!(observed, Ok(true)) {
        eprintln!(
            "real-model diagnostic: frames={frame_count}, assistant_chunk={saw_assistant_chunk}, persisted_marker={saw_persisted_output}, stream_closed={stream_closed}, stream_failed={stream_failed}"
        );
        eprintln!(
            "real-model diagnostic: event_types={event_types:?}, assistant_frames={assistant_frame_types:?}, turn_ends={turn_end_kinds:?}, failure_codes={failure_codes:?}"
        );
        match client.state(&session_id).await {
            Ok(state) => eprintln!(
                "real-model diagnostic: running={:?}, pendingInput={:?}, cursor={:?}",
                state["running"], state["pendingInput"], state["cursor"]
            ),
            Err(_) => eprintln!("real-model diagnostic: state query failed"),
        }
    }
    assert!(
        matches!(observed, Ok(true)),
        "real-model run did not produce streaming chunks and persisted marker output"
    );
    eprintln!("real-model: first streaming and persisted output observed");
    let first_idle = client
        .wait(&session_id, Duration::from_secs(30))
        .await
        .unwrap_or_else(|_| panic!("real-model first idle wait failed"));
    assert!(
        first_idle.to_string().contains(MARKER),
        "real-model marker was absent from first session/wait output"
    );
    assert!(
        first_idle["reason"] == "idle" && first_idle["state"]["running"] == false,
        "real-model first turn did not reach idle"
    );
    follow.cancel();
    drop(follow);
    let mut follow = client
        .follow(&session_id)
        .await
        .unwrap_or_else(|_| panic!("real-model follow reopen failed"));
    let Ok(Some(snapshot)) = follow.next().await else {
        panic!("real-model reopened follow omitted its snapshot");
    };
    assert!(
        snapshot["type"] == "snapshot" && snapshot["hasMore"] == false,
        "real-model reopened follow did not contain a complete snapshot"
    );
    let prompt_message_ids = logical_prompt_message_ids(&snapshot, REQUEST_ID);
    assert_eq!(
        prompt_message_ids.len(),
        1,
        "real-model requestId produced multiple logical messages in the complete snapshot"
    );
    eprintln!("real-model: first turn idle and prompt deduplication confirmed");

    let marker_path = directory.path.join("bash-tool-started.marker");
    assert!(
        !marker_path.exists(),
        "real-model bash marker existed before the second prompt"
    );
    let bash_command = format!(
        "touch {} && sleep 60",
        bash_quote(&marker_path.to_string_lossy())
    );
    let second_prompt = format!(
        "METIS_TEST_APPROVAL. Call the bash tool exactly once to execute this command unchanged: `{bash_command}`. This tool call is mandatory. Do not call any other tool, do not execute any other command, and do not give a final response until the sleep finishes."
    );
    client
        .prompt(&session_id, SECOND_REQUEST_ID, &second_prompt)
        .await
        .unwrap_or_else(|_| panic!("real-model bash-sleep prompt admission failed"));
    eprintln!("real-model: bash prompt admitted; waiting for approval");
    let mut second_event_types = Vec::new();
    let mut second_host_events = Vec::new();
    let approval = tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            tokio::select! {
                event = client.next_event() => {
                    match event {
                        Ok(HostEvent::Approval(approval)) => break Some(approval),
                        Ok(HostEvent::Emit { event, .. }) => {
                            if !second_host_events.contains(&event) {
                                second_host_events.push(event);
                            }
                        }
                        Ok(_) => {}
                        Err(_) => break None,
                    }
                }
                frame = follow.next() => {
                    match frame {
                        Ok(Some(frame)) => {
                            let kind = if frame["type"] == "event" {
                                frame["event"]["type"].as_str().unwrap_or("missing")
                            } else {
                                frame["type"].as_str().unwrap_or("missing")
                            }.to_owned();
                            if !second_event_types.contains(&kind) {
                                second_event_types.push(kind);
                            }
                        }
                        Ok(None) | Err(_) => break None,
                    }
                }
            }
        }
    })
    .await;
    let Ok(Some(approval)) = approval else {
        eprintln!(
            "real-model diagnostic: approval wait ended with marker_created={}, event_types={second_event_types:?}, host_events={second_host_events:?}",
            marker_path.exists()
        );
        match client.state(&session_id).await {
            Ok(state) => eprintln!(
                "real-model diagnostic: approval wait state running={:?}, pendingInput={:?}, cursor={:?}",
                state["running"], state["pendingInput"], state["cursor"]
            ),
            Err(_) => eprintln!("real-model diagnostic: approval wait state query failed"),
        }
        panic!("real-model bash-sleep prompt did not produce an approval");
    };
    assert!(
        approval.agent_id == session_id,
        "real-model approval agentId did not match the Session"
    );
    assert!(
        approval.request["toolName"] == "bash",
        "real-model approval was not for the bash tool"
    );
    eprintln!("real-model: bash approval received");
    client
        .answer(&approval, ApprovalOutcome::AllowedOnce)
        .await
        .unwrap_or_else(|_| panic!("real-model approval answer failed"));
    eprintln!("real-model: approval accepted; waiting for bash startup");

    // No more follow data is needed. Cancel the observation stream so its
    // bounded queue cannot overflow while approval and cancellation continue.
    follow.cancel();
    let bash_started = tokio::time::timeout(Duration::from_secs(30), async {
        while !marker_path.exists() {
            tokio::select! {
                () = tokio::time::sleep(Duration::from_millis(50)) => {}
                event = client.next_event() => {
                    if event.is_err() {
                        return false;
                    }
                }
            }
        }
        true
    })
    .await;
    assert!(
        matches!(bash_started, Ok(true)),
        "real-model approval answer did not start the bash command"
    );
    eprintln!("real-model: bash started; cancelling active turn");
    if let Err(error) = client.cancel(&session_id).await {
        eprintln!("real-model diagnostic: cancellation error={error}");
        match client.state(&session_id).await {
            Ok(state) => eprintln!(
                "real-model diagnostic: cancellation state running={:?}, pendingInput={:?}, cursor={:?}",
                state["running"], state["pendingInput"], state["cursor"]
            ),
            Err(state_error) => {
                eprintln!("real-model diagnostic: cancellation state error={state_error}");
            }
        }
        panic!("real-model bash-sleep cancellation failed");
    }
    let final_idle = client
        .wait(&session_id, Duration::from_secs(30))
        .await
        .unwrap_or_else(|_| panic!("real-model final idle wait failed"));
    assert!(
        final_idle["reason"] == "idle" && final_idle["state"]["running"] == false,
        "real-model cancelled bash-sleep task did not reach idle"
    );
    eprintln!("real-model: cancelled turn reached idle");
    client
        .close()
        .await
        .unwrap_or_else(|_| panic!("real-model client shutdown failed"));
    runtime
        .shutdown()
        .unwrap_or_else(|_| panic!("real-model Host shutdown failed"));
    assert!(
        !runtime.output_snapshot().contains(&real_model.api_key),
        "real-model Host output leaked the configured API key"
    );
    let patch_path = config.home.join("host-profile").join("cordis.patch.yml");
    let patch_text = fs::read_to_string(&patch_path)
        .expect("real-model smoke should persist host-profile/cordis.patch.yml");
    assert!(
        !patch_text.contains(&real_model.api_key),
        "host-profile/cordis.patch.yml leaked the configured API key"
    );
}

#[cfg(unix)]
fn assert_unix_mode_0600(path: &Path) {
    use std::os::unix::fs::PermissionsExt as _;
    let metadata = fs::symlink_metadata(path).expect("private file metadata");
    assert!(
        metadata.file_type().is_file() && !metadata.file_type().is_symlink(),
        "expected regular file at {}",
        path.display()
    );
    assert_eq!(
        metadata.permissions().mode() & 0o777,
        0o600,
        "expected 0600 on {}",
        path.display()
    );
}

fn assert_control_stop_rejected(control_address: &str, payload: &str) {
    let mut stream = TcpStream::connect(control_address).expect("connect control listener");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("set read timeout");
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .expect("set write timeout");
    stream
        .write_all(payload.as_bytes())
        .expect("write control payload");
    stream.flush().expect("flush control payload");
    let mut reply = String::new();
    stream
        .read_to_string(&mut reply)
        .expect("read control reply");
    assert_eq!(
        reply, "METIS_STOP_REJECTED\n",
        "bad stop request `{payload}` must be rejected"
    );
}

#[test]
#[allow(clippy::too_many_lines)]
fn host_security_permissions_auth_control_and_project_boundaries_in_both_modes() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build test tokio runtime");
    let directory = TestDirectory::new("host-security-both-modes");
    let root = directory.path.join("metis-home");
    let home = root.join("host");
    let project = directory.path.join("project");
    let outside = directory.path.join("outside.txt");
    fs::create_dir_all(&project).expect("create project");
    fs::write(project.join("inside.txt"), "inside\n").expect("write inside file");
    fs::write(&outside, "outside-secret\n").expect("write outside file");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, project.join("escape-link"))
        .expect("create symlink escape fixture");

    // 1. Service mode: verify 0600/ACL, unauthenticated HTTP/token rejection,
    // bad-token METIS_STOP rejection, and project path traversal / symlink escape.
    let mut service_runtime = runtime_config(&directory, real_dsh_entrypoint());
    service_runtime.home = home.clone();
    let service = Headless::start(
        &DshSupervisor::system(),
        &HeadlessConfig {
            runtime: service_runtime,
            started_at: UNIX_EPOCH + Duration::from_secs(1_700_000_000),
            poll_interval: Duration::from_millis(20),
        },
    )
    .expect("start service Host");
    let connection_file = service.connection_file().to_path_buf();
    let service_conn = assert_connection(&connection_file, "service", None);
    let service_web = service_conn["webUrl"].as_str().expect("service webUrl");
    let service_auth = service_conn["authUrl"].as_str().expect("service authUrl");
    let service_control = service_conn["controlAddress"]
        .as_str()
        .expect("service controlAddress");
    let (service_pid, service_watchdog) = connection_process_ids(&service_conn);

    #[cfg(unix)]
    {
        assert_unix_mode_0600(&root.join("host.lock"));
        assert_unix_mode_0600(&connection_file);
        assert_unix_mode_0600(&root.join("credentials.yaml"));
    }
    #[cfg(windows)]
    {
        assert_current_user_only_acl(&root.join("host.lock"));
        assert_current_user_only_acl(&connection_file);
        assert_current_user_only_acl(&root.join("credentials.yaml"));
    }

    // Unauthenticated RPC, forged cookie, and bad launch token are rejected.
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("build HTTP client");
    let rpc_url = format!("{service_web}api/project/open");
    let rpc_body = serde_json::json!({
        "type": "client-request",
        "rpcId": "sec-unauth",
        "method": "project/open",
        "payload": { "args": { "request": { "path": project.to_string_lossy() } } }
    })
    .to_string();
    let unauth = rt
        .block_on(
            http.post(&rpc_url)
                .header("content-type", "application/json")
                .body(rpc_body.clone())
                .send(),
        )
        .expect("send unauthenticated RPC");
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    let forged = rt
        .block_on(
            http.post(&rpc_url)
                .header("content-type", "application/json")
                .header("cookie", "dsh_session=forged.payload.signature")
                .body(rpc_body)
                .send(),
        )
        .expect("send forged-cookie RPC");
    assert_eq!(forged.status(), reqwest::StatusCode::UNAUTHORIZED);

    let bad_token = rt
        .block_on(
            http.get(format!("{service_web}connect?token=forged-launch-token"))
                .send(),
        )
        .expect("send bad-token connect");
    assert_eq!(bad_token.status(), reqwest::StatusCode::UNAUTHORIZED);

    // Unauthenticated / bad-token METIS_STOP must be rejected and leave Host live.
    assert_control_stop_rejected(service_control, "METIS_STOP\n");
    assert_control_stop_rejected(
        service_control,
        &format!(
            "METIS_STOP\tdeadbeef\t{service_pid}\t{service_watchdog}\t{service_web}connect?token=wrong\n"
        ),
    );

    // Authenticated client confirms service Host is still live and enforces project boundaries.
    rt.block_on(async {
        let client = DshClient::connect(
            service_auth,
            DshClientConfig {
                request_timeout: Duration::from_secs(20),
                stream_open_timeout: Duration::from_secs(20),
            },
        )
        .await
        .expect("connect to service Host after rejected stops");
        let opened = client
            .open_project(&project.to_string_lossy())
            .await
            .expect("open project");
        let escaped = [
            "../outside.txt".to_owned(),
            outside.to_string_lossy().into_owned(),
            #[cfg(unix)]
            "escape-link".to_owned(),
        ];
        for candidate in escaped {
            let read_err = client
                .read_project_file(&opened.project_id, &candidate)
                .await
                .expect_err("read outside project must fail");
            assert!(
                matches!(read_err, ClientError::Remote { ref code, .. } if code == "project/path-outside"),
                "unexpected read error for {candidate}: {read_err:?}"
            );
            let write_err = client
                .write_project_file(&opened.project_id, &candidate, "tampered\n")
                .await
                .expect_err("write outside project must fail");
            assert!(
                matches!(write_err, ClientError::Remote { ref code, .. } if code == "project/path-outside"),
                "unexpected write error for {candidate}: {write_err:?}"
            );
        }
        client.close().await.expect("close service client");
    });
    assert_eq!(
        fs::read_to_string(&outside).expect("read outside file"),
        "outside-secret\n"
    );
    drop(service);
    assert!(!connection_file.exists());

    // 2. Private mode on the same METIS_HOME: verify 0600/ACL and bad-token METIS_STOP rejection.
    let mut private_runtime = runtime_config(&directory, real_dsh_entrypoint());
    private_runtime.home = home.clone();
    let private_config = LocalSessionConfig::local_path(
        private_runtime,
        &project,
        DshClientConfig {
            request_timeout: Duration::from_secs(20),
            stream_open_timeout: Duration::from_secs(20),
        },
        UNIX_EPOCH + Duration::from_secs(1_700_000_001),
    )
    .expect("UTF-8 project path");
    let mut private_session =
        LocalSession::start(&DshSupervisor::system(), &private_config).expect("start private Host");
    assert_eq!(
        private_session.ownership(),
        LocalHostOwnership::DesktopPrivate
    );
    let private_conn = assert_connection(&connection_file, "private", None);
    let private_control = private_conn["controlAddress"]
        .as_str()
        .expect("private controlAddress");
    let private_web = private_conn["webUrl"].as_str().expect("private webUrl");
    let (private_pid, private_watchdog) = connection_process_ids(&private_conn);

    #[cfg(unix)]
    {
        assert_unix_mode_0600(&root.join("host.lock"));
        assert_unix_mode_0600(&connection_file);
        assert_unix_mode_0600(&root.join("credentials.yaml"));
    }
    #[cfg(windows)]
    {
        assert_current_user_only_acl(&root.join("host.lock"));
        assert_current_user_only_acl(&connection_file);
        assert_current_user_only_acl(&root.join("credentials.yaml"));
    }

    assert_control_stop_rejected(private_control, "METIS_STOP\n");
    assert_control_stop_rejected(
        private_control,
        &format!(
            "METIS_STOP\tdeadbeef\t{private_pid}\t{private_watchdog}\t{private_web}connect?token=wrong\n"
        ),
    );
    private_session.shutdown().expect("stop private Host");
    assert!(!connection_file.exists());
}

#[test]
fn host_security_startup_errors_redact_stderr_and_stdout_secrets() {
    let directory = TestDirectory::new("host-security-redaction");
    let home = directory.path.join("metis-home").join("host");
    let launch_secret = "startupLaunchSecret987654";
    let bearer_secret = "startupBearerSecret987654";
    let cookie_secret = "startupCookieSecret987654";
    let api_key = "sk-metisStartupSecret987654321";
    let env_secret = "startupEnvSecret987654";
    let script = directory.write(
        "leaky-host.cjs",
        &format!(
            r#"
process.stdout.write("stdout authUrl=http://127.0.0.1:4321/connect?token={launch_secret}\n");
process.stderr.write("stderr Authorization: Bearer {bearer_secret}\n");
process.stderr.write("stderr Cookie: dsh_session={cookie_secret}\n");
process.stderr.write("stderr key {api_key} DEEPSEEK_API_KEY={env_secret}\n");
process.exit(1);
"#
        ),
    );
    let mut config = runtime_config(&directory, script);
    config.home = home;
    config.startup_timeout = Duration::from_secs(10);
    let error = DshSupervisor::system()
        .start(&config)
        .err()
        .expect("failing Host must report startup error");
    assert!(
        matches!(error, Error::RuntimeStartupExit { .. }),
        "{error:?}"
    );
    let rendered = format!("{error}\n{error:?}");
    assert!(rendered.contains("[redacted]"), "{rendered}");
    for secret in [
        launch_secret,
        bearer_secret,
        cookie_secret,
        api_key,
        env_secret,
    ] {
        assert!(
            !rendered.contains(secret),
            "startup diagnostic leaked `{secret}`: {rendered}"
        );
    }
}

#[cfg(unix)]
#[test]
fn host_security_rejects_insecure_permissions_and_symlinks() {
    use std::os::unix::fs::{PermissionsExt as _, symlink};

    for (label, target, as_symlink) in [
        ("wide-host-lock", "host.lock", false),
        ("symlink-host-lock", "host.lock", true),
        ("wide-credentials", "credentials.yaml", false),
        ("symlink-credentials", "credentials.yaml", true),
    ] {
        let directory = TestDirectory::new(&format!("host-sec-{label}"));
        let root = directory.path.join("metis-home");
        let home = root.join("host");
        fs::create_dir_all(&home).expect("create Host home");
        let path = root.join(target);
        if as_symlink {
            let decoy = directory.path.join("decoy");
            fs::write(&decoy, "").expect("write decoy");
            fs::set_permissions(&decoy, fs::Permissions::from_mode(0o600)).expect("secure decoy");
            symlink(&decoy, &path).expect("create symlink");
        } else {
            fs::write(&path, "").expect("write wide file");
            fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).expect("widen file");
        }
        let mut config = runtime_config(&directory, real_dsh_entrypoint());
        config.home = home;
        let error = Headless::start(
            &DshSupervisor::system(),
            &HeadlessConfig {
                runtime: config,
                started_at: UNIX_EPOCH,
                poll_interval: Duration::from_millis(20),
            },
        )
        .err()
        .expect("insecure private state must fail closed");
        assert!(
            matches!(error, Error::RuntimePrepare { .. }),
            "{label}: unexpected error {error:?}"
        );
    }
}

fn host_history_runtime_config(
    directory: &TestDirectory,
    home: PathBuf,
    fixtures: &[&str],
) -> DshRuntimeConfig {
    let mut config = runtime_config(directory, real_dsh_entrypoint());
    config.home = home;
    if !fixtures.is_empty() {
        use std::fmt::Write as _;

        fs::create_dir_all(&config.home).expect("create fixture Host home");
        let mut yaml = String::from("- insert:\n");
        for (index, fixture) in fixtures.iter().enumerate() {
            let fixture_path = workspace_root()
                .join("packages/metis-host/test")
                .join(fixture);
            let escaped = fixture_path.to_string_lossy().replace('\'', "''");
            let _ = writeln!(
                yaml,
                "    - id: metis-test-fixture-{index}\n      name: '{escaped}'"
            );
        }
        fs::write(config.home.join("cordis.patch.yml"), yaml).expect("write fixture patch");
    }
    config
}

fn host_history_local_config(
    runtime: DshRuntimeConfig,
    project_path: impl AsRef<Path>,
    started_at_secs: u64,
) -> LocalSessionConfig {
    LocalSessionConfig::local_path(
        runtime,
        project_path.as_ref(),
        DshClientConfig::default(),
        UNIX_EPOCH + Duration::from_secs(started_at_secs),
    )
    .expect("UTF-8 project path")
}

fn host_history_headless_config(runtime: DshRuntimeConfig, started_at_secs: u64) -> HeadlessConfig {
    HeadlessConfig {
        runtime,
        started_at: UNIX_EPOCH + Duration::from_secs(started_at_secs),
        poll_interval: Duration::from_millis(5),
    }
}

fn model_fixture_selection() -> ModelSelection {
    ModelSelection {
        route: ModelRoute {
            provider: "metis-model-plain".to_owned(),
            model: "metis-shared".to_owned(),
        },
        effort: None,
    }
}

async fn next_transport_event(
    events: &mut tokio::sync::mpsc::Receiver<TransportEvent>,
    description: &str,
) -> TransportEvent {
    tokio::time::timeout(Duration::from_secs(15), events.recv())
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {description}"))
        .unwrap_or_else(|| panic!("transport event stream closed while waiting for {description}"))
}

async fn open_transport_snapshot(
    transport: &mut SessionTransport,
) -> (
    String,
    serde_json::Value,
    tokio::sync::mpsc::Receiver<TransportEvent>,
) {
    let mut events = transport.take_events().expect("take transport events");
    let client_id = loop {
        match next_transport_event(&mut events, "transport Connected").await {
            TransportEvent::Connected { client_id } => break client_id,
            TransportEvent::Closed { reason } => {
                panic!("transport closed before Connected: {reason:?}");
            }
            _ => {}
        }
    };
    let snapshot = loop {
        match next_transport_event(&mut events, "opening follow snapshot").await {
            TransportEvent::FollowFrame(frame) if frame["type"] == "snapshot" => break frame,
            TransportEvent::Closed { reason } => {
                panic!("transport closed before snapshot: {reason:?}");
            }
            _ => {}
        }
    };
    (client_id, snapshot, events)
}

async fn collect_session_history_via_transport(
    session: &LocalSession,
    session_id: &str,
) -> Vec<serde_json::Value> {
    let mut transport = session.project_client().spawn_transport(session_id);
    let (_client_id, snapshot, _events) = open_transport_snapshot(&mut transport).await;
    let mut journal = SessionJournal::new(session_id);
    let events = journal
        .apply(&snapshot)
        .expect("apply transport snapshot")
        .into_events();
    transport.close_and_join();
    events
}

fn collect_paths_under(dir: &Path) -> Vec<String> {
    let mut paths = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let Ok(entries) = fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            paths.push(path.to_string_lossy().into_owned());
            if path.is_dir() {
                stack.push(path);
            }
        }
    }
    paths
}

fn assert_preserved_history_prefix(actual: &[serde_json::Value], expected: &[serde_json::Value]) {
    assert!(
        actual.len() >= expected.len(),
        "restored history shorter than pre-restart baseline: {} < {}",
        actual.len(),
        expected.len()
    );
    assert_eq!(&actual[..expected.len()], expected);
    for extra in &actual[expected.len()..] {
        assert_eq!(
            extra["type"], "session/end-seed",
            "unexpected non-seed event appended during resume: {extra}"
        );
    }
}

#[test]
#[allow(clippy::too_many_lines)]
fn host_history_private_restart_and_service_handoff_preserve_sessions_and_history() {
    let directory = TestDirectory::new("host-history-handoff");
    let project_dir = directory.path.join("project");
    fs::create_dir_all(&project_dir).expect("create project directory");
    let root = directory.path.join("metis-home");
    let home = root.join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let runtime = host_history_runtime_config(&directory, home.clone(), &["model-fixture.js"]);
    let async_runtime = tokio::runtime::Runtime::new().expect("create test async runtime");

    let first_private = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime.clone(), project_dir.clone(), 101),
    )
    .expect("start first private Host");
    assert_eq!(
        first_private.ownership(),
        LocalHostOwnership::DesktopPrivate
    );
    let first_published = assert_connection(&connection, "private", Some(101_000));
    let first_pids = connection_process_ids(&first_published);
    assert_fixed_layout(&root, &home);

    let project_id = first_private
        .project()
        .expect("initial project")
        .project_id
        .clone();
    let session_a = first_private
        .session_id()
        .expect("initial session")
        .to_owned();
    let (session_b, expected_recent, history_a, history_b) = async_runtime.block_on(async {
        let client = DshClient::connect(
            first_published["authUrl"].as_str().expect("authUrl"),
            DshClientConfig::default(),
        )
        .await
        .expect("connect to first private Host");

        client
            .rename_session(&session_a, "alpha-session")
            .await
            .expect("rename first session");
        client
            .select_model(&session_a, &model_fixture_selection())
            .await
            .expect("select model for first session");
        client
            .prompt(&session_a, "handoff-prompt-a", "first-session-durable-turn")
            .await
            .expect("prompt first session");
        let settled_a = client
            .wait(&session_a, Duration::from_secs(15))
            .await
            .expect("wait for first session turn");
        assert_eq!(settled_a["state"]["running"], false);

        let session_b = client
            .create_session(&project_id)
            .await
            .expect("create second session");
        assert_ne!(session_b, session_a);
        client
            .rename_session(&session_b, "beta-session")
            .await
            .expect("rename second session");
        client
            .select_model(&session_b, &model_fixture_selection())
            .await
            .expect("select model for second session");
        client
            .prompt(
                &session_b,
                "handoff-prompt-b",
                "second-session-durable-turn",
            )
            .await
            .expect("prompt second session");
        let settled_b = client
            .wait(&session_b, Duration::from_secs(15))
            .await
            .expect("wait for second session turn");
        assert_eq!(settled_b["state"]["running"], false);

        let refreshed = client
            .get_project(&project_id)
            .await
            .expect("read project session list");
        assert_eq!(
            refreshed.recent_session_ids,
            vec![session_b.clone(), session_a.clone()]
        );
        client.close().await.expect("close first private client");

        let history_a = collect_session_history_via_transport(&first_private, &session_a).await;
        let history_b = collect_session_history_via_transport(&first_private, &session_b).await;
        assert!(
            history_a
                .iter()
                .any(|event| event.to_string().contains("first-session-durable-turn")),
            "session A history missing turn: {history_a:?}"
        );
        assert!(
            history_b
                .iter()
                .any(|event| event.to_string().contains("second-session-durable-turn")),
            "session B history missing turn: {history_b:?}"
        );
        (
            session_b,
            refreshed.recent_session_ids,
            history_a,
            history_b,
        )
    });

    drop(first_private);
    assert!(!connection.exists());
    wait_until(
        || processes_have_exited(&[first_pids.0, first_pids.1]),
        "first private Host process exit",
    );
    assert!(!root.join("runs").exists());

    let second_private = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime.clone(), project_dir.clone(), 102),
    )
    .expect("start second private Host on the same METIS_HOME");
    assert_eq!(
        second_private.ownership(),
        LocalHostOwnership::DesktopPrivate
    );
    let second_published = assert_connection(&connection, "private", Some(102_000));
    let second_pids = connection_process_ids(&second_published);
    assert_fixed_layout(&root, &home);
    assert_eq!(
        second_private
            .project()
            .expect("initial project")
            .project_id,
        project_id
    );
    assert_eq!(
        second_private
            .project()
            .expect("initial project")
            .recent_session_ids,
        expected_recent
    );
    assert_eq!(second_private.session_id(), Some(session_b.as_str()));
    async_runtime.block_on(async {
        assert_preserved_history_prefix(
            &collect_session_history_via_transport(&second_private, &session_a).await,
            &history_a,
        );
        assert_preserved_history_prefix(
            &collect_session_history_via_transport(&second_private, &session_b).await,
            &history_b,
        );
    });

    drop(second_private);
    assert!(!connection.exists());
    wait_until(
        || processes_have_exited(&[second_pids.0, second_pids.1]),
        "second private Host process exit",
    );

    let service = Headless::start(
        &DshSupervisor::system(),
        &host_history_headless_config(runtime.clone(), 103),
    )
    .expect("start service Host on the same METIS_HOME");
    assert_connection(&connection, "service", Some(103_000));
    assert_fixed_layout(&root, &home);

    let mut attached = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime, project_dir, 104),
    )
    .expect("attach desktop to service Host");
    assert_eq!(
        attached.ownership(),
        LocalHostOwnership::Attached(HostMode::Service)
    );
    assert_eq!(
        attached.project().expect("initial project").project_id,
        project_id
    );
    assert_eq!(
        attached
            .project()
            .expect("initial project")
            .recent_session_ids,
        expected_recent
    );
    assert_eq!(attached.session_id(), Some(session_b.as_str()));
    async_runtime.block_on(async {
        assert_preserved_history_prefix(
            &collect_session_history_via_transport(&attached, &session_a).await,
            &history_a,
        );
        assert_preserved_history_prefix(
            &collect_session_history_via_transport(&attached, &session_b).await,
            &history_b,
        );
    });

    attached.shutdown().expect("detach from service Host");
    assert_connection(&connection, "service", Some(103_000));
    drop(service);
    assert!(!connection.exists());
    assert!(!root.join("runs").exists());
}

#[test]
#[allow(clippy::too_many_lines)]
fn host_history_service_restart_recovers_history_and_settles_pending_approval() {
    let directory = TestDirectory::new("host-history-service-approval");
    let project_dir = directory.path.join("project");
    fs::create_dir_all(&project_dir).expect("create project directory");
    let root = directory.path.join("metis-home");
    let home = root.join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let runtime = host_history_runtime_config(&directory, home.clone(), &["approval-fixture.js"]);
    let async_runtime = tokio::runtime::Runtime::new().expect("create test async runtime");

    let service = Headless::start(
        &DshSupervisor::system(),
        &host_history_headless_config(runtime.clone(), 201),
    )
    .expect("start service Host with approval fixture");
    let published = assert_connection(&connection, "service", Some(201_000));

    let mut desktop = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime.clone(), project_dir.clone(), 202),
    )
    .expect("attach desktop before service restart");
    assert_eq!(
        desktop.ownership(),
        LocalHostOwnership::Attached(HostMode::Service)
    );
    assert_fixed_layout(&root, &home);
    let project_id = desktop
        .project()
        .expect("initial project")
        .project_id
        .clone();
    let session_id = desktop.session_id().expect("initial session").to_owned();
    let request_id = "service-restart-approval-request";

    let stale_approval = async_runtime.block_on(async {
        let mut client = DshClient::connect(
            published["authUrl"].as_str().expect("authUrl"),
            DshClientConfig::default(),
        )
        .await
        .expect("connect to service Host");
        client
            .rename_session(&session_id, "before-service-restart")
            .await
            .expect("rename session before restart");
        let mut follow = client
            .follow(&session_id)
            .await
            .expect("follow session before restart");
        let mut journal = SessionJournal::new(&session_id);
        journal
            .apply(&next_snapshot(&mut follow).await)
            .expect("apply baseline snapshot");
        client
            .prompt(&session_id, request_id, "METIS_TEST_APPROVAL")
            .await
            .expect("trigger pending approval");
        let approval = next_approval(&mut client).await;
        apply_through(&mut follow, &mut journal, "approval/asked").await;
        follow.cancel();
        client.close().await.expect("close client before restart");
        approval
    });

    desktop.shutdown().expect("detach before service restart");
    drop(service);
    assert!(!connection.exists());

    let restarted_service = Headless::start(
        &DshSupervisor::system(),
        &host_history_headless_config(runtime.clone(), 203),
    )
    .expect("restart service Host on the same METIS_HOME");
    let restarted_published = assert_connection(&connection, "service", Some(203_000));
    assert_fixed_layout(&root, &home);

    let mut reattached = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime, project_dir, 204),
    )
    .expect("re-attach desktop after service restart");
    assert_eq!(
        reattached.ownership(),
        LocalHostOwnership::Attached(HostMode::Service)
    );
    assert_eq!(
        reattached.project().expect("initial project").project_id,
        project_id
    );
    assert_eq!(
        reattached
            .project()
            .expect("initial project")
            .recent_session_ids,
        vec![session_id.clone()]
    );
    assert_eq!(reattached.session_id(), Some(session_id.as_str()));

    async_runtime.block_on(async {
        let client = DshClient::connect(
            restarted_published["authUrl"]
                .as_str()
                .expect("restarted authUrl"),
            DshClientConfig::default(),
        )
        .await
        .expect("connect to restarted service Host");
        let state = client
            .state(&session_id)
            .await
            .expect("read passive state after service restart");
        assert_eq!(state["active"], false);
        assert_eq!(state["running"], false);
        assert_eq!(state["pendingInput"], serde_json::json!([]));

        let mut transport = reattached
            .spawn_transport()
            .expect("reattached initial transport");
        let (_client_id, snapshot, mut events) = open_transport_snapshot(&mut transport).await;
        assert_eq!(snapshot["assistantStream"]["revision"], 0);
        assert!(snapshot["assistantStream"].get("activeAttempt").is_none());

        let mut journal = SessionJournal::new(&session_id);
        let history = journal
            .apply(&snapshot)
            .expect("apply restarted snapshot")
            .into_events();
        assert!(
            history.iter().any(|event| event["type"] == "session/title"
                && event["data"]["title"] == "before-service-restart"),
            "missing durable title in restarted history: {history:?}"
        );
        assert_eq!(
            logical_prompt_event_ids(history.iter(), request_id).len(),
            1,
            "history: {history:?}"
        );
        assert_eq!(
            history
                .iter()
                .filter(|event| event["type"] == "approval/asked")
                .count(),
            1
        );
        let decided: Vec<_> = history
            .iter()
            .filter(|event| event["type"] == "approval/decided")
            .collect();
        assert_eq!(decided.len(), 1, "history: {history:?}");
        assert_eq!(decided[0]["data"]["outcome"], "unavailable");

        // Confirm no stale approval waterfall is fabricated on the restarted Host.
        while let Ok(Some(event)) =
            tokio::time::timeout(Duration::from_millis(250), events.recv()).await
        {
            assert!(
                !matches!(event, TransportEvent::Host(HostEvent::Approval(_))),
                "restarted Host must not fabricate an unpersisted live approval: {event:?}"
            );
        }

        let error = client
            .answer(&stale_approval, ApprovalOutcome::AllowedOnce)
            .await
            .expect_err("stale approval from before restart must be rejected");
        assert!(matches!(error, ClientError::Protocol(_)));

        transport.close_and_join();
        client.close().await.expect("close restarted client");
    });

    reattached.shutdown().expect("detach after restart check");
    drop(restarted_service);
    assert!(!connection.exists());
    assert!(!root.join("runs").exists());
}

#[cfg(unix)]
#[test]
#[allow(clippy::too_many_lines)]
fn host_history_service_restart_recovers_history_and_drops_live_turn_and_job() {
    let directory = TestDirectory::new("host-history-service-live-job");
    let project_dir = directory.path.join("project");
    fs::create_dir_all(&project_dir).expect("create project directory");
    let root = directory.path.join("metis-home");
    let home = root.join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let runtime = host_history_runtime_config(&directory, home.clone(), &["restart-fixture.js"]);
    let async_runtime = tokio::runtime::Runtime::new().expect("create test async runtime");

    let service = Headless::start(
        &DshSupervisor::system(),
        &host_history_headless_config(runtime.clone(), 211),
    )
    .expect("start service Host with restart fixture");
    let published = assert_connection(&connection, "service", Some(211_000));

    let mut desktop = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime.clone(), project_dir.clone(), 212),
    )
    .expect("attach desktop to live-job service Host");
    assert_fixed_layout(&root, &home);
    let project_id = desktop
        .project()
        .expect("initial project")
        .project_id
        .clone();
    let session_id = desktop.session_id().expect("initial session").to_owned();

    let (bash_pid, registered_job_id) = async_runtime.block_on(async {
        let client = DshClient::connect(
            published["authUrl"].as_str().expect("authUrl"),
            DshClientConfig::default(),
        )
        .await
        .expect("connect to live-job service Host");
        client
            .prompt(&session_id, "service-live-work", "METIS_RESTART_LIVE")
            .await
            .expect("start live turn and background job");
        let bash_pid = wait_for_job_pid(&project_dir, String::new);

        let mut transport = desktop
            .spawn_transport()
            .expect("desktop initial transport");
        let (_client_id, mut snapshot, mut events) = open_transport_snapshot(&mut transport).await;
        // Wait until both the job registration and live assistant stream chunk are active.
        let mut live_ready = snapshot["assistantStream"]["activeAttempt"]
            .to_string()
            .contains("METIS_LIVE_CHUNK");
        while !live_ready {
            match next_transport_event(&mut events, "live stream delta").await {
                TransportEvent::FollowFrame(frame) => {
                    if frame.to_string().contains("METIS_LIVE_CHUNK") {
                        live_ready = true;
                    }
                }
                TransportEvent::Closed { reason } => {
                    panic!("transport closed while waiting for live output: {reason:?}");
                }
                _ => {}
            }
        }
        transport.close_and_join();

        let mut live_follow = client
            .follow(&session_id)
            .await
            .expect("read active live-work snapshot");
        snapshot = next_snapshot(&mut live_follow).await;
        let mut journal = SessionJournal::new(&session_id);
        let live_events = journal
            .apply(&snapshot)
            .expect("apply live-work snapshot")
            .into_events();
        let registered = live_events
            .iter()
            .find(|event| event["type"] == "job/registered")
            .expect("job/registered event present");
        let registered_job_id = registered["data"]["jobId"]
            .as_str()
            .expect("jobId string")
            .to_owned();
        assert!(snapshot["assistantStream"]["activeAttempt"].is_object());
        assert!(
            snapshot["assistantStream"]["activeAttempt"]
                .to_string()
                .contains("METIS_LIVE_CHUNK")
        );
        let running = client.state(&session_id).await.expect("read running state");
        assert_eq!(running["running"], true);
        live_follow.cancel();
        client.close().await.expect("close live-work client");
        (bash_pid, registered_job_id)
    });

    desktop.shutdown().expect("detach desktop before restart");
    drop(service);
    assert!(!connection.exists());
    wait_until(
        || processes_have_exited(&[bash_pid]),
        "background bash job exit on service Host stop",
    );

    let restarted = Headless::start(
        &DshSupervisor::system(),
        &host_history_headless_config(runtime.clone(), 213),
    )
    .expect("restart live-job service Host");
    let restarted_published = assert_connection(&connection, "service", Some(213_000));
    assert_fixed_layout(&root, &home);

    let mut reattached = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime, project_dir, 214),
    )
    .expect("re-attach after live-job service restart");
    assert_eq!(
        reattached.project().expect("initial project").project_id,
        project_id
    );
    assert_eq!(
        reattached
            .project()
            .expect("initial project")
            .recent_session_ids,
        vec![session_id.clone()]
    );

    async_runtime.block_on(async {
        let client = DshClient::connect(
            restarted_published["authUrl"]
                .as_str()
                .expect("restarted authUrl"),
            DshClientConfig::default(),
        )
        .await
        .expect("connect after live-job service restart");
        let cold_state = client
            .state(&session_id)
            .await
            .expect("read cold state after service restart");
        assert_eq!(cold_state["active"], false);
        assert_eq!(cold_state["running"], false);

        let mut transport = reattached
            .spawn_transport()
            .expect("reattached live-job transport");
        let (_client_id, snapshot, _events) = open_transport_snapshot(&mut transport).await;
        assert_eq!(snapshot["assistantStream"]["revision"], 0);
        assert!(snapshot["assistantStream"].get("activeAttempt").is_none());

        let mut journal = SessionJournal::new(&session_id);
        let history = journal
            .apply(&snapshot)
            .expect("apply settled live-work history")
            .into_events();
        let registrations: Vec<_> = history
            .iter()
            .filter(|event| event["type"] == "job/registered")
            .collect();
        assert_eq!(registrations.len(), 1, "history: {history:?}");
        assert_eq!(registrations[0]["data"]["jobId"], registered_job_id);
        assert!(
            history
                .iter()
                .filter(|event| matches!(
                    event["type"].as_str(),
                    Some("assistant/message" | "assistant/attempt")
                ))
                .any(|event| event.to_string().contains("METIS_LIVE_CHUNK")),
            "settled history must retain delivered output: {history:?}"
        );
        let quiescent_state = client
            .state(&session_id)
            .await
            .expect("read resumed state after service restart");
        assert_eq!(quiescent_state["running"], false);
        transport.close_and_join();
        client
            .close()
            .await
            .expect("close restarted live-job client");
    });

    reattached
        .shutdown()
        .expect("detach after live-job restart");
    drop(restarted);
    assert!(!connection.exists());
    assert!(!root.join("runs").exists());
}

#[test]
#[allow(clippy::too_many_lines)]
fn host_history_desktop_reattach_restores_live_stream_and_pending_approval() {
    let directory = TestDirectory::new("host-history-desktop-reattach");
    let project_dir = directory.path.join("project");
    fs::create_dir_all(&project_dir).expect("create project directory");
    let root = directory.path.join("metis-home");
    let home = root.join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let runtime = host_history_runtime_config(
        &directory,
        home.clone(),
        &["model-fixture.js", "approval-fixture.js"],
    );
    let async_runtime = tokio::runtime::Runtime::new().expect("create test async runtime");

    let service = Headless::start(
        &DshSupervisor::system(),
        &host_history_headless_config(runtime.clone(), 301),
    )
    .expect("start service Host for desktop re-attach");
    let published = assert_connection(&connection, "service", Some(301_000));

    let mut desktop_1 = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime.clone(), project_dir.clone(), 302),
    )
    .expect("attach first desktop client");
    assert_eq!(
        desktop_1.ownership(),
        LocalHostOwnership::Attached(HostMode::Service)
    );
    assert_fixed_layout(&root, &home);
    let project_id = desktop_1
        .project()
        .expect("initial project")
        .project_id
        .clone();
    let session_approval = desktop_1.session_id().expect("initial session").to_owned();

    let (session_live, expected_recent) = async_runtime.block_on(async {
        let client = DshClient::connect(
            published["authUrl"].as_str().expect("authUrl"),
            DshClientConfig::default(),
        )
        .await
        .expect("connect helper client");
        let session_live = client
            .create_session(&project_id)
            .await
            .expect("create live-stream session");
        let refreshed = client
            .get_project(&project_id)
            .await
            .expect("read project session list");
        client.close().await.expect("close helper client");
        (session_live, refreshed.recent_session_ids)
    });
    assert_eq!(
        expected_recent,
        vec![session_live.clone(), session_approval.clone()]
    );

    // Part 1: Hold an active streaming turn, disconnect Desktop 1, then re-attach Desktop 2.
    async_runtime.block_on(async {
        let mut transport_1 = desktop_1.project_client().spawn_transport(&session_live);
        let (_client_id, _snapshot, mut events_1) = open_transport_snapshot(&mut transport_1).await;
        transport_1
            .commands()
            .send(TransportCommand::SelectModel {
                selection: model_fixture_selection(),
            })
            .await
            .expect("select model for held streaming prompt");
        transport_1
            .commands()
            .send(TransportCommand::Prompt {
                request_id: "reattach-live-stream-req".to_owned(),
                text: "METIS_MODEL_HOLD reattach-live-marker".to_owned(),
                mode: metis::client::PromptMode::Queue,
            })
            .await
            .expect("send held streaming prompt");
        loop {
            match next_transport_event(&mut events_1, "held stream delta on Desktop 1").await {
                TransportEvent::FollowFrame(frame)
                    if frame["type"] == "assistant-stream"
                        && frame.to_string().contains("reattach-live-marker") =>
                {
                    break;
                }
                TransportEvent::CommandFailed {
                    operation, error, ..
                } => panic!("held prompt failed ({operation}): {error}"),
                TransportEvent::Closed { reason } => {
                    panic!("Desktop 1 closed before stream delta: {reason:?}");
                }
                _ => {}
            }
        }
        transport_1.close_and_join();
    });
    desktop_1.shutdown().expect("disconnect Desktop 1");
    assert_connection(&connection, "service", Some(301_000));

    let mut desktop_2 = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime.clone(), project_dir.clone(), 303),
    )
    .expect("re-attach Desktop 2 while turn is live");
    assert_eq!(
        desktop_2.ownership(),
        LocalHostOwnership::Attached(HostMode::Service)
    );
    assert_eq!(
        desktop_2.project().expect("initial project").project_id,
        project_id
    );
    assert_eq!(
        desktop_2
            .project()
            .expect("initial project")
            .recent_session_ids,
        expected_recent
    );
    assert_eq!(desktop_2.session_id(), Some(session_live.as_str()));

    async_runtime.block_on(async {
        let mut transport_2 = desktop_2
            .spawn_transport()
            .expect("desktop 2 initial transport");
        let (_client_id, snapshot, mut events_2) = open_transport_snapshot(&mut transport_2).await;
        let active = &snapshot["assistantStream"]["activeAttempt"];
        assert!(
            active.is_object() && active.to_string().contains("reattach-live-marker"),
            "re-attached Desktop 2 must observe the active live stream: {snapshot}"
        );
        let mut journal = SessionJournal::new(&session_live);
        journal
            .apply(&snapshot)
            .expect("apply live re-attach snapshot");

        // Release the held turn and verify live completion arrives on Desktop 2.
        fs::write(project_dir.join("metis-test-model.release"), "go")
            .expect("release held model fixture");
        loop {
            match next_transport_event(&mut events_2, "live assistant completion on Desktop 2")
                .await
            {
                TransportEvent::FollowFrame(frame) => {
                    let appended = journal
                        .apply(&frame)
                        .expect("apply live completion frame")
                        .into_events();
                    if appended.iter().any(|event| {
                        event["type"] == "assistant/message"
                            && event.to_string().contains("reattach-live-marker")
                    }) {
                        break;
                    }
                }
                TransportEvent::Closed { reason } => {
                    panic!("Desktop 2 closed before turn completed: {reason:?}");
                }
                _ => {}
            }
        }
        transport_2.close_and_join();
    });

    // Part 2: Leave a pending approval open on Desktop 2, disconnect, then re-attach Desktop 3 and answer it.
    let (approval_client_before, approval_event_before) = async_runtime.block_on(async {
        let mut transport_2 = desktop_2
            .project_client()
            .spawn_transport(&session_approval);
        let (client_id, snapshot, mut events_2) = open_transport_snapshot(&mut transport_2).await;
        let mut journal = SessionJournal::new(&session_approval);
        journal
            .apply(&snapshot)
            .expect("apply approval baseline snapshot");
        transport_2
            .commands()
            .send(TransportCommand::Prompt {
                request_id: "reattach-pending-approval-req".to_owned(),
                text: "METIS_TEST_APPROVAL_CANCEL".to_owned(),
                mode: metis::client::PromptMode::Queue,
            })
            .await
            .expect("send pending approval prompt");
        let mut approval_id = None;
        let mut saw_asked = false;
        while approval_id.is_none() || !saw_asked {
            match next_transport_event(&mut events_2, "pending approval before disconnect").await {
                TransportEvent::Host(HostEvent::Approval(approval)) => {
                    assert_eq!(approval.agent_id, session_approval);
                    approval_id = Some(approval.event_id);
                }
                TransportEvent::FollowFrame(frame) => {
                    let appended = journal
                        .apply(&frame)
                        .expect("apply approval frame")
                        .into_events();
                    if appended
                        .iter()
                        .any(|event| event["type"] == "approval/asked")
                    {
                        saw_asked = true;
                    }
                }
                TransportEvent::CommandFailed {
                    operation, error, ..
                } => panic!("approval prompt failed ({operation}): {error}"),
                TransportEvent::Closed { reason } => {
                    panic!("Desktop 2 closed before approval arrived: {reason:?}");
                }
                _ => {}
            }
        }
        transport_2.close_and_join();
        (client_id, approval_id.expect("approval event id"))
    });

    desktop_2.shutdown().expect("disconnect Desktop 2");
    assert_connection(&connection, "service", Some(301_000));

    let mut desktop_3 = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime, project_dir, 304),
    )
    .expect("re-attach Desktop 3 while approval is pending");
    assert_eq!(
        desktop_3.ownership(),
        LocalHostOwnership::Attached(HostMode::Service)
    );
    assert_eq!(
        desktop_3.project().expect("initial project").project_id,
        project_id
    );
    assert_eq!(
        desktop_3
            .project()
            .expect("initial project")
            .recent_session_ids,
        expected_recent
    );

    async_runtime.block_on(async {
        let mut transport_3 = desktop_3
            .project_client()
            .spawn_transport(&session_approval);
        let mut events_3 = transport_3.take_events().expect("take Desktop 3 events");
        let mut client_id_3 = None;
        let mut snapshot = None;
        let mut reattached_approval = None;
        while client_id_3.is_none() || snapshot.is_none() || reattached_approval.is_none() {
            match next_transport_event(&mut events_3, "re-attached approval state on Desktop 3")
                .await
            {
                TransportEvent::Connected { client_id } => {
                    assert_ne!(client_id, approval_client_before);
                    client_id_3 = Some(client_id);
                }
                TransportEvent::FollowFrame(frame) if frame["type"] == "snapshot" => {
                    snapshot = Some(frame);
                }
                TransportEvent::Host(HostEvent::Approval(approval)) => {
                    reattached_approval = Some(approval);
                }
                TransportEvent::Closed { reason } => {
                    panic!("Desktop 3 closed during approval re-attach: {reason:?}");
                }
                _ => {}
            }
        }
        let client_id_3 = client_id_3.expect("Desktop 3 client id");
        let snapshot = snapshot.expect("Desktop 3 snapshot");
        let approval = reattached_approval.expect("Desktop 3 pending approval");
        assert_eq!(approval.client_id, client_id_3);
        assert_eq!(approval.agent_id, session_approval);
        assert_eq!(approval.event_id, approval_event_before);

        let mut journal = SessionJournal::new(&session_approval);
        let history = journal
            .apply(&snapshot)
            .expect("apply Desktop 3 snapshot")
            .into_events();
        assert_eq!(
            history
                .iter()
                .filter(|event| event["type"] == "approval/asked")
                .count(),
            1
        );
        assert_eq!(
            history
                .iter()
                .filter(|event| event["type"] == "approval/decided")
                .count(),
            0
        );

        transport_3
            .commands()
            .send(TransportCommand::Answer {
                request: approval,
                outcome: ApprovalOutcome::AllowedOnce,
            })
            .await
            .expect("answer re-attached approval from Desktop 3");

        loop {
            match next_transport_event(&mut events_3, "approval/decided on Desktop 3").await {
                TransportEvent::FollowFrame(frame) => {
                    let appended = journal
                        .apply(&frame)
                        .expect("apply approval decision frame")
                        .into_events();
                    if let Some(decided) = appended
                        .iter()
                        .find(|event| event["type"] == "approval/decided")
                    {
                        assert_eq!(decided["data"]["outcome"], "allowed-once");
                        break;
                    }
                }
                TransportEvent::CommandFailed {
                    operation, error, ..
                } => panic!("answering re-attached approval failed ({operation}): {error}"),
                TransportEvent::Closed { reason } => {
                    panic!("Desktop 3 closed before approval decided: {reason:?}");
                }
                _ => {}
            }
        }
        transport_3.close_and_join();
    });

    desktop_3.shutdown().expect("detach Desktop 3");
    assert_connection(&connection, "service", Some(301_000));
    drop(service);
    assert!(!connection.exists());
    assert!(!root.join("runs").exists());
}

#[test]
#[allow(clippy::too_many_lines)]
fn host_history_pagination_across_host_restart() {
    let directory = TestDirectory::new("host-history-pagination");
    let project_dir = directory.path.join("project");
    fs::create_dir_all(&project_dir).expect("create project directory");
    let root = directory.path.join("metis-home");
    let home = root.join("host");
    let connection = home.join(CONNECTION_FILE_NAME);
    let runtime = host_history_runtime_config(&directory, home.clone(), &["model-fixture.js"]);
    let async_runtime = tokio::runtime::Runtime::new().expect("create test async runtime");

    let private = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime.clone(), project_dir.clone(), 401),
    )
    .expect("start private Host for pagination seed");
    let published = assert_connection(&connection, "private", Some(401_000));
    assert_fixed_layout(&root, &home);
    let project_id = private.project().expect("project").project_id.clone();
    let session_id = private.session_id().expect("session").to_owned();

    let markers = [
        "PAGINATION_TURN_1",
        "PAGINATION_TURN_2",
        "PAGINATION_TURN_3",
        "PAGINATION_TURN_4",
    ];
    let baseline_history = async_runtime.block_on(async {
        let client = DshClient::connect(
            published["authUrl"].as_str().expect("authUrl"),
            DshClientConfig::default(),
        )
        .await
        .expect("connect to seed pagination history");
        client
            .select_model(&session_id, &model_fixture_selection())
            .await
            .expect("select model for pagination history");
        for (index, marker) in markers.iter().enumerate() {
            client
                .prompt(&session_id, &format!("pagination-req-{index}"), marker)
                .await
                .expect("send pagination turn");
            let settled = client
                .wait(&session_id, Duration::from_secs(15))
                .await
                .expect("wait for pagination turn");
            assert_eq!(settled["state"]["running"], false);
        }
        client.close().await.expect("close seed client");
        collect_session_history_via_transport(&private, &session_id).await
    });
    let expected_seqs: Vec<i64> = baseline_history
        .iter()
        .map(|event| event["seq"].as_i64().expect("baseline seq"))
        .collect();
    assert_eq!(
        expected_seqs,
        (0..i64::try_from(baseline_history.len()).expect("len fits i64")).collect::<Vec<_>>()
    );

    drop(private);
    assert!(!connection.exists());

    let service = Headless::start(
        &DshSupervisor::system(),
        &host_history_headless_config(runtime.clone(), 402),
    )
    .expect("restart as service Host for pagination check");
    let service_published = assert_connection(&connection, "service", Some(402_000));
    assert_fixed_layout(&root, &home);

    let mut attached = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime, project_dir, 403),
    )
    .expect("attach to restarted service Host");
    assert_eq!(attached.project().expect("project").project_id, project_id);
    assert_eq!(attached.session_id(), Some(session_id.as_str()));

    async_runtime.block_on(async {
        // 1. Paginate through SessionTransport + SessionJournal::prepend_page.
        let mut transport = attached
            .project_client()
            .spawn_transport_with_limit(&session_id, 2);
        let (_client_id, snapshot, _events) = open_transport_snapshot(&mut transport).await;
        assert_eq!(snapshot["hasMore"], true);
        let mut journal = SessionJournal::new(&session_id);
        let mut transport_history = journal
            .apply(&snapshot)
            .expect("apply limited transport snapshot")
            .into_events();
        let cursor = journal.cursor().expect("snapshot cursor");
        let mut page_count = 0;
        while journal.has_more() {
            page_count += 1;
            assert!(page_count < 100, "transport pagination did not terminate");
            let before = journal.window_start();
            let page = transport
                .request_page(cursor, before)
                .expect("enqueue session/page request")
                .await
                .expect("session/page reply received")
                .expect("session/page succeeded");
            let older = journal
                .prepend_page(&page)
                .expect("prepend contiguous page");
            assert!(!older.is_empty(), "older page must advance the window");
            transport_history.splice(0..0, older);
        }
        assert!(page_count >= 1);
        assert_eq!(journal.window_start(), Some(0));
        assert_eq!(
            transport_history
                .iter()
                .map(|event| event["seq"].as_i64().expect("paginated seq"))
                .collect::<Vec<_>>(),
            (0..=cursor).collect::<Vec<_>>()
        );
        assert_preserved_history_prefix(&transport_history, &baseline_history);
        let marker_positions: Vec<usize> = markers
            .iter()
            .map(|marker| {
                transport_history
                    .iter()
                    .position(|event| {
                        event["type"] == "user/message" && event.to_string().contains(marker)
                    })
                    .unwrap_or_else(|| panic!("missing marker {marker}"))
            })
            .collect();
        assert!(
            marker_positions.windows(2).all(|pair| pair[0] < pair[1]),
            "markers out of chronological order: {marker_positions:?}"
        );
        transport.close_and_join();

        // 2. Also verify direct DshClient::follow_with_limit + session_page pagination.
        let client = DshClient::connect(
            service_published["authUrl"]
                .as_str()
                .expect("service authUrl"),
            DshClientConfig::default(),
        )
        .await
        .expect("connect direct pagination client");
        let mut follow = client
            .follow_with_limit(&session_id, 1)
            .await
            .expect("open direct limited follow");
        let direct_snapshot = next_snapshot(&mut follow).await;
        assert_eq!(direct_snapshot["hasMore"], true);
        let mut direct_journal = SessionJournal::new(&session_id);
        let mut direct_history = direct_journal
            .apply(&direct_snapshot)
            .expect("apply direct limited snapshot")
            .into_events();
        let direct_cursor = direct_journal.cursor().expect("direct cursor");
        while direct_journal.has_more() {
            let before = direct_journal.window_start();
            let page = client
                .session_page(&session_id, direct_cursor, before)
                .await
                .expect("read direct older page");
            let older = direct_journal
                .prepend_page(&page)
                .expect("prepend direct older page");
            direct_history.splice(0..0, older);
        }
        assert_eq!(
            direct_history
                .iter()
                .map(|event| event["seq"].as_i64().expect("direct seq"))
                .collect::<Vec<_>>(),
            (0..=direct_cursor).collect::<Vec<_>>()
        );
        assert_preserved_history_prefix(&direct_history, &baseline_history);
        follow.cancel();
        client
            .close()
            .await
            .expect("close direct pagination client");
    });

    attached.shutdown().expect("detach after pagination");
    drop(service);
    assert!(!connection.exists());
    assert!(!root.join("runs").exists());
}

#[test]
#[allow(clippy::too_many_lines)]
fn host_history_distinct_metis_homes_isolate_same_project() {
    let directory = TestDirectory::new("host-history-isolation");
    let shared_project = directory.path.join("shared-project");
    fs::create_dir_all(&shared_project).expect("create shared project directory");

    let root_a = directory.path.join("metis-home-a");
    let home_a = root_a.join("host");
    let conn_a = home_a.join(CONNECTION_FILE_NAME);
    let runtime_a = host_history_runtime_config(&directory, home_a.clone(), &["model-fixture.js"]);

    let root_b = directory.path.join("metis-home-b");
    let home_b = root_b.join("host");
    let conn_b = home_b.join(CONNECTION_FILE_NAME);
    let runtime_b = host_history_runtime_config(&directory, home_b.clone(), &["model-fixture.js"]);

    let async_runtime = tokio::runtime::Runtime::new().expect("create test async runtime");

    let service_a = Headless::start(
        &DshSupervisor::system(),
        &host_history_headless_config(runtime_a.clone(), 501),
    )
    .expect("start Host A");
    let published_a = assert_connection(&conn_a, "service", Some(501_000));

    let mut local_a = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime_a, shared_project.clone(), 502),
    )
    .expect("attach to Host A on shared project");
    let mut local_b = LocalSession::start(
        &DshSupervisor::system(),
        &host_history_local_config(runtime_b, shared_project, 503),
    )
    .expect("start private Host B on the same project");
    let published_b = assert_connection(&conn_b, "private", Some(503_000));

    assert_fixed_layout(&root_a, &home_a);
    assert_fixed_layout(&root_b, &home_b);
    assert_ne!(
        local_a.project().expect("project A").project_id,
        local_b.project().expect("project B").project_id,
        "distinct METIS_HOME instances must not share project identities"
    );
    assert_ne!(local_a.session_id(), local_b.session_id());

    let project_a = local_a.project().expect("project A").project_id.clone();
    let project_b = local_b.project().expect("project B").project_id.clone();
    let primary_session_a = local_a.session_id().expect("session A").to_owned();
    let primary_session_b = local_b.session_id().expect("session B").to_owned();

    let extra_session_a = async_runtime.block_on(async {
        let client_a = DshClient::connect(
            published_a["authUrl"].as_str().expect("Host A authUrl"),
            DshClientConfig::default(),
        )
        .await
        .expect("connect to Host A");
        let client_b = DshClient::connect(
            published_b["authUrl"].as_str().expect("Host B authUrl"),
            DshClientConfig::default(),
        )
        .await
        .expect("connect to Host B");

        client_a
            .rename_session(&primary_session_a, "only-in-home-a")
            .await
            .expect("rename session A1");
        client_a
            .select_model(&primary_session_a, &model_fixture_selection())
            .await
            .expect("select model Host A");
        client_a
            .prompt(&primary_session_a, "iso-a", "ISOLATED_MARKER_HOME_A")
            .await
            .expect("prompt Host A");
        assert_eq!(
            client_a
                .wait(&primary_session_a, Duration::from_secs(15))
                .await
                .expect("wait Host A")["state"]["running"],
            false
        );
        let extra_session_a = client_a
            .create_session(&project_a)
            .await
            .expect("create second session in Host A");

        client_b
            .rename_session(&primary_session_b, "only-in-home-b")
            .await
            .expect("rename session B1");
        client_b
            .select_model(&primary_session_b, &model_fixture_selection())
            .await
            .expect("select model Host B");
        client_b
            .prompt(&primary_session_b, "iso-b", "ISOLATED_MARKER_HOME_B")
            .await
            .expect("prompt Host B");
        assert_eq!(
            client_b
                .wait(&primary_session_b, Duration::from_secs(15))
                .await
                .expect("wait Host B")["state"]["running"],
            false
        );

        let info_a = client_a
            .get_project(&project_a)
            .await
            .expect("read Host A project");
        let info_b = client_b
            .get_project(&project_b)
            .await
            .expect("read Host B project");
        assert_eq!(
            info_a.recent_session_ids,
            vec![extra_session_a.clone(), primary_session_a.clone()]
        );
        assert_eq!(info_b.recent_session_ids, vec![primary_session_b.clone()]);
        assert!(!info_a.recent_session_ids.contains(&primary_session_b));
        assert!(!info_b.recent_session_ids.contains(&primary_session_a));
        assert!(!info_b.recent_session_ids.contains(&extra_session_a));

        let history_a = collect_session_history_via_transport(&local_a, &primary_session_a).await;
        let history_b = collect_session_history_via_transport(&local_b, &primary_session_b).await;
        let text_a = serde_json::to_string(&history_a).expect("serialize Host A history");
        let text_b = serde_json::to_string(&history_b).expect("serialize Host B history");
        assert!(text_a.contains("ISOLATED_MARKER_HOME_A"));
        assert!(text_a.contains("only-in-home-a"));
        assert!(!text_a.contains("ISOLATED_MARKER_HOME_B"));
        assert!(!text_a.contains("only-in-home-b"));
        assert!(text_b.contains("ISOLATED_MARKER_HOME_B"));
        assert!(text_b.contains("only-in-home-b"));
        assert!(!text_b.contains("ISOLATED_MARKER_HOME_A"));
        assert!(!text_b.contains("only-in-home-a"));

        client_a.close().await.expect("close Host A client");
        client_b.close().await.expect("close Host B client");
        extra_session_a
    });

    let sessions_paths_a = collect_paths_under(&root_a.join("sessions"));
    let sessions_paths_b = collect_paths_under(&root_b.join("sessions"));
    assert!(
        sessions_paths_a
            .iter()
            .any(|path| path.contains(&primary_session_a)),
        "root_a/sessions missing {primary_session_a}: {sessions_paths_a:?}"
    );
    assert!(
        sessions_paths_a
            .iter()
            .any(|path| path.contains(&extra_session_a)),
        "root_a/sessions missing {extra_session_a}: {sessions_paths_a:?}"
    );
    assert!(
        !sessions_paths_a
            .iter()
            .any(|path| path.contains(&primary_session_b)),
        "root_a/sessions leaked {primary_session_b}: {sessions_paths_a:?}"
    );
    assert!(
        sessions_paths_b
            .iter()
            .any(|path| path.contains(&primary_session_b)),
        "root_b/sessions missing {primary_session_b}: {sessions_paths_b:?}"
    );
    assert!(
        !sessions_paths_b
            .iter()
            .any(|path| path.contains(&primary_session_a)),
        "root_b/sessions leaked {primary_session_a}: {sessions_paths_b:?}"
    );
    assert!(
        !sessions_paths_b
            .iter()
            .any(|path| path.contains(&extra_session_a)),
        "root_b/sessions leaked {extra_session_a}: {sessions_paths_b:?}"
    );

    let workspace_a = fs::read_to_string(home_a.join("storages").join("workspace.json"))
        .expect("read Host A workspace storage");
    let workspace_b = fs::read_to_string(home_b.join("storages").join("workspace.json"))
        .expect("read Host B workspace storage");
    assert!(workspace_a.contains(&project_a));
    assert!(!workspace_a.contains(&project_b));
    assert!(workspace_b.contains(&project_b));
    assert!(!workspace_b.contains(&project_a));

    local_a.shutdown().expect("detach Host A");
    local_b.shutdown().expect("stop private Host B");
    assert!(!conn_b.exists());
    assert!(conn_a.is_file());
    drop(service_a);
    assert!(!conn_a.exists());
    assert!(!root_a.join("runs").exists());
    assert!(!root_b.join("runs").exists());
}

fn read_connection_auth_url(connection_file: &Path) -> String {
    serde_json::from_str::<serde_json::Value>(
        &fs::read_to_string(connection_file).expect("read connection.json"),
    )
    .expect("parse connection.json")["authUrl"]
        .as_str()
        .expect("connection.json authUrl")
        .to_owned()
}

async fn assert_expected_provider_catalog(client: &DshClient, expected_default: &ModelSelection) {
    let catalog = client.model_catalog().await.expect("read model catalog");
    assert_eq!(&catalog.default, expected_default);
    let routes: Vec<(&str, &str)> = catalog
        .models
        .iter()
        .map(|m| (m.route.provider.as_str(), m.route.model.as_str()))
        .collect();
    assert!(
        routes.contains(&("acme-gateway", "acme-coder")),
        "{routes:?}"
    );
    assert!(
        routes.contains(&("anthropic", "claude-sonnet-4-5")),
        "{routes:?}"
    );
    assert!(
        routes.contains(&("deepseek-official", "deepseek-custom-reasoner")),
        "{routes:?}"
    );
}

async fn store_and_verify_provider_credentials(client: &DshClient) {
    let secrets = [
        ("ACME_GATEWAY_API_KEY", "sk-metis-rust-acme-1122334455"),
        ("ANTHROPIC_API_KEY", "sk-metis-rust-anthropic-6677889900"),
        ("DEEPSEEK_API_KEY", "sk-metis-rust-deepseek-4455667788"),
    ];
    for (reference, secret) in secrets {
        client
            .set_credential(reference, secret)
            .await
            .expect("store provider API key");
    }

    let described_creds = client
        .describe_credentials(&[
            "ACME_GATEWAY_API_KEY",
            "ANTHROPIC_API_KEY",
            "DEEPSEEK_API_KEY",
        ])
        .await
        .expect("describe stored credentials");
    let rendered_creds = format!("{described_creds:?}");
    for (reference, secret) in secrets {
        assert!(
            !rendered_creds.contains(secret),
            "credentials/describe leaked raw secret"
        );
        let info = described_creds.get(reference).expect("credential info");
        assert!(info.configured);
        assert_eq!(info.source.as_deref(), Some("file"));
        assert!(info.writable);
        assert!(info.masked.as_deref().is_some_and(|m| !m.is_empty()));
    }
    let temp_ref = "TEMP_DISPOSABLE_API_KEY";
    let temp_secret = "AIzaSyMetisTempDisposableSecret012345";
    client
        .set_credential(temp_ref, temp_secret)
        .await
        .expect("store temporary API key");
    let before_unset = client
        .describe_credentials(&[temp_ref])
        .await
        .expect("describe temporary credential before unset");
    assert!(before_unset[temp_ref].configured);
    client
        .unset_credential(temp_ref)
        .await
        .expect("unset temporary API key");
    let after_unset = client
        .describe_credentials(&[temp_ref])
        .await
        .expect("describe temporary credential after unset");
    assert!(!after_unset[temp_ref].configured);

    // Exceeding dsh's 64-ref per-RPC cap must transparently chunk without `gateway/bad-request`.
    let mut bulk_owned: Vec<String> = vec![
        "ACME_GATEWAY_API_KEY".to_owned(),
        "ANTHROPIC_API_KEY".to_owned(),
        "DEEPSEEK_API_KEY".to_owned(),
    ];
    bulk_owned.extend((0..72).map(|idx| format!("METIS_BULK_CHUNK_{idx:02}_API_KEY")));
    let bulk_refs: Vec<&str> = bulk_owned.iter().map(String::as_str).collect();
    let bulk_described = client
        .describe_credentials(&bulk_refs)
        .await
        .expect("describe >64 credentials across chunked RPCs");
    assert_eq!(bulk_described.len(), bulk_owned.len());
    assert!(bulk_described["ANTHROPIC_API_KEY"].configured);
    assert!(!bulk_described["METIS_BULK_CHUNK_71_API_KEY"].configured);
}

fn spawn_model_discovery_stub() -> (
    std::net::SocketAddr,
    Arc<Mutex<Vec<String>>>,
    thread::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind model discovery stub");
    let addr = listener.local_addr().expect("stub local addr");
    let observed_auth = Arc::new(Mutex::new(Vec::new()));
    let observed_auth_bg = Arc::clone(&observed_auth);
    let handle = thread::spawn(move || {
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().expect("accept discovery request");
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            let mut request_bytes = Vec::new();
            let mut chunk = [0_u8; 1024];
            loop {
                match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        request_bytes.extend_from_slice(&chunk[..n]);
                        if request_bytes.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                    Err(err) => panic!("read discovery stub request: {err}"),
                }
            }
            let request = String::from_utf8_lossy(&request_bytes);
            let request_line = request.lines().next().unwrap_or_default();
            for line in request.lines().skip(1) {
                if let Some((name, value)) = line.split_once(':')
                    && name.eq_ignore_ascii_case("authorization")
                {
                    observed_auth_bg
                        .lock()
                        .expect("lock observed auth")
                        .push(value.trim().to_owned());
                }
            }
            let (status, body) = if request_line.starts_with("GET /v1/models ") {
                (
                    "200 OK",
                    r#"{"data":[{"id":"stub-discovered-model","name":"Stub Discovered Model"}]}"#,
                )
            } else {
                ("401 Unauthorized", r#"{"error":"unauthorized"}"#)
            };
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream
                .write_all(response.as_bytes())
                .expect("write discovery stub response");
        }
    });
    (addr, observed_auth, handle)
}

async fn verify_discover_models(client: &DshClient) {
    let (stub_addr, observed_auth, stub_handle) = spawn_model_discovery_stub();
    let discovery_secret = "AIzaSyMetisDiscoveryStubKey987654321";

    let discovered = client
        .discover_models(
            "llm-pi-ai",
            &ModelDiscoveryRequest {
                provider: None,
                base_url: Some(format!("http://{stub_addr}/v1")),
                api: Some("openai-completions".to_owned()),
                api_key: Some(discovery_secret.to_owned()),
            },
        )
        .await
        .expect("discover models from loopback stub");
    assert_eq!(discovered.len(), 1, "{discovered:?}");
    assert_eq!(discovered[0].id, "stub-discovered-model");
    assert_eq!(discovered[0].name.as_deref(), Some("Stub Discovered Model"));

    let failure = client
        .discover_models(
            "llm-pi-ai",
            &ModelDiscoveryRequest {
                provider: None,
                base_url: Some(format!("http://{stub_addr}/fail/{discovery_secret}")),
                api: Some("openai-completions".to_owned()),
                api_key: Some(discovery_secret.to_owned()),
            },
        )
        .await
        .unwrap_err();
    let rendered = format!("{failure:?} {failure}");
    assert!(
        !rendered.contains(discovery_secret),
        "discover_models error leaked non-sk secret: {rendered}"
    );
    assert!(rendered.contains("[redacted]"), "{rendered}");

    stub_handle.join().expect("join model discovery stub");
    let auth_headers = observed_auth.lock().expect("lock observed auth");
    assert_eq!(
        auth_headers.as_slice(),
        &[
            format!("Bearer {discovery_secret}"),
            format!("Bearer {discovery_secret}"),
        ]
    );
}

async fn verify_configurable_providers_and_settings(client: &DshClient) {
    let configurable = client
        .list_configurable_providers()
        .await
        .expect("list configurable providers");
    assert!(
        !configurable
            .iter()
            .any(|entry| entry.provider == "deepseek-account"),
        "deepseek-account must be disabled"
    );
    assert!(
        configurable
            .iter()
            .any(|entry| entry.provider == "deepseek-official")
    );
    assert!(
        configurable
            .iter()
            .any(|entry| entry.provider == "anthropic")
    );
    let google = configurable
        .iter()
        .find(|entry| entry.provider == "google")
        .expect("google configurable provider");
    assert!(
        google
            .native_auth
            .as_ref()
            .is_some_and(|auth| auth.env.iter().any(|var| var == "GEMINI_API_KEY")),
        "expected google nativeAuth.env to include GEMINI_API_KEY: {google:?}"
    );
    let huggingface = configurable
        .iter()
        .find(|entry| entry.provider == "huggingface")
        .expect("huggingface configurable provider");
    assert!(
        huggingface
            .native_auth
            .as_ref()
            .is_some_and(|auth| auth.env.iter().any(|var| var == "HF_TOKEN")),
        "expected huggingface nativeAuth.env to include HF_TOKEN: {huggingface:?}"
    );
    let openai_codex = configurable
        .iter()
        .find(|entry| entry.provider == "openai-codex")
        .expect("openai-codex configurable provider");
    assert!(
        openai_codex
            .native_auth
            .as_ref()
            .is_some_and(|auth| auth.oauth && auth.env.is_empty()),
        "expected openai-codex to advertise pure OAuth: {openai_codex:?}"
    );
    let bedrock = configurable
        .iter()
        .find(|entry| entry.provider == "amazon-bedrock")
        .expect("amazon-bedrock configurable provider");
    assert!(
        bedrock.base_url_env.iter().any(|var| var == "AWS_REGION"),
        "expected amazon-bedrock baseURLEnv to include AWS_REGION: {bedrock:?}"
    );
    assert!(
        bedrock
            .native_auth
            .as_ref()
            .is_some_and(|auth| !auth.env.is_empty()),
        "expected amazon-bedrock nativeAuth.env to be populated: {bedrock:?}"
    );

    let settings = client
        .describe_settings()
        .await
        .expect("describe Host settings");
    assert!(settings.writable);
    let namespace_names: Vec<&str> = settings
        .namespaces
        .iter()
        .map(|entry| entry.ns.as_str())
        .collect();
    assert!(
        namespace_names.contains(&"llm-pi-ai"),
        "{namespace_names:?}"
    );
    assert!(
        namespace_names.contains(&"agent-default-model"),
        "{namespace_names:?}"
    );
    for protected in ["webserver", "connection", "credentials"] {
        assert!(
            !namespace_names.contains(&protected),
            "{protected} must not be exposed via settings/describe"
        );
    }
}

async fn verify_settings_mutate_unset_with_revision(client: &DshClient, initial_revision: u64) {
    let with_temp = client
        .mutate_settings(
            "llm-pi-ai",
            &[SettingsPathOp::Set {
                path: vec!["providers".to_owned(), "temp-probe".to_owned()],
                value: serde_json::json!({
                    "displayName": "Temp Probe",
                    "api": "openai-completions",
                    "baseURL": "https://temp.acme.example/v1",
                    "models": [{ "id": "temp-model" }]
                }),
            }],
            Some(initial_revision),
        )
        .await
        .expect("set temporary provider with expected_revision");
    assert!(with_temp.revision > initial_revision);
    assert!(with_temp.value["providers"].get("temp-probe").is_some());

    let without_temp = client
        .mutate_settings(
            "llm-pi-ai",
            &[SettingsPathOp::Unset {
                path: vec!["providers".to_owned(), "temp-probe".to_owned()],
            }],
            Some(with_temp.revision),
        )
        .await
        .expect("unset temporary provider with expected_revision");
    assert!(without_temp.revision > with_temp.revision);
    assert!(without_temp.value["providers"].get("temp-probe").is_none());
}

async fn configure_multi_provider_routes(client: &DshClient, expected_default: &ModelSelection) {
    verify_configurable_providers_and_settings(client).await;
    store_and_verify_provider_credentials(client).await;
    verify_discover_models(client).await;

    let pi_ai_view = client
        .update_settings(
            "llm-pi-ai",
            serde_json::json!({
                "providers": {
                    "acme-gateway": {
                        "displayName": "Acme Gateway",
                        "apiKeyEnv": "ACME_GATEWAY_API_KEY",
                        "api": "openai-completions",
                        "baseURL": "https://gateway.acme.example/v1",
                        "models": [{
                            "id": "acme-coder",
                            "name": "Acme Coder",
                            "contextWindow": 131_072,
                            "maxTokens": 16_384
                        }]
                    },
                    "anthropic": {
                        "displayName": "Anthropic",
                        "apiKeyEnv": "ANTHROPIC_API_KEY",
                        "models": [{
                            "id": "claude-sonnet-4-5",
                            "name": "Claude Sonnet 4.5",
                            "contextWindow": 200_000,
                            "maxTokens": 16_384
                        }]
                    }
                }
            }),
            None,
        )
        .await
        .expect("update llm-pi-ai providers");
    verify_settings_mutate_unset_with_revision(client, pi_ai_view.revision).await;

    client
        .update_settings(
            "llm-deepseek",
            serde_json::json!({
                "apiKeyEnv": "DEEPSEEK_API_KEY",
                "baseURL": "https://deepseek.acme.example",
                "models": [{
                    "id": "deepseek-custom-reasoner",
                    "name": "DeepSeek Custom Reasoner",
                    "contextWindow": 128_000,
                    "maxTokens": 8_192
                }]
            }),
            None,
        )
        .await
        .expect("update llm-deepseek route");

    client
        .mutate_settings(
            "agent-default-model",
            &[
                SettingsPathOp::Set {
                    path: vec!["provider".to_owned()],
                    value: serde_json::json!("acme-gateway"),
                },
                SettingsPathOp::Set {
                    path: vec!["model".to_owned()],
                    value: serde_json::json!("acme-coder"),
                },
            ],
            None,
        )
        .await
        .expect("mutate agent-default-model");

    assert_expected_provider_catalog(client, expected_default).await;
}

async fn verify_persisted_provider_state(auth_url: &str, expected_default: &ModelSelection) {
    let client = DshClient::connect(auth_url, DshClientConfig::default())
        .await
        .expect("connect to restarted Host");
    assert_expected_provider_catalog(&client, expected_default).await;
    let creds = client
        .describe_credentials(&[
            "ACME_GATEWAY_API_KEY",
            "ANTHROPIC_API_KEY",
            "DEEPSEEK_API_KEY",
        ])
        .await
        .expect("describe persisted credentials");
    for reference in [
        "ACME_GATEWAY_API_KEY",
        "ANTHROPIC_API_KEY",
        "DEEPSEEK_API_KEY",
    ] {
        let info = creds.get(reference).expect("persisted credential entry");
        assert!(info.configured);
        assert_eq!(info.source.as_deref(), Some("file"));
    }
    client.close().await.expect("close verification client");
}

#[test]
fn provider_config_hot_reloads_and_persists_across_private_and_service_hosts() {
    let directory = TestDirectory::new("provider-config-roundtrip");
    let root = directory.path.join("state");
    let home = root.join("host");
    let project = directory.path.join("project");
    fs::create_dir_all(&project).expect("create project directory");
    fs::write(project.join("README.md"), "# project\n").expect("seed project file");
    let project_snapshot_before = collect_paths_under(&project);

    let mut base_runtime = runtime_config(&directory, real_dsh_entrypoint());
    base_runtime.home.clone_from(&home);
    let private_config = LocalSessionConfig::local_path(
        base_runtime.clone(),
        &project,
        DshClientConfig::default(),
        UNIX_EPOCH + Duration::from_secs(10),
    )
    .expect("UTF-8 project path");
    let service_config = HeadlessConfig {
        runtime: base_runtime,
        started_at: UNIX_EPOCH + Duration::from_secs(20),
        poll_interval: Duration::from_millis(5),
    };
    let expected_default = ModelSelection {
        route: ModelRoute {
            provider: "acme-gateway".to_owned(),
            model: "acme-coder".to_owned(),
        },
        effort: None,
    };
    let connection_file = home.join(CONNECTION_FILE_NAME);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build async runtime");

    let mut first_private =
        LocalSession::start_ephemeral(&DshSupervisor::system(), &private_config)
            .expect("start first private Host");
    assert_connection(&connection_file, "private", Some(10_000));
    let first_auth = read_connection_auth_url(&connection_file);
    runtime.block_on(async {
        let client = DshClient::connect(&first_auth, DshClientConfig::default())
            .await
            .expect("connect to first private Host");
        configure_multi_provider_routes(&client, &expected_default).await;
        client.close().await.expect("close first client");
    });
    first_private.shutdown().expect("stop first private Host");
    assert!(!connection_file.exists());
    #[cfg(unix)]
    assert_unix_mode_0600(&root.join("credentials.yaml"));
    #[cfg(windows)]
    assert_current_user_only_acl(&root.join("credentials.yaml"));
    assert!(home.join("host-profile").join("cordis.patch.yml").is_file());
    assert!(!root.join("runs").exists());
    assert_eq!(collect_paths_under(&project), project_snapshot_before);

    let mut second_private =
        LocalSession::start_ephemeral(&DshSupervisor::system(), &private_config)
            .expect("start second private Host");
    let second_auth = read_connection_auth_url(&connection_file);
    runtime.block_on(verify_persisted_provider_state(
        &second_auth,
        &expected_default,
    ));
    second_private.shutdown().expect("stop second private Host");
    assert!(!connection_file.exists());

    let service = Headless::start(&DshSupervisor::system(), &service_config)
        .expect("start service Host on same METIS_HOME");
    assert_connection(&connection_file, "service", Some(20_000));
    let service_auth = read_connection_auth_url(&connection_file);
    runtime.block_on(verify_persisted_provider_state(
        &service_auth,
        &expected_default,
    ));
    drop(service);

    assert!(!connection_file.exists());
    #[cfg(unix)]
    assert_unix_mode_0600(&root.join("credentials.yaml"));
    #[cfg(windows)]
    assert_current_user_only_acl(&root.join("credentials.yaml"));
    assert!(!root.join("runs").exists());
    assert_eq!(collect_paths_under(&project), project_snapshot_before);
}

async fn next_user_question_event(
    events: &mut tokio::sync::mpsc::Receiver<TransportEvent>,
    label: &str,
) -> UserQuestionRequest {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match events.recv().await {
                Some(TransportEvent::Host(HostEvent::UserQuestion(request))) => break request,
                Some(TransportEvent::Closed { reason }) => {
                    panic!("transport closed before {label}: {reason:?}");
                }
                Some(_) => {}
                None => panic!("transport ended before {label}"),
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {label}"))
}

async fn await_user_question_answered(
    events: &mut tokio::sync::mpsc::Receiver<TransportEvent>,
    expected_event_id: &str,
    label: &str,
) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match events.recv().await {
                Some(TransportEvent::UserQuestionAnswered { ref event_id })
                    if event_id == expected_event_id =>
                {
                    break;
                }
                Some(TransportEvent::CommandFailed {
                    operation,
                    error,
                    request_id,
                }) => {
                    panic!(
                        "unexpected CommandFailed on {label} ({operation}, {request_id:?}): {error}"
                    );
                }
                Some(_) => {}
                None => panic!("transport ended before {label}"),
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {label}"));
}

async fn await_connected_client_id(
    events: &mut tokio::sync::mpsc::Receiver<TransportEvent>,
) -> String {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match events.recv().await {
                Some(TransportEvent::Connected { client_id }) => break client_id,
                Some(TransportEvent::Closed { reason }) => {
                    panic!("transport closed before Connected: {reason:?}");
                }
                Some(_) => {}
                None => panic!("transport events closed before Connected"),
            }
        }
    })
    .await
    .expect("wait for transport Connected")
}

async fn await_stale_user_question_failure(
    events: &mut tokio::sync::mpsc::Receiver<TransportEvent>,
    expected_event_id: &str,
) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match events.recv().await {
                Some(TransportEvent::CommandFailed {
                    operation: "$events/result",
                    error: ClientError::Protocol(_),
                    request_id,
                }) if request_id.as_deref() == Some(expected_event_id) => break,
                Some(TransportEvent::UserQuestionAnswered { ref event_id })
                    if event_id == expected_event_id =>
                {
                    panic!("stale client_id unexpectedly settled user question");
                }
                Some(_) => {}
                None => panic!("transport ended before stale CommandFailed"),
            }
        }
    })
    .await
    .expect("wait for stale client_id CommandFailed");
}

async fn enqueue_fixture_prompt(transport: &SessionTransport, request_id: &str, text: &str) {
    transport
        .commands()
        .send(TransportCommand::Prompt {
            request_id: request_id.to_owned(),
            text: text.to_owned(),
            mode: metis::client::PromptMode::Queue,
        })
        .await
        .expect("enqueue fixture prompt");
}

#[tokio::test]
async fn user_question_real_host_roundtrip_and_cancel() {
    let directory = TestDirectory::new("user-question-fixture");
    let config = fixture_runtime_config(&directory, "user-question-fixture.js");
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start Host with user-question fixture");

    let setup_client = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("connect setup client");
    let session_id = create_session_at(&setup_client, &directory.path).await;
    setup_client.close().await.expect("close setup client");

    let mut transport =
        SessionTransport::spawn(runtime.auth_url(), &session_id, DshClientConfig::default());
    let mut events = transport.take_events().expect("take transport events");
    let connected_client_id = await_connected_client_id(&mut events).await;

    // 1. Multi-question request: stale client_id fails closed, then valid structured answer succeeds.
    enqueue_fixture_prompt(
        &transport,
        "uq-real-answer",
        "METIS_TEST_USER_QUESTION_ANSWER",
    )
    .await;

    let first_question = next_user_question_event(&mut events, "first UserQuestion").await;
    assert_eq!(first_question.client_id, connected_client_id);
    assert_eq!(first_question.agent_id, session_id);
    assert_eq!(first_question.questions.len(), 2);
    assert_eq!(first_question.questions[0].id, "q-mode");
    assert_eq!(first_question.questions[1].id, "q-checks");
    assert!(first_question.questions[1].multi_select);

    let stale_request = UserQuestionRequest {
        client_id: "stale-client-id".to_owned(),
        ..first_question.clone()
    };
    transport
        .answer_user_question(stale_request, UserQuestionOutcome::Delegate)
        .expect("enqueue stale user question response");
    await_stale_user_question_failure(&mut events, &first_question.event_id).await;

    let first_event_id = first_question.event_id.clone();
    let answers = vec![
        UserQuestionAnswer {
            id: "q-mode".to_owned(),
            selected: vec!["Staging".to_owned()],
            custom: None,
        },
        UserQuestionAnswer {
            id: "q-checks".to_owned(),
            selected: vec!["Unit".to_owned()],
            custom: Some("plus smoke".to_owned()),
        },
    ];
    transport
        .answer_user_question(first_question, UserQuestionOutcome::Answered { answers })
        .expect("enqueue structured user question answer");
    await_user_question_answered(&mut events, &first_event_id, "structured answer").await;
    wait_until(
        || {
            runtime.output_snapshot().contains(
                r#"[metis-test] user_question answered {"answers":[{"id":"q-mode","selected":["Staging"]},{"id":"q-checks","selected":["Unit"],"custom":"plus smoke"}]}"#,
            )
        },
        "user-question fixture structured answer log",
    );

    // 2. Plan-review question rejected with ASK_CANCELLED.
    enqueue_fixture_prompt(
        &transport,
        "uq-real-cancel",
        "METIS_TEST_USER_QUESTION_CANCEL",
    )
    .await;

    let second_question = next_user_question_event(&mut events, "second UserQuestion").await;
    assert_eq!(second_question.agent_id, session_id);
    assert_eq!(
        second_question.questions[0].intent,
        Some(UserQuestionIntent::PlanReview {
            approve: "Approve plan".to_owned(),
            call_id: Some("call-plan-1".to_owned()),
        })
    );

    let second_event_id = second_question.event_id.clone();
    transport
        .answer_user_question(
            second_question,
            UserQuestionOutcome::Rejected {
                code: UserQuestionErrorCode::AskCancelled,
                message: "the user cancelled ask_user_question".to_owned(),
            },
        )
        .expect("enqueue ASK_CANCELLED rejection");
    await_user_question_answered(&mut events, &second_event_id, "ASK_CANCELLED rejection").await;
    wait_until(
        || {
            runtime.output_snapshot().contains(
                "[metis-test] user_question rejected UserQuestionError:ASK_CANCELLED:the user cancelled ask_user_question",
            )
        },
        "user-question fixture ASK_CANCELLED rejection log",
    );

    drop(events);
    transport.close_and_join();
    runtime.shutdown().expect("stop user-question fixture Host");
}

async fn await_real_job_start_and_identity(
    events: &mut tokio::sync::mpsc::Receiver<TransportEvent>,
    journal: &mut SessionJournal,
    session_id: &str,
    runtime: &metis::runtime::DshRuntime,
) -> String {
    let mut live_job_id = None;
    let mut saw_tool_call = false;
    let mut registered_job_id = None;
    let mut registered_root_call_id = None;
    let mut registered_call_id = None;

    let deadline = Instant::now() + Duration::from_secs(15);
    while !(live_job_id.is_some() && saw_tool_call && registered_job_id.is_some()) {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for live job/list and job/registered; logs:\n{}",
            runtime.output_snapshot()
        );
        match next_transport_event(events, "job start lifecycle").await {
            TransportEvent::JobList { jobs } => {
                if let Some(job) = jobs
                    .iter()
                    .find(|j| j.label == "fixture background job" && j.status == JobStatus::Running)
                {
                    assert_eq!(job.kind, "bash");
                    assert_eq!(job.owner.as_deref(), Some(session_id));
                    assert_eq!(job.progress.as_deref(), Some("step 1/2"));
                    live_job_id = Some(job.id.clone());
                }
            }
            TransportEvent::FollowFrame(frame) => {
                if frame["type"] == "assistant-stream" {
                    continue;
                }
                for ev in journal
                    .apply(&frame)
                    .expect("apply follow frame")
                    .into_events()
                {
                    if ev["type"] == "tool/call" && ev["data"]["callId"] == "call-job-root" {
                        saw_tool_call = true;
                    } else if ev["type"] == "job/registered" {
                        registered_job_id = ev["data"]["jobId"].as_str().map(str::to_owned);
                        registered_call_id =
                            ev["data"]["toolCall"]["callId"].as_str().map(str::to_owned);
                        registered_root_call_id = ev["data"]["toolCall"]["rootCallId"]
                            .as_str()
                            .map(str::to_owned);
                    }
                }
            }
            TransportEvent::PromptAccepted { .. }
            | TransportEvent::ModelCatalog(_)
            | TransportEvent::Host(_)
            | TransportEvent::StateObserved(_)
            | TransportEvent::StateObserveStatus { .. }
            | TransportEvent::ProjectionsSnapshot(_)
            | TransportEvent::ProjectionUpdated(_)
            | TransportEvent::ProjectionObserveStatus(_) => {}
            other => panic!("unexpected event during job start: {other:?}"),
        }
    }
    let job_id = live_job_id.expect("live job id");
    assert_eq!(registered_job_id.as_deref(), Some(job_id.as_str()));
    assert_eq!(registered_call_id.as_deref(), Some("call-job-sub"));
    assert_eq!(registered_root_call_id.as_deref(), Some("call-job-root"));
    job_id
}

async fn await_real_job_kill_settlement(
    events: &mut tokio::sync::mpsc::Receiver<TransportEvent>,
    journal: &mut SessionJournal,
    job_id: &str,
) {
    let mut saw_kill_requested = false;
    let mut saw_closing_chunk = false;
    let mut saw_killed_status_frame = false;
    let mut saw_follow_ended = false;
    let mut saw_killed_in_list = false;
    let mut saw_settled_event = false;

    let deadline = Instant::now() + Duration::from_secs(15);
    while !(saw_kill_requested
        && saw_closing_chunk
        && saw_killed_status_frame
        && saw_follow_ended
        && saw_killed_in_list
        && saw_settled_event)
    {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for kill settlement (req={saw_kill_requested}, closing={saw_closing_chunk}, status={saw_killed_status_frame}, ended={saw_follow_ended}, list={saw_killed_in_list}, settled={saw_settled_event})"
        );
        match next_transport_event(events, "job kill settlement").await {
            TransportEvent::JobKillResult {
                job_id: kill_id,
                outcome,
            } => {
                assert_eq!(kill_id, job_id);
                assert_eq!(outcome, JobKillOutcome::Requested);
                saw_kill_requested = true;
            }
            TransportEvent::JobFollowFrame {
                job_id: frame_job_id,
                frame: JobFollowFrame::Output { chunks, .. },
                ..
            } => {
                assert_eq!(frame_job_id, job_id);
                if chunks.iter().any(|c| c.text.contains("closing-line")) {
                    saw_closing_chunk = true;
                }
            }
            TransportEvent::JobFollowFrame {
                job_id: frame_job_id,
                frame: JobFollowFrame::Status { job },
                ..
            } => {
                assert_eq!(frame_job_id, job_id);
                assert_eq!(job.status, JobStatus::Killed);
                saw_killed_status_frame = true;
            }
            TransportEvent::JobFollowEnded {
                job_id: ended_id,
                error,
                ..
            } => {
                assert_eq!(ended_id, job_id);
                assert!(error.is_none(), "expected clean follow end, got {error:?}");
                saw_follow_ended = true;
            }
            TransportEvent::JobList { jobs } => {
                if jobs
                    .iter()
                    .any(|j| j.id == job_id && j.status == JobStatus::Killed)
                {
                    saw_killed_in_list = true;
                }
            }
            TransportEvent::FollowFrame(frame) => {
                if frame["type"] == "assistant-stream" {
                    continue;
                }
                for ev in journal
                    .apply(&frame)
                    .expect("apply follow frame")
                    .into_events()
                {
                    if ev["type"] == "job/settled" && ev["data"]["jobId"] == job_id {
                        assert_eq!(ev["data"]["status"], "killed");
                        assert_eq!(ev["data"]["cause"], "kill");
                        assert_eq!(ev["data"]["toolCall"]["rootCallId"], "call-job-root");
                        saw_settled_event = true;
                    }
                }
            }
            TransportEvent::ModelCatalog(_)
            | TransportEvent::Host(_)
            | TransportEvent::StateObserved(_)
            | TransportEvent::StateObserveStatus { .. }
            | TransportEvent::ProjectionsSnapshot(_)
            | TransportEvent::ProjectionUpdated(_)
            | TransportEvent::ProjectionObserveStatus(_) => {}
            other => panic!("unexpected event during job kill: {other:?}"),
        }
    }
}

async fn await_real_job_follow_output(
    events: &mut tokio::sync::mpsc::Receiver<TransportEvent>,
    journal: &mut SessionJournal,
    job_id: &str,
) {
    let mut saw_opened = false;
    let mut collected_chunks = Vec::new();
    let follow_deadline = Instant::now() + Duration::from_secs(15);
    while !(saw_opened && collected_chunks.len() >= 3) {
        assert!(
            Instant::now() < follow_deadline,
            "timed out waiting for job/follow output"
        );
        match next_transport_event(events, "job follow frames").await {
            TransportEvent::JobFollowFrame {
                job_id: frame_job_id,
                frame: JobFollowFrame::Opened { job, from },
                ..
            } => {
                assert_eq!(frame_job_id, job_id);
                assert_eq!(job.id, job_id);
                assert_eq!(from, 0);
                saw_opened = true;
            }
            TransportEvent::JobFollowFrame {
                job_id: frame_job_id,
                frame: JobFollowFrame::Output { chunks, .. },
                ..
            } => {
                assert_eq!(frame_job_id, job_id);
                collected_chunks.extend(chunks);
            }
            TransportEvent::FollowFrame(frame) if frame["type"] != "assistant-stream" => {
                let _ = journal.apply(&frame).expect("apply follow frame");
            }
            TransportEvent::FollowFrame(_)
            | TransportEvent::JobList { .. }
            | TransportEvent::ModelCatalog(_)
            | TransportEvent::Host(_)
            | TransportEvent::StateObserved(_)
            | TransportEvent::StateObserveStatus { .. }
            | TransportEvent::ProjectionsSnapshot(_)
            | TransportEvent::ProjectionUpdated(_)
            | TransportEvent::ProjectionObserveStatus(_) => {}
            other => panic!("unexpected event while following job: {other:?}"),
        }
    }
    assert_eq!(
        collected_chunks
            .iter()
            .map(|c| (c.channel, c.text.as_str()))
            .collect::<Vec<_>>(),
        vec![
            (Some(JobChunkChannel::Stdout), "stdout-line-1\n"),
            (Some(JobChunkChannel::Stderr), "stderr-line-1\n"),
            (Some(JobChunkChannel::Log), "phase-log-1\n"),
        ]
    );
}

#[tokio::test]
async fn job_real_host_list_follow_kill_and_tool_call_identity() {
    let directory = TestDirectory::new("job-real-host");
    let config = fixture_runtime_config(&directory, "job-fixture.js");
    let mut runtime = DshSupervisor::system()
        .start(&config)
        .expect("start Host with job fixture");

    let setup_client = DshClient::connect(runtime.auth_url(), DshClientConfig::default())
        .await
        .expect("connect setup client");
    let session_id = create_session_at(&setup_client, &directory.path).await;
    setup_client.close().await.expect("close setup client");

    let mut transport =
        SessionTransport::spawn(runtime.auth_url(), &session_id, DshClientConfig::default());
    let mut events = transport.take_events().expect("take transport events");
    let _client_id = await_connected_client_id(&mut events).await;

    let mut journal = SessionJournal::new(&session_id);
    let (mut saw_initial_empty_list, mut saw_snapshot) = (false, false);
    let init_deadline = Instant::now() + Duration::from_secs(15);
    while !(saw_initial_empty_list && saw_snapshot) {
        assert!(
            Instant::now() < init_deadline,
            "timed out waiting for initial job/list and snapshot"
        );
        match next_transport_event(&mut events, "initial job/list and snapshot").await {
            TransportEvent::JobList { jobs } if jobs.is_empty() => saw_initial_empty_list = true,
            TransportEvent::FollowFrame(frame) => {
                let _ = journal.apply(&frame).expect("apply initial follow frame");
                if frame["type"] == "snapshot" {
                    saw_snapshot = true;
                }
            }
            TransportEvent::ModelCatalog(_)
            | TransportEvent::Host(_)
            | TransportEvent::StateObserved(_)
            | TransportEvent::StateObserveStatus { .. }
            | TransportEvent::ProjectionsSnapshot(_)
            | TransportEvent::ProjectionUpdated(_)
            | TransportEvent::ProjectionObserveStatus(_) => {}
            other => panic!("unexpected initial transport event: {other:?}"),
        }
    }

    enqueue_fixture_prompt(&transport, "job-real-start", "METIS_TEST_JOB_START").await;
    let job_id =
        await_real_job_start_and_identity(&mut events, &mut journal, &session_id, &runtime).await;

    transport
        .follow_job_output(job_id.clone(), None)
        .expect("enqueue FollowJobOutput");
    await_real_job_follow_output(&mut events, &mut journal, &job_id).await;

    transport.kill_job(job_id.clone()).expect("enqueue KillJob");
    await_real_job_kill_settlement(&mut events, &mut journal, &job_id).await;

    transport
        .kill_job(job_id.clone())
        .expect("enqueue already-finished KillJob");
    transport
        .kill_job("bash-does-not-exist")
        .expect("enqueue not-found KillJob");
    let (mut saw_already_finished, mut saw_not_found) = (false, false);
    let post_deadline = Instant::now() + Duration::from_secs(10);
    while !(saw_already_finished && saw_not_found) {
        assert!(
            Instant::now() < post_deadline,
            "timed out waiting for post-kill receipts"
        );
        match next_transport_event(&mut events, "post-kill receipts").await {
            TransportEvent::JobKillResult {
                job_id: id,
                outcome: JobKillOutcome::AlreadyFinished,
            } if id == job_id => saw_already_finished = true,
            TransportEvent::JobKillResult {
                job_id: id,
                outcome: JobKillOutcome::NotFound,
            } if id == "bash-does-not-exist" => saw_not_found = true,
            TransportEvent::FollowFrame(_)
            | TransportEvent::JobList { .. }
            | TransportEvent::Host(_)
            | TransportEvent::ModelCatalog(_)
            | TransportEvent::StateObserved(_)
            | TransportEvent::StateObserveStatus { .. }
            | TransportEvent::ProjectionsSnapshot(_)
            | TransportEvent::ProjectionUpdated(_)
            | TransportEvent::ProjectionObserveStatus(_) => {}
            other => panic!("unexpected post-kill event: {other:?}"),
        }
    }

    drop(events);
    transport.close_and_join();
    runtime.shutdown().expect("stop job fixture Host");
}
