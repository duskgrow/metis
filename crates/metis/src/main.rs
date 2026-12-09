//! Command-line shell for `metis`.
//!
//! `--help` and `--version` are generated from the clap definitions.

use clap::{Args, Parser, Subcommand};
use std::{
    io::{self, Write},
    path::{Path, PathBuf},
    process::ExitCode,
    time::{Duration, SystemTime},
};
#[cfg(feature = "workbench")]
use std::{
    panic::{AssertUnwindSafe, catch_unwind, resume_unwind},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};
use tracing_subscriber::EnvFilter;

#[cfg(feature = "workbench")]
use gpui_kit::AppContext as _;

#[cfg(feature = "design-probe")]
mod design_probe;
#[cfg(target_os = "linux")]
mod service;
#[cfg(feature = "workbench")]
mod workbench;

#[cfg(target_os = "linux")]
const HOST_LOCK_CONFLICT_EXIT_CODE: u8 = service::HOST_LOCK_CONFLICT_EXIT_CODE;
#[cfg(not(target_os = "linux"))]
const HOST_LOCK_CONFLICT_EXIT_CODE: u8 = 75;

#[derive(Parser)]
#[command(version, about, long_about = None)]
struct Cli {
    /// Attach the workbench to a remote Host over SSH (e.g. `user@host` or an SSH config alias)
    #[arg(long, value_name = "TARGET")]
    remote: Option<String>,
    /// Remote `METIS_HOME` directory containing `host/connection.json` (defaults to `$HOME/.metis`)
    #[arg(long, value_name = "PATH", requires = "remote")]
    remote_home: Option<String>,
    /// Initial project directory to open on the target Host
    #[arg(long, value_name = "PATH")]
    project: Option<String>,
    #[command(subcommand)]
    command: Option<CliCommand>,
}

#[cfg(feature = "workbench")]
#[derive(Clone, Debug, Default, Eq, PartialEq)]
struct WorkbenchLaunchArgs {
    remote: Option<String>,
    remote_home: Option<String>,
    project: Option<String>,
}

impl Cli {
    fn validate_for_dispatch(&self) -> miette::Result<()> {
        if self.command.is_some()
            && (self.remote.is_some() || self.remote_home.is_some() || self.project.is_some())
        {
            return Err(miette::miette!(
                code = "metis::cli_flag_conflict",
                help = "omit the subcommand when launching the workbench with `--remote`, `--remote-home`, or `--project`",
                "`--remote`, `--remote-home`, and `--project` only apply when launching the workbench"
            ));
        }
        Ok(())
    }

    #[cfg(feature = "workbench")]
    fn into_workbench_args(self) -> WorkbenchLaunchArgs {
        WorkbenchLaunchArgs {
            remote: self.remote,
            remote_home: self.remote_home,
            project: self.project,
        }
    }
}

#[derive(Subcommand)]
enum CliCommand {
    #[command(
        name = "host",
        about = "Run a persistent Host without opening the workbench"
    )]
    Host(HostArgs),
    #[cfg(target_os = "linux")]
    #[command(
        name = "service",
        about = "Manage the current user's Metis Host service"
    )]
    Service(service::ServiceArgs),
    #[command(
        name = "work",
        about = "Manage local work ledger items, batches, and status"
    )]
    Work(Box<metis::work_cli::WorkArgs>),
    #[command(name = "__dsh-watchdog", hide = true)]
    DshWatchdog(WatchdogArgs),
    #[cfg(feature = "design-probe")]
    #[command(name = "__design-probe", hide = true)]
    DesignProbe(design_probe::DesignProbeArgs),
}

#[derive(Args)]
struct HostArgs {
    /// Host home override; defaults to the fixed host directory under `METIS_HOME`
    #[arg(long, value_name = "PATH")]
    home: Option<PathBuf>,
    /// Node.js executable; defaults to the packaged sibling executable
    #[arg(long, value_name = "PATH")]
    node: Option<PathBuf>,
    /// Metis Host entry point; defaults to the packaged lib/metis-host directory
    #[arg(long, value_name = "PATH")]
    host_entrypoint: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<HostCommand>,
}

#[derive(Subcommand)]
enum HostCommand {
    /// Stop the service or desktop-private Host that owns this Host home
    Stop(HostStopArgs),
}

#[derive(Args)]
struct HostStopArgs {
    /// Host home override; defaults to the fixed host directory under `METIS_HOME`
    #[arg(long, value_name = "PATH")]
    home: Option<PathBuf>,
}

#[derive(Args)]
struct WatchdogArgs {
    #[arg(long)]
    node: PathBuf,
    #[arg(long)]
    host: PathBuf,
    #[arg(long)]
    home: PathBuf,
}

fn main() -> ExitCode {
    init_tracing();
    #[cfg(windows)]
    if let Ok(current_exe) = std::env::current_exe() {
        cleanup_stale_windows_update_backups(&current_exe);
    }
    let result = run();
    let exit_code = termination_code(&result);
    if let Err(error) = result {
        if let Some(json_error) = error.downcast_ref::<metis::work_cli::JsonReportedError>() {
            eprintln!("{}", json_error.0.to_error_json());
        } else {
            eprintln!("Error: {error:?}");
        }
    }
    ExitCode::from(exit_code)
}

/// Best-effort cleanup of `<exe>.old` and `<exe>.old.<suffix>` files left by
/// Windows Rename-Aside updates once the previous process has exited.
#[cfg_attr(not(windows), allow(dead_code))]
fn cleanup_stale_windows_update_backups(current_exe: &Path) {
    let Some(parent) = current_exe.parent() else {
        return;
    };
    let Some(exe_name) = current_exe.file_name().and_then(|name| name.to_str()) else {
        return;
    };
    let old_exact = format!("{exe_name}.old");
    let old_prefix_dot = format!("{old_exact}.").to_ascii_lowercase();

    let Ok(entries) = std::fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let is_backup = name.eq_ignore_ascii_case(&old_exact)
            || name.to_ascii_lowercase().starts_with(&old_prefix_dot);
        if !is_backup {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
            continue;
        }
        // Ignore errors such as sharing violations if an older process is still exiting.
        let _ = std::fs::remove_file(&path);
    }
}

fn run() -> miette::Result<()> {
    let cli = Cli::parse();
    cli.validate_for_dispatch()?;
    match cli.command {
        Some(CliCommand::Host(args)) => run_host(args),
        #[cfg(target_os = "linux")]
        Some(CliCommand::Service(args)) => run_service(args),
        Some(CliCommand::Work(args)) => run_work(*args),
        Some(CliCommand::DshWatchdog(args)) => {
            metis::runtime::run_watchdog(&metis::runtime::WatchdogConfig {
                node_executable: args.node,
                host_entrypoint: args.host,
                home: args.home,
            })
            .map_err(Into::into)
        }
        #[cfg(feature = "design-probe")]
        Some(CliCommand::DesignProbe(args)) => design_probe::run(args),
        None => run_entrypoint(cli),
    }
}

fn termination_code(result: &miette::Result<()>) -> u8 {
    match result {
        Ok(()) => 0,
        Err(error)
            if matches!(
                error.downcast_ref::<metis::Error>(),
                Some(metis::Error::RuntimeAlreadyRunning { .. })
            ) =>
        {
            HOST_LOCK_CONFLICT_EXIT_CODE
        }
        Err(_) => 1,
    }
}

#[cfg(target_os = "linux")]
fn print_service_status(status: service::ServiceStatus) {
    use service::HostDiscovery;

    println!("unit.active={}", status.unit.active);
    println!("unit.enabled={}", status.unit.enabled);
    if let Some(exec_start) = status.unit.exec_start {
        println!("unit.execStart={exec_start}");
    }
    let discovery = match status.host.discovery {
        HostDiscovery::NotFound => "not-found",
        HostDiscovery::Found => "found",
        HostDiscovery::Invalid => "invalid",
    };
    println!("host.discovery={discovery}");
    println!("host.ready={}", status.host.ready);
    let mode = match status.host.mode {
        Some(metis::headless::HostMode::Service) => "service",
        Some(metis::headless::HostMode::Private) => "private",
        None => "none",
    };
    println!("host.mode={mode}");
    if let Some(version) = status.host.version {
        println!("host.version={version}");
    }
    if let Some(build_id) = status.host.build_id {
        println!("host.buildId={build_id}");
    }
    if let Some(pid) = status.host.pid {
        println!("host.pid={pid}");
    }
    if let Some(started_at) = status.host.started_at {
        println!("host.startedAt={started_at}");
    }
    if let Some(detail) = status.host.detail {
        println!("host.detail={detail}");
    }
    if let Some(upgrade) = status.last_upgrade {
        println!("upgrade.id={}", upgrade.id);
        println!("upgrade.status={}", upgrade.status.as_str());
        println!("upgrade.startedAt={}", upgrade.started_at);
        if let Some(finished_at) = upgrade.finished_at {
            println!("upgrade.finishedAt={finished_at}");
        }
        if let Some(from) = upgrade.from {
            println!("upgrade.from={}", from.summary());
        }
        if let Some(to) = upgrade.to {
            println!("upgrade.to={}", to.summary());
        }
        if let Some(backup_path) = upgrade.backup_path {
            println!("upgrade.backupPath={}", backup_path.display());
        }
        if let Some(error) = upgrade.error {
            println!("upgrade.error={error}");
        }
    }
}

#[cfg(target_os = "linux")]
fn run_service(args: service::ServiceArgs) -> miette::Result<()> {
    use service::ServiceReport;

    match service::run(args)? {
        ServiceReport::Installed { unit_path } => {
            println!("installed unit: {}", unit_path.display());
        }
        ServiceReport::Status(status) => print_service_status(status),
        ServiceReport::Started => println!("service started"),
        ServiceReport::Stopped => println!("service stopped"),
        ServiceReport::Restarted => println!("service restarted"),
        ServiceReport::Uninstalled { unit_path } => {
            println!("uninstalled unit: {}", unit_path.display());
        }
        ServiceReport::UpgradeDetached {
            upgrade_id,
            unit_name,
            target,
        } => {
            println!(
                "upgrade detached: id={upgrade_id} unit={unit_name} target={}",
                target.summary()
            );
            println!("check progress with: metis service status");
            println!("inspect logs with: journalctl --user-unit={unit_name} -n 50 --no-pager");
        }
        ServiceReport::Upgraded { record } => {
            println!(
                "service upgraded: id={} to={}",
                record.id,
                record
                    .to
                    .as_ref()
                    .map_or_else(|| "unknown".to_owned(), service::ReleaseRecord::summary)
            );
            if let Some(backup) = record.backup_path {
                println!("ledger backup: {}", backup.display());
            }
        }
        ServiceReport::RolledBack { record } => {
            println!(
                "service rolled back: id={} to={}",
                record.id,
                record
                    .to
                    .as_ref()
                    .map_or_else(|| "unknown".to_owned(), service::ReleaseRecord::summary)
            );
            if let Some(backup) = record.backup_path {
                println!("ledger backup: {}", backup.display());
            }
        }
    }
    Ok(())
}

fn run_host(args: HostArgs) -> miette::Result<()> {
    let HostArgs {
        home,
        node,
        host_entrypoint,
        command,
    } = args;
    if let Some(HostCommand::Stop(stop)) = command {
        return run_host_stop(home.or(stop.home));
    }
    let packaged = HostLayout::locate()?;
    let node_executable = node.unwrap_or(packaged.node_executable);
    let host_entrypoint = match host_entrypoint {
        Some(path) => path,
        None => packaged.host_entrypoint,
    };
    let (home, root_kind) = host_home(home)?;
    let async_runtime = tokio::runtime::Runtime::new().map_err(metis::Error::RuntimeExecutor)?;
    let mut signals = {
        let _runtime = async_runtime.enter();
        shutdown_signals().map_err(metis::Error::RuntimeSignal)?
    };
    let running = metis::headless::Headless::start_with_root(
        &metis::runtime::DshSupervisor::system(),
        &metis::headless::HeadlessConfig {
            runtime: metis::runtime::DshRuntimeConfig {
                metis_executable: packaged.executable,
                node_executable,
                host_entrypoint,
                home,
                startup_timeout: Duration::from_secs(30),
                shutdown_timeout: Duration::from_secs(15),
            },
            started_at: SystemTime::now(),
            poll_interval: Duration::from_millis(250),
        },
        root_kind,
    )?;
    let mut output = io::stdout().lock();
    writeln!(output, "{}", running.connection_file().display())
        .and_then(|()| output.flush())
        .map_err(|_| metis::Error::RuntimeOutputCapture)?;
    drop(output);
    async_runtime
        .block_on(running.wait(shutdown_signal(&mut signals)))
        .map_err(Into::into)
}

fn run_host_stop(home: Option<PathBuf>) -> miette::Result<()> {
    let (home, root_kind) = host_home(home)?;
    metis::headless::stop_with_root(
        &metis::runtime::SystemPlatform,
        &home,
        root_kind,
        Duration::from_secs(20),
    )?;
    Ok(())
}

fn run_work(args: metis::work_cli::WorkArgs) -> miette::Result<()> {
    let json_mode = args.json;
    let paths = resolve_work_paths(args.home.clone()).map_err(|error| {
        let cli_error = metis::work_cli::WorkCliError::Runtime {
            message: error.to_string(),
            help: "verify the Metis installation layout and `METIS_HOME` / `--home`".to_owned(),
        };
        if json_mode {
            miette::Report::from(metis::work_cli::JsonReportedError(cli_error))
        } else {
            miette::Report::from(cli_error)
        }
    })?;
    let mut output = io::stdout().lock();
    match metis::work_cli::run(args, paths, &mut output) {
        Ok(()) => Ok(()),
        Err(error) if json_mode => Err(metis::work_cli::JsonReportedError(error).into()),
        Err(error) => Err(error.into()),
    }
}

fn resolve_work_paths(home: Option<PathBuf>) -> metis::Result<metis::work_cli::WorkRuntimePaths> {
    let packaged = HostLayout::locate()?;
    let (host_home, root_kind) = host_home(home)?;
    let state_root = match root_kind {
        metis::headless::HostStateRoot::DedicatedHome => host_home.clone(),
        metis::headless::HostStateRoot::DedicatedParent => host_home
            .parent()
            .ok_or_else(installation_layout_error)?
            .to_path_buf(),
    };
    let bridge_entrypoint = packaged
        .host_entrypoint
        .with_file_name("work-cli-bridge.js");
    Ok(metis::work_cli::WorkRuntimePaths {
        state_root,
        host_home,
        node_executable: packaged.node_executable,
        bridge_entrypoint,
    })
}

fn host_home(home: Option<PathBuf>) -> metis::Result<(PathBuf, metis::headless::HostStateRoot)> {
    match home {
        Some(home) => Ok((home, metis::headless::HostStateRoot::DedicatedHome)),
        None => Ok((
            metis_home()?.join(metis::headless::HOST_HOME_NAME),
            metis::headless::HostStateRoot::DedicatedParent,
        )),
    }
}

struct HostLayout {
    executable: PathBuf,
    node_executable: PathBuf,
    host_entrypoint: PathBuf,
}

impl HostLayout {
    fn locate() -> metis::Result<Self> {
        let executable = std::env::current_exe().map_err(metis::Error::RuntimeLocate)?;
        Self::locate_from(executable)
    }

    fn locate_from(executable: PathBuf) -> metis::Result<Self> {
        Self::locate_from_with(executable, Path::is_file)
    }

    fn locate_from_with(
        executable: PathBuf,
        is_file: impl Fn(&Path) -> bool,
    ) -> metis::Result<Self> {
        let binary_directory = executable.parent().ok_or_else(installation_layout_error)?;
        let node_executable =
            binary_directory.join(if cfg!(windows) { "node.exe" } else { "node" });
        let host_entrypoint = binary_directory
            .parent()
            .ok_or_else(installation_layout_error)?
            .join("lib")
            .join("metis-host")
            .join("lib")
            .join("host.js");
        if is_file(&node_executable) && is_file(&host_entrypoint) {
            return Ok(Self {
                executable,
                node_executable,
                host_entrypoint,
            });
        }

        // Source builds do not have the archive's bin/lib layout. Bound the
        // ancestor search and require the actual built Host entry point.
        for ancestor in binary_directory.ancestors().take(6) {
            let source_entrypoint = ancestor
                .join("packages")
                .join("metis-host")
                .join("lib")
                .join("host.js");
            if is_file(&source_entrypoint) {
                return Ok(Self {
                    executable,
                    node_executable: PathBuf::from("node"),
                    host_entrypoint: source_entrypoint,
                });
            }
        }
        // Preserve the standard paths in the eventual spawn diagnostic when
        // neither a package nor a source checkout supplies the Host.
        Ok(Self {
            executable,
            node_executable,
            host_entrypoint,
        })
    }
}

#[cfg(feature = "workbench")]
fn workbench_session_config(
    args: WorkbenchLaunchArgs,
) -> miette::Result<metis::session_transport::LocalSessionConfig> {
    let local_state_root = metis_home()?;
    if let Some(target) = args.remote {
        let remote = metis::remote_ssh::RemoteSshConfig::new(target, args.remote_home).map_err(
            |error| {
                miette::miette!(
                    code = "metis::remote_ssh_config",
                    help = "pass a valid SSH host or `user@host` target without leading `-` or control characters",
                    "{error}"
                )
            },
        )?;
        return Ok(metis::session_transport::LocalSessionConfig::remote(
            remote,
            args.project,
            local_state_root,
            metis::client::DshClientConfig::default(),
            SystemTime::now(),
        ));
    }

    let packaged = HostLayout::locate()?;
    let project_path = if let Some(path) = args.project {
        Some(path)
    } else {
        let cwd = std::env::current_dir().map_err(metis::Error::RuntimeLocate)?;
        let utf8 = cwd.to_str().ok_or_else(|| {
            miette::miette!(
                code = "metis::project_path_not_utf8",
                help = "start Metis from a UTF-8 directory or pass `--project <PATH>`",
                "the current working directory is not valid UTF-8"
            )
        })?;
        Some(utf8.to_owned())
    };
    let home = local_state_root.join(metis::headless::HOST_HOME_NAME);
    Ok(metis::session_transport::LocalSessionConfig::local(
        metis::runtime::DshRuntimeConfig {
            metis_executable: packaged.executable,
            node_executable: packaged.node_executable,
            host_entrypoint: packaged.host_entrypoint,
            home,
            startup_timeout: Duration::from_secs(30),
            shutdown_timeout: Duration::from_secs(15),
        },
        project_path,
        metis::client::DshClientConfig::default(),
        SystemTime::now(),
    ))
}

fn metis_home() -> metis::Result<PathBuf> {
    match std::env::var_os("METIS_HOME") {
        Some(value) if !value.is_empty() => Ok(PathBuf::from(value)),
        _ => Ok(std::env::home_dir()
            .ok_or_else(|| {
                metis::Error::RuntimeLocate(io::Error::new(
                    io::ErrorKind::NotFound,
                    "the user home directory is unavailable",
                ))
            })?
            .join(".metis")),
    }
}

fn installation_layout_error() -> metis::Error {
    metis::Error::RuntimeLocate(io::Error::new(
        io::ErrorKind::NotFound,
        "the executable has no installation root",
    ))
}

#[cfg(unix)]
struct ShutdownSignals {
    interrupt: tokio::signal::unix::Signal,
    terminate: tokio::signal::unix::Signal,
}

#[cfg(windows)]
struct ShutdownSignals {
    interrupt: tokio::signal::windows::CtrlC,
}

#[cfg(unix)]
fn shutdown_signals() -> io::Result<ShutdownSignals> {
    Ok(ShutdownSignals {
        interrupt: tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?,
        terminate: tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?,
    })
}

#[cfg(windows)]
fn shutdown_signals() -> io::Result<ShutdownSignals> {
    Ok(ShutdownSignals {
        interrupt: tokio::signal::windows::ctrl_c()?,
    })
}

#[cfg(unix)]
async fn shutdown_signal(signals: &mut ShutdownSignals) -> io::Result<()> {
    tokio::select! {
        _ = signals.interrupt.recv() => Ok(()),
        _ = signals.terminate.recv() => Ok(()),
    }
}

#[cfg(windows)]
async fn shutdown_signal(signals: &mut ShutdownSignals) -> io::Result<()> {
    signals.interrupt.recv().await;
    Ok(())
}

#[cfg(feature = "workbench")]
fn run_entrypoint(cli: Cli) -> miette::Result<()> {
    run_workbench(cli.into_workbench_args())
}

#[cfg(not(feature = "workbench"))]
fn run_entrypoint(_cli: Cli) -> miette::Result<()> {
    Err(metis::Error::RuntimeUnavailable.into())
}

#[cfg(feature = "workbench")]
fn open_workbench_window(
    config: metis::session_transport::LocalSessionConfig,
    registry: metis::session_transport::LocalHostRegistry,
    cx: &mut gpui_kit::App,
) -> gpui_kit::Result<gpui_kit::WindowHandle<gpui_kit::base::Root>> {
    gpui_kit::open_window(gpui_kit::WindowOptions::default(), cx, move |window, cx| {
        let view = cx.new(|cx| {
            workbench::session::Workbench::cold_start_shared(config, &registry, window, cx)
        });
        view.update(cx, |this, cx| this.mount(window, cx));
        view
    })
    .map(|(window, _)| {
        window
            .downcast::<gpui_kit::base::Root>()
            .expect("Base Root")
    })
}

#[cfg(feature = "workbench")]
struct DesktopQuitProtocol {
    _window_closed: gpui_kit::Subscription,
    _app_quit: gpui_kit::Subscription,
}

#[cfg(feature = "workbench")]
impl DesktopQuitProtocol {
    fn new(
        closing: metis::session_transport::host_discovery::DesktopClosing,
        cx: &mut gpui_kit::App,
    ) -> Self {
        let window_closed = cx.on_window_closed({
            let closing = closing.clone();
            move |cx, _| {
                // Explicit quit keeps the final-window decision in this same UI
                // turn. A forwarded opener either happened first and left a live
                // window, or observes `closing` and refuses to create one.
                if cx.windows().is_empty() {
                    closing.close();
                    cx.quit();
                }
            }
        });
        let app_quit = cx.on_app_quit(move |_| {
            closing.close();
            async {}
        });
        Self {
            _window_closed: window_closed,
            _app_quit: app_quit,
        }
    }
}

#[cfg(feature = "workbench")]
fn open_forwarded_window<T>(
    closing: &metis::session_transport::host_discovery::DesktopClosing,
    cx: &mut gpui_kit::App,
    opener: impl FnOnce(&mut gpui_kit::App) -> gpui_kit::Result<T>,
) -> Result<T, String> {
    const CLOSING: &str = "the desktop is closing";
    if closing.is_closed() {
        return Err(CLOSING.to_owned());
    }
    let outcome = opener(cx).map_err(|error| error.to_string());
    if closing.is_closed() {
        Err(CLOSING.to_owned())
    } else {
        outcome
    }
}

#[cfg(feature = "workbench")]
fn open_desktop_window_request(
    template: &metis::session_transport::LocalSessionConfig,
    request: &metis::session_transport::host_discovery::DesktopWindowRequest,
    registry: metis::session_transport::LocalHostRegistry,
    closing: &metis::session_transport::host_discovery::DesktopClosing,
    cx: &mut gpui_kit::App,
) -> Result<gpui_kit::WindowHandle<gpui_kit::base::Root>, String> {
    let mut config = template.clone();
    config.project_path = Some(request.project_path().to_string_lossy().into_owned());
    open_forwarded_window(closing, cx, |cx| {
        open_workbench_window(config, registry, cx)
    })
}

#[cfg(feature = "workbench")]
fn desktop_diagnostic(
    error: metis::session_transport::host_discovery::DesktopInstanceError,
) -> miette::Report {
    error.into()
}

#[cfg(feature = "workbench")]
enum DesktopAcquireOutcome {
    Owner(Option<metis::session_transport::host_discovery::DesktopInstanceOwner>),
    Forwarded,
}

#[cfg(feature = "workbench")]
fn acquire_desktop_instance(
    session_config: &metis::session_transport::LocalSessionConfig,
) -> miette::Result<DesktopAcquireOutcome> {
    if session_config.is_remote() {
        // Remote SSH windows stay independent of the local `desktop.lock`
        // single-instance forwarder so they never collide with or forward into
        // a local Workbench window.
        return Ok(DesktopAcquireOutcome::Owner(None));
    }
    let project_path = session_config
        .project_path
        .as_deref()
        .map_or_default(PathBuf::from);
    match metis::session_transport::host_discovery::DesktopInstance::acquire_project(
        &session_config.local_state_root,
        &project_path,
        session_config.target.startup_timeout(),
    ) {
        Ok(metis::session_transport::host_discovery::DesktopInstance::Owner(owner)) => {
            Ok(DesktopAcquireOutcome::Owner(Some(owner)))
        }
        Ok(metis::session_transport::host_discovery::DesktopInstance::Forwarded) => {
            Ok(DesktopAcquireOutcome::Forwarded)
        }
        Err(error) => Err(desktop_diagnostic(error)),
    }
}

#[cfg(feature = "workbench")]
fn run_workbench(args: WorkbenchLaunchArgs) -> miette::Result<()> {
    use gpui_kit::init;

    #[cfg(target_os = "linux")]
    let application = {
        use gpui_kit::{GraphicalEnvironment, WindowingModes};

        // gpui reports the compositor as an untyped string; accept either casing until the
        // upstream API returns an enum.
        if GraphicalEnvironment::detect()
            .guess_compositor()
            .eq_ignore_ascii_case("headless")
        {
            return Err(metis::Error::DisplayUnavailable.into());
        }
        gpui_kit::platform::linux(WindowingModes::WAYLAND | WindowingModes::X11)
    };
    #[cfg(not(target_os = "linux"))]
    let application = gpui_kit::application();

    let session_config = workbench_session_config(args)?;
    let mut desktop_owner = match acquire_desktop_instance(&session_config)? {
        DesktopAcquireOutcome::Owner(owner) => owner,
        DesktopAcquireOutcome::Forwarded => return Ok(()),
    };
    let registry = metis::session_transport::LocalHostRegistry::default();
    let launching = Arc::new(AtomicBool::new(true));
    let launch_state = Arc::clone(&launching);
    let launch_thread = thread::current().id();
    let previous_hook = Arc::new(std::panic::take_hook());
    let launch_hook_state = Arc::clone(&launching);
    let launch_hook_previous = Arc::clone(&previous_hook);
    std::panic::set_hook(Box::new(move |info| {
        if !launch_hook_state.load(Ordering::Acquire) || thread::current().id() != launch_thread {
            launch_hook_previous(info);
        }
    }));

    let quit_mode = if desktop_owner.is_some() {
        gpui_kit::QuitMode::Explicit
    } else {
        gpui_kit::QuitMode::LastWindowClosed
    };
    let result = catch_unwind(AssertUnwindSafe(move || {
        application
            .with_assets(workbench::WorkbenchAssets)
            .with_quit_mode(quit_mode)
            .run(move |cx| {
                init(cx);
                let quit_protocol = desktop_owner.as_ref().map(|owner| {
                    DesktopQuitProtocol::new(owner.closing(), cx)
                });
                open_workbench_window(session_config.clone(), registry.clone(), cx)
                    .map(|_| ())
                    .expect("failed to open Metis workbench window");
                if let Some(mut owner) = desktop_owner.take() {
                    let closing = owner.closing();
                    let async_cx = cx.to_async();
                    cx.foreground_executor()
                        .spawn(async move {
                            // Subscriptions remain alive for the whole forwarding
                            // task, including the final close/quit notification.
                            let _quit_protocol = quit_protocol;
                            while let Some(request) = owner.next_window().await {
                                let registry = registry.clone();
                                let outcome = async_cx.update(|cx| {
                                    open_desktop_window_request(
                                        &session_config,
                                        &request,
                                        registry,
                                        &closing,
                                        cx,
                                    )
                                });
                                if let Err(error) = &outcome {
                                    tracing::warn!(%error, "failed to open a forwarded Metis window");
                                }
                                request.complete(outcome.map(|_| ()));
                            }
                        })
                        .detach();
                }
                launch_state.store(false, Ordering::Release);
            });
    }));
    std::panic::set_hook(Box::new(move |info| previous_hook(info)));

    match result {
        Ok(()) => Ok(()),
        Err(payload) if launching.load(Ordering::Acquire) => {
            let message = payload
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| payload.downcast_ref::<&str>().copied())
                .unwrap_or("GPUI failed with a non-string panic payload");
            Err(metis::Error::WorkbenchStartup(message.to_owned()).into())
        }
        Err(payload) => resume_unwind(payload),
    }
}

/// Logs always go to stderr; default level is `warn`, override with `RUST_LOG`.
fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .init();
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use clap::{CommandFactory as _, Parser as _};

    #[test]
    fn packaged_and_source_host_layouts_are_discovered() {
        let package = Path::new("package");
        let packaged_node =
            package
                .join("bin")
                .join(if cfg!(windows) { "node.exe" } else { "node" });
        let packaged_host = package
            .join("lib")
            .join("metis-host")
            .join("lib")
            .join("host.js");
        let packaged =
            super::HostLayout::locate_from_with(package.join("bin").join("metis"), |path| {
                path == packaged_node || path == packaged_host
            })
            .expect("packaged layout");
        assert_eq!(packaged.node_executable, packaged_node);
        assert_eq!(packaged.host_entrypoint, packaged_host);

        let source = Path::new("workspace/metis");
        let source_host = source
            .join("packages")
            .join("metis-host")
            .join("lib")
            .join("host.js");
        let layout = super::HostLayout::locate_from_with(
            source.join("target").join("debug").join("metis"),
            |path| path == source_host,
        )
        .expect("source layout");
        assert_eq!(layout.node_executable, PathBuf::from("node"));
        assert_eq!(layout.host_entrypoint, source_host);
    }

    #[test]
    fn host_stop_accepts_a_dedicated_home() {
        let cli = super::Cli::try_parse_from(["metis", "host", "stop", "--home", "host-home"])
            .expect("parse host stop");
        let Some(super::CliCommand::Host(args)) = cli.command else {
            panic!("host command was not parsed");
        };
        let Some(super::HostCommand::Stop(stop)) = args.command else {
            panic!("stop subcommand was not parsed");
        };
        assert_eq!(stop.home, Some(PathBuf::from("host-home")));
    }

    #[test]
    fn watchdog_subcommand_name_is_wired() {
        assert!(
            super::Cli::command()
                .find_subcommand(metis::runtime::WATCHDOG_COMMAND)
                .is_some()
        );
    }

    #[test]
    fn host_service_lock_conflict_uses_exit_code_75() {
        let result: miette::Result<()> = Err(metis::Error::RuntimeAlreadyRunning {
            home: PathBuf::from("host-home"),
        }
        .into());
        assert_eq!(super::termination_code(&result), 75);
    }

    #[test]
    fn host_service_ordinary_error_keeps_exit_code_1_and_miette_diagnostic() {
        let result: miette::Result<()> = Err(metis::Error::RuntimeUnavailable.into());
        assert_eq!(super::termination_code(&result), 1);
        let diagnostic = format!("{:?}", result.as_ref().expect_err("ordinary error"));
        assert!(
            diagnostic.contains("metis::runtime_unavailable"),
            "diagnostic code missing: {diagnostic}"
        );
        assert!(
            diagnostic.contains("run `metis host --home <PATH>`"),
            "diagnostic help missing: {diagnostic}"
        );
    }

    #[cfg(feature = "workbench")]
    #[test]
    fn desktop_release_error_preserves_its_miette_diagnostic() {
        let result = super::desktop_diagnostic(
            metis::session_transport::host_discovery::DesktopInstanceError::IncompatibleRelease {
                root: PathBuf::from("state"),
                version: "0.0.0".into(),
                current_version: env!("CARGO_PKG_VERSION"),
            },
        );
        assert!(
            result
                .downcast_ref::<metis::session_transport::host_discovery::DesktopInstanceError>()
                .is_some()
        );
        let diagnostic = format!("{result:?}");
        assert!(
            diagnostic.contains("metis::desktop_release_incompatible"),
            "diagnostic code missing: {diagnostic}"
        );
        assert!(
            diagnostic.contains("close the existing Metis desktop"),
            "diagnostic help missing: {diagnostic}"
        );
        assert!(
            !diagnostic.contains("close the old Metis desktop"),
            "diagnostic should not label an incompatible desktop as old: {diagnostic}"
        );
    }

    #[cfg(feature = "workbench")]
    #[test]
    fn desktop_release_error_redacts_unsafe_release_in_miette_diagnostic() {
        let secret = "desktop-final-diagnostic-secret";
        let result = super::desktop_diagnostic(
            metis::session_transport::host_discovery::DesktopInstanceError::IncompatibleRelease {
                root: PathBuf::from("state"),
                version: format!(
                    "0.0.0\r\nauthUrl=http://127.0.0.1/connect?token={secret}\x1b[31m"
                )
                .into(),
                current_version: env!("CARGO_PKG_VERSION"),
            },
        );
        let diagnostic = format!("{result:?}");
        assert!(diagnostic.contains("redacted"), "{diagnostic}");
        for leaked in [secret, "authUrl", "token"] {
            assert!(
                !diagnostic.contains(leaked),
                "diagnostic leaked {leaked:?}: {diagnostic}"
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn host_service_help_is_available_without_running_systemctl() {
        let Err(error) = super::Cli::try_parse_from(["metis", "service", "--help"]) else {
            panic!("service help should stop clap parsing");
        };
        assert_eq!(error.kind(), clap::error::ErrorKind::DisplayHelp);
        let help = error.to_string();
        assert!(help.contains("Usage: metis service"), "{help}");
        for command in [
            "install",
            "status",
            "start",
            "stop",
            "restart",
            "uninstall",
            "upgrade",
            "rollback",
        ] {
            assert!(help.contains(command), "missing {command} help: {help}");
        }
        assert!(
            !help.contains("apply-upgrade"),
            "apply-upgrade must stay hidden from user help: {help}"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn service_upgrade_rollback_and_hidden_apply_upgrade_cli_parse() {
        let cli = super::Cli::try_parse_from([
            "metis",
            "service",
            "--home",
            "/state/metis",
            "upgrade",
            "/tmp/release.tar.gz",
            "--detach",
            "--drain",
            "--drain-timeout",
            "90",
            "--force",
        ])
        .expect("parse service upgrade");
        match cli.command {
            Some(super::CliCommand::Service(args)) => {
                assert_eq!(args.home, Some(PathBuf::from("/state/metis")));
                assert_eq!(
                    args.command,
                    super::service::ServiceCommand::Upgrade(super::service::UpgradeArgs {
                        source: PathBuf::from("/tmp/release.tar.gz"),
                        detach: true,
                        drain: true,
                        drain_timeout: 90,
                        force: true,
                    })
                );
            }
            _ => panic!("expected service command"),
        }

        let cli =
            super::Cli::try_parse_from(["metis", "service", "rollback", "--detach", "--force"])
                .expect("parse service rollback");
        assert!(matches!(
            cli.command,
            Some(super::CliCommand::Service(super::service::ServiceArgs {
                command: super::service::ServiceCommand::Rollback(super::service::RollbackArgs {
                    detach: true,
                    force: true,
                }),
                ..
            }))
        ));

        let cli = super::Cli::try_parse_from([
            "metis",
            "service",
            "--home",
            "/state/metis",
            "apply-upgrade",
            "--upgrade-id",
            "20261209T050000Z-1",
            "--release-dir",
            "/state/metis/releases/r1",
            "--release-id",
            "r1",
            "--target-binary",
            "/state/metis/releases/r1/bin/metis",
            "--version",
            "0.2.0",
            "--build-id",
            "abc123",
            "--drain",
            "--drain-timeout",
            "30",
        ])
        .expect("parse hidden apply-upgrade");
        assert!(matches!(
            cli.command,
            Some(super::CliCommand::Service(super::service::ServiceArgs {
                command: super::service::ServiceCommand::ApplyUpgrade(_),
                ..
            }))
        ));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn host_not_ready_error_preserves_miette_diagnostic() {
        let result: miette::Result<()> = Err(super::service::ServiceError::HostNotReady {
            timeout_secs: 30,
            detail: "no live service Host connection metadata was published".to_owned(),
        }
        .into());
        assert_eq!(super::termination_code(&result), 1);
        let diagnostic = format!("{:?}", result.as_ref().expect_err("host not ready"));
        assert!(
            diagnostic.contains("metis::service_host_not_ready"),
            "missing diagnostic code: {diagnostic}"
        );
        assert!(
            diagnostic.contains("metis service status"),
            "missing diagnostic help: {diagnostic}"
        );
    }

    #[test]
    fn workbench_remote_and_project_flags_parse_and_reject_invalid_combinations() {
        let cli = super::Cli::try_parse_from([
            "metis",
            "--remote",
            "alice@devbox",
            "--remote-home",
            "/srv/metis",
            "--project",
            "/srv/repo",
        ])
        .expect("parse remote workbench flags");
        cli.validate_for_dispatch()
            .expect("remote workbench flags without subcommand are valid");
        assert!(cli.command.is_none());
        assert_eq!(cli.remote.as_deref(), Some("alice@devbox"));
        assert_eq!(cli.remote_home.as_deref(), Some("/srv/metis"));
        assert_eq!(cli.project.as_deref(), Some("/srv/repo"));

        let local_project =
            super::Cli::try_parse_from(["metis", "--project", "/tmp/work"]).expect("local project");
        local_project
            .validate_for_dispatch()
            .expect("local --project without subcommand is valid");
        assert!(local_project.remote.is_none());
        assert_eq!(local_project.project.as_deref(), Some("/tmp/work"));

        // `--remote-home` without `--remote` is rejected by clap.
        let Err(missing_remote) =
            super::Cli::try_parse_from(["metis", "--remote-home", "/srv/metis"])
        else {
            panic!("--remote-home requires --remote");
        };
        assert_eq!(
            missing_remote.kind(),
            clap::error::ErrorKind::MissingRequiredArgument
        );

        // Passing workbench flags together with a subcommand is rejected cleanly.
        for argv in [
            vec!["metis", "--remote", "alice@devbox", "host"],
            vec!["metis", "--project", "/tmp/work", "host"],
        ] {
            let parsed = super::Cli::try_parse_from(argv).expect("clap parses before dispatch");
            let err = parsed
                .validate_for_dispatch()
                .expect_err("subcommand + workbench flag must be rejected");
            let diagnostic = format!("{err:?}");
            assert!(
                diagnostic.contains("metis::cli_flag_conflict"),
                "missing conflict code: {diagnostic}"
            );
        }
    }

    #[cfg(all(feature = "workbench", unix))]
    fn real_workbench_config(
        root: &Path,
        project_path: &Path,
    ) -> metis::session_transport::LocalSessionConfig {
        let test_binary = std::env::current_exe().expect("locate forwarding test binary");
        let mut executable = None;
        for ancestor in test_binary.ancestors().take(10) {
            let candidate = ancestor.join("metis");
            if candidate != test_binary && candidate.is_file() {
                executable = Some(candidate);
                break;
            }
        }
        let layout = super::HostLayout::locate_from(
            executable.expect("normal Metis binary beside the forwarding test"),
        )
        .expect("locate source Host layout");
        metis::session_transport::LocalSessionConfig::local_path(
            metis::runtime::DshRuntimeConfig {
                metis_executable: layout.executable,
                node_executable: layout.node_executable,
                host_entrypoint: layout.host_entrypoint,
                home: root.join("state").join("host"),
                startup_timeout: std::time::Duration::from_secs(30),
                shutdown_timeout: std::time::Duration::from_secs(15),
            },
            project_path,
            metis::client::DshClientConfig::default(),
            std::time::UNIX_EPOCH,
        )
        .expect("UTF-8 test project path")
    }

    #[cfg(all(feature = "workbench", unix))]
    fn observe_host_project(
        home: &Path,
        project_path: &Path,
    ) -> (metis::client::Project, serde_json::Value) {
        let metadata: serde_json::Value = serde_json::from_slice(
            &std::fs::read(home.join(metis::headless::CONNECTION_FILE_NAME))
                .expect("read real Host connection metadata"),
        )
        .expect("parse real Host connection metadata");
        let auth_url = metadata["authUrl"]
            .as_str()
            .expect("real Host authentication URL")
            .to_owned();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("create Host observer runtime");
        let project = runtime.block_on(async {
            let client = metis::client::DshClient::connect(
                &auth_url,
                metis::client::DshClientConfig::default(),
            )
            .await
            .expect("connect to the real window Host");
            let project = client
                .open_project(project_path.to_str().expect("project path is UTF-8"))
                .await
                .expect("observe the real window project");
            client.close().await.expect("close Host observer");
            project
        });
        (project, metadata)
    }

    #[cfg(all(feature = "workbench", unix))]
    fn wait_for_host_project(
        visual: &mut gpui_kit::VisualTestContext,
        home: &Path,
        project_path: &Path,
    ) -> (metis::client::Project, serde_json::Value) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        loop {
            visual
                .executor()
                .advance_clock(std::time::Duration::from_millis(10));
            visual.run_until_parked();
            if home.join(metis::headless::CONNECTION_FILE_NAME).is_file() {
                let observed = observe_host_project(home, project_path);
                if !observed.0.recent_session_ids.is_empty() {
                    return observed;
                }
            }
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for the real Workbench project {}",
                project_path.display()
            );
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
    }

    #[cfg(all(feature = "workbench", unix))]
    fn process_running(pid: u32) -> bool {
        let pid = i32::try_from(pid).expect("Host PID fits in i32");
        !matches!(
            nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None),
            Err(nix::errno::Errno::ESRCH)
        )
    }

    #[cfg(all(feature = "workbench", unix))]
    fn assert_shared_host_lifecycle(
        mut first_visual: gpui_kit::VisualTestContext,
        mut second_visual: gpui_kit::VisualTestContext,
        owner: metis::session_transport::host_discovery::DesktopInstanceOwner,
        home: &Path,
        second_project: &Path,
        opened_second: &metis::client::Project,
        metadata: &serde_json::Value,
    ) {
        assert_eq!(
            std::fs::canonicalize(&opened_second.path).expect("canonical observed project"),
            std::fs::canonicalize(second_project).expect("canonical second project")
        );
        let host_pid = u32::try_from(metadata["pid"].as_u64().expect("Host PID"))
            .expect("Host PID fits in u32");
        let watchdog_pid = u32::try_from(metadata["instance"].as_u64().expect("watchdog PID"))
            .expect("watchdog PID fits in u32");

        // A distinct registry would leave the first window as the sole private
        // owner, so closing it would stop the Host beneath the second window.
        first_visual.update(|window, _| window.remove_window());
        first_visual.run_until_parked();
        second_visual.run_until_parked();
        let (shared_second, after_first_close) = observe_host_project(home, second_project);
        assert_eq!(shared_second.project_id, opened_second.project_id);
        assert_eq!(
            shared_second.recent_session_ids,
            opened_second.recent_session_ids
        );
        assert_eq!(after_first_close["pid"], metadata["pid"]);
        assert_eq!(after_first_close["instance"], metadata["instance"]);
        assert!(process_running(host_pid));
        assert!(process_running(watchdog_pid));

        second_visual.update(|window, cx| {
            window.remove_window();
            cx.shutdown();
        });
        drop(second_visual);
        drop(owner);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while home.join(metis::headless::CONNECTION_FILE_NAME).exists()
            || process_running(host_pid)
            || process_running(watchdog_pid)
        {
            assert!(
                std::time::Instant::now() < deadline,
                "timed out closing the shared real Host"
            );
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        drop(first_visual);
    }

    #[cfg(all(feature = "workbench", unix))]
    #[gpui_kit::test]
    fn desktop_forwarded_project_path_uses_second_cwd_and_shared_host(
        cx: &mut gpui_kit::TestAppContext,
    ) {
        use std::{sync::mpsc, thread, time::Duration};

        use gpui_kit::VisualTestContext;
        use metis::session_transport::host_discovery::DesktopInstance;

        let root = std::env::temp_dir().join(format!(
            "metis-desktop-gpui-project-path-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let first_project = root.join("first project");
        let second_project = root.join("second project 路径");
        std::fs::create_dir_all(&first_project).expect("create first project");
        std::fs::create_dir_all(&second_project).expect("create second project");
        let session_config = real_workbench_config(&root, &first_project);
        let home = session_config
            .local_runtime()
            .expect("local test runtime")
            .home
            .clone();
        let state_root = session_config.local_state_root.clone();
        let DesktopInstance::Owner(mut owner) =
            DesktopInstance::acquire_project(&state_root, &first_project, Duration::from_secs(1))
                .expect("acquire desktop owner")
        else {
            panic!("first desktop unexpectedly forwarded");
        };
        let registry = metis::session_transport::LocalHostRegistry::default();
        let closing = owner.closing();
        let (first_window, _protocol) = cx.update(|cx| {
            gpui_kit::init(cx);
            let protocol = super::DesktopQuitProtocol::new(closing.clone(), cx);
            let window = super::open_workbench_window(session_config.clone(), registry.clone(), cx)
                .expect("open first real Workbench window");
            (window, protocol)
        });
        let mut first_visual = VisualTestContext::from_window(first_window.into(), cx);
        wait_for_host_project(&mut first_visual, &home, &first_project);

        let (outcome_sender, outcome_receiver) = mpsc::channel();
        let caller = {
            let state_root = state_root.clone();
            let second_project = second_project.clone();
            thread::spawn(move || {
                let outcome = DesktopInstance::acquire_project(
                    &state_root,
                    &second_project,
                    Duration::from_secs(1),
                );
                let _ = outcome_sender.send(outcome);
            })
        };
        let request = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("create forwarding test runtime")
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(1), owner.next_window())
                    .await
                    .expect("forward request")
                    .expect("window request")
            });
        assert_eq!(request.project_path(), second_project.as_path());
        let second_window = first_visual
            .cx
            .update(|cx| {
                super::open_desktop_window_request(
                    &session_config,
                    &request,
                    registry.clone(),
                    &closing,
                    cx,
                )
            })
            .expect("open the forwarded real Workbench window");
        request.complete(Ok(()));
        let forwarded = outcome_receiver
            .recv_timeout(Duration::from_secs(2))
            .expect("forwarded desktop exits after opener acknowledgement");
        caller.join().expect("join forwarded desktop");
        assert!(matches!(forwarded, Ok(DesktopInstance::Forwarded)));

        let mut second_visual = VisualTestContext::from_window(second_window.into(), cx);
        let (opened_second, metadata) =
            wait_for_host_project(&mut second_visual, &home, &second_project);
        assert_shared_host_lifecycle(
            first_visual,
            second_visual,
            owner,
            &home,
            &second_project,
            &opened_second,
            &metadata,
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(feature = "workbench")]
    struct EmptyWorkbenchView;

    #[cfg(feature = "workbench")]
    impl gpui_kit::Render for EmptyWorkbenchView {
        fn render(
            &mut self,
            _: &mut gpui_kit::Window,
            _: &mut gpui_kit::Context<Self>,
        ) -> impl gpui_kit::IntoElement {
            gpui_kit::div()
        }
    }

    #[cfg(feature = "workbench")]
    #[gpui_kit::test]
    fn forwarded_window_is_rejected_after_gpui_last_window_close(
        cx: &mut gpui_kit::TestAppContext,
    ) {
        use std::{cell::Cell, rc::Rc, sync::mpsc, thread, time::Duration};

        use gpui_kit::{AppContext as _, VisualTestContext, WindowOptions};
        use metis::session_transport::host_discovery::{DesktopInstance, DesktopInstanceError};

        let root =
            std::env::temp_dir().join(format!("metis-desktop-gpui-close-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("create GPUI close test root");
        let first = DesktopInstance::acquire(&root, Duration::from_secs(1))
            .expect("acquire GPUI desktop owner");
        let DesktopInstance::Owner(mut owner) = first else {
            panic!("first desktop unexpectedly forwarded");
        };
        let closing = owner.closing();
        let (window, _protocol) = cx.update(|cx| {
            gpui_kit::init(cx);
            let protocol = super::DesktopQuitProtocol::new(closing.clone(), cx);
            let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |_, cx| {
                cx.new(|_| EmptyWorkbenchView)
            })
            .expect("open initial GPUI window");
            (window, protocol)
        });

        let (outcome_sender, outcome_receiver) = mpsc::channel();
        let caller = {
            let root = root.clone();
            thread::spawn(move || {
                let outcome = DesktopInstance::acquire(&root, Duration::from_secs(1));
                let _ = outcome_sender.send(outcome);
            })
        };
        let request = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("create forwarding test runtime")
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(1), owner.next_window())
                    .await
                    .expect("forward request before GPUI close")
                    .expect("window request")
            });

        let mut visual = VisualTestContext::from_window(window, cx);
        visual.update(|window, _| window.remove_window());
        visual.run_until_parked();
        assert!(closing.is_closed());

        let opener_called = Rc::new(Cell::new(false));
        let outcome = visual.cx.update(|cx| {
            super::open_forwarded_window(&closing, cx, |cx| {
                opener_called.set(true);
                gpui_kit::open_window(WindowOptions::default(), cx, |_, cx| {
                    cx.new(|_| EmptyWorkbenchView)
                })
                .map(|_| ())
            })
        });
        assert!(outcome.is_err());
        assert!(!opener_called.get());
        request.complete(outcome);
        let outcome = outcome_receiver
            .recv_timeout(Duration::from_secs(2))
            .expect("bounded GPUI close response");
        caller.join().expect("join GPUI close caller");
        assert!(matches!(
            outcome,
            Err(DesktopInstanceError::WindowOpen { .. })
        ));
        drop(owner);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_stale_windows_update_backups_removes_only_matching_regular_files() {
        let root = std::env::temp_dir().join(format!(
            "metis-windows-update-cleanup-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system clock after epoch")
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("create temp test dir");

        let current_exe = root.join("metis.exe");
        let old_exact = root.join("metis.exe.old");
        let old_pid = root.join("metis.exe.old.12345");
        let old_mixed_case = root.join("METIS.EXE.OLD.99");
        let unrelated_other = root.join("other.exe.old");
        let unrelated_suffix = root.join("metis.exe.oldish");
        let backup_dir = root.join("metis.exe.old.dir");

        std::fs::write(&current_exe, b"current").expect("write current exe");
        std::fs::write(&old_exact, b"old").expect("write exact backup");
        std::fs::write(&old_pid, b"old-pid").expect("write suffixed backup");
        std::fs::write(&old_mixed_case, b"old-case").expect("write mixed-case backup");
        std::fs::write(&unrelated_other, b"other").expect("write unrelated exe backup");
        std::fs::write(&unrelated_suffix, b"oldish").expect("write unrelated suffix");
        std::fs::create_dir_all(&backup_dir).expect("create backup-named dir");

        #[cfg(unix)]
        let (symlink_target, symlink_backup) = {
            let target = root.join("keep-target");
            let link = root.join("metis.exe.old.link");
            std::fs::write(&target, b"target").expect("write symlink target");
            std::os::unix::fs::symlink(&target, &link).expect("create backup-named symlink");
            (target, link)
        };

        super::cleanup_stale_windows_update_backups(&current_exe);

        assert!(!old_exact.exists(), "exact .old backup should be removed");
        assert!(!old_pid.exists(), "suffixed .old.<pid> should be removed");
        assert!(
            !old_mixed_case.exists(),
            "case-insensitive .old.<suffix> should be removed"
        );
        assert!(current_exe.exists(), "current executable must stay");
        assert!(unrelated_other.exists(), "other.exe.old must stay");
        assert!(unrelated_suffix.exists(), "metis.exe.oldish must stay");
        assert!(backup_dir.is_dir(), "directory matching .old.* must stay");
        #[cfg(unix)]
        {
            assert!(
                std::fs::symlink_metadata(&symlink_backup).is_ok(),
                "symlink matching .old.* must stay"
            );
            assert!(symlink_target.exists(), "symlink target must stay");
        }

        let _ = std::fs::remove_dir_all(&root);
    }
}
