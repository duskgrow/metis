//! Linux `systemd --user` lifecycle for the persistent Metis Host.
//!
//! The public entry point is deliberately small so the binary can own CLI
//! wiring and output formatting. Tests inject all filesystem, process, and Host
//! readiness boundaries; rendering and escaping do not perform IO.

use std::{
    env,
    fs::{self, OpenOptions, TryLockError},
    io::{self, Write as _},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, TryRecvError},
    thread,
    time::{Duration, Instant},
};

use clap::{Args, Subcommand};
use metis::{
    client::{DshClient, DshClientConfig},
    headless::{
        ConnectionReadError, HOST_HOME_NAME, HOST_LOCK_FILE_NAME, HostMode,
        open_existing_private_lock_file, read_connection_document,
    },
};
use miette::Diagnostic;
use thiserror::Error;

const UNIT_NAME: &str = "metis.service";
const MAX_SYSTEMCTL_OUTPUT_BYTES: usize = 16 * 1024;
const MAX_QUERY_ERROR_CHARS: usize = 240;
const SYSTEMCTL_TIMEOUT: Duration = Duration::from_secs(10);
const SYSTEMCTL_POLL_INTERVAL: Duration = Duration::from_millis(10);

/// Exit code used by `metis host` when another Host owns the state lock.
///
/// The binary must map `metis::Error::RuntimeAlreadyRunning` to this code.
pub const HOST_LOCK_CONFLICT_EXIT_CODE: u8 = 75;

/// Arguments for the `metis service` command.
#[derive(Debug, Args)]
pub struct ServiceArgs {
    /// Durable `METIS_HOME` override (the Host itself uses its `host` child)
    #[arg(long, value_name = "PATH")]
    pub home: Option<PathBuf>,
    #[command(subcommand)]
    pub command: ServiceCommand,
}

/// Operations on the current user's Metis unit.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Subcommand)]
pub enum ServiceCommand {
    /// Write the unit and enable login startup without starting it now
    Install,
    /// Report unit state separately from authenticated Host readiness
    Status,
    /// Start the installed unit through systemctl
    Start,
    /// Stop the installed unit through systemctl
    Stop,
    /// Restart the installed unit through systemctl
    Restart,
    /// Stop and disable only this unit, then remove its unit file
    Uninstall,
}

/// Result of a completed service operation.
#[derive(Debug, Eq, PartialEq)]
pub enum ServiceReport {
    Installed { unit_path: PathBuf },
    Status(ServiceStatus),
    Started,
    Stopped,
    Restarted,
    Uninstalled { unit_path: PathBuf },
}

/// Independent service-manager and Host views of the installation.
#[derive(Debug, Eq, PartialEq)]
pub struct ServiceStatus {
    pub unit: UnitStatus,
    pub host: HostStatus,
}

/// Whitelisted systemctl states, or bounded `query-error` diagnostics.
#[derive(Debug, Eq, PartialEq)]
pub struct UnitStatus {
    pub active: String,
    pub enabled: String,
}

/// Whether usable Host connection metadata was discovered.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HostDiscovery {
    NotFound,
    Found,
    Invalid,
}

/// Host state established independently of `systemctl is-active`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostStatus {
    pub discovery: HostDiscovery,
    /// True only after an authenticated `DshClient` connection reached `$events` ready.
    pub ready: bool,
    pub mode: Option<HostMode>,
    /// Sanitized diagnostic; connection URLs and launch tokens are never included.
    pub detail: Option<String>,
}

impl HostStatus {
    fn not_found() -> Self {
        Self {
            discovery: HostDiscovery::NotFound,
            ready: false,
            mode: None,
            detail: None,
        }
    }

    fn invalid(reason: impl Into<String>) -> Self {
        Self {
            discovery: HostDiscovery::Invalid,
            ready: false,
            mode: None,
            detail: Some(reason.into()),
        }
    }

    fn discovered(mode: HostMode, ready: bool, detail: Option<String>) -> Self {
        Self {
            discovery: HostDiscovery::Found,
            ready,
            mode: Some(mode),
            detail,
        }
    }
}

/// Service-management failures. Host probe failures are status data, not command failures.
#[derive(Debug, Error, Diagnostic)]
pub enum ServiceError {
    #[error("the user home directory is unavailable")]
    #[diagnostic(
        code(metis::service_home_unavailable),
        help("set METIS_HOME and XDG_CONFIG_HOME to absolute paths")
    )]
    HomeUnavailable,
    #[error("failed to locate the current Metis executable: {0}")]
    #[diagnostic(code(metis::service_locate))]
    LocateExecutable(#[source] io::Error),
    #[error("invalid service path `{}`: {reason}", .path.display())]
    #[diagnostic(
        code(metis::service_path),
        help("use absolute UTF-8 paths without unsupported control characters")
    )]
    InvalidPath { path: PathBuf, reason: &'static str },
    #[error("failed to {operation} `{}`: {source}", .path.display())]
    #[diagnostic(
        code(metis::service_io),
        help("check that the service and METIS_HOME directories are writable by this user")
    )]
    Io {
        operation: &'static str,
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to execute systemctl: {0}")]
    #[diagnostic(
        code(metis::service_systemctl_spawn),
        help("install systemd and ensure systemctl is available on PATH")
    )]
    SystemctlSpawn(#[source] io::Error),
    #[error("systemctl --user {operation} failed ({status}): {detail}")]
    #[diagnostic(
        code(metis::service_systemctl),
        help("check the user service manager and inspect this unit with journalctl --user-unit")
    )]
    SystemctlFailed {
        operation: String,
        status: String,
        detail: String,
    },
}

/// Execute a service command against the real user service manager.
///
/// The caller owns presentation of the returned report. This function does not
/// print connection metadata or write credentials into the unit.
pub fn run(args: ServiceArgs) -> Result<ServiceReport, ServiceError> {
    let executable = env::current_exe().map_err(ServiceError::LocateExecutable)?;
    let user_home = env::home_dir();
    let metis_home = args.home.or_else(|| {
        env::var_os("METIS_HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    });
    let metis_home = match metis_home {
        Some(path) => path,
        None => user_home
            .as_ref()
            .ok_or(ServiceError::HomeUnavailable)?
            .join(".metis"),
    };
    let config_home = env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| user_home.map(|home| home.join(".config")))
        .ok_or(ServiceError::HomeUnavailable)?;
    let unit_path = config_home.join("systemd/user").join(UNIT_NAME);

    let mut io = SystemFileSystem;
    let mut commands = SystemCommandRunner::new(SYSTEMCTL_TIMEOUT, SystemClock);
    let mut host = AuthenticatedHostProbe {
        timeout: Duration::from_secs(3),
    };
    execute_with(
        args.command,
        &executable,
        &metis_home,
        &unit_path,
        &mut io,
        &mut commands,
        &mut host,
    )
}

fn execute_with(
    command: ServiceCommand,
    executable: &Path,
    metis_home: &Path,
    unit_path: &Path,
    io: &mut dyn ServiceIo,
    commands: &mut dyn CommandRunner,
    host: &mut dyn HostProbe,
) -> Result<ServiceReport, ServiceError> {
    match command {
        ServiceCommand::Install => {
            require_absolute(executable)?;
            create_dir(io, metis_home)?;
            let metis_home = io
                .canonicalize(metis_home)
                .map_err(|source| ServiceError::Io {
                    operation: "canonicalize METIS_HOME at",
                    path: metis_home.to_owned(),
                    source,
                })?;
            require_absolute(&metis_home)?;
            let unit = render_unit(executable, &metis_home)?;
            let parent = unit_path
                .parent()
                .ok_or_else(|| ServiceError::InvalidPath {
                    path: unit_path.to_owned(),
                    reason: "the unit path has no parent directory",
                })?;
            create_dir(io, parent)?;
            io.atomic_write(unit_path, unit.as_bytes())
                .map_err(|source| ServiceError::Io {
                    operation: "atomically write",
                    path: unit_path.to_owned(),
                    source,
                })?;
            systemctl_checked(commands, &["daemon-reload"])?;
            systemctl_checked(commands, &["enable", UNIT_NAME])?;
            Ok(ServiceReport::Installed {
                unit_path: unit_path.to_owned(),
            })
        }
        ServiceCommand::Status => {
            let active = systemctl_state(commands, UnitQuery::Active)
                .unwrap_or_else(|error| query_error_text(&error));
            let enabled = systemctl_state(commands, UnitQuery::Enabled)
                .unwrap_or_else(|error| query_error_text(&error));
            Ok(ServiceReport::Status(ServiceStatus {
                unit: UnitStatus { active, enabled },
                host: host.probe(metis_home),
            }))
        }
        ServiceCommand::Start => {
            systemctl_checked(commands, &["start", UNIT_NAME])?;
            Ok(ServiceReport::Started)
        }
        ServiceCommand::Stop => {
            systemctl_checked(commands, &["stop", UNIT_NAME])?;
            Ok(ServiceReport::Stopped)
        }
        ServiceCommand::Restart => {
            systemctl_checked(commands, &["restart", UNIT_NAME])?;
            Ok(ServiceReport::Restarted)
        }
        ServiceCommand::Uninstall => {
            systemctl_checked(commands, &["disable", "--now", UNIT_NAME])?;
            match io.remove_file(unit_path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(source) => {
                    return Err(ServiceError::Io {
                        operation: "remove",
                        path: unit_path.to_owned(),
                        source,
                    });
                }
            }
            systemctl_checked(commands, &["daemon-reload"])?;
            Ok(ServiceReport::Uninstalled {
                unit_path: unit_path.to_owned(),
            })
        }
    }
}

fn create_dir(io: &mut dyn ServiceIo, path: &Path) -> Result<(), ServiceError> {
    io.create_dir_all(path).map_err(|source| ServiceError::Io {
        operation: "create directory",
        path: path.to_owned(),
        source,
    })
}

fn require_absolute(path: &Path) -> Result<(), ServiceError> {
    if path.is_absolute() {
        Ok(())
    } else {
        Err(ServiceError::InvalidPath {
            path: path.to_owned(),
            reason: "an absolute path is required",
        })
    }
}

fn render_unit(executable: &Path, metis_home: &Path) -> Result<String, ServiceError> {
    require_absolute(executable)?;
    require_absolute(metis_home)?;
    let executable = systemd_quote(path_text(executable)?, executable)?;
    let home = path_text(metis_home)?;
    let environment = systemd_quote(&format!("METIS_HOME={home}"), metis_home)?;
    Ok(format!(
        "[Unit]\n\
         Description=Metis persistent Host\n\
         StartLimitIntervalSec=60\n\
         StartLimitBurst=5\n\
         \n\
         [Service]\n\
         Type=simple\n\
         Environment={environment}\n\
         ExecStart={executable} host\n\
         Restart=on-failure\n\
         RestartSec=5s\n\
         RestartPreventExitStatus={HOST_LOCK_CONFLICT_EXIT_CODE}\n\
         StandardOutput=journal\n\
         StandardError=journal\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n"
    ))
}

fn path_text(path: &Path) -> Result<&str, ServiceError> {
    path.to_str().ok_or_else(|| ServiceError::InvalidPath {
        path: path.to_owned(),
        reason: "the path is not valid UTF-8",
    })
}

/// Quote one systemd configuration value, including its specifier escaping.
/// This is systemd syntax, not shell escaping; no shell interprets `ExecStart`.
fn systemd_quote(value: &str, path: &Path) -> Result<String, ServiceError> {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for character in value.chars() {
        match character {
            '%' => quoted.push_str("%%"),
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '\n' => quoted.push_str("\\n"),
            '\r' => quoted.push_str("\\r"),
            '\t' => quoted.push_str("\\t"),
            character if character.is_control() => {
                return Err(ServiceError::InvalidPath {
                    path: path.to_owned(),
                    reason: "the path contains an unsupported control character",
                });
            }
            character => quoted.push(character),
        }
    }
    quoted.push('"');
    Ok(quoted)
}

trait ServiceIo {
    fn create_dir_all(&mut self, path: &Path) -> io::Result<()>;
    fn canonicalize(&mut self, path: &Path) -> io::Result<PathBuf>;
    fn atomic_write(&mut self, path: &Path, contents: &[u8]) -> io::Result<()>;
    fn remove_file(&mut self, path: &Path) -> io::Result<()>;
}

struct SystemFileSystem;

impl ServiceIo for SystemFileSystem {
    fn create_dir_all(&mut self, path: &Path) -> io::Result<()> {
        fs::create_dir_all(path)
    }

    fn canonicalize(&mut self, path: &Path) -> io::Result<PathBuf> {
        fs::canonicalize(path)
    }

    fn atomic_write(&mut self, path: &Path, contents: &[u8]) -> io::Result<()> {
        let parent = path.parent().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "unit path has no parent")
        })?;
        let name = path.file_name().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "unit path has no file name")
        })?;
        for sequence in 0..100_u8 {
            let temporary = parent.join(format!(
                ".{}.{}.{}.tmp",
                name.to_string_lossy(),
                std::process::id(),
                sequence
            ));
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt as _;
                options.mode(0o644);
            }
            match options.open(&temporary) {
                Ok(mut file) => {
                    let result = (|| {
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::PermissionsExt as _;
                            file.set_permissions(fs::Permissions::from_mode(0o644))?;
                        }
                        file.write_all(contents)?;
                        file.sync_all()?;
                        drop(file);
                        fs::rename(&temporary, path)?;
                        fs::File::open(parent)?.sync_all()
                    })();
                    if result.is_err() {
                        let _ = fs::remove_file(&temporary);
                    }
                    return result;
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "could not allocate a temporary unit file",
        ))
    }

    fn remove_file(&mut self, path: &Path) -> io::Result<()> {
        fs::remove_file(path)
    }
}

#[derive(Debug, Eq, PartialEq)]
struct ProcessOutput {
    code: Option<i32>,
    stdout: String,
    stderr: String,
    stdout_truncated: bool,
    stderr_truncated: bool,
}

#[derive(Debug)]
enum CommandError {
    Spawn(io::Error),
    Timeout,
    Io(io::Error),
}

trait CommandRunner {
    fn run(&mut self, program: &Path, args: &[String]) -> Result<ProcessOutput, CommandError>;
}

trait CommandClock {
    fn now(&self) -> Instant;
    fn sleep(&mut self, duration: Duration);
}

struct SystemClock;

impl CommandClock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }

    fn sleep(&mut self, duration: Duration) {
        thread::sleep(duration);
    }
}

struct SystemCommandRunner<C> {
    timeout: Duration,
    poll_interval: Duration,
    clock: C,
}

impl<C: CommandClock> SystemCommandRunner<C> {
    fn new(timeout: Duration, clock: C) -> Self {
        Self {
            timeout,
            poll_interval: SYSTEMCTL_POLL_INTERVAL,
            clock,
        }
    }
}

impl<C: CommandClock> CommandRunner for SystemCommandRunner<C> {
    fn run(&mut self, program: &Path, args: &[String]) -> Result<ProcessOutput, CommandError> {
        let started = self.clock.now();
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(CommandError::Spawn)?;
        let stdout = child.stdout.take().expect("piped stdout is available");
        let stderr = child.stderr.take().expect("piped stderr is available");
        let stdout = spawn_output_reader(stdout);
        let stderr = spawn_output_reader(stderr);

        let code = wait_for_child(
            &mut child,
            &mut self.clock,
            started,
            self.timeout,
            self.poll_interval,
        )?;
        // A descendant can inherit a pipe after the direct child has been reaped.
        // Receive with the original deadline instead of joining a reader forever.
        let stdout = receive_output(
            &stdout,
            &mut self.clock,
            started,
            self.timeout,
            self.poll_interval,
        )?;
        let stderr = receive_output(
            &stderr,
            &mut self.clock,
            started,
            self.timeout,
            self.poll_interval,
        )?;
        Ok(ProcessOutput {
            code,
            stdout: String::from_utf8_lossy(&stdout.bytes).into_owned(),
            stderr: String::from_utf8_lossy(&stderr.bytes).into_owned(),
            stdout_truncated: stdout.truncated,
            stderr_truncated: stderr.truncated,
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ChildProgress {
    Running,
    Exited(Option<i32>),
}

trait ChildControl {
    fn try_wait_code(&mut self) -> io::Result<ChildProgress>;
    fn kill(&mut self) -> io::Result<()>;
    fn reap(&mut self) -> io::Result<()>;
}

impl ChildControl for Child {
    fn try_wait_code(&mut self) -> io::Result<ChildProgress> {
        self.try_wait().map(|status| match status {
            Some(status) => ChildProgress::Exited(status.code()),
            None => ChildProgress::Running,
        })
    }

    fn kill(&mut self) -> io::Result<()> {
        Child::kill(self)
    }

    fn reap(&mut self) -> io::Result<()> {
        Child::wait(self).map(|_| ())
    }
}

fn wait_for_child(
    child: &mut dyn ChildControl,
    clock: &mut dyn CommandClock,
    started: Instant,
    timeout: Duration,
    poll_interval: Duration,
) -> Result<Option<i32>, CommandError> {
    loop {
        if let ChildProgress::Exited(code) = child.try_wait_code().map_err(CommandError::Io)? {
            return Ok(code);
        }
        let elapsed = clock.now().saturating_duration_since(started);
        if elapsed >= timeout {
            // Reap even when kill reports a concurrent exit; otherwise the child
            // remains a zombie and its pipes can keep subsequent operations stuck.
            let killed = child.kill();
            let reaped = child.reap();
            killed.map_err(CommandError::Io)?;
            reaped.map_err(CommandError::Io)?;
            return Err(CommandError::Timeout);
        }
        clock.sleep(poll_interval.min(timeout.saturating_sub(elapsed)));
    }
}

struct BoundedOutput {
    bytes: Vec<u8>,
    truncated: bool,
}

fn spawn_output_reader(
    reader: impl io::Read + Send + 'static,
) -> Receiver<io::Result<BoundedOutput>> {
    let (sender, receiver) = mpsc::channel();
    let _reader = thread::spawn(move || {
        // Sending on the unbounded, single-item channel never waits for the
        // collector, including when a timeout has dropped the receiver.
        let _ = sender.send(read_bounded(reader));
    });
    receiver
}

fn read_bounded(mut reader: impl io::Read) -> io::Result<BoundedOutput> {
    let mut bytes = Vec::new();
    let mut truncated = false;
    let mut buffer = [0_u8; 8192];
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            return Ok(BoundedOutput { bytes, truncated });
        }
        let retained = count.min(MAX_SYSTEMCTL_OUTPUT_BYTES - bytes.len());
        bytes.extend_from_slice(&buffer[..retained]);
        truncated |= retained != count;
        // Keep draining after the retention limit so a prolific child cannot
        // fill its stdout/stderr pipe and deadlock while the parent waits.
    }
}

fn receive_output(
    receiver: &Receiver<io::Result<BoundedOutput>>,
    clock: &mut dyn CommandClock,
    started: Instant,
    timeout: Duration,
    poll_interval: Duration,
) -> Result<BoundedOutput, CommandError> {
    loop {
        match receiver.try_recv() {
            Ok(output) => return output.map_err(CommandError::Io),
            Err(TryRecvError::Empty) => {}
            Err(TryRecvError::Disconnected) => {
                return Err(CommandError::Io(io::Error::other(
                    "systemctl output reader stopped without a result",
                )));
            }
        }
        let elapsed = clock.now().saturating_duration_since(started);
        if elapsed >= timeout {
            return Err(CommandError::Timeout);
        }
        clock.sleep(poll_interval.min(timeout.saturating_sub(elapsed)));
    }
}

fn systemctl(
    commands: &mut dyn CommandRunner,
    args: &[&str],
) -> Result<ProcessOutput, ServiceError> {
    let mut full_args = Vec::with_capacity(args.len() + 1);
    full_args.push("--user".to_owned());
    full_args.extend(args.iter().map(|argument| (*argument).to_owned()));
    commands
        .run(Path::new("systemctl"), &full_args)
        .map_err(|error| {
            let operation = args.join(" ");
            match error {
                CommandError::Spawn(source) => ServiceError::SystemctlSpawn(source),
                CommandError::Timeout => ServiceError::SystemctlFailed {
                    operation,
                    status: "deadline exceeded".to_owned(),
                    detail: "systemctl did not finish within the execution deadline".to_owned(),
                },
                CommandError::Io(source) => ServiceError::SystemctlFailed {
                    operation,
                    status: format!("I/O error ({:?})", source.kind()),
                    detail: "failed to communicate with systemctl".to_owned(),
                },
            }
        })
}

fn systemctl_failure(args: &[&str], output: &ProcessOutput, detail: &str) -> ServiceError {
    let status = output.code.map_or_else(
        || "terminated by signal".to_owned(),
        |code| format!("exit code {code}"),
    );
    ServiceError::SystemctlFailed {
        operation: args.join(" "),
        status,
        detail: detail.to_owned(),
    }
}

fn systemctl_checked(commands: &mut dyn CommandRunner, args: &[&str]) -> Result<(), ServiceError> {
    let output = systemctl(commands, args)?;
    if output.code == Some(0) {
        return Ok(());
    }
    Err(systemctl_failure(
        args,
        &output,
        "systemctl returned an unsuccessful status",
    ))
}

#[derive(Clone, Copy)]
enum UnitQuery {
    Active,
    Enabled,
}

impl UnitQuery {
    fn argument(self) -> &'static str {
        match self {
            Self::Active => "is-active",
            Self::Enabled => "is-enabled",
        }
    }

    fn states(self) -> &'static [&'static str] {
        match self {
            Self::Active => &[
                "active",
                "inactive",
                "failed",
                "activating",
                "deactivating",
                "reloading",
                "maintenance",
            ],
            Self::Enabled => &[
                "enabled",
                "enabled-runtime",
                "linked",
                "linked-runtime",
                "alias",
                "static",
                "indirect",
                "generated",
                "transient",
                "disabled",
                "masked",
                "masked-runtime",
                "not-found",
            ],
        }
    }
}

fn systemctl_state(
    commands: &mut dyn CommandRunner,
    query: UnitQuery,
) -> Result<String, ServiceError> {
    let args = [query.argument(), UNIT_NAME];
    let output = systemctl(commands, &args)?;
    let failure = |detail| systemctl_failure(&args, &output, detail);
    if output.code.is_none() {
        return Err(failure("systemctl was terminated by a signal"));
    }
    if output.stdout_truncated || output.stderr_truncated {
        return Err(failure("systemctl output exceeded the capture limit"));
    }
    if !output.stderr.trim().is_empty() {
        return Err(failure("systemctl reported a service-manager error"));
    }
    let state = output.stdout.trim();
    if state.is_empty() {
        return Err(failure("systemctl returned an empty state"));
    }
    if !query.states().contains(&state) {
        return Err(failure("systemctl returned an unrecognized state"));
    }
    Ok(state.to_owned())
}

fn query_error_text(error: &ServiceError) -> String {
    let diagnostic = error.to_string();
    let mut text = String::from("query-error: ");
    let mut characters = diagnostic.chars();
    for character in characters.by_ref().take(MAX_QUERY_ERROR_CHARS) {
        text.push(if character.is_control() {
            ' '
        } else {
            character
        });
    }
    if characters.next().is_some() {
        text.push('…');
    }
    text
}

trait HostProbe {
    fn probe(&mut self, metis_home: &Path) -> HostStatus;
}

struct AuthenticatedHostProbe {
    timeout: Duration,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum HostLock {
    Free,
    Held,
}

/// Probe without retaining a lock: both outcomes release this file immediately.
fn host_lock(metis_home: &Path) -> Result<HostLock, String> {
    let path = metis_home.join(HOST_LOCK_FILE_NAME);
    let file = match open_existing_private_lock_file(&path, "the Host ownership lock") {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(HostLock::Free),
        Err(error) => {
            return Err(format!("cannot inspect the Host ownership lock: {error}"));
        }
    };
    let result = match file.try_lock() {
        Ok(()) => Ok(HostLock::Free),
        Err(TryLockError::WouldBlock) => Ok(HostLock::Held),
        Err(TryLockError::Error(error)) => {
            Err(format!("cannot probe the Host ownership lock: {error}"))
        }
    };
    drop(file);
    result
}

impl AuthenticatedHostProbe {
    fn probe_with(
        &self,
        metis_home: &Path,
        authenticate: impl FnOnce(&str, Duration) -> Result<(), String>,
    ) -> HostStatus {
        let metis_home = match fs::canonicalize(metis_home) {
            Ok(path) => path,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return HostStatus::not_found();
            }
            Err(error) => {
                return HostStatus::invalid(format!("cannot canonicalize METIS_HOME: {error}"));
            }
        };
        let snapshot = match ConnectionMetadata::read(&metis_home) {
            Ok(Some(snapshot)) => snapshot,
            Ok(None) => return HostStatus::not_found(),
            Err(reason) => return HostStatus::invalid(reason),
        };
        let mode = snapshot.mode;
        match host_lock(&metis_home) {
            Ok(HostLock::Held) => {}
            Ok(HostLock::Free) => {
                return HostStatus::discovered(
                    mode,
                    false,
                    Some("the Host ownership lock is not held".to_owned()),
                );
            }
            Err(reason) => return HostStatus::discovered(mode, false, Some(reason)),
        }

        if let Err(reason) = authenticate(&snapshot.auth_url, self.timeout) {
            return HostStatus::discovered(mode, false, Some(reason));
        }

        // Authentication alone does not identify the current owner of this home.
        // Recheck the exact publication and its lock before reporting readiness.
        if snapshot.is_current() {
            HostStatus::discovered(mode, true, None)
        } else {
            HostStatus::discovered(
                mode,
                false,
                Some(
                    "connection metadata or the Host ownership lock changed during authentication"
                        .to_owned(),
                ),
            )
        }
    }
}

impl HostProbe for AuthenticatedHostProbe {
    fn probe(&mut self, metis_home: &Path) -> HostStatus {
        self.probe_with(metis_home, |auth_url, timeout| {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|error| format!("cannot create the readiness executor: {error}"))?;
            let config = DshClientConfig {
                request_timeout: timeout,
                stream_open_timeout: timeout,
            };
            runtime
                .block_on(async {
                    let connected = DshClient::connect(auth_url, config).await?;
                    // Readiness was established by connect; shutdown failure does not revoke it.
                    let _ = connected.close().await;
                    Ok::<(), metis::client::ClientError>(())
                })
                .map_err(|error| format!("authenticated readiness probe failed: {error}"))
        })
    }
}

struct ConnectionMetadata {
    home: PathBuf,
    published: Vec<u8>,
    auth_url: String,
    mode: HostMode,
    pid: u32,
    instance: u32,
}

impl ConnectionMetadata {
    fn read(home: &Path) -> Result<Option<Self>, String> {
        let host_home = home.join(HOST_HOME_NAME);
        let document = match read_connection_document(&host_home) {
            Ok(document) => document,
            Err(ConnectionReadError::NotFound) => return Ok(None),
            Err(error) => return Err(error.reason()),
        };
        Ok(Some(Self {
            home: home.to_owned(),
            published: document.published,
            auth_url: document.auth_url,
            mode: document.mode,
            pid: document.pid,
            instance: document.instance,
        }))
    }

    fn is_current(&self) -> bool {
        Self::read(&self.home).is_ok_and(|current| {
            current.is_some_and(|current| {
                current.home == self.home
                    && current.published == self.published
                    && current.pid == self.pid
                    && current.instance == self.instance
            })
        }) && host_lock(&self.home).is_ok_and(|lock| lock == HostLock::Held)
    }
}

#[cfg(test)]
mod tests {
    use std::{
        cell::RefCell,
        collections::VecDeque,
        rc::Rc,
        sync::atomic::{AtomicU64, Ordering},
    };

    use metis::headless::{CONNECTION_FILE_NAME, SUPPORTED_HOST_PROTOCOL};

    use super::*;

    const EXECUTABLE: &str = "/opt/metis/bin/metis";
    const METIS_HOME: &str = "/state/metis";
    const UNIT_PATH: &str = "/config/systemd/user/metis.service";

    #[derive(Debug, Eq, PartialEq)]
    enum FakeEvent {
        Write(PathBuf),
        Remove(PathBuf),
        Systemctl(Vec<String>),
    }

    #[derive(Default)]
    struct FakeIo {
        events: Rc<RefCell<Vec<FakeEvent>>>,
        canonical_home: Option<PathBuf>,
        canonicalized: Vec<PathBuf>,
        created: Vec<PathBuf>,
        writes: Vec<(PathBuf, String)>,
        removed: Vec<PathBuf>,
    }

    impl ServiceIo for FakeIo {
        fn create_dir_all(&mut self, path: &Path) -> io::Result<()> {
            self.created.push(path.to_owned());
            Ok(())
        }

        fn canonicalize(&mut self, path: &Path) -> io::Result<PathBuf> {
            self.canonicalized.push(path.to_owned());
            Ok(self
                .canonical_home
                .clone()
                .unwrap_or_else(|| path.to_owned()))
        }

        fn atomic_write(&mut self, path: &Path, contents: &[u8]) -> io::Result<()> {
            self.events
                .borrow_mut()
                .push(FakeEvent::Write(path.to_owned()));
            self.writes.push((
                path.to_owned(),
                String::from_utf8(contents.to_vec()).expect("UTF-8 unit"),
            ));
            Ok(())
        }

        fn remove_file(&mut self, path: &Path) -> io::Result<()> {
            self.events
                .borrow_mut()
                .push(FakeEvent::Remove(path.to_owned()));
            self.removed.push(path.to_owned());
            Ok(())
        }
    }

    #[derive(Default)]
    struct FakeRunner {
        events: Rc<RefCell<Vec<FakeEvent>>>,
        calls: Vec<Vec<String>>,
        outputs: VecDeque<ProcessOutput>,
    }

    impl FakeRunner {
        fn with_outputs(outputs: impl IntoIterator<Item = ProcessOutput>) -> Self {
            Self {
                events: Rc::default(),
                calls: Vec::new(),
                outputs: outputs.into_iter().collect(),
            }
        }
    }

    impl CommandRunner for FakeRunner {
        fn run(&mut self, program: &Path, args: &[String]) -> Result<ProcessOutput, CommandError> {
            assert_eq!(program, Path::new("systemctl"));
            self.events
                .borrow_mut()
                .push(FakeEvent::Systemctl(args.to_vec()));
            self.calls.push(args.to_vec());
            Ok(self.outputs.pop_front().unwrap_or_else(|| output(0, "")))
        }
    }

    struct FakeHostProbe {
        status: HostStatus,
        calls: usize,
    }

    impl HostProbe for FakeHostProbe {
        fn probe(&mut self, metis_home: &Path) -> HostStatus {
            assert_eq!(metis_home, Path::new(METIS_HOME));
            self.calls += 1;
            self.status.clone()
        }
    }

    fn output(code: i32, stdout: &str) -> ProcessOutput {
        ProcessOutput {
            code: Some(code),
            stdout: stdout.to_owned(),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
        }
    }

    fn execute(
        command: ServiceCommand,
        io: &mut FakeIo,
        runner: &mut FakeRunner,
        host: &mut FakeHostProbe,
    ) -> Result<ServiceReport, ServiceError> {
        runner.events = Rc::clone(&io.events);
        execute_with(
            command,
            Path::new(EXECUTABLE),
            Path::new(METIS_HOME),
            Path::new(UNIT_PATH),
            io,
            runner,
            host,
        )
    }

    fn not_found_probe() -> FakeHostProbe {
        FakeHostProbe {
            status: HostStatus::not_found(),
            calls: 0,
        }
    }

    fn args(expected: &[&str]) -> Vec<String> {
        expected.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn unit_uses_absolute_executable_and_canonical_metis_home() {
        let unit = render_unit(
            Path::new("/opt/metis/bin/metis"),
            Path::new("/var/lib/metis"),
        )
        .expect("render unit");
        assert!(unit.contains("Environment=\"METIS_HOME=/var/lib/metis\"\n"));
        assert!(unit.contains("ExecStart=\"/opt/metis/bin/metis\" host\n"));
        assert!(!unit.contains("authUrl"));
        assert!(!unit.contains("token"));
        assert!(render_unit(Path::new("relative/metis"), Path::new(METIS_HOME)).is_err());
    }

    #[test]
    fn unit_defines_bounded_restart_policy_and_lock_exclusion() {
        let unit = render_unit(Path::new(EXECUTABLE), Path::new(METIS_HOME)).expect("render unit");
        assert!(unit.contains("Restart=on-failure\n"));
        assert!(unit.contains("RestartSec=5s\n"));
        assert!(unit.contains("StartLimitIntervalSec=60\n"));
        assert!(unit.contains("StartLimitBurst=5\n"));
        assert!(unit.contains("RestartPreventExitStatus=75\n"));
        assert!(unit.contains("StandardOutput=journal\n"));
        assert!(unit.contains("StandardError=journal\n"));
        assert!(unit.contains("WantedBy=default.target\n"));
    }

    #[test]
    fn unit_escapes_spaces_specifiers_quotes_and_backslashes() {
        let unit = render_unit(
            Path::new("/opt/Metis %i/bin/metis \"beta\"\\x"),
            Path::new("/home/a b/100%/metis"),
        )
        .expect("render escaped unit");
        assert!(unit.contains("ExecStart=\"/opt/Metis %%i/bin/metis \\\"beta\\\"\\\\x\" host\n"));
        assert!(unit.contains("Environment=\"METIS_HOME=/home/a b/100%%/metis\"\n"));
        assert!(!unit.contains("/opt/Metis %i/"));
    }

    #[test]
    fn install_writes_atomically_then_enables_without_starting() {
        let mut io = FakeIo {
            canonical_home: Some(PathBuf::from("/canonical/metis home")),
            ..FakeIo::default()
        };
        let mut runner = FakeRunner::default();
        let mut host = not_found_probe();
        let report = execute(ServiceCommand::Install, &mut io, &mut runner, &mut host)
            .expect("install service");

        assert_eq!(io.canonicalized, vec![PathBuf::from(METIS_HOME)]);
        assert_eq!(
            io.created,
            vec![
                PathBuf::from(METIS_HOME),
                Path::new(UNIT_PATH).parent().unwrap().to_owned(),
            ]
        );
        assert_eq!(io.writes.len(), 1);
        assert_eq!(io.writes[0].0, Path::new(UNIT_PATH));
        assert!(
            io.writes[0]
                .1
                .contains("Environment=\"METIS_HOME=/canonical/metis home\"")
        );
        assert_eq!(
            runner.calls,
            vec![
                args(&["--user", "daemon-reload"]),
                args(&["--user", "enable", UNIT_NAME]),
            ]
        );
        assert_eq!(
            *io.events.borrow(),
            vec![
                FakeEvent::Write(PathBuf::from(UNIT_PATH)),
                FakeEvent::Systemctl(args(&["--user", "daemon-reload"])),
                FakeEvent::Systemctl(args(&["--user", "enable", UNIT_NAME])),
            ]
        );
        assert_eq!(host.calls, 0);
        assert_eq!(
            report,
            ServiceReport::Installed {
                unit_path: PathBuf::from(UNIT_PATH)
            }
        );
    }

    #[test]
    fn start_stop_and_restart_only_use_systemctl_user() {
        for (command, operation) in [
            (ServiceCommand::Start, "start"),
            (ServiceCommand::Stop, "stop"),
            (ServiceCommand::Restart, "restart"),
        ] {
            let mut io = FakeIo::default();
            let mut runner = FakeRunner::default();
            let mut host = not_found_probe();
            execute(command, &mut io, &mut runner, &mut host).expect("lifecycle command");
            assert_eq!(runner.calls, vec![args(&["--user", operation, UNIT_NAME])]);
            assert!(runner.calls.iter().flatten().all(|arg| arg != "host"));
            assert_eq!(io.removed, Vec::<PathBuf>::new());
        }
    }

    #[test]
    fn uninstall_disables_only_this_unit_and_preserves_metis_home() {
        let mut io = FakeIo::default();
        let mut runner = FakeRunner::default();
        let mut host = not_found_probe();
        execute(ServiceCommand::Uninstall, &mut io, &mut runner, &mut host)
            .expect("uninstall service");

        assert_eq!(
            runner.calls,
            vec![
                args(&["--user", "disable", "--now", UNIT_NAME]),
                args(&["--user", "daemon-reload"]),
            ]
        );
        assert!(runner.calls.iter().flatten().all(|arg| arg != "host"));
        assert_eq!(
            *io.events.borrow(),
            vec![
                FakeEvent::Systemctl(args(&["--user", "disable", "--now", UNIT_NAME])),
                FakeEvent::Remove(PathBuf::from(UNIT_PATH)),
                FakeEvent::Systemctl(args(&["--user", "daemon-reload"])),
            ]
        );
        assert_eq!(io.removed, vec![PathBuf::from(UNIT_PATH)]);
        assert_eq!(io.created, Vec::<PathBuf>::new());
        assert_eq!(io.writes, Vec::<(PathBuf, String)>::new());
        assert_eq!(io.canonicalized, Vec::<PathBuf>::new());
    }

    #[test]
    fn status_keeps_unit_and_host_axes_independent() {
        let mut io = FakeIo::default();
        let mut runner = FakeRunner::with_outputs([output(0, "active\n"), output(1, "disabled\n")]);
        let mut host = FakeHostProbe {
            status: HostStatus::discovered(
                HostMode::Private,
                false,
                Some("authentication refused".to_owned()),
            ),
            calls: 0,
        };
        let report =
            execute(ServiceCommand::Status, &mut io, &mut runner, &mut host).expect("query status");

        assert_eq!(
            runner.calls,
            vec![
                args(&["--user", "is-active", UNIT_NAME]),
                args(&["--user", "is-enabled", UNIT_NAME]),
            ]
        );
        let ServiceReport::Status(status) = report else {
            panic!("status report expected");
        };
        assert_eq!(status.unit.active, "active");
        assert_eq!(status.unit.enabled, "disabled");
        assert_eq!(status.host.discovery, HostDiscovery::Found);
        assert!(!status.host.ready);
        assert_eq!(status.host.mode, Some(HostMode::Private));
        assert_eq!(host.calls, 1);
    }

    #[derive(Default)]
    struct HungChild {
        kills: usize,
        reaps: usize,
    }

    impl ChildControl for HungChild {
        fn try_wait_code(&mut self) -> io::Result<ChildProgress> {
            Ok(ChildProgress::Running)
        }

        fn kill(&mut self) -> io::Result<()> {
            self.kills += 1;
            Ok(())
        }

        fn reap(&mut self) -> io::Result<()> {
            self.reaps += 1;
            Ok(())
        }
    }

    struct FakeClock {
        now: Instant,
        sleeps: Vec<Duration>,
    }

    impl CommandClock for FakeClock {
        fn now(&self) -> Instant {
            self.now
        }

        fn sleep(&mut self, duration: Duration) {
            self.sleeps.push(duration);
            self.now += duration;
        }
    }

    #[test]
    fn timeout_kills_and_reaps_without_real_sleep() {
        let started = Instant::now();
        let mut clock = FakeClock {
            now: started,
            sleeps: Vec::new(),
        };
        let mut child = HungChild::default();
        let result = wait_for_child(
            &mut child,
            &mut clock,
            started,
            Duration::from_millis(200),
            Duration::from_millis(25),
        );

        assert!(matches!(result, Err(CommandError::Timeout)));
        assert_eq!(child.kills, 1);
        assert_eq!(child.reaps, 1);
        assert_eq!(
            clock.sleeps,
            vec![Duration::from_millis(25); 8],
            "the fake clock must reach the deadline deterministically"
        );
    }

    #[test]
    fn system_command_drains_and_bounds_both_pipes() {
        let stdout_chunk = "o".repeat(4096);
        let stderr_chunk = "e".repeat(4096);
        let script = format!(
            "i=0; while [ $i -lt 40 ]; do printf '%s' '{stdout_chunk}'; i=$((i + 1)); done; \
             i=0; while [ $i -lt 40 ]; do printf '%s' '{stderr_chunk}' >&2; i=$((i + 1)); done"
        );
        let args = vec!["-c".to_owned(), script];
        let mut runner = SystemCommandRunner::new(Duration::from_secs(5), SystemClock);
        let output = runner
            .run(Path::new("/bin/sh"), &args)
            .expect("run bounded-output child");

        assert_eq!(output.code, Some(0));
        assert_eq!(output.stdout.len(), 16 * 1024);
        assert_eq!(output.stderr.len(), 16 * 1024);
        assert!(output.stdout.bytes().all(|byte| byte == b'o'));
        assert!(output.stderr.bytes().all(|byte| byte == b'e'));
        assert!(output.stdout_truncated);
        assert!(output.stderr_truncated);
    }

    #[test]
    fn state_queries_accept_explicit_normal_nonzero_states() {
        let cases: &[(UnitQuery, i32, &[&str])] = &[
            (
                UnitQuery::Active,
                3,
                &[
                    "inactive",
                    "failed",
                    "activating",
                    "deactivating",
                    "reloading",
                    "maintenance",
                ],
            ),
            (
                UnitQuery::Enabled,
                1,
                &["disabled", "masked", "masked-runtime"],
            ),
            (UnitQuery::Enabled, 4, &["not-found"]),
        ];
        for &(query, code, states) in cases {
            for state in states {
                let mut runner = FakeRunner::with_outputs([output(code, &format!("{state}\n"))]);
                assert_eq!(
                    systemctl_state(&mut runner, query).expect("normal nonzero state"),
                    *state
                );
            }
        }
    }

    #[test]
    fn state_queries_reject_signal_empty_invalid_truncated_and_manager_failures() {
        let mut signal = output(0, "active\n");
        signal.code = None;
        let mut truncated = output(0, "active\n");
        truncated.stdout_truncated = true;
        let mut manager = output(1, "disabled\n");
        manager.stderr = "manager failed".to_owned();
        let cases = [
            (UnitQuery::Active, signal),
            (UnitQuery::Active, output(3, "\n")),
            (UnitQuery::Active, output(0, "active\nextra\n")),
            (UnitQuery::Active, truncated),
            (UnitQuery::Enabled, output(1, "not-a-state\n")),
            (UnitQuery::Enabled, manager),
        ];
        for (query, result) in cases {
            let mut runner = FakeRunner::with_outputs([result]);
            let error = systemctl_state(&mut runner, query).expect_err("invalid query result");
            assert!(matches!(error, ServiceError::SystemctlFailed { .. }));
        }
    }

    #[test]
    fn status_displays_bounded_query_errors_without_manager_output() {
        let mut signal = output(0, "active\n");
        signal.code = None;
        let mut manager = output(1, "disabled\n");
        manager.stderr = format!(
            "manager failed; authUrl=wss://invalid?token=connection-secret; {}",
            "x".repeat(4096)
        );
        let mut runner = FakeRunner::with_outputs([signal, manager]);
        let mut io = FakeIo::default();
        let mut host = not_found_probe();
        let report = execute(ServiceCommand::Status, &mut io, &mut runner, &mut host)
            .expect("status remains displayable");

        let ServiceReport::Status(status) = report else {
            panic!("status report expected");
        };
        for state in [&status.unit.active, &status.unit.enabled] {
            assert!(state.starts_with("query-error: "));
            assert!(state.len() <= 512);
            assert!(!state.contains("connection-secret"));
            assert!(!state.contains("authUrl"));
            assert_ne!(state, "unknown");
        }
        assert!(status.unit.active.contains("terminated by a signal"));
        assert!(status.unit.enabled.contains("service-manager error"));
        assert_eq!(host.calls, 1);
        assert_eq!(runner.calls.len(), 2);
    }

    #[test]
    fn checked_failures_do_not_echo_manager_output() {
        let mut failure = output(1, "connection-secret");
        failure.stderr = format!("authUrl=connection-secret-{}", "x".repeat(4096));
        let mut runner = FakeRunner::with_outputs([failure]);
        let error = systemctl_checked(&mut runner, &["start", UNIT_NAME])
            .expect_err("nonzero lifecycle command");
        let diagnostic = error.to_string();

        assert!(diagnostic.len() <= 512);
        assert!(!diagnostic.contains("connection-secret"));
        assert!(!diagnostic.contains("authUrl"));
    }

    static NEXT_DIRECTORY: AtomicU64 = AtomicU64::new(0);

    struct TestDirectory(PathBuf);

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn temporary_directory() -> TestDirectory {
        let sequence = NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed);
        let path = env::temp_dir().join(format!(
            "metis-service-test-{}-{sequence}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create service test directory");
        TestDirectory(path)
    }

    fn write_connection_value(home: &Path, value: &serde_json::Value) -> PathBuf {
        let host = home.join(HOST_HOME_NAME);
        fs::create_dir_all(&host).expect("create Host home");
        let path = host.join(CONNECTION_FILE_NAME);
        let mut published = serde_json::to_vec(value).expect("serialize connection");
        published.push(b'\n');
        fs::write(&path, published).expect("write connection");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mut permissions = fs::metadata(&path)
                .expect("connection metadata")
                .permissions();
            permissions.set_mode(0o600);
            fs::set_permissions(&path, permissions).expect("secure connection");
        }
        path
    }

    fn connection_fixture(pid: u32, instance: u32) -> serde_json::Value {
        serde_json::json!({
            "webUrl": "http://127.0.0.1:12345/",
            "authUrl": "http://127.0.0.1:12345/connect?token=test",
            "controlAddress": "127.0.0.1:12346",
            "protocol": SUPPORTED_HOST_PROTOCOL,
            "version": env!("CARGO_PKG_VERSION"),
            "pid": pid,
            "instance": instance,
            "mode": "service",
            "startedAt": 1,
        })
    }

    fn write_connection(home: &Path, pid: u32, instance: u32) -> PathBuf {
        write_connection_value(home, &connection_fixture(pid, instance))
    }

    fn hold_host_lock(home: &Path) -> fs::File {
        use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};

        let path = home.join(HOST_LOCK_FILE_NAME);
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(&path)
            .expect("open Host lock");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).expect("secure Host lock");
        file.try_lock().expect("acquire Host lock");
        file
    }

    #[test]
    fn authenticated_host_probe_rejects_authentication_failure() {
        let directory = temporary_directory();
        write_connection(&directory.0, 101, 7);
        let _lock = hold_host_lock(&directory.0);
        let probe = AuthenticatedHostProbe {
            timeout: Duration::from_millis(25),
        };
        let mut calls = 0;

        let status = probe.probe_with(&directory.0, |auth_url, timeout| {
            calls += 1;
            assert!(auth_url.ends_with("/connect?token=test"));
            assert_eq!(timeout, Duration::from_millis(25));
            Err("authentication refused".to_owned())
        });

        assert_eq!(calls, 1);
        assert_eq!(status.discovery, HostDiscovery::Found);
        assert!(!status.ready);
        assert_eq!(status.detail.as_deref(), Some("authentication refused"));
    }

    #[test]
    fn authenticated_host_probe_accepts_stable_authenticated_snapshot() {
        let directory = temporary_directory();
        write_connection(&directory.0, 101, 7);
        let _lock = hold_host_lock(&directory.0);
        let probe = AuthenticatedHostProbe {
            timeout: Duration::from_millis(25),
        };
        let mut calls = 0;

        let status = probe.probe_with(&directory.0, |_, _| {
            calls += 1;
            Ok(())
        });

        assert_eq!(calls, 1);
        assert!(status.ready);
        assert_eq!(status.discovery, HostDiscovery::Found);
        assert_eq!(status.mode, Some(HostMode::Service));
        assert_eq!(status.detail, None);
    }

    #[test]
    fn authenticated_host_probe_accepts_compatible_protocol_across_release_versions() {
        for (name, version) in [
            ("different-release", Some(serde_json::json!("9.9.9"))),
            ("omitted-release", None),
        ] {
            let directory = temporary_directory();
            let mut value = connection_fixture(101, 7);
            if let Some(version) = version {
                value["version"] = version;
            } else {
                value
                    .as_object_mut()
                    .expect("connection object")
                    .remove("version");
            }
            write_connection_value(&directory.0, &value);
            let _lock = hold_host_lock(&directory.0);
            let probe = AuthenticatedHostProbe {
                timeout: Duration::from_millis(25),
            };
            let mut calls = 0;

            let status = probe.probe_with(&directory.0, |_, _| {
                calls += 1;
                Ok(())
            });

            assert_eq!(calls, 1, "{name}");
            assert!(status.ready, "{name}");
            assert_eq!(status.discovery, HostDiscovery::Found, "{name}");
            assert_eq!(status.mode, Some(HostMode::Service), "{name}");
            assert_eq!(status.detail, None, "{name}");
        }
    }

    #[test]
    fn authenticated_host_probe_rejects_missing_wrong_and_nonnumeric_protocols() {
        for (name, protocol, expected_fragment) in [
            ("missing", None, "has no numeric protocol"),
            (
                "wrong-numeric",
                Some(serde_json::json!(SUPPORTED_HOST_PROTOCOL + 1)),
                "uses protocol 2",
            ),
            (
                "nonnumeric",
                Some(serde_json::json!("1")),
                "uses protocol non-numeric",
            ),
        ] {
            let directory = temporary_directory();
            let mut value = connection_fixture(101, 7);
            if let Some(protocol) = protocol {
                value["protocol"] = protocol;
            } else {
                value
                    .as_object_mut()
                    .expect("connection object")
                    .remove("protocol");
            }
            write_connection_value(&directory.0, &value);
            let _lock = hold_host_lock(&directory.0);
            let probe = AuthenticatedHostProbe {
                timeout: Duration::from_millis(25),
            };

            let status = probe.probe_with(&directory.0, |_, _| {
                panic!("{name}: incompatible Host must not be authenticated")
            });

            assert_eq!(status.discovery, HostDiscovery::Invalid, "{name}");
            assert!(!status.ready, "{name}");
            assert_eq!(status.mode, None, "{name}");
            let detail = status.detail.as_deref().expect("protocol diagnostic");
            assert!(
                detail.contains(expected_fragment),
                "{name}: expected `{expected_fragment}` in `{detail}`"
            );
            assert!(
                detail.contains(&format!("protocol {SUPPORTED_HOST_PROTOCOL}")),
                "{name}: expected supported protocol in `{detail}`"
            );
            assert!(
                !detail.contains("token=test"),
                "{name}: diagnostic leaked auth token: {detail}"
            );
        }
    }

    #[test]
    fn authenticated_host_probe_rejects_copied_connection_when_this_lock_is_free() {
        let source = temporary_directory();
        let target = temporary_directory();
        let source_connection = write_connection(&source.0, 101, 7);
        let _source_lock = hold_host_lock(&source.0);
        fs::create_dir_all(target.0.join(HOST_HOME_NAME)).expect("create target Host home");
        fs::copy(
            source_connection,
            target.0.join(HOST_HOME_NAME).join(CONNECTION_FILE_NAME),
        )
        .expect("copy valid connection to another root");
        drop(hold_host_lock(&target.0));
        let probe = AuthenticatedHostProbe {
            timeout: Duration::from_millis(25),
        };

        let status = probe.probe_with(&target.0, |_, _| {
            panic!("a free target lock must not start authentication")
        });

        assert_eq!(status.discovery, HostDiscovery::Found);
        assert!(!status.ready);
        assert_eq!(
            status.detail.as_deref(),
            Some("the Host ownership lock is not held")
        );
        // The free-lock probe must not become a reservation of its own.
        drop(hold_host_lock(&target.0));
    }

    #[test]
    fn authenticated_host_probe_rejects_connection_replacement_after_authentication() {
        let directory = temporary_directory();
        write_connection(&directory.0, 101, 7);
        let _lock = hold_host_lock(&directory.0);
        let probe = AuthenticatedHostProbe {
            timeout: Duration::from_millis(25),
        };
        let home = directory.0.clone();

        let status = probe.probe_with(&directory.0, move |_, _| {
            write_connection(&home, 101, 8);
            Ok(())
        });

        assert!(!status.ready);
        assert!(
            status
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("changed during authentication"))
        );
    }

    #[test]
    fn authenticated_host_probe_rejects_lock_release_after_authentication() {
        let directory = temporary_directory();
        write_connection(&directory.0, 101, 7);
        let mut lock = Some(hold_host_lock(&directory.0));
        let probe = AuthenticatedHostProbe {
            timeout: Duration::from_millis(25),
        };

        let status = probe.probe_with(&directory.0, move |_, _| {
            drop(lock.take());
            Ok(())
        });

        assert!(!status.ready);
        assert!(
            status
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("changed during authentication"))
        );
        // The post-authentication free-lock probe must also release immediately.
        drop(hold_host_lock(&directory.0));
    }

    #[test]
    fn authenticated_host_probe_rejects_wide_mode_and_symlinked_host_lock() {
        use std::os::unix::fs::{PermissionsExt as _, symlink};

        let directory = temporary_directory();
        write_connection(&directory.0, 101, 7);
        let lock_path = directory.0.join(HOST_LOCK_FILE_NAME);
        let probe = AuthenticatedHostProbe {
            timeout: Duration::from_millis(25),
        };

        // Wide 0644 host.lock must fail closed before authentication.
        fs::write(&lock_path, "").expect("write wide host.lock");
        fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o644))
            .expect("widen host.lock");
        let wide_status = probe.probe_with(&directory.0, |_, _| {
            panic!("wide-mode host.lock must not start authentication")
        });
        assert_eq!(wide_status.discovery, HostDiscovery::Found);
        assert!(!wide_status.ready);
        assert!(
            wide_status
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("cannot inspect the Host ownership lock")),
            "{wide_status:?}"
        );

        // Symlinked host.lock must also fail closed before authentication.
        fs::remove_file(&lock_path).expect("remove wide host.lock");
        let decoy = directory.0.join("lock-decoy");
        fs::write(&decoy, "").expect("write lock decoy");
        fs::set_permissions(&decoy, fs::Permissions::from_mode(0o600)).expect("secure decoy");
        symlink(&decoy, &lock_path).expect("symlink host.lock");
        let symlink_status = probe.probe_with(&directory.0, |_, _| {
            panic!("symlinked host.lock must not start authentication")
        });
        assert_eq!(symlink_status.discovery, HostDiscovery::Found);
        assert!(!symlink_status.ready);
        assert!(
            symlink_status
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("cannot inspect the Host ownership lock")),
            "{symlink_status:?}"
        );
    }

    #[test]
    fn filesystem_atomic_write_replaces_the_unit_without_temporaries() {
        use std::io::Read as _;

        let directory = temporary_directory();
        let unit = directory.0.join("metis.service");
        fs::write(&unit, b"first").expect("write old unit");
        let mut old_unit = fs::File::open(&unit).expect("open old unit");
        let mut io = SystemFileSystem;
        io.atomic_write(&unit, b"second").expect("atomic replace");

        let mut old_contents = String::new();
        old_unit
            .read_to_string(&mut old_contents)
            .expect("read old file description");
        assert_eq!(old_contents, "first");
        assert_eq!(fs::read(&unit).expect("read replacement"), b"second");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                fs::metadata(&unit)
                    .expect("unit metadata")
                    .permissions()
                    .mode()
                    & 0o777,
                0o644
            );
        }
        assert_eq!(
            fs::read_dir(&directory.0)
                .expect("list test directory")
                .count(),
            1
        );
    }

    #[test]
    fn filesystem_atomic_write_replaces_symlinks_without_touching_their_targets() {
        use std::os::unix::fs::symlink;

        let directory = temporary_directory();
        let unit = directory.0.join("metis.service");
        let target = directory.0.join("elsewhere.service");
        fs::write(&target, b"target").expect("write symlink target");
        symlink(&target, &unit).expect("symlink unit");
        let mut io = SystemFileSystem;

        io.atomic_write(&unit, b"replacement")
            .expect("replace unit symlink");

        assert!(
            !fs::symlink_metadata(&unit)
                .expect("replacement metadata")
                .file_type()
                .is_symlink()
        );
        assert_eq!(fs::read(&unit).expect("read replacement"), b"replacement");
        assert_eq!(fs::read(&target).expect("read symlink target"), b"target");
        assert_eq!(
            fs::read_dir(&directory.0)
                .expect("list test directory")
                .count(),
            2
        );
    }

    #[test]
    fn filesystem_atomic_write_cleans_up_when_replacement_fails() {
        let directory = temporary_directory();
        let unit = directory.0.join("metis.service");
        fs::create_dir(&unit).expect("create replacement obstacle");
        let mut io = SystemFileSystem;

        io.atomic_write(&unit, b"replacement")
            .expect_err("a regular file cannot replace a directory");

        assert!(unit.is_dir());
        assert_eq!(
            fs::read_dir(&directory.0)
                .expect("list test directory")
                .count(),
            1,
            "the failed temporary file must be removed"
        );
    }
}
