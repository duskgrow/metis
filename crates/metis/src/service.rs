//! Linux `systemd --user` lifecycle for the persistent Metis Host.
//!
//! The public entry point is deliberately small so the binary can own CLI
//! wiring and output formatting. Tests inject all filesystem, process, Host
//! control, backup, staging, clock, and readiness boundaries; rendering and
//! escaping do not perform IO.

use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    ffi::OsStr,
    fs::{self, File, OpenOptions, TryLockError},
    io::{self, Write as _},
    os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _},
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, TryRecvError},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use clap::{Args, Subcommand};
use metis::{
    client::{
        DshClient, DshClientConfig, HostActivitySnapshot, PrepareRestartRequest,
        PrepareRestartResult,
    },
    headless::{
        ConnectionReadError, HOST_HOME_NAME, HOST_LOCK_FILE_NAME, HostMode, current_build_id,
        open_existing_private_lock_file, read_connection_document,
    },
};
use miette::Diagnostic;
use serde_json::{Value, json};
use thiserror::Error;

const UNIT_NAME: &str = "metis.service";
const MAX_SYSTEMCTL_OUTPUT_BYTES: usize = 16 * 1024;
const MAX_TAR_LISTING_BYTES: usize = 16 * 1024 * 1024;
const MAX_QUERY_ERROR_CHARS: usize = 240;
const MAX_EXEC_START_CHARS: usize = 512;
const SYSTEMCTL_TIMEOUT: Duration = Duration::from_secs(35);
const SYSTEMCTL_POLL_INTERVAL: Duration = Duration::from_millis(10);
const HOST_READY_TIMEOUT: Duration = Duration::from_secs(30);
const HOST_READY_POLL_INTERVAL: Duration = Duration::from_millis(200);
const DRAIN_POLL_INTERVAL: Duration = Duration::from_secs(1);
const DEFAULT_DRAIN_TIMEOUT_SECS: u64 = 60;
const HOST_CONTROL_RPC_TIMEOUT: Duration = Duration::from_secs(5);
const RELEASES_DIR_NAME: &str = "releases";
const WORK_DIR_NAME: &str = "work";
const LEDGER_FILE_NAME: &str = "ledger.db";
const BACKUPS_DIR_NAME: &str = "backups";
const DEPLOYMENT_FILE_NAME: &str = "deployment.json";
const LAST_UPGRADE_FILE_NAME: &str = "last-upgrade.json";
const UPGRADE_LOCK_FILE_NAME: &str = "upgrade.lock";
const RESTART_RECOVERY_FILE_NAME: &str = "restart-recovery.json";
const RELEASE_METADATA_FILE_NAME: &str = "release.json";
const MAX_SYMLINK_CHAIN_DEPTH: usize = 40;
const MAX_RETAINED_RELEASES: usize = 3;
const MAX_RETAINED_BACKUPS: usize = 10;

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

/// Arguments for `metis service upgrade`.
#[derive(Clone, Debug, Eq, PartialEq, Args)]
pub struct UpgradeArgs {
    /// Path to a `.tar.gz`/`.tgz` release archive or an extracted release directory
    #[arg(value_name = "SOURCE")]
    pub source: PathBuf,
    /// Run the upgrade asynchronously in a detached `systemd-run --user` oneshot unit
    #[arg(long)]
    pub detach: bool,
    /// Wait for the live Host to become quiescent before restarting
    #[arg(long)]
    pub drain: bool,
    /// Maximum seconds to wait for quiescence when `--drain` is set
    #[arg(long, value_name = "SEC", default_value_t = DEFAULT_DRAIN_TIMEOUT_SECS)]
    pub drain_timeout: u64,
    /// Proceed with the upgrade even if `--drain` times out while work is still active
    #[arg(long)]
    pub force: bool,
}

/// Arguments for `metis service rollback`.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Args)]
pub struct RollbackArgs {
    /// Run the rollback asynchronously in a detached `systemd-run --user` oneshot unit
    #[arg(long)]
    pub detach: bool,
    /// Proceed even if pre-restart Host RPC calls fail
    #[arg(long)]
    pub force: bool,
}

/// Internal arguments for `metis service apply-upgrade`, invoked by `--detach`.
#[derive(Clone, Debug, Eq, PartialEq, Args)]
pub struct ApplyUpgradeArgs {
    /// Unique operation identifier shared with `last-upgrade.json` and the transient unit
    #[arg(long)]
    pub upgrade_id: String,
    /// Staged release directory (or previous release root for rollback)
    #[arg(long, value_name = "PATH")]
    pub release_dir: PathBuf,
    /// Release identifier recorded in `deployment.json`
    #[arg(long)]
    pub release_id: String,
    /// Absolute path to the target `metis` binary written into `ExecStart`
    #[arg(long, value_name = "PATH")]
    pub target_binary: PathBuf,
    /// Optional release version from `release.json`
    #[arg(long)]
    pub version: Option<String>,
    /// Optional build id from `release.json`
    #[arg(long)]
    pub build_id: Option<String>,
    /// Wait for Host quiescence before restarting
    #[arg(long)]
    pub drain: bool,
    /// Maximum seconds to wait for quiescence when `--drain` is set
    #[arg(long, default_value_t = DEFAULT_DRAIN_TIMEOUT_SECS)]
    pub drain_timeout: u64,
    /// Proceed even if `--drain` times out or pre-restart RPC fails
    #[arg(long)]
    pub force: bool,
    /// Apply this operation as a rollback to the previous release
    #[arg(long)]
    pub rollback: bool,
}

/// Operations on the current user's Metis unit.
#[derive(Clone, Debug, Eq, PartialEq, Subcommand)]
pub enum ServiceCommand {
    /// Write the unit and enable login startup without starting it now
    Install,
    /// Report unit state separately from authenticated Host readiness
    Status,
    /// Start the installed unit through systemctl and wait for Host readiness
    Start,
    /// Stop the installed unit through systemctl
    Stop,
    /// Restart the installed unit through systemctl and wait for Host readiness
    Restart,
    /// Stop and disable only this unit, then remove its unit file
    Uninstall,
    /// Stage a versioned release, back up the ledger, snapshot sessions, and upgrade
    Upgrade(UpgradeArgs),
    /// Roll back `metis.service` to the previously deployed release
    Rollback(RollbackArgs),
    /// Internal entrypoint invoked by detached `systemd-run` upgrades and rollbacks
    #[command(name = "apply-upgrade", hide = true)]
    ApplyUpgrade(ApplyUpgradeArgs),
}

/// Result of a completed service operation.
#[derive(Debug, Eq, PartialEq)]
pub enum ServiceReport {
    Installed {
        unit_path: PathBuf,
    },
    Status(ServiceStatus),
    Started,
    Stopped,
    Restarted,
    Uninstalled {
        unit_path: PathBuf,
    },
    UpgradeDetached {
        upgrade_id: String,
        unit_name: String,
        target: ReleaseRecord,
    },
    Upgraded {
        record: UpgradeRecord,
    },
    RolledBack {
        record: UpgradeRecord,
    },
}

/// Independent service-manager and Host views of the installation.
#[derive(Debug, Eq, PartialEq)]
pub struct ServiceStatus {
    pub unit: UnitStatus,
    pub host: HostStatus,
    pub last_upgrade: Option<UpgradeRecord>,
}

/// Whitelisted systemctl states, or bounded `query-error` diagnostics.
#[derive(Debug, Eq, PartialEq)]
pub struct UnitStatus {
    pub active: String,
    pub enabled: String,
    pub exec_start: Option<String>,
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
    pub version: Option<String>,
    pub build_id: Option<String>,
    pub pid: Option<u32>,
    pub instance: Option<u32>,
    pub started_at: Option<String>,
    /// Sanitized diagnostic; connection URLs and launch tokens are never included.
    pub detail: Option<String>,
}

impl HostStatus {
    fn not_found() -> Self {
        Self {
            discovery: HostDiscovery::NotFound,
            ready: false,
            mode: None,
            version: None,
            build_id: None,
            pid: None,
            instance: None,
            started_at: None,
            detail: None,
        }
    }

    fn invalid(reason: impl Into<String>) -> Self {
        Self {
            discovery: HostDiscovery::Invalid,
            ready: false,
            mode: None,
            version: None,
            build_id: None,
            pid: None,
            instance: None,
            started_at: None,
            detail: Some(reason.into()),
        }
    }

    fn discovered(mode: HostMode, ready: bool, detail: Option<String>) -> Self {
        Self {
            discovery: HostDiscovery::Found,
            ready,
            mode: Some(mode),
            version: None,
            build_id: None,
            pid: None,
            instance: None,
            started_at: None,
            detail,
        }
    }

    fn discovered_live(
        mode: HostMode,
        version: String,
        build_id: Option<String>,
        pid: u32,
        instance: u32,
        started_at: String,
    ) -> Self {
        Self {
            discovery: HostDiscovery::Found,
            ready: true,
            mode: Some(mode),
            version: Some(version),
            build_id,
            pid: Some(pid),
            instance: Some(instance),
            started_at: Some(started_at),
            detail: None,
        }
    }
}

/// Deployed release pointer persisted in `<METIS_HOME>/host/deployment.json`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReleaseRecord {
    pub release_id: String,
    pub dir: PathBuf,
    pub binary: PathBuf,
    pub version: Option<String>,
    pub build_id: Option<String>,
    pub installed_at: String,
}

impl ReleaseRecord {
    /// Compact human-readable identifier for CLI status lines.
    #[must_use]
    pub fn summary(&self) -> String {
        let mut parts = vec![self.release_id.clone()];
        if let Some(version) = &self.version {
            parts.push(format!("v{version}"));
        }
        if let Some(build_id) = &self.build_id {
            parts.push(format!("build={build_id}"));
        }
        parts.join(" ")
    }

    fn to_json(&self) -> Value {
        json!({
            "releaseId": self.release_id,
            "dir": self.dir.to_string_lossy(),
            "binary": self.binary.to_string_lossy(),
            "version": self.version,
            "buildId": self.build_id,
            "installedAt": self.installed_at,
        })
    }

    fn from_json(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let release_id = object.get("releaseId")?.as_str()?.to_owned();
        let dir = PathBuf::from(object.get("dir")?.as_str()?);
        let binary = PathBuf::from(object.get("binary")?.as_str()?);
        let version = object
            .get("version")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let build_id = object
            .get("buildId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let installed_at = object.get("installedAt")?.as_str()?.to_owned();
        Some(Self {
            release_id,
            dir,
            binary,
            version,
            build_id,
            installed_at,
        })
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
struct DeploymentState {
    current: Option<ReleaseRecord>,
    previous: Option<ReleaseRecord>,
}

impl DeploymentState {
    fn to_json(&self) -> Value {
        json!({
            "current": self.current.as_ref().map(ReleaseRecord::to_json),
            "previous": self.previous.as_ref().map(ReleaseRecord::to_json),
        })
    }

    fn from_json(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let current = match object.get("current") {
            Some(Value::Null) | None => None,
            Some(item) => Some(ReleaseRecord::from_json(item)?),
        };
        let previous = match object.get("previous") {
            Some(Value::Null) | None => None,
            Some(item) => Some(ReleaseRecord::from_json(item)?),
        };
        Some(Self { current, previous })
    }
}

/// Lifecycle state persisted in `<METIS_HOME>/host/last-upgrade.json`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum UpgradeStatus {
    Running,
    Succeeded,
    RolledBack,
    Failed,
}

impl UpgradeStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::RolledBack => "rolled_back",
            Self::Failed => "failed",
        }
    }

    fn parse(text: &str) -> Option<Self> {
        match text {
            "running" => Some(Self::Running),
            "succeeded" => Some(Self::Succeeded),
            "rolled_back" => Some(Self::RolledBack),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// Audit record persisted in `<METIS_HOME>/host/last-upgrade.json`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeRecord {
    pub id: String,
    pub status: UpgradeStatus,
    pub started_at: String,
    pub finished_at: Option<String>,
    pub from: Option<ReleaseRecord>,
    pub to: Option<ReleaseRecord>,
    pub backup_path: Option<PathBuf>,
    pub error: Option<String>,
}

impl UpgradeRecord {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "status": self.status.as_str(),
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "from": self.from.as_ref().map(ReleaseRecord::to_json),
            "to": self.to.as_ref().map(ReleaseRecord::to_json),
            "backupPath": self.backup_path.as_ref().map(|path| path.to_string_lossy().into_owned()),
            "error": self.error,
        })
    }

    fn from_json(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let id = object.get("id")?.as_str()?.to_owned();
        let status = UpgradeStatus::parse(object.get("status")?.as_str()?)?;
        let started_at = object.get("startedAt")?.as_str()?.to_owned();
        let finished_at = object
            .get("finishedAt")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let from = match object.get("from") {
            Some(Value::Null) | None => None,
            Some(item) => Some(ReleaseRecord::from_json(item)?),
        };
        let to = match object.get("to") {
            Some(Value::Null) | None => None,
            Some(item) => Some(ReleaseRecord::from_json(item)?),
        };
        let backup_path = object
            .get("backupPath")
            .and_then(Value::as_str)
            .map(PathBuf::from);
        let error = object
            .get("error")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        Some(Self {
            id,
            status,
            started_at,
            finished_at,
            from,
            to,
            backup_path,
            error,
        })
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
    #[error("Metis service Host did not become ready within {timeout_secs}s: {detail}")]
    #[diagnostic(
        code(metis::service_host_not_ready),
        help(
            "inspect `metis service status` and `journalctl --user-unit=metis.service -n 50 --no-pager`"
        )
    )]
    HostNotReady { timeout_secs: u64, detail: String },
    #[error("another Metis service upgrade is already in progress (lock: `{}`)", .lock_path.display())]
    #[diagnostic(
        code(metis::service_upgrade_in_progress),
        help("wait for the active upgrade to finish and check `metis service status`")
    )]
    UpgradeInProgress { lock_path: PathBuf },
    #[error("a desktop-private Host currently holds `host.lock` for this METIS_HOME")]
    #[diagnostic(
        code(metis::service_private_host_active),
        help(
            "close the Metis desktop app so it releases `host.lock`, then retry the service upgrade"
        )
    )]
    PrivateHostActive,
    #[error("invalid release source `{}`: {reason}", .path.display())]
    #[diagnostic(
        code(metis::service_release_invalid),
        help(
            "pass a packaged `.tar.gz`/`.tgz` archive or an extracted release directory containing `bin/metis`, `bin/node`, and `lib/metis-host/(lib/)host.js`"
        )
    )]
    InvalidReleaseSource { path: PathBuf, reason: String },
    #[error("failed to {operation} release: {detail}")]
    #[diagnostic(
        code(metis::service_stage_failed),
        help(
            "verify the archive integrity, permissions, and available disk space under METIS_HOME/releases"
        )
    )]
    StagingFailed {
        operation: &'static str,
        detail: String,
    },
    #[error("failed to create a WAL-safe hot backup of `ledger.db`: {detail}")]
    #[diagnostic(
        code(metis::service_backup_failed),
        help(
            "verify that Node.js (`node:sqlite`) is executable and `<METIS_HOME>/work/backups` is writable"
        )
    )]
    BackupFailed { detail: String },
    #[error("Host control RPC `{operation}` failed: {detail}")]
    #[diagnostic(
        code(metis::service_host_control),
        help(
            "inspect `metis service status` or re-run with `--force` if the Host is unresponsive"
        )
    )]
    HostControl {
        operation: &'static str,
        detail: String,
    },
    #[error("timed out after {timeout_secs}s waiting for the Host to become idle: {activity}")]
    #[diagnostic(
        code(metis::service_drain_timeout),
        help(
            "wait for active work to finish, raise `--drain-timeout`, or re-run with `--force` to snapshot and resume active sessions across restart"
        )
    )]
    DrainTimeout { timeout_secs: u64, activity: String },
    #[error("no previous release is recorded for rollback")]
    #[diagnostic(
        code(metis::service_no_previous_release),
        help(
            "a previous release is recorded automatically after `metis service upgrade` completes"
        )
    )]
    NoPreviousRelease,
    #[error("recorded release binary `{}` is no longer present", .path.display())]
    #[diagnostic(
        code(metis::service_release_missing),
        help("stage a fresh release archive with `metis service upgrade <SOURCE>`")
    )]
    ReleaseMissing { path: PathBuf },
    #[error("failed to execute systemd-run: {0}")]
    #[diagnostic(
        code(metis::service_detach_spawn),
        help("ensure `systemd-run` is available on PATH or omit `--detach` to run inline")
    )]
    DetachSpawn(#[source] io::Error),
    #[error("failed to schedule detached upgrade unit `{unit_name}` ({status}): {detail}")]
    #[diagnostic(
        code(metis::service_detach_failed),
        help("check `systemctl --user status` or re-run without `--detach`")
    )]
    DetachFailed {
        unit_name: String,
        status: String,
        detail: String,
    },
    #[error("upgrade failed and was automatically rolled back to the previous release: {cause}")]
    #[diagnostic(
        code(metis::service_upgrade_rolled_back),
        help(
            "inspect `metis service status` and `journalctl --user-unit=metis.service -n 50 --no-pager` for why the new release failed to start"
        )
    )]
    UpgradeRolledBack { cause: String },
    #[error("upgrade failed ({cause}) and automatic rollback also failed: {rollback_error}")]
    #[diagnostic(
        code(metis::service_upgrade_rollback_failed),
        help(
            "inspect `metis service status`, `systemctl --user cat metis.service`, and `journalctl --user-unit=metis.service` immediately"
        )
    )]
    UpgradeRollbackFailed {
        cause: String,
        rollback_error: String,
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
    let mut host_control = DshHostControl {
        timeout: HOST_CONTROL_RPC_TIMEOUT,
    };
    let mut backuper = SqliteLedgerBackuper;
    let mut stager = SystemReleaseStager;
    let mut clock = SystemClock;
    let mut context = ServiceContext {
        executable: &executable,
        metis_home: &metis_home,
        unit_path: &unit_path,
        io: &mut io,
        commands: &mut commands,
        host: &mut host,
        host_control: &mut host_control,
        backuper: &mut backuper,
        stager: &mut stager,
        clock: &mut clock,
        ready_timeout: HOST_READY_TIMEOUT,
        ready_poll_interval: HOST_READY_POLL_INTERVAL,
        drain_poll_interval: DRAIN_POLL_INTERVAL,
    };
    execute_with(args.command, &mut context)
}

struct ServiceContext<'a> {
    executable: &'a Path,
    metis_home: &'a Path,
    unit_path: &'a Path,
    io: &'a mut dyn ServiceIo,
    commands: &'a mut dyn CommandRunner,
    host: &'a mut dyn HostProbe,
    host_control: &'a mut dyn HostControl,
    backuper: &'a mut dyn LedgerBackuper,
    stager: &'a mut dyn ReleaseStager,
    clock: &'a mut dyn CommandClock,
    ready_timeout: Duration,
    ready_poll_interval: Duration,
    drain_poll_interval: Duration,
}

fn execute_with(
    command: ServiceCommand,
    ctx: &mut ServiceContext<'_>,
) -> Result<ServiceReport, ServiceError> {
    match command {
        ServiceCommand::Install => execute_install(ctx),
        ServiceCommand::Status => Ok(execute_status(ctx)),
        ServiceCommand::Start => execute_start(ctx),
        ServiceCommand::Stop => {
            systemctl_checked(ctx.commands, &["stop", UNIT_NAME])?;
            Ok(ServiceReport::Stopped)
        }
        ServiceCommand::Restart => execute_restart(ctx),
        ServiceCommand::Uninstall => execute_uninstall(ctx),
        ServiceCommand::Upgrade(args) => execute_upgrade(&args, ctx),
        ServiceCommand::Rollback(args) => execute_rollback(args, ctx),
        ServiceCommand::ApplyUpgrade(args) => execute_apply_upgrade(args, ctx),
    }
}

fn execute_install(ctx: &mut ServiceContext<'_>) -> Result<ServiceReport, ServiceError> {
    require_absolute(ctx.executable)?;
    create_dir(ctx.io, ctx.metis_home)?;
    let metis_home = canonicalize_home(ctx.io, ctx.metis_home)?;
    let unit = render_unit(ctx.executable, &metis_home)?;
    write_unit_file(ctx.io, ctx.unit_path, &unit)?;
    systemctl_checked(ctx.commands, &["daemon-reload"])?;
    systemctl_checked(ctx.commands, &["enable", UNIT_NAME])?;
    Ok(ServiceReport::Installed {
        unit_path: ctx.unit_path.to_owned(),
    })
}

fn execute_status(ctx: &mut ServiceContext<'_>) -> ServiceReport {
    let active = systemctl_state(ctx.commands, UnitQuery::Active)
        .unwrap_or_else(|error| query_error_text(&error));
    let enabled = systemctl_state(ctx.commands, UnitQuery::Enabled)
        .unwrap_or_else(|error| query_error_text(&error));
    let exec_start = if enabled != "not-found"
        && !enabled.starts_with("query-error:")
        && !active.starts_with("query-error:")
    {
        systemctl_exec_start(ctx.commands)
    } else {
        None
    };
    let last_upgrade = read_last_upgrade(ctx.io, ctx.metis_home);
    ServiceReport::Status(ServiceStatus {
        unit: UnitStatus {
            active,
            enabled,
            exec_start,
        },
        host: ctx.host.probe(ctx.metis_home),
        last_upgrade,
    })
}

fn execute_start(ctx: &mut ServiceContext<'_>) -> Result<ServiceReport, ServiceError> {
    systemctl_checked(ctx.commands, &["start", UNIT_NAME])?;
    wait_for_host_ready(
        ctx.metis_home,
        ctx.host,
        ctx.clock,
        ctx.ready_timeout,
        ctx.ready_poll_interval,
        &HostReadyExpectation::default(),
    )?;
    Ok(ServiceReport::Started)
}

fn execute_restart(ctx: &mut ServiceContext<'_>) -> Result<ServiceReport, ServiceError> {
    let before = ctx.host.probe(ctx.metis_home);
    let previous_identity = if before.ready && before.mode == Some(HostMode::Service) {
        before.pid.zip(before.instance)
    } else {
        None
    };
    systemctl_checked(ctx.commands, &["restart", UNIT_NAME])?;
    wait_for_host_ready(
        ctx.metis_home,
        ctx.host,
        ctx.clock,
        ctx.ready_timeout,
        ctx.ready_poll_interval,
        &HostReadyExpectation {
            previous_identity,
            expected_build_id: None,
        },
    )?;
    Ok(ServiceReport::Restarted)
}

fn execute_uninstall(ctx: &mut ServiceContext<'_>) -> Result<ServiceReport, ServiceError> {
    systemctl_checked(ctx.commands, &["disable", "--now", UNIT_NAME])?;
    match ctx.io.remove_file(ctx.unit_path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(source) => {
            return Err(ServiceError::Io {
                operation: "remove",
                path: ctx.unit_path.to_owned(),
                source,
            });
        }
    }
    systemctl_checked(ctx.commands, &["daemon-reload"])?;
    Ok(ServiceReport::Uninstalled {
        unit_path: ctx.unit_path.to_owned(),
    })
}

fn execute_upgrade(
    args: &UpgradeArgs,
    ctx: &mut ServiceContext<'_>,
) -> Result<ServiceReport, ServiceError> {
    require_absolute(ctx.executable)?;
    create_dir(ctx.io, ctx.metis_home)?;
    let metis_home = canonicalize_home(ctx.io, ctx.metis_home)?;
    let host_dir = metis_home.join(HOST_HOME_NAME);
    create_dir(ctx.io, &host_dir)?;
    let lock = ctx
        .io
        .acquire_upgrade_lock(&upgrade_lock_path(&metis_home))?;

    let wall_now = ctx.clock.wall_time();
    let upgrade_id = generate_upgrade_id(wall_now);
    let staged = ctx.stager.stage(&args.source, &metis_home, wall_now)?;

    let apply_args = ApplyUpgradeArgs {
        upgrade_id: upgrade_id.clone(),
        release_dir: staged.dir.clone(),
        release_id: staged.release_id.clone(),
        target_binary: staged.binary.clone(),
        version: staged.version.clone(),
        build_id: staged.build_id.clone(),
        drain: args.drain,
        drain_timeout: args.drain_timeout,
        force: args.force,
        rollback: false,
    };

    if args.detach {
        let from = resolve_current_release(
            ctx.io,
            ctx.commands,
            ctx.unit_path,
            &metis_home,
            None,
            wall_now,
        );
        let mut running_record = UpgradeRecord {
            id: upgrade_id.clone(),
            status: UpgradeStatus::Running,
            started_at: format_utc_iso(wall_now),
            finished_at: None,
            from,
            to: Some(staged.clone()),
            backup_path: None,
            error: None,
        };
        write_last_upgrade(ctx.io, &metis_home, &running_record)?;
        // Release the lock before spawning the detached unit so `apply-upgrade` can acquire it.
        drop(lock);
        let unit_name =
            match spawn_detached_upgrade(ctx.commands, ctx.executable, &metis_home, &apply_args) {
                Ok(unit_name) => unit_name,
                Err(error) => {
                    finalize_failed_record(
                        ctx.io,
                        ctx.clock,
                        &metis_home,
                        &mut running_record,
                        &error,
                    );
                    return Err(error);
                }
            };
        return Ok(ServiceReport::UpgradeDetached {
            upgrade_id,
            unit_name,
            target: staged,
        });
    }

    apply_upgrade_locked(lock, apply_args, &metis_home, ctx)
}

fn execute_rollback(
    args: RollbackArgs,
    ctx: &mut ServiceContext<'_>,
) -> Result<ServiceReport, ServiceError> {
    require_absolute(ctx.executable)?;
    create_dir(ctx.io, ctx.metis_home)?;
    let metis_home = canonicalize_home(ctx.io, ctx.metis_home)?;
    let host_dir = metis_home.join(HOST_HOME_NAME);
    create_dir(ctx.io, &host_dir)?;
    let lock = ctx
        .io
        .acquire_upgrade_lock(&upgrade_lock_path(&metis_home))?;

    let deployment = read_deployment(ctx.io, &metis_home);
    let previous = deployment.previous.ok_or(ServiceError::NoPreviousRelease)?;
    require_absolute(&previous.binary)?;
    if !ctx.io.is_file(&previous.binary) {
        return Err(ServiceError::ReleaseMissing {
            path: previous.binary,
        });
    }

    let wall_now = ctx.clock.wall_time();
    let upgrade_id = generate_upgrade_id(wall_now);
    let apply_args = ApplyUpgradeArgs {
        upgrade_id: upgrade_id.clone(),
        release_dir: previous.dir.clone(),
        release_id: previous.release_id.clone(),
        target_binary: previous.binary.clone(),
        version: previous.version.clone(),
        build_id: previous.build_id.clone(),
        drain: false,
        drain_timeout: DEFAULT_DRAIN_TIMEOUT_SECS,
        force: args.force,
        rollback: true,
    };

    if args.detach {
        let mut running_record = UpgradeRecord {
            id: upgrade_id.clone(),
            status: UpgradeStatus::Running,
            started_at: format_utc_iso(wall_now),
            finished_at: None,
            from: deployment.current,
            to: Some(previous.clone()),
            backup_path: None,
            error: None,
        };
        write_last_upgrade(ctx.io, &metis_home, &running_record)?;
        drop(lock);
        let unit_name =
            match spawn_detached_upgrade(ctx.commands, ctx.executable, &metis_home, &apply_args) {
                Ok(unit_name) => unit_name,
                Err(error) => {
                    finalize_failed_record(
                        ctx.io,
                        ctx.clock,
                        &metis_home,
                        &mut running_record,
                        &error,
                    );
                    return Err(error);
                }
            };
        return Ok(ServiceReport::UpgradeDetached {
            upgrade_id,
            unit_name,
            target: previous,
        });
    }

    apply_upgrade_locked(lock, apply_args, &metis_home, ctx)
}

fn execute_apply_upgrade(
    args: ApplyUpgradeArgs,
    ctx: &mut ServiceContext<'_>,
) -> Result<ServiceReport, ServiceError> {
    create_dir(ctx.io, ctx.metis_home)?;
    let metis_home = canonicalize_home(ctx.io, ctx.metis_home)?;
    let host_dir = metis_home.join(HOST_HOME_NAME);
    create_dir(ctx.io, &host_dir)?;
    let lock = ctx
        .io
        .acquire_upgrade_lock(&upgrade_lock_path(&metis_home))?;
    apply_upgrade_locked(lock, args, &metis_home, ctx)
}

#[allow(clippy::too_many_lines)]
fn apply_upgrade_locked(
    _lock: Box<dyn UpgradeLockGuard>,
    args: ApplyUpgradeArgs,
    metis_home: &Path,
    ctx: &mut ServiceContext<'_>,
) -> Result<ServiceReport, ServiceError> {
    require_absolute(&args.target_binary)?;
    if !ctx.io.is_file(&args.target_binary) {
        return Err(ServiceError::ReleaseMissing {
            path: args.target_binary,
        });
    }

    let started_wall = ctx.clock.wall_time();
    let started_at = format_utc_iso(started_wall);
    let original_unit_contents = ctx.io.read_to_string(ctx.unit_path).ok();
    let before_host = ctx.host.probe(metis_home);
    let from_release = resolve_current_release(
        ctx.io,
        ctx.commands,
        ctx.unit_path,
        metis_home,
        Some(&before_host),
        started_wall,
    );
    let to_release = ReleaseRecord {
        release_id: args.release_id.clone(),
        dir: args.release_dir.clone(),
        binary: args.target_binary.clone(),
        version: args.version.clone(),
        build_id: args.build_id.clone(),
        installed_at: started_at.clone(),
    };

    let mut record = UpgradeRecord {
        id: args.upgrade_id.clone(),
        status: UpgradeStatus::Running,
        started_at,
        finished_at: None,
        from: from_release.clone(),
        to: Some(to_release.clone()),
        backup_path: None,
        error: None,
    };
    write_last_upgrade(ctx.io, metis_home, &record)?;

    if before_host.ready && before_host.mode == Some(HostMode::Private) {
        let error = ServiceError::PrivateHostActive;
        finalize_failed_record(ctx.io, ctx.clock, metis_home, &mut record, &error);
        return Err(error);
    }

    let live_service_host = before_host.ready && before_host.mode == Some(HostMode::Service);
    let previous_identity = if live_service_host {
        before_host.pid.zip(before_host.instance)
    } else {
        None
    };

    if live_service_host && let Err(error) = check_or_drain_host(metis_home, &args, ctx) {
        finalize_failed_record(ctx.io, ctx.clock, metis_home, &mut record, &error);
        return Err(error);
    }

    let node_bin = resolve_node_binary(ctx.io, &to_release.dir, ctx.executable);
    let backup_path = match ctx
        .backuper
        .backup(metis_home, &node_bin, ctx.clock.wall_time())
    {
        Ok(path) => path,
        Err(error) => {
            finalize_failed_record(ctx.io, ctx.clock, metis_home, &mut record, &error);
            return Err(error);
        }
    };
    if let Some(path) = &backup_path {
        record.backup_path = Some(path.clone());
        let _ = write_last_upgrade(ctx.io, metis_home, &record);
    }

    if live_service_host {
        let old_build_sha = from_release
            .as_ref()
            .and_then(|release| release.build_id.clone())
            .or_else(|| before_host.build_id.clone())
            .or_else(|| {
                let current = current_build_id();
                (current != "unknown").then(|| current.to_owned())
            });
        let request = PrepareRestartRequest {
            old_build_sha,
            target_build_sha: to_release.build_id.clone(),
            reason: Some(if args.rollback {
                "service-rollback".to_owned()
            } else {
                "service-upgrade".to_owned()
            }),
            ttl_ms: None,
        };
        match ctx.host_control.prepare_restart(metis_home, &request) {
            Ok(Some(prepared)) => {
                tracing::info!(
                    upgrade_id = %args.upgrade_id,
                    session_count = prepared.session_count,
                    "prepared restart recovery snapshot before service switch"
                );
            }
            Ok(None) => {}
            Err(error) if args.force => {
                tracing::warn!(
                    upgrade_id = %args.upgrade_id,
                    %error,
                    "metis/prepareRestart failed, continuing due to --force"
                );
            }
            Err(error) => {
                finalize_failed_record(ctx.io, ctx.clock, metis_home, &mut record, &error);
                return Err(error);
            }
        }
    }

    let new_unit = match render_unit(&to_release.binary, metis_home) {
        Ok(unit) => unit,
        Err(error) => {
            finalize_failed_record(ctx.io, ctx.clock, metis_home, &mut record, &error);
            return Err(error);
        }
    };

    let expectation = HostReadyExpectation {
        previous_identity,
        expected_build_id: to_release.build_id.clone(),
    };
    let switch_result = switch_unit_and_verify(
        ctx.io,
        ctx.commands,
        ctx.host,
        ctx.clock,
        ctx.unit_path,
        metis_home,
        &new_unit,
        ctx.ready_timeout,
        ctx.ready_poll_interval,
        &expectation,
    );

    match switch_result {
        Ok(_ready_host) => {
            let deployment = DeploymentState {
                current: Some(to_release),
                previous: from_release,
            };
            write_deployment(ctx.io, metis_home, &deployment)?;
            prune_old_releases(ctx.io, metis_home, &deployment);
            record.status = UpgradeStatus::Succeeded;
            record.finished_at = Some(format_utc_iso(ctx.clock.wall_time()));
            write_last_upgrade(ctx.io, metis_home, &record)?;
            Ok(if args.rollback {
                ServiceReport::RolledBack { record }
            } else {
                ServiceReport::Upgraded { record }
            })
        }
        Err(cause) => handle_switch_failure(
            cause,
            args.rollback,
            original_unit_contents.as_deref(),
            from_release.as_ref(),
            metis_home,
            &mut record,
            ctx,
        ),
    }
}

fn check_or_drain_host(
    metis_home: &Path,
    args: &ApplyUpgradeArgs,
    ctx: &mut ServiceContext<'_>,
) -> Result<(), ServiceError> {
    let drain_started = ctx.clock.now();
    let drain_timeout = Duration::from_secs(args.drain_timeout);
    loop {
        let activity = match ctx.host_control.host_activity(metis_home) {
            Ok(Some(snapshot)) => snapshot,
            Ok(None) => return Ok(()),
            Err(error) if args.force => {
                tracing::warn!(%error, "metis/hostActivity failed, continuing due to --force");
                return Ok(());
            }
            Err(error) => return Err(error),
        };
        if activity.is_quiescent() || !args.drain {
            return Ok(());
        }
        let elapsed = ctx.clock.now().saturating_duration_since(drain_started);
        if elapsed >= drain_timeout {
            if args.force {
                tracing::warn!(
                    timeout_secs = args.drain_timeout,
                    activity = %activity.summary(),
                    "drain timed out, continuing due to --force"
                );
                return Ok(());
            }
            return Err(ServiceError::DrainTimeout {
                timeout_secs: args.drain_timeout,
                activity: activity.summary(),
            });
        }
        ctx.clock.sleep(
            ctx.drain_poll_interval
                .min(drain_timeout.saturating_sub(elapsed)),
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn switch_unit_and_verify(
    io: &mut dyn ServiceIo,
    commands: &mut dyn CommandRunner,
    host: &mut dyn HostProbe,
    clock: &mut dyn CommandClock,
    unit_path: &Path,
    metis_home: &Path,
    unit_contents: &str,
    ready_timeout: Duration,
    ready_poll_interval: Duration,
    expectation: &HostReadyExpectation,
) -> Result<HostStatus, ServiceError> {
    write_unit_file(io, unit_path, unit_contents)?;
    systemctl_checked(commands, &["daemon-reload"])?;
    systemctl_checked(commands, &["restart", UNIT_NAME])?;
    wait_for_host_ready(
        metis_home,
        host,
        clock,
        ready_timeout,
        ready_poll_interval,
        expectation,
    )
}

fn handle_switch_failure(
    cause: ServiceError,
    is_rollback: bool,
    original_unit_contents: Option<&str>,
    from_release: Option<&ReleaseRecord>,
    metis_home: &Path,
    record: &mut UpgradeRecord,
    ctx: &mut ServiceContext<'_>,
) -> Result<ServiceReport, ServiceError> {
    if is_rollback {
        finalize_failed_record(ctx.io, ctx.clock, metis_home, record, &cause);
        return Err(cause);
    }

    let rollback_unit = if let Some(contents) = original_unit_contents {
        Some(contents.to_owned())
    } else if let Some(from) = from_release {
        render_unit(&from.binary, metis_home).ok()
    } else {
        None
    };

    let Some(rollback_unit) = rollback_unit else {
        finalize_failed_record(ctx.io, ctx.clock, metis_home, record, &cause);
        return Err(cause);
    };

    let rollback_build_id = from_release.and_then(|release| release.build_id.clone());
    // If the failed new Host crashed before consuming `restart-recovery.json`,
    // rewrite its metadata before restarting the previous Host so resumed
    // sessions see the rollback target instead of the failed upgrade build.
    update_unconsumed_restart_recovery_for_rollback(
        ctx.io,
        metis_home,
        rollback_build_id.as_deref(),
    );

    let rollback_expectation = HostReadyExpectation {
        previous_identity: None,
        expected_build_id: rollback_build_id,
    };
    let rollback_result = switch_unit_and_verify(
        ctx.io,
        ctx.commands,
        ctx.host,
        ctx.clock,
        ctx.unit_path,
        metis_home,
        &rollback_unit,
        ctx.ready_timeout,
        ctx.ready_poll_interval,
        &rollback_expectation,
    );

    let cause_text = cause.to_string();
    match rollback_result {
        Ok(_) => {
            record.status = UpgradeStatus::RolledBack;
            record.finished_at = Some(format_utc_iso(ctx.clock.wall_time()));
            record.error = Some(cause_text.clone());
            let _ = write_last_upgrade(ctx.io, metis_home, record);
            Err(ServiceError::UpgradeRolledBack { cause: cause_text })
        }
        Err(rollback_error) => {
            let rollback_text = rollback_error.to_string();
            record.status = UpgradeStatus::Failed;
            record.finished_at = Some(format_utc_iso(ctx.clock.wall_time()));
            record.error = Some(format!(
                "{cause_text}; automatic rollback also failed: {rollback_text}"
            ));
            let _ = write_last_upgrade(ctx.io, metis_home, record);
            Err(ServiceError::UpgradeRollbackFailed {
                cause: cause_text,
                rollback_error: rollback_text,
            })
        }
    }
}

fn finalize_failed_record(
    io: &mut dyn ServiceIo,
    clock: &dyn CommandClock,
    metis_home: &Path,
    record: &mut UpgradeRecord,
    error: &ServiceError,
) {
    record.status = UpgradeStatus::Failed;
    record.finished_at = Some(format_utc_iso(clock.wall_time()));
    record.error = Some(error.to_string());
    let _ = write_last_upgrade(io, metis_home, record);
}

fn restart_recovery_path(metis_home: &Path) -> PathBuf {
    metis_home
        .join(HOST_HOME_NAME)
        .join(RESTART_RECOVERY_FILE_NAME)
}

fn update_unconsumed_restart_recovery_for_rollback(
    io: &mut dyn ServiceIo,
    metis_home: &Path,
    rollback_build_id: Option<&str>,
) {
    let path = restart_recovery_path(metis_home);
    let Ok(contents) = io.read_to_string(&path) else {
        return;
    };
    let Ok(mut value) = serde_json::from_str::<Value>(&contents) else {
        return;
    };
    let Some(object) = value.as_object_mut() else {
        return;
    };
    object.insert(
        "targetBuildSha".to_owned(),
        rollback_build_id.map_or(Value::Null, |sha| Value::String(sha.to_owned())),
    );
    object.insert(
        "reason".to_owned(),
        Value::String("service-upgrade-rollback".to_owned()),
    );
    let Ok(mut payload) = serde_json::to_vec_pretty(&value) else {
        return;
    };
    payload.push(b'\n');
    if let Err(error) = io.atomic_write_private(&path, &payload) {
        tracing::warn!(
            path = %path.display(),
            %error,
            "failed to update unconsumed restart-recovery.json before rollback"
        );
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
struct HostReadyExpectation {
    previous_identity: Option<(u32, u32)>,
    expected_build_id: Option<String>,
}

fn wait_for_host_ready(
    metis_home: &Path,
    host: &mut dyn HostProbe,
    clock: &mut dyn CommandClock,
    timeout: Duration,
    poll_interval: Duration,
    expectation: &HostReadyExpectation,
) -> Result<HostStatus, ServiceError> {
    let started = clock.now();
    loop {
        let status = host.probe(metis_home);
        if is_expected_host_ready(&status, expectation) {
            return Ok(status);
        }
        let elapsed = clock.now().saturating_duration_since(started);
        if elapsed >= timeout {
            return Err(ServiceError::HostNotReady {
                timeout_secs: timeout.as_secs(),
                detail: describe_unready_status(&status, expectation),
            });
        }
        clock.sleep(poll_interval.min(timeout.saturating_sub(elapsed)));
    }
}

fn is_expected_host_ready(status: &HostStatus, expectation: &HostReadyExpectation) -> bool {
    if !status.ready || status.mode != Some(HostMode::Service) {
        return false;
    }
    if let Some((prev_pid, prev_instance)) = expectation.previous_identity {
        match (status.pid, status.instance) {
            (Some(pid), Some(instance)) if (pid, instance) != (prev_pid, prev_instance) => {}
            _ => return false,
        }
    }
    if let Some(expected_build_id) = &expectation.expected_build_id
        && status.build_id.as_deref() != Some(expected_build_id.as_str())
    {
        return false;
    }
    true
}

fn describe_unready_status(status: &HostStatus, expectation: &HostReadyExpectation) -> String {
    if !status.ready {
        return match (&status.detail, status.discovery) {
            (Some(detail), _) => detail.clone(),
            (None, HostDiscovery::NotFound) => {
                "no live service Host connection metadata was published".to_owned()
            }
            (None, HostDiscovery::Invalid) => "connection metadata is invalid".to_owned(),
            (None, HostDiscovery::Found) => "Host did not pass readiness authentication".to_owned(),
        };
    }
    if status.mode != Some(HostMode::Service) {
        return format!(
            "discovered Host mode is {:?}, expected service",
            status.mode
        );
    }
    if let Some((prev_pid, prev_instance)) = expectation.previous_identity
        && (status.pid, status.instance) == (Some(prev_pid), Some(prev_instance))
    {
        return format!("Host identity stayed on pid={prev_pid} instance={prev_instance}");
    }
    if let Some(expected) = &expectation.expected_build_id
        && status.build_id.as_deref() != Some(expected.as_str())
    {
        let actual = status.build_id.as_deref().unwrap_or("none");
        return format!("Host reported buildId={actual}, expected {expected}");
    }
    "Host readiness check did not satisfy expectations".to_owned()
}

fn build_detach_command_args(
    unit_name: &str,
    executable: &Path,
    metis_home: &Path,
    apply_args: &ApplyUpgradeArgs,
) -> Result<Vec<String>, ServiceError> {
    let mut args = vec![
        "--user".to_owned(),
        format!("--unit={unit_name}"),
        "--service-type=oneshot".to_owned(),
        "--no-block".to_owned(),
        "--".to_owned(),
        path_text(executable)?.to_owned(),
        "service".to_owned(),
        "--home".to_owned(),
        path_text(metis_home)?.to_owned(),
        "apply-upgrade".to_owned(),
        "--upgrade-id".to_owned(),
        apply_args.upgrade_id.clone(),
        "--release-dir".to_owned(),
        path_text(&apply_args.release_dir)?.to_owned(),
        "--release-id".to_owned(),
        apply_args.release_id.clone(),
        "--target-binary".to_owned(),
        path_text(&apply_args.target_binary)?.to_owned(),
    ];
    if let Some(version) = &apply_args.version {
        args.push("--version".to_owned());
        args.push(version.clone());
    }
    if let Some(build_id) = &apply_args.build_id {
        args.push("--build-id".to_owned());
        args.push(build_id.clone());
    }
    if apply_args.drain {
        args.push("--drain".to_owned());
        args.push("--drain-timeout".to_owned());
        args.push(apply_args.drain_timeout.to_string());
    }
    if apply_args.force {
        args.push("--force".to_owned());
    }
    if apply_args.rollback {
        args.push("--rollback".to_owned());
    }
    Ok(args)
}

fn spawn_detached_upgrade(
    commands: &mut dyn CommandRunner,
    executable: &Path,
    metis_home: &Path,
    apply_args: &ApplyUpgradeArgs,
) -> Result<String, ServiceError> {
    // Unit name `metis-upgrade-<id>.service` lives outside `metis.service`'s cgroup
    // and does not match `dsh-*-<pid>-<12hex>.scope`, so it survives Host restart.
    let unit_name = format!("metis-upgrade-{}", apply_args.upgrade_id);
    let args = build_detach_command_args(&unit_name, executable, metis_home, apply_args)?;
    let output = commands
        .run(Path::new("systemd-run"), &args)
        .map_err(|error| match error {
            CommandError::Spawn(source) => ServiceError::DetachSpawn(source),
            CommandError::Timeout => ServiceError::DetachFailed {
                unit_name: unit_name.clone(),
                status: "deadline exceeded".to_owned(),
                detail: "systemd-run did not finish within the execution deadline".to_owned(),
            },
            CommandError::Io(source) => ServiceError::DetachFailed {
                unit_name: unit_name.clone(),
                status: format!("I/O error ({:?})", source.kind()),
                detail: "failed to communicate with systemd-run".to_owned(),
            },
        })?;
    if output.code == Some(0) {
        return Ok(unit_name);
    }
    let status = output.code.map_or_else(
        || "terminated by signal".to_owned(),
        |code| format!("exit code {code}"),
    );
    Err(ServiceError::DetachFailed {
        unit_name,
        status,
        detail: "systemd-run returned an unsuccessful status".to_owned(),
    })
}

fn resolve_current_release(
    io: &mut dyn ServiceIo,
    commands: &mut dyn CommandRunner,
    unit_path: &Path,
    metis_home: &Path,
    live_host: Option<&HostStatus>,
    wall_now: SystemTime,
) -> Option<ReleaseRecord> {
    let deployment = read_deployment(io, metis_home);
    if let Some(mut current) = deployment.current {
        if let Some(host) = live_host.filter(|status| status.ready) {
            if current.version.is_none() {
                current.version.clone_from(&host.version);
            }
            if current.build_id.is_none() {
                current.build_id.clone_from(&host.build_id);
            }
        }
        return Some(current);
    }

    // First upgrade from a non-versioned `ExecStart`: capture the existing binary as `previous`.
    let binary = io
        .read_to_string(unit_path)
        .ok()
        .and_then(|contents| parse_unit_exec_start_binary(&contents))
        .or_else(|| {
            systemctl_exec_start_raw(commands).and_then(|value| parse_exec_start_binary(&value))
        })?;
    let dir = infer_release_dir_from_binary(&binary);
    Some(ReleaseRecord {
        release_id: "legacy".to_owned(),
        dir,
        binary,
        version: live_host.and_then(|host| host.version.clone()),
        build_id: live_host.and_then(|host| host.build_id.clone()),
        installed_at: format_utc_iso(wall_now),
    })
}

fn infer_release_dir_from_binary(binary: &Path) -> PathBuf {
    if let Some(parent) = binary.parent() {
        if parent.file_name() == Some(OsStr::new("bin"))
            && let Some(root) = parent.parent()
        {
            return root.to_owned();
        }
        return parent.to_owned();
    }
    binary.to_owned()
}

fn parse_unit_exec_start_binary(unit_contents: &str) -> Option<PathBuf> {
    let mut last_binary = None;
    for line in unit_contents.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("ExecStart=") {
            // In systemd unit files / drop-ins, an empty `ExecStart=` resets
            // earlier definitions; subsequent non-empty lines define the active command.
            if rest.trim().is_empty() {
                last_binary = None;
            } else if let Some(binary) = parse_exec_start_binary(rest) {
                last_binary = Some(binary);
            }
        }
    }
    last_binary
}

fn parse_exec_start_binary(value: &str) -> Option<PathBuf> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Format from `systemctl show -p ExecStart --value`:
    // `{ path=/opt/metis/bin/metis ; argv[]=/opt/metis/bin/metis host ; ... }`
    // Fields are delimited by ` ; `, so paths containing literal `;` remain intact.
    if let Some(rest) = trimmed.strip_prefix('{') {
        let inner = rest.strip_suffix('}').unwrap_or(rest).trim();
        for part in inner.split(" ; ") {
            let part = part.trim();
            if let Some(path) = part.strip_prefix("path=") {
                let candidate = path.trim();
                if !candidate.is_empty() {
                    return Some(PathBuf::from(candidate));
                }
            }
        }
    }

    // Format from unit file: `"/opt/metis/bin/metis" host` or `/opt/metis/bin/metis host`.
    let candidate = trimmed.trim_start_matches(['-', '@', '+', '!', ':']);
    if let Some(rest) = candidate.strip_prefix('"') {
        let mut unescaped = String::new();
        let mut chars = rest.chars();
        while let Some(ch) = chars.next() {
            match ch {
                '"' => break,
                '\\' => match chars.next() {
                    Some('n') => unescaped.push('\n'),
                    Some('r') => unescaped.push('\r'),
                    Some('t') => unescaped.push('\t'),
                    Some(other) => unescaped.push(other),
                    None => return None,
                },
                '%' => {
                    if chars.clone().next() == Some('%') {
                        let _ = chars.next();
                    }
                    unescaped.push('%');
                }
                other => unescaped.push(other),
            }
        }
        return (!unescaped.is_empty()).then(|| PathBuf::from(unescaped));
    }

    let first_token = candidate.split_whitespace().next()?;
    let unescaped = first_token.replace("%%", "%");
    (!unescaped.is_empty()).then(|| PathBuf::from(unescaped))
}

fn deployment_path(metis_home: &Path) -> PathBuf {
    metis_home.join(HOST_HOME_NAME).join(DEPLOYMENT_FILE_NAME)
}

fn last_upgrade_path(metis_home: &Path) -> PathBuf {
    metis_home.join(HOST_HOME_NAME).join(LAST_UPGRADE_FILE_NAME)
}

fn upgrade_lock_path(metis_home: &Path) -> PathBuf {
    metis_home.join(HOST_HOME_NAME).join(UPGRADE_LOCK_FILE_NAME)
}

fn read_deployment(io: &mut dyn ServiceIo, metis_home: &Path) -> DeploymentState {
    let path = deployment_path(metis_home);
    let Ok(contents) = io.read_to_string(&path) else {
        return DeploymentState::default();
    };
    let Ok(value) = serde_json::from_str::<Value>(&contents) else {
        return DeploymentState::default();
    };
    DeploymentState::from_json(&value).unwrap_or_default()
}

fn write_deployment(
    io: &mut dyn ServiceIo,
    metis_home: &Path,
    state: &DeploymentState,
) -> Result<(), ServiceError> {
    let path = deployment_path(metis_home);
    let mut payload =
        serde_json::to_vec_pretty(&state.to_json()).map_err(|source| ServiceError::Io {
            operation: "serialize deployment metadata for",
            path: path.clone(),
            source: io::Error::other(source),
        })?;
    payload.push(b'\n');
    io.atomic_write_private(&path, &payload)
        .map_err(|source| ServiceError::Io {
            operation: "atomically write",
            path,
            source,
        })
}

fn read_last_upgrade(io: &mut dyn ServiceIo, metis_home: &Path) -> Option<UpgradeRecord> {
    let path = last_upgrade_path(metis_home);
    let contents = io.read_to_string(&path).ok()?;
    let value = serde_json::from_str::<Value>(&contents).ok()?;
    UpgradeRecord::from_json(&value)
}

fn write_last_upgrade(
    io: &mut dyn ServiceIo,
    metis_home: &Path,
    record: &UpgradeRecord,
) -> Result<(), ServiceError> {
    let path = last_upgrade_path(metis_home);
    let mut payload =
        serde_json::to_vec_pretty(&record.to_json()).map_err(|source| ServiceError::Io {
            operation: "serialize upgrade status for",
            path: path.clone(),
            source: io::Error::other(source),
        })?;
    payload.push(b'\n');
    io.atomic_write_private(&path, &payload)
        .map_err(|source| ServiceError::Io {
            operation: "atomically write",
            path,
            source,
        })
}

fn prune_old_releases(io: &mut dyn ServiceIo, metis_home: &Path, deployment: &DeploymentState) {
    let releases_dir = metis_home.join(RELEASES_DIR_NAME);
    let Ok(mut names) = io.read_dir_names(&releases_dir) else {
        return;
    };
    names.retain(|name| !name.starts_with('.'));
    names.sort();
    names.reverse();

    let current_id = deployment
        .current
        .as_ref()
        .map(|release| release.release_id.as_str());
    let previous_id = deployment
        .previous
        .as_ref()
        .map(|release| release.release_id.as_str());

    for (index, name) in names.into_iter().enumerate() {
        let keep = index < MAX_RETAINED_RELEASES
            || current_id == Some(name.as_str())
            || previous_id == Some(name.as_str());
        if !keep {
            let _ = io.remove_dir_all(&releases_dir.join(name));
        }
    }
}

fn resolve_node_binary(io: &mut dyn ServiceIo, release_dir: &Path, executable: &Path) -> PathBuf {
    let staged_node = release_dir.join("bin").join("node");
    if io.is_file(&staged_node) {
        return staged_node;
    }
    if let Some(parent) = executable.parent() {
        let sibling_node = parent.join("node");
        if io.is_file(&sibling_node) {
            return sibling_node;
        }
    }
    PathBuf::from("node")
}

fn canonicalize_home(io: &mut dyn ServiceIo, metis_home: &Path) -> Result<PathBuf, ServiceError> {
    let canonical = io
        .canonicalize(metis_home)
        .map_err(|source| ServiceError::Io {
            operation: "canonicalize METIS_HOME at",
            path: metis_home.to_owned(),
            source,
        })?;
    require_absolute(&canonical)?;
    Ok(canonical)
}

fn write_unit_file(
    io: &mut dyn ServiceIo,
    unit_path: &Path,
    unit_contents: &str,
) -> Result<(), ServiceError> {
    let parent = unit_path
        .parent()
        .ok_or_else(|| ServiceError::InvalidPath {
            path: unit_path.to_owned(),
            reason: "the unit path has no parent directory",
        })?;
    create_dir(io, parent)?;
    io.atomic_write(unit_path, unit_contents.as_bytes())
        .map_err(|source| ServiceError::Io {
            operation: "atomically write",
            path: unit_path.to_owned(),
            source,
        })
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

fn sanitize_bounded_line(value: &str, max_chars: usize) -> String {
    let mut text = String::new();
    let mut characters = value.trim().chars();
    for character in characters.by_ref().take(max_chars) {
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

fn sanitize_identifier(raw: &str, max_len: usize) -> Option<String> {
    let sanitized: String = raw
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
        .take(max_len)
        .collect();
    if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
        None
    } else {
        Some(sanitized)
    }
}

fn generate_upgrade_id(now: SystemTime) -> String {
    format!("{}-{}", format_utc_compact(now), std::process::id())
}

/// Howard Hinnant's civil-from-days algorithm: converts Unix epoch milliseconds
/// into `(year, month, day, hour, minute, second, millis)` in UTC without
/// pulling in a datetime crate.
fn utc_parts_from_millis(millis: u128) -> (i64, u32, u32, u32, u32, u32, u32) {
    let total_secs = i64::try_from(millis / 1_000).unwrap_or(i64::MAX);
    let sub_millis = u32::try_from(millis % 1_000).unwrap_or(0);
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = u32::try_from(total_secs.rem_euclid(86_400)).unwrap_or(0);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097).cast_unsigned();
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe.cast_signed() + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = u32::try_from(doy - (153 * mp + 2) / 5 + 1).unwrap_or(1);
    let month = u32::try_from(if mp < 10 { mp + 3 } else { mp - 9 }).unwrap_or(1);
    if month <= 2 {
        year += 1;
    }
    (year, month, day, hour, minute, second, sub_millis)
}

fn format_utc_millis(millis: u64) -> String {
    let (year, month, day, hour, minute, second, _) = utc_parts_from_millis(u128::from(millis));
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn format_utc_iso(time: SystemTime) -> String {
    let millis = time
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let (year, month, day, hour, minute, second, _) = utc_parts_from_millis(millis);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn format_utc_compact(time: SystemTime) -> String {
    let millis = time
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let (year, month, day, hour, minute, second, _) = utc_parts_from_millis(millis);
    format!("{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}Z")
}

fn linux_nofollow_flag() -> i32 {
    // Explicit Linux O_NOFOLLOW constants match `headless.rs` without adding a `libc` crate.
    #[cfg(any(
        target_arch = "powerpc",
        target_arch = "powerpc64",
        target_arch = "arm",
        target_arch = "aarch64",
        target_arch = "m68k"
    ))]
    {
        0o100_000
    }
    #[cfg(any(target_arch = "mips", target_arch = "mips64"))]
    {
        0o200_000
    }
    #[cfg(any(target_arch = "sparc", target_arch = "sparc64"))]
    {
        0x20000
    }
    #[cfg(any(
        target_arch = "x86",
        target_arch = "x86_64",
        target_arch = "riscv32",
        target_arch = "riscv64",
        target_arch = "s390x",
        target_arch = "loongarch64"
    ))]
    {
        0o400_000
    }
}

trait UpgradeLockGuard {}

struct FileUpgradeLock {
    _file: File,
}

impl UpgradeLockGuard for FileUpgradeLock {}

trait ServiceIo {
    fn create_dir_all(&mut self, path: &Path) -> io::Result<()>;
    fn canonicalize(&mut self, path: &Path) -> io::Result<PathBuf>;
    fn atomic_write(&mut self, path: &Path, contents: &[u8]) -> io::Result<()>;
    fn atomic_write_private(&mut self, path: &Path, contents: &[u8]) -> io::Result<()>;
    fn read_to_string(&mut self, path: &Path) -> io::Result<String>;
    fn remove_file(&mut self, path: &Path) -> io::Result<()>;
    fn remove_dir_all(&mut self, path: &Path) -> io::Result<()>;
    fn is_file(&mut self, path: &Path) -> bool;
    fn read_dir_names(&mut self, path: &Path) -> io::Result<Vec<String>>;
    fn acquire_upgrade_lock(
        &mut self,
        path: &Path,
    ) -> Result<Box<dyn UpgradeLockGuard>, ServiceError>;
}

struct SystemFileSystem;

impl SystemFileSystem {
    fn atomic_write_with_mode(path: &Path, contents: &[u8], mode: u32) -> io::Result<()> {
        let parent = path.parent().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "target path has no parent")
        })?;
        let name = path.file_name().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "target path has no file name")
        })?;
        for sequence in 0..100_u8 {
            let temporary = parent.join(format!(
                ".{}.{}.{}.tmp",
                name.to_string_lossy(),
                std::process::id(),
                sequence
            ));
            let mut options = OpenOptions::new();
            options.write(true).create_new(true).mode(mode);
            match options.open(&temporary) {
                Ok(mut file) => {
                    let result = (|| {
                        file.set_permissions(fs::Permissions::from_mode(mode))?;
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
            "could not allocate a temporary file",
        ))
    }
}

impl ServiceIo for SystemFileSystem {
    fn create_dir_all(&mut self, path: &Path) -> io::Result<()> {
        fs::create_dir_all(path)
    }

    fn canonicalize(&mut self, path: &Path) -> io::Result<PathBuf> {
        fs::canonicalize(path)
    }

    fn atomic_write(&mut self, path: &Path, contents: &[u8]) -> io::Result<()> {
        Self::atomic_write_with_mode(path, contents, 0o644)
    }

    fn atomic_write_private(&mut self, path: &Path, contents: &[u8]) -> io::Result<()> {
        Self::atomic_write_with_mode(path, contents, 0o600)
    }

    fn read_to_string(&mut self, path: &Path) -> io::Result<String> {
        fs::read_to_string(path)
    }

    fn remove_file(&mut self, path: &Path) -> io::Result<()> {
        fs::remove_file(path)
    }

    fn remove_dir_all(&mut self, path: &Path) -> io::Result<()> {
        fs::remove_dir_all(path)
    }

    fn is_file(&mut self, path: &Path) -> bool {
        path.is_file()
    }

    fn read_dir_names(&mut self, path: &Path) -> io::Result<Vec<String>> {
        let mut names = Vec::new();
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            if let Some(name) = entry.file_name().to_str() {
                names.push(name.to_owned());
            }
        }
        Ok(names)
    }

    fn acquire_upgrade_lock(
        &mut self,
        path: &Path,
    ) -> Result<Box<dyn UpgradeLockGuard>, ServiceError> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(linux_nofollow_flag())
            .open(path)
            .map_err(|source| ServiceError::Io {
                operation: "open upgrade lock",
                path: path.to_owned(),
                source,
            })?;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(|source| ServiceError::Io {
                operation: "secure upgrade lock",
                path: path.to_owned(),
                source,
            })?;
        match file.try_lock() {
            Ok(()) => Ok(Box::new(FileUpgradeLock { _file: file })),
            Err(TryLockError::WouldBlock) => Err(ServiceError::UpgradeInProgress {
                lock_path: path.to_owned(),
            }),
            Err(TryLockError::Error(source)) => Err(ServiceError::Io {
                operation: "lock",
                path: path.to_owned(),
                source,
            }),
        }
    }
}

/// Validates and stages a `.tar.gz`/`.tgz` archive or extracted release directory
/// into `<METIS_HOME>/releases/<release-id>/`.
trait ReleaseStager {
    fn stage(
        &mut self,
        source: &Path,
        metis_home: &Path,
        wall_now: SystemTime,
    ) -> Result<ReleaseRecord, ServiceError>;
}

struct SystemReleaseStager;

impl ReleaseStager for SystemReleaseStager {
    fn stage(
        &mut self,
        source: &Path,
        metis_home: &Path,
        wall_now: SystemTime,
    ) -> Result<ReleaseRecord, ServiceError> {
        let mut tar_runner = SystemCommandRunner::new(SYSTEMCTL_TIMEOUT, SystemClock)
            .with_max_output_bytes(MAX_TAR_LISTING_BYTES);
        stage_release_with(source, metis_home, wall_now, &mut tar_runner)
    }
}

struct TempDirGuard(Option<PathBuf>);

impl TempDirGuard {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

fn is_tar_gz_path(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(OsStr::to_str) else {
        return false;
    };
    let is_tgz = Path::new(name)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("tgz"));
    let is_tar_gz = Path::new(name)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("gz"))
        && Path::new(name)
            .file_stem()
            .and_then(|stem| Path::new(stem).extension())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("tar"));
    is_tgz || is_tar_gz
}

fn stage_release_with(
    source: &Path,
    metis_home: &Path,
    wall_now: SystemTime,
    tar_runner: &mut dyn CommandRunner,
) -> Result<ReleaseRecord, ServiceError> {
    let canonical_source =
        fs::canonicalize(source).map_err(|source_err| ServiceError::InvalidReleaseSource {
            path: source.to_owned(),
            reason: format!("cannot access source path: {source_err}"),
        })?;
    let releases_dir = metis_home.join(RELEASES_DIR_NAME);
    fs::create_dir_all(&releases_dir).map_err(|err| ServiceError::Io {
        operation: "create directory",
        path: releases_dir.clone(),
        source: err,
    })?;

    let temp_dir = allocate_temp_release_dir(&releases_dir, wall_now)?;
    let mut temp_guard = TempDirGuard::new(temp_dir.clone());

    if canonical_source.is_dir() {
        validate_tree_contained(&canonical_source)?;
        copy_dir_recursive(&canonical_source, &temp_dir)?;
    } else if canonical_source.is_file() && is_tar_gz_path(&canonical_source) {
        validate_and_extract_tar(&canonical_source, &temp_dir, tar_runner)?;
    } else {
        return Err(ServiceError::InvalidReleaseSource {
            path: canonical_source,
            reason: "expected a `.tar.gz`/`.tgz` archive or an extracted release directory"
                .to_owned(),
        });
    }

    let release_root = resolve_staged_root(&temp_dir)?;
    validate_tree_contained(&release_root)?;
    validate_release_layout(&release_root)?;

    let (version, build_id) = read_release_metadata(&release_root)?;
    let release_id = allocate_release_id(
        &releases_dir,
        version.as_deref(),
        build_id.as_deref(),
        wall_now,
    );
    let final_dir = releases_dir.join(&release_id);
    fs::rename(&release_root, &final_dir).map_err(|err| ServiceError::Io {
        operation: "commit staged release to",
        path: final_dir.clone(),
        source: err,
    })?;
    if release_root == temp_dir {
        temp_guard.disarm();
    }
    let _ = fs::File::open(&releases_dir).and_then(|dir| dir.sync_all());
    let final_dir = fs::canonicalize(&final_dir).unwrap_or(final_dir);
    let binary = final_dir.join("bin").join("metis");
    Ok(ReleaseRecord {
        release_id,
        dir: final_dir,
        binary,
        version,
        build_id,
        installed_at: format_utc_iso(wall_now),
    })
}

fn allocate_temp_release_dir(
    releases_dir: &Path,
    wall_now: SystemTime,
) -> Result<PathBuf, ServiceError> {
    let stamp = format_utc_compact(wall_now);
    for seq in 0..100_u8 {
        let candidate = releases_dir.join(format!(".staging-{stamp}-{}-{seq}", std::process::id()));
        match fs::create_dir(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
            Err(err) => {
                return Err(ServiceError::Io {
                    operation: "create staging directory",
                    path: candidate,
                    source: err,
                });
            }
        }
    }
    Err(ServiceError::StagingFailed {
        operation: "allocate staging directory for",
        detail: "could not allocate a unique temporary directory under releases/".to_owned(),
    })
}

fn allocate_release_id(
    releases_dir: &Path,
    version: Option<&str>,
    build_id: Option<&str>,
    wall_now: SystemTime,
) -> String {
    let stamp = format_utc_compact(wall_now);
    let mut parts = vec![stamp];
    if let Some(v) = version.and_then(|v| sanitize_identifier(v, 32)) {
        parts.push(v);
    }
    if let Some(b) = build_id.and_then(|b| sanitize_identifier(b, 32)) {
        parts.push(b);
    }
    let base = parts.join("-");
    if !releases_dir.join(&base).exists() {
        return base;
    }
    for suffix in 2..1000_u32 {
        let candidate = format!("{base}-{suffix}");
        if !releases_dir.join(&candidate).exists() {
            return candidate;
        }
    }
    format!("{base}-{}", std::process::id())
}

fn run_tar(
    tar_runner: &mut dyn CommandRunner,
    args: &[&str],
) -> Result<ProcessOutput, ServiceError> {
    let owned: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    let output =
        tar_runner
            .run(Path::new("tar"), &owned)
            .map_err(|error| ServiceError::StagingFailed {
                operation: "run tar on",
                detail: match error {
                    CommandError::Spawn(err) => format!("failed to execute tar: {err}"),
                    CommandError::Timeout => "tar timed out".to_owned(),
                    CommandError::Io(err) => format!("tar I/O error: {err}"),
                },
            })?;
    if output.code != Some(0) {
        return Err(ServiceError::StagingFailed {
            operation: "unpack",
            detail: format!(
                "tar exited with {:?}: {}",
                output.code,
                sanitize_bounded_line(&output.stderr, MAX_QUERY_ERROR_CHARS)
            ),
        });
    }
    if output.stdout_truncated {
        return Err(ServiceError::StagingFailed {
            operation: "inspect",
            detail: "tar archive listing exceeded the capture limit".to_owned(),
        });
    }
    Ok(output)
}

fn validate_and_extract_tar(
    archive: &Path,
    temp_dir: &Path,
    tar_runner: &mut dyn CommandRunner,
) -> Result<(), ServiceError> {
    let archive_str = path_text(archive)?;
    let temp_str = path_text(temp_dir)?;
    let plain = run_tar(tar_runner, &["-tzf", archive_str])?;
    let verbose = run_tar(tar_runner, &["-tvzf", archive_str])?;
    validate_tar_listing(&plain.stdout, &verbose.stdout).map_err(|reason| {
        ServiceError::InvalidReleaseSource {
            path: archive.to_owned(),
            reason,
        }
    })?;
    let _ = run_tar(
        tar_runner,
        &["--no-same-owner", "-xzf", archive_str, "-C", temp_str],
    )?;
    Ok(())
}

fn normalize_archive_components(entry: &str) -> Result<Vec<String>, String> {
    validate_archive_entry_path(entry)?;
    let mut components = Vec::new();
    for component in Path::new(entry.trim_end_matches('/')).components() {
        match component {
            Component::Normal(part) => {
                components.push(part.to_string_lossy().into_owned());
            }
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(format!("archive contains path traversal `{entry}`"));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(format!("archive contains absolute path `{entry}`"));
            }
        }
    }
    Ok(components)
}

fn resolve_archive_symlink_chain(
    entry: &str,
    entry_components: &[String],
    target: &str,
    symlinks: &BTreeMap<Vec<String>, String>,
) -> Result<(), String> {
    let mut current: Vec<String> = entry_components
        .split_last()
        .map_or_else(Vec::new, |(_, parent)| parent.to_vec());
    let mut pending: Vec<String> = target
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .map(ToOwned::to_owned)
        .collect();
    pending.reverse();

    let mut hops = 0usize;
    while let Some(segment) = pending.pop() {
        if segment == ".." {
            if current.pop().is_none() {
                return Err(format!(
                    "symlink `{entry}` -> `{target}` escapes the release root"
                ));
            }
            continue;
        }
        current.push(segment);
        if let Some(chained_target) = symlinks.get(&current) {
            hops += 1;
            if hops > MAX_SYMLINK_CHAIN_DEPTH {
                return Err(format!(
                    "symlink `{entry}` -> `{target}` exceeds maximum symlink depth"
                ));
            }
            // Replace the traversed symlink component with its own relative target.
            current.pop();
            let mut expansion: Vec<String> = chained_target
                .split('/')
                .filter(|part| !part.is_empty() && *part != ".")
                .map(ToOwned::to_owned)
                .collect();
            expansion.reverse();
            pending.extend(expansion);
        }
    }
    Ok(())
}

/// Validate `tar -tzf` and `tar -tvzf` listings before extraction.
/// Rejects empty archives, absolute paths, `..` traversal, unexpected entry
/// types (anything other than regular files, directories, symlinks, or hardlinks),
/// any entry whose parent path traverses a symlink declared in the archive,
/// and any single or chained symlink/hardlink whose target escapes the extraction root.
fn validate_tar_listing(plain_listing: &str, verbose_listing: &str) -> Result<(), String> {
    let plain_lines: Vec<&str> = plain_listing
        .lines()
        .filter(|line| !line.is_empty())
        .collect();
    let verbose_lines: Vec<&str> = verbose_listing
        .lines()
        .filter(|line| !line.is_empty())
        .collect();
    if plain_lines.is_empty() {
        return Err("tar archive is empty".to_owned());
    }
    if plain_lines.len() != verbose_lines.len() {
        return Err("tar archive listing line count mismatch".to_owned());
    }

    let mut parsed_entries: Vec<(&str, Vec<String>)> = Vec::with_capacity(plain_lines.len());
    let mut symlink_paths: BTreeSet<Vec<String>> = BTreeSet::new();
    let mut symlinks: BTreeMap<Vec<String>, String> = BTreeMap::new();
    let mut symlink_checks: Vec<(&str, Vec<String>, String)> = Vec::new();
    let mut hardlink_targets: Vec<(&str, Vec<String>)> = Vec::new();

    for (entry, verbose) in plain_lines.iter().zip(verbose_lines.iter()) {
        let components = normalize_archive_components(entry)?;
        let Some(kind) = verbose.chars().next() else {
            return Err(format!("malformed tar listing line for `{entry}`"));
        };
        match kind {
            '-' | 'd' => {}
            'l' => {
                let target = extract_tar_link_target(verbose, entry, " -> ")
                    .ok_or_else(|| format!("cannot parse symlink target for `{entry}`"))?;
                validate_relative_link_target(entry, target)?;
                if components.is_empty() {
                    return Err(format!("symlink `{entry}` cannot replace archive root"));
                }
                symlink_paths.insert(components.clone());
                symlinks.insert(components.clone(), target.to_owned());
                symlink_checks.push((*entry, components.clone(), target.to_owned()));
            }
            'h' => {
                let target = extract_tar_link_target(verbose, entry, " link to ")
                    .ok_or_else(|| format!("cannot parse hardlink target for `{entry}`"))?;
                let target_components = normalize_archive_components(target)?;
                hardlink_targets.push((*entry, target_components));
            }
            other => {
                return Err(format!("unexpected tar entry type `{other}` for `{entry}`"));
            }
        }
        parsed_entries.push((*entry, components));
    }

    // Reject any archive entry or hardlink target whose ancestor path traverses
    // a symlink declared anywhere in the archive (prevents parent-directory hijack).
    for (entry, components) in &parsed_entries {
        for prefix_len in 1..components.len() {
            if symlink_paths.contains(&components[..prefix_len]) {
                return Err(format!(
                    "archive entry `{entry}` traverses symlink ancestor `{}`",
                    components[..prefix_len].join("/")
                ));
            }
        }
    }
    for (entry, target_components) in &hardlink_targets {
        for prefix_len in 1..target_components.len() {
            if symlink_paths.contains(&target_components[..prefix_len]) {
                return Err(format!(
                    "hardlink `{entry}` traverses symlink ancestor `{}`",
                    target_components[..prefix_len].join("/")
                ));
            }
        }
    }

    // Simulate recursive symlink resolution to block chained symlink escapes.
    for (entry, components, target) in &symlink_checks {
        resolve_archive_symlink_chain(entry, components, target, &symlinks)?;
    }

    Ok(())
}

fn validate_archive_entry_path(entry: &str) -> Result<(), String> {
    if entry.is_empty() || entry.chars().any(char::is_control) {
        return Err(format!("invalid tar entry path `{entry}`"));
    }
    if entry.starts_with('/') || entry.starts_with('\\') {
        return Err(format!("archive contains absolute path `{entry}`"));
    }
    for component in Path::new(entry).components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir => {
                return Err(format!("archive contains path traversal `{entry}`"));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(format!("archive contains absolute path `{entry}`"));
            }
        }
    }
    Ok(())
}

fn extract_tar_link_target<'a>(
    verbose_line: &'a str,
    entry: &str,
    separator: &str,
) -> Option<&'a str> {
    let trimmed_entry = entry.trim_end_matches('/');
    let needle = format!("{trimmed_entry}{separator}");
    if let Some((_, target)) = verbose_line.split_once(&needle) {
        return Some(target);
    }
    let stripped = trimmed_entry.strip_prefix("./").unwrap_or(trimmed_entry);
    let alt_needle = format!("{stripped}{separator}");
    verbose_line
        .split_once(&alt_needle)
        .map(|(_, target)| target)
}

fn validate_relative_link_target(entry: &str, target: &str) -> Result<(), String> {
    if target.is_empty() || target.chars().any(char::is_control) {
        return Err(format!("symlink `{entry}` has an invalid target"));
    }
    if target.starts_with('/') || target.starts_with('\\') {
        return Err(format!(
            "symlink `{entry}` points to absolute target `{target}`"
        ));
    }
    let mut depth: isize = 0;
    let entry_path = Path::new(entry.trim_end_matches('/'));
    if let Some(parent) = entry_path.parent() {
        for component in parent.components() {
            if matches!(component, Component::Normal(_)) {
                depth += 1;
            }
        }
    }
    for component in Path::new(target).components() {
        match component {
            Component::CurDir => {}
            Component::Normal(_) => depth += 1,
            Component::ParentDir => {
                depth -= 1;
                if depth < 0 {
                    return Err(format!(
                        "symlink `{entry}` -> `{target}` escapes the release root"
                    ));
                }
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "symlink `{entry}` points to absolute target `{target}`"
                ));
            }
        }
    }
    Ok(())
}

fn validate_tree_contained(root: &Path) -> Result<(), ServiceError> {
    let canonical_root = fs::canonicalize(root).map_err(|err| ServiceError::Io {
        operation: "canonicalize release root",
        path: root.to_owned(),
        source: err,
    })?;
    let mut stack = vec![canonical_root.clone()];
    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir).map_err(|err| ServiceError::Io {
            operation: "read release directory",
            path: dir.clone(),
            source: err,
        })?;
        for entry in entries {
            let entry = entry.map_err(|err| ServiceError::Io {
                operation: "read release entry",
                path: dir.clone(),
                source: err,
            })?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|err| ServiceError::Io {
                operation: "inspect release entry",
                path: path.clone(),
                source: err,
            })?;
            let file_type = meta.file_type();
            if file_type.is_symlink() {
                let target = fs::read_link(&path).map_err(|err| ServiceError::Io {
                    operation: "read symlink",
                    path: path.clone(),
                    source: err,
                })?;
                let rel_entry = path
                    .strip_prefix(&canonical_root)
                    .unwrap_or(&path)
                    .to_string_lossy();
                let target_text = target.to_string_lossy();
                validate_relative_link_target(&rel_entry, &target_text).map_err(|reason| {
                    ServiceError::InvalidReleaseSource {
                        path: path.clone(),
                        reason,
                    }
                })?;
                if let Ok(resolved) = fs::canonicalize(&path)
                    && !resolved.starts_with(&canonical_root)
                {
                    return Err(ServiceError::InvalidReleaseSource {
                        path,
                        reason: "symlink target resolves outside the release root".to_owned(),
                    });
                }
            } else if file_type.is_dir() {
                stack.push(path);
            } else if !file_type.is_file() {
                return Err(ServiceError::InvalidReleaseSource {
                    path,
                    reason: "release contains an unsupported special file type".to_owned(),
                });
            }
        }
    }
    Ok(())
}

fn copy_dir_recursive(source: &Path, dest: &Path) -> Result<(), ServiceError> {
    let entries = fs::read_dir(source).map_err(|err| ServiceError::Io {
        operation: "read source directory",
        path: source.to_owned(),
        source: err,
    })?;
    for entry in entries {
        let entry = entry.map_err(|err| ServiceError::Io {
            operation: "read source entry",
            path: source.to_owned(),
            source: err,
        })?;
        let src_path = entry.path();
        let dst_path = dest.join(entry.file_name());
        let meta = fs::symlink_metadata(&src_path).map_err(|err| ServiceError::Io {
            operation: "inspect source entry",
            path: src_path.clone(),
            source: err,
        })?;
        let file_type = meta.file_type();
        if file_type.is_symlink() {
            let target = fs::read_link(&src_path).map_err(|err| ServiceError::Io {
                operation: "read symlink",
                path: src_path.clone(),
                source: err,
            })?;
            std::os::unix::fs::symlink(&target, &dst_path).map_err(|err| ServiceError::Io {
                operation: "copy symlink",
                path: dst_path,
                source: err,
            })?;
        } else if file_type.is_dir() {
            fs::create_dir(&dst_path).map_err(|err| ServiceError::Io {
                operation: "create directory",
                path: dst_path.clone(),
                source: err,
            })?;
            copy_dir_recursive(&src_path, &dst_path)?;
        } else if file_type.is_file() {
            fs::copy(&src_path, &dst_path).map_err(|err| ServiceError::Io {
                operation: "copy file",
                path: dst_path.clone(),
                source: err,
            })?;
            let mode = meta.permissions().mode() & 0o777;
            fs::set_permissions(&dst_path, fs::Permissions::from_mode(mode)).map_err(|err| {
                ServiceError::Io {
                    operation: "set permissions on",
                    path: dst_path,
                    source: err,
                }
            })?;
        } else {
            return Err(ServiceError::InvalidReleaseSource {
                path: src_path,
                reason: "release contains an unsupported special file type".to_owned(),
            });
        }
    }
    Ok(())
}

fn resolve_staged_root(temp_dir: &Path) -> Result<PathBuf, ServiceError> {
    if temp_dir.join("bin").join("metis").exists() {
        return Ok(temp_dir.to_owned());
    }
    let mut children = Vec::new();
    for entry in fs::read_dir(temp_dir).map_err(|err| ServiceError::Io {
        operation: "read staging directory",
        path: temp_dir.to_owned(),
        source: err,
    })? {
        let entry = entry.map_err(|err| ServiceError::Io {
            operation: "read staging entry",
            path: temp_dir.to_owned(),
            source: err,
        })?;
        children.push(entry.path());
    }
    if children.len() == 1 && children[0].is_dir() && !children[0].is_symlink() {
        return Ok(children.remove(0));
    }
    Ok(temp_dir.to_owned())
}

fn validate_release_layout(root: &Path) -> Result<(), ServiceError> {
    for rel in ["bin/metis", "bin/node"] {
        let path = root.join(rel);
        let meta = fs::symlink_metadata(&path).map_err(|_| ServiceError::InvalidReleaseSource {
            path: root.to_owned(),
            reason: format!("release is missing required executable `{rel}`"),
        })?;
        if !meta.file_type().is_file() {
            return Err(ServiceError::InvalidReleaseSource {
                path: root.to_owned(),
                reason: format!("`{rel}` must be a regular file"),
            });
        }
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(ServiceError::InvalidReleaseSource {
                path: root.to_owned(),
                reason: format!("`{rel}` is not executable"),
            });
        }
    }
    let packaged_host = root.join("lib/metis-host/lib/host.js");
    let flat_host = root.join("lib/metis-host/host.js");
    let host_ok = [&packaged_host, &flat_host].iter().any(|candidate| {
        fs::symlink_metadata(candidate).is_ok_and(|meta| meta.file_type().is_file())
    });
    if !host_ok {
        return Err(ServiceError::InvalidReleaseSource {
            path: root.to_owned(),
            reason: "release is missing `lib/metis-host/lib/host.js` (or `lib/metis-host/host.js`)"
                .to_owned(),
        });
    }
    Ok(())
}

fn read_release_metadata(root: &Path) -> Result<(Option<String>, Option<String>), ServiceError> {
    let path = root.join(RELEASE_METADATA_FILE_NAME);
    let contents = match fs::read_to_string(&path) {
        Ok(contents) => contents,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok((None, None)),
        Err(err) => {
            return Err(ServiceError::Io {
                operation: "read",
                path,
                source: err,
            });
        }
    };
    let value: Value =
        serde_json::from_str(&contents).map_err(|err| ServiceError::InvalidReleaseSource {
            path: path.clone(),
            reason: format!("invalid release.json: {err}"),
        })?;
    let Some(object) = value.as_object() else {
        return Err(ServiceError::InvalidReleaseSource {
            path,
            reason: "release.json must be a JSON object".to_owned(),
        });
    };
    let version = object
        .get("version")
        .and_then(Value::as_str)
        .and_then(|v| sanitize_identifier(v, 64));
    let build_id = object
        .get("buildId")
        .and_then(Value::as_str)
        .and_then(|b| sanitize_identifier(b, 64));
    Ok((version, build_id))
}

/// Creates a WAL-safe hot backup of `<METIS_HOME>/work/ledger.db` using `node:sqlite`
/// `VACUUM INTO ?` and retains the latest 10 backups.
trait LedgerBackuper {
    fn backup(
        &mut self,
        metis_home: &Path,
        node_bin: &Path,
        wall_now: SystemTime,
    ) -> Result<Option<PathBuf>, ServiceError>;
}

struct SqliteLedgerBackuper;

impl LedgerBackuper for SqliteLedgerBackuper {
    fn backup(
        &mut self,
        metis_home: &Path,
        node_bin: &Path,
        wall_now: SystemTime,
    ) -> Result<Option<PathBuf>, ServiceError> {
        let mut runner = SystemCommandRunner::new(SYSTEMCTL_TIMEOUT, SystemClock);
        backup_ledger_db_with(metis_home, node_bin, wall_now, &mut runner)
    }
}

const SQLITE_VACUUM_BACKUP_SCRIPT: &str = r#"
process.umask(0o077);
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const [sourcePath, destPath] = process.argv.slice(1);
if (!sourcePath || !destPath) {
  process.stderr.write("missing source or destination path\n");
  process.exit(2);
}
const db = new DatabaseSync(sourcePath);
try {
  db.exec("PRAGMA busy_timeout = 5000;");
  db.prepare("VACUUM INTO ?").run(destPath);
} finally {
  db.close();
}
fs.chmodSync(destPath, 0o600);
"#;

fn backup_ledger_db_with(
    metis_home: &Path,
    node_bin: &Path,
    wall_now: SystemTime,
    runner: &mut dyn CommandRunner,
) -> Result<Option<PathBuf>, ServiceError> {
    let ledger_path = metis_home.join(WORK_DIR_NAME).join(LEDGER_FILE_NAME);
    if !ledger_path.is_file() {
        return Ok(None);
    }

    let backups_dir = metis_home.join(WORK_DIR_NAME).join(BACKUPS_DIR_NAME);
    fs::create_dir_all(&backups_dir).map_err(|err| ServiceError::BackupFailed {
        detail: format!("cannot create `{}`: {err}", backups_dir.display()),
    })?;
    fs::set_permissions(&backups_dir, fs::Permissions::from_mode(0o700)).map_err(|err| {
        ServiceError::BackupFailed {
            detail: format!(
                "cannot tighten permissions on `{}`: {err}",
                backups_dir.display()
            ),
        }
    })?;

    let final_path = allocate_backup_path(&backups_dir, wall_now)?;
    let file_name = final_path
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or("ledger.db");
    let temp_path = backups_dir.join(format!(".{file_name}.{}.tmp", std::process::id()));
    let _ = fs::remove_file(&temp_path);

    let args = vec![
        "-e".to_owned(),
        SQLITE_VACUUM_BACKUP_SCRIPT.to_owned(),
        "--".to_owned(),
        path_text(&ledger_path)?.to_owned(),
        path_text(&temp_path)?.to_owned(),
    ];
    let output = runner.run(node_bin, &args).map_err(|error| {
        let _ = fs::remove_file(&temp_path);
        ServiceError::BackupFailed {
            detail: match error {
                CommandError::Spawn(err) => {
                    format!("failed to execute `{}`: {err}", node_bin.display())
                }
                CommandError::Timeout => "SQLite VACUUM INTO timed out".to_owned(),
                CommandError::Io(err) => format!("I/O error communicating with node: {err}"),
            },
        }
    })?;

    if output.code != Some(0) {
        let _ = fs::remove_file(&temp_path);
        return Err(ServiceError::BackupFailed {
            detail: format!(
                "node VACUUM INTO exited with {:?}: {}",
                output.code,
                sanitize_bounded_line(&output.stderr, MAX_QUERY_ERROR_CHARS)
            ),
        });
    }

    if let Err(err) = (|| -> io::Result<()> {
        fs::set_permissions(&temp_path, fs::Permissions::from_mode(0o600))?;
        File::open(&temp_path)?.sync_all()?;
        fs::rename(&temp_path, &final_path)?;
        File::open(&backups_dir)?.sync_all()
    })() {
        let _ = fs::remove_file(&temp_path);
        return Err(ServiceError::BackupFailed {
            detail: format!(
                "failed to finalize backup `{}`: {err}",
                final_path.display()
            ),
        });
    }

    prune_old_backups(&backups_dir);
    Ok(Some(final_path))
}

fn allocate_backup_path(backups_dir: &Path, wall_now: SystemTime) -> Result<PathBuf, ServiceError> {
    let millis = wall_now
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let (year, month, day, hour, minute, second, sub_millis) = utc_parts_from_millis(millis);
    let stamp = format!("{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}Z");
    for offset in 0..1000_u32 {
        let seq = (sub_millis + offset) % 1000;
        let candidate = backups_dir.join(format!("ledger-{stamp}-{seq:03}.db"));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err(ServiceError::BackupFailed {
        detail: "could not allocate a unique backup filename".to_owned(),
    })
}

fn prune_old_backups(backups_dir: &Path) {
    let Ok(entries) = fs::read_dir(backups_dir) else {
        return;
    };
    let mut names: Vec<String> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().to_str().map(ToOwned::to_owned))
        .filter(|name| {
            name.starts_with("ledger-")
                && Path::new(name)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("db"))
        })
        .collect();
    names.sort();
    names.reverse();
    for obsolete in names.into_iter().skip(MAX_RETAINED_BACKUPS) {
        let _ = fs::remove_file(backups_dir.join(obsolete));
    }
}

/// Host RPC control operations (`metis/hostActivity` and `metis/prepareRestart`).
trait HostControl {
    fn host_activity(
        &mut self,
        metis_home: &Path,
    ) -> Result<Option<HostActivitySnapshot>, ServiceError>;

    fn prepare_restart(
        &mut self,
        metis_home: &Path,
        request: &PrepareRestartRequest,
    ) -> Result<Option<PrepareRestartResult>, ServiceError>;
}

struct DshHostControl {
    timeout: Duration,
}

impl DshHostControl {
    fn live_service_auth_url(metis_home: &Path) -> Option<String> {
        let canonical = fs::canonicalize(metis_home).ok()?;
        let snapshot = ConnectionMetadata::read(&canonical).ok()??;
        if snapshot.mode != HostMode::Service {
            return None;
        }
        if host_lock(&canonical).ok()? != HostLock::Held {
            return None;
        }
        Some(snapshot.auth_url)
    }

    fn run_rpc<T>(
        &self,
        metis_home: &Path,
        operation: &'static str,
        call: impl AsyncFnOnce(&DshClient) -> metis::client::ClientResult<T>,
    ) -> Result<Option<T>, ServiceError> {
        let Some(auth_url) = Self::live_service_auth_url(metis_home) else {
            return Ok(None);
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| ServiceError::HostControl {
                operation,
                detail: format!("cannot create RPC runtime: {error}"),
            })?;
        let config = DshClientConfig {
            request_timeout: self.timeout,
            stream_open_timeout: self.timeout,
        };
        runtime.block_on(async {
            let client = DshClient::connect_rpc_only(&auth_url, config)
                .await
                .map_err(|error| ServiceError::HostControl {
                    operation,
                    detail: error.user_message(),
                })?;
            let result = call(&client).await;
            let _ = client.close().await;
            match result {
                Ok(value) => Ok(Some(value)),
                Err(error) if error.is_endpoint_unsupported() => Ok(None),
                Err(error) => Err(ServiceError::HostControl {
                    operation,
                    detail: error.user_message(),
                }),
            }
        })
    }
}

impl HostControl for DshHostControl {
    fn host_activity(
        &mut self,
        metis_home: &Path,
    ) -> Result<Option<HostActivitySnapshot>, ServiceError> {
        self.run_rpc(metis_home, "metis/hostActivity", async |client| {
            client.host_activity().await
        })
    }

    fn prepare_restart(
        &mut self,
        metis_home: &Path,
        request: &PrepareRestartRequest,
    ) -> Result<Option<PrepareRestartResult>, ServiceError> {
        self.run_rpc(metis_home, "metis/prepareRestart", async |client| {
            client.prepare_restart(request).await
        })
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
    fn wall_time(&self) -> SystemTime;
    fn sleep(&mut self, duration: Duration);
}

struct SystemClock;

impl CommandClock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }

    fn wall_time(&self) -> SystemTime {
        SystemTime::now()
    }

    fn sleep(&mut self, duration: Duration) {
        thread::sleep(duration);
    }
}

struct SystemCommandRunner<C> {
    timeout: Duration,
    poll_interval: Duration,
    max_output_bytes: usize,
    clock: C,
}

impl<C: CommandClock> SystemCommandRunner<C> {
    fn new(timeout: Duration, clock: C) -> Self {
        Self {
            timeout,
            poll_interval: SYSTEMCTL_POLL_INTERVAL,
            max_output_bytes: MAX_SYSTEMCTL_OUTPUT_BYTES,
            clock,
        }
    }

    fn with_max_output_bytes(mut self, max_output_bytes: usize) -> Self {
        self.max_output_bytes = max_output_bytes;
        self
    }
}

impl<C: CommandClock> CommandRunner for SystemCommandRunner<C> {
    fn run(&mut self, program: &Path, args: &[String]) -> Result<ProcessOutput, CommandError> {
        let started = self.clock.now();
        let mut command = Command::new(program);
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if program.file_name() == Some(OsStr::new("tar")) {
            // Keep `tar -tvzf` link formatting (`->` / `link to`) locale-independent
            // and block caller environment quoting or option injection.
            command
                .env("LC_ALL", "C")
                .env_remove("QUOTING_STYLE")
                .env_remove("TAR_OPTIONS");
        }
        let mut child = command.spawn().map_err(CommandError::Spawn)?;
        let stdout = child.stdout.take().expect("piped stdout is available");
        let stderr = child.stderr.take().expect("piped stderr is available");
        let stdout = spawn_output_reader(stdout, self.max_output_bytes);
        let stderr = spawn_output_reader(stderr, self.max_output_bytes);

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
    max_bytes: usize,
) -> Receiver<io::Result<BoundedOutput>> {
    let (sender, receiver) = mpsc::channel();
    let _reader = thread::spawn(move || {
        // Sending on the unbounded, single-item channel never waits for the
        // collector, including when a timeout has dropped the receiver.
        let _ = sender.send(read_bounded(reader, max_bytes));
    });
    receiver
}

fn read_bounded(mut reader: impl io::Read, max_bytes: usize) -> io::Result<BoundedOutput> {
    let mut bytes = Vec::new();
    let mut truncated = false;
    let mut buffer = [0_u8; 8192];
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            return Ok(BoundedOutput { bytes, truncated });
        }
        let retained = count.min(max_bytes - bytes.len());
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

fn systemctl_exec_start_raw(commands: &mut dyn CommandRunner) -> Option<String> {
    let output = systemctl(commands, &["show", "-p", "ExecStart", "--value", UNIT_NAME]).ok()?;
    if output.code != Some(0) || output.stdout_truncated || !output.stderr.trim().is_empty() {
        return None;
    }
    let trimmed = output.stdout.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.to_owned())
}

fn systemctl_exec_start(commands: &mut dyn CommandRunner) -> Option<String> {
    let raw = systemctl_exec_start_raw(commands)?;
    Some(sanitize_bounded_line(&raw, MAX_EXEC_START_CHARS))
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
    format!(
        "query-error: {}",
        sanitize_bounded_line(&diagnostic, MAX_QUERY_ERROR_CHARS)
    )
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
            HostStatus::discovered_live(
                mode,
                snapshot.version,
                snapshot.build_id,
                snapshot.pid,
                snapshot.instance,
                snapshot.started_at,
            )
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
    version: String,
    build_id: Option<String>,
    pid: u32,
    instance: u32,
    started_at: String,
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
            version: document.version.to_string(),
            build_id: document.build_id,
            pid: document.pid,
            instance: document.instance,
            started_at: format_utc_millis(document.started_at),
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
        collections::{BTreeMap, BTreeSet, VecDeque},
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
        Command(PathBuf, Vec<String>),
    }

    struct FakeLockGuard;
    impl UpgradeLockGuard for FakeLockGuard {}

    #[derive(Default)]
    struct FakeIo {
        events: Rc<RefCell<Vec<FakeEvent>>>,
        canonical_home: Option<PathBuf>,
        canonicalized: Vec<PathBuf>,
        created: Vec<PathBuf>,
        writes: Vec<(PathBuf, String)>,
        private_writes: Vec<(PathBuf, String)>,
        removed: Vec<PathBuf>,
        removed_dirs: Vec<PathBuf>,
        files: BTreeMap<PathBuf, String>,
        dirs: BTreeMap<PathBuf, Vec<String>>,
        existing_files: BTreeSet<PathBuf>,
        lock_busy: bool,
    }

    impl FakeIo {
        fn with_file(mut self, path: impl Into<PathBuf>, contents: impl Into<String>) -> Self {
            let path = path.into();
            self.existing_files.insert(path.clone());
            self.files.insert(path, contents.into());
            self
        }

        fn with_existing_file(mut self, path: impl Into<PathBuf>) -> Self {
            self.existing_files.insert(path.into());
            self
        }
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
            let text = String::from_utf8(contents.to_vec()).expect("UTF-8 unit");
            self.writes.push((path.to_owned(), text.clone()));
            self.existing_files.insert(path.to_owned());
            self.files.insert(path.to_owned(), text);
            Ok(())
        }

        fn atomic_write_private(&mut self, path: &Path, contents: &[u8]) -> io::Result<()> {
            let text = String::from_utf8(contents.to_vec()).expect("UTF-8 private state");
            self.private_writes.push((path.to_owned(), text.clone()));
            self.existing_files.insert(path.to_owned());
            self.files.insert(path.to_owned(), text);
            Ok(())
        }

        fn read_to_string(&mut self, path: &Path) -> io::Result<String> {
            self.files
                .get(path)
                .cloned()
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "not found"))
        }

        fn remove_file(&mut self, path: &Path) -> io::Result<()> {
            self.events
                .borrow_mut()
                .push(FakeEvent::Remove(path.to_owned()));
            self.removed.push(path.to_owned());
            self.files.remove(path);
            self.existing_files.remove(path);
            Ok(())
        }

        fn remove_dir_all(&mut self, path: &Path) -> io::Result<()> {
            self.removed_dirs.push(path.to_owned());
            Ok(())
        }

        fn is_file(&mut self, path: &Path) -> bool {
            self.existing_files.contains(path) || self.files.contains_key(path)
        }

        fn read_dir_names(&mut self, path: &Path) -> io::Result<Vec<String>> {
            Ok(self.dirs.get(path).cloned().unwrap_or_default())
        }

        fn acquire_upgrade_lock(
            &mut self,
            path: &Path,
        ) -> Result<Box<dyn UpgradeLockGuard>, ServiceError> {
            if self.lock_busy {
                return Err(ServiceError::UpgradeInProgress {
                    lock_path: path.to_owned(),
                });
            }
            Ok(Box::new(FakeLockGuard))
        }
    }

    #[derive(Default)]
    struct FakeRunner {
        events: Rc<RefCell<Vec<FakeEvent>>>,
        calls: Vec<Vec<String>>,
        program_calls: Vec<(PathBuf, Vec<String>)>,
        outputs: VecDeque<ProcessOutput>,
        allow_any_program: bool,
    }

    impl FakeRunner {
        fn with_outputs(outputs: impl IntoIterator<Item = ProcessOutput>) -> Self {
            Self {
                events: Rc::default(),
                calls: Vec::new(),
                program_calls: Vec::new(),
                outputs: outputs.into_iter().collect(),
                allow_any_program: false,
            }
        }

        fn allowing_any_program(mut self) -> Self {
            self.allow_any_program = true;
            self
        }
    }

    impl CommandRunner for FakeRunner {
        fn run(&mut self, program: &Path, args: &[String]) -> Result<ProcessOutput, CommandError> {
            if !self.allow_any_program {
                assert_eq!(program, Path::new("systemctl"));
            }
            if program == Path::new("systemctl") {
                self.events
                    .borrow_mut()
                    .push(FakeEvent::Systemctl(args.to_vec()));
            } else {
                self.events
                    .borrow_mut()
                    .push(FakeEvent::Command(program.to_owned(), args.to_vec()));
            }
            self.calls.push(args.to_vec());
            self.program_calls.push((program.to_owned(), args.to_vec()));
            Ok(self.outputs.pop_front().unwrap_or_else(|| output(0, "")))
        }
    }

    struct FakeHostProbe {
        status: HostStatus,
        sequence: VecDeque<HostStatus>,
        calls: usize,
    }

    impl FakeHostProbe {
        fn with_sequence(sequence: impl IntoIterator<Item = HostStatus>) -> Self {
            let queue: VecDeque<HostStatus> = sequence.into_iter().collect();
            let fallback = queue.back().cloned().unwrap_or_else(HostStatus::not_found);
            Self {
                status: fallback,
                sequence: queue,
                calls: 0,
            }
        }
    }

    impl HostProbe for FakeHostProbe {
        fn probe(&mut self, metis_home: &Path) -> HostStatus {
            assert_eq!(metis_home, Path::new(METIS_HOME));
            self.calls += 1;
            self.sequence
                .pop_front()
                .unwrap_or_else(|| self.status.clone())
        }
    }

    #[derive(Default)]
    struct FakeHostControl {
        activities: VecDeque<Result<Option<HostActivitySnapshot>, ServiceError>>,
        prepare_calls: Vec<PrepareRestartRequest>,
        prepare_result: Option<Result<Option<PrepareRestartResult>, ServiceError>>,
    }

    impl HostControl for FakeHostControl {
        fn host_activity(
            &mut self,
            _metis_home: &Path,
        ) -> Result<Option<HostActivitySnapshot>, ServiceError> {
            self.activities
                .pop_front()
                .unwrap_or_else(|| Ok(Some(HostActivitySnapshot::default())))
        }

        fn prepare_restart(
            &mut self,
            _metis_home: &Path,
            request: &PrepareRestartRequest,
        ) -> Result<Option<PrepareRestartResult>, ServiceError> {
            self.prepare_calls.push(request.clone());
            self.prepare_result.take().unwrap_or_else(|| {
                Ok(Some(PrepareRestartResult {
                    path: "/state/metis/host/restart-recovery.json".to_owned(),
                    token: "tok".to_owned(),
                    session_count: 2,
                    captured_at: "2026-12-09T05:00:00Z".to_owned(),
                }))
            })
        }
    }

    #[derive(Default)]
    struct FakeBackuper {
        calls: Vec<(PathBuf, PathBuf)>,
        result: Option<Result<Option<PathBuf>, ServiceError>>,
    }

    impl LedgerBackuper for FakeBackuper {
        fn backup(
            &mut self,
            metis_home: &Path,
            node_bin: &Path,
            _wall_now: SystemTime,
        ) -> Result<Option<PathBuf>, ServiceError> {
            self.calls
                .push((metis_home.to_owned(), node_bin.to_owned()));
            self.result.take().unwrap_or_else(|| {
                Ok(Some(
                    metis_home.join("work/backups/ledger-20261209T050000Z-000.db"),
                ))
            })
        }
    }

    #[derive(Default)]
    struct FakeStager {
        calls: Vec<PathBuf>,
        result: Option<Result<ReleaseRecord, ServiceError>>,
    }

    impl ReleaseStager for FakeStager {
        fn stage(
            &mut self,
            source: &Path,
            metis_home: &Path,
            wall_now: SystemTime,
        ) -> Result<ReleaseRecord, ServiceError> {
            self.calls.push(source.to_owned());
            self.result.take().unwrap_or_else(|| {
                let dir = metis_home.join("releases/20261209T050000Z-0.2.0-newbuild123");
                Ok(ReleaseRecord {
                    release_id: "20261209T050000Z-0.2.0-newbuild123".to_owned(),
                    binary: dir.join("bin/metis"),
                    dir,
                    version: Some("0.2.0".to_owned()),
                    build_id: Some("newbuild123".to_owned()),
                    installed_at: format_utc_iso(wall_now),
                })
            })
        }
    }

    struct FakeClock {
        now: Instant,
        wall: SystemTime,
        sleeps: Vec<Duration>,
    }

    fn fixed_wall_time() -> SystemTime {
        // 2026-12-09T05:00:00Z = 499_109 hours since UNIX_EPOCH.
        UNIX_EPOCH + Duration::from_hours(499_109)
    }

    impl FakeClock {
        fn fixed() -> Self {
            Self {
                now: Instant::now(),
                wall: fixed_wall_time(),
                sleeps: Vec::new(),
            }
        }
    }

    impl CommandClock for FakeClock {
        fn now(&self) -> Instant {
            self.now
        }

        fn wall_time(&self) -> SystemTime {
            self.wall
        }

        fn sleep(&mut self, duration: Duration) {
            self.sleeps.push(duration);
            self.now += duration;
            self.wall += duration;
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

    fn ready_service_host(pid: u32, instance: u32, build_id: Option<&str>) -> HostStatus {
        HostStatus::discovered_live(
            HostMode::Service,
            "0.2.0".to_owned(),
            build_id.map(ToOwned::to_owned),
            pid,
            instance,
            "2026-12-09T05:00:00Z".to_owned(),
        )
    }

    fn execute(
        command: ServiceCommand,
        io: &mut FakeIo,
        runner: &mut FakeRunner,
        host: &mut FakeHostProbe,
    ) -> Result<ServiceReport, ServiceError> {
        let mut control = FakeHostControl::default();
        let mut backuper = FakeBackuper::default();
        let mut stager = FakeStager::default();
        let mut clock = FakeClock::fixed();
        execute_full(
            command,
            io,
            runner,
            host,
            &mut control,
            &mut backuper,
            &mut stager,
            &mut clock,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_full(
        command: ServiceCommand,
        io: &mut FakeIo,
        runner: &mut FakeRunner,
        host: &mut FakeHostProbe,
        host_control: &mut FakeHostControl,
        backuper: &mut FakeBackuper,
        stager: &mut FakeStager,
        clock: &mut FakeClock,
    ) -> Result<ServiceReport, ServiceError> {
        runner.events = Rc::clone(&io.events);
        let mut ctx = ServiceContext {
            executable: Path::new(EXECUTABLE),
            metis_home: Path::new(METIS_HOME),
            unit_path: Path::new(UNIT_PATH),
            io,
            commands: runner,
            host,
            host_control,
            backuper,
            stager,
            clock,
            ready_timeout: Duration::from_secs(2),
            ready_poll_interval: Duration::from_millis(200),
            drain_poll_interval: Duration::from_secs(1),
        };
        execute_with(command, &mut ctx)
    }

    fn not_found_probe() -> FakeHostProbe {
        FakeHostProbe {
            status: HostStatus::not_found(),
            sequence: VecDeque::new(),
            calls: 0,
        }
    }

    fn args(expected: &[&str]) -> Vec<String> {
        expected.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn systemctl_timeout_covers_host_shutdown_and_restart_headroom() {
        assert!(SYSTEMCTL_TIMEOUT >= Duration::from_secs(35));
    }

    #[test]
    fn utc_timestamp_formatting_matches_known_epochs() {
        assert_eq!(format_utc_millis(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc_iso(fixed_wall_time()), "2026-12-09T05:00:00Z");
        assert_eq!(format_utc_compact(fixed_wall_time()), "20261209T050000Z");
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
    fn parse_exec_start_binary_handles_unit_file_and_systemctl_show_formats() {
        assert_eq!(
            parse_exec_start_binary(
                "{ path=/opt/metis/bin/metis ; argv[]=/opt/metis/bin/metis host ; ignore_errors=no }"
            ),
            Some(PathBuf::from("/opt/metis/bin/metis"))
        );
        // Paths containing a literal semicolon without ` ; ` field delimiters remain intact.
        assert_eq!(
            parse_exec_start_binary(
                "{ path=/opt/metis;v1/bin/metis ; argv[]=/opt/metis;v1/bin/metis host ; ignore_errors=no }"
            ),
            Some(PathBuf::from("/opt/metis;v1/bin/metis"))
        );
        assert_eq!(
            parse_unit_exec_start_binary(
                "[Service]\nExecStart=\"/opt/Metis %%i/bin/metis \\\"beta\\\"\\\\x\" host\n"
            ),
            Some(PathBuf::from("/opt/Metis %i/bin/metis \"beta\"\\x"))
        );
        // Empty `ExecStart=` reset lines (e.g. drop-ins) must be skipped and the
        // final active `ExecStart=` line must win.
        assert_eq!(
            parse_unit_exec_start_binary(
                "[Service]\nExecStart=/opt/old/bin/metis host\nExecStart=\nExecStart=/opt/new/bin/metis host\n"
            ),
            Some(PathBuf::from("/opt/new/bin/metis"))
        );
        assert_eq!(
            parse_unit_exec_start_binary(
                "[Service]\nExecStart=\nExecStart=/opt/first/bin/metis host\nExecStart=/opt/second/bin/metis host\n"
            ),
            Some(PathBuf::from("/opt/second/bin/metis"))
        );
        assert_eq!(
            parse_unit_exec_start_binary(
                "[Service]\nExecStart=/opt/old/bin/metis host\nExecStart=\n"
            ),
            None
        );
        assert_eq!(
            parse_exec_start_binary("/usr/local/bin/metis host"),
            Some(PathBuf::from("/usr/local/bin/metis"))
        );

        // `resolve_current_release` must parse untruncated `systemctl show` output
        // even when `ExecStart` exceeds the 512-char display cap.
        let long_path = format!("/opt/{}/bin/metis", "a".repeat(600));
        let raw_show =
            format!("{{ path={long_path} ; argv[]={long_path} host ; ignore_errors=no }}\n");
        let mut io = FakeIo::default();
        let mut runner = FakeRunner::with_outputs([output(0, &raw_show)]);
        let current = resolve_current_release(
            &mut io,
            &mut runner,
            Path::new(UNIT_PATH),
            Path::new(METIS_HOME),
            None,
            fixed_wall_time(),
        )
        .expect("untruncated ExecStart should resolve");
        assert_eq!(current.binary, PathBuf::from(long_path));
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
        // Start waits for a ready service Host.
        {
            let mut io = FakeIo::default();
            let mut runner = FakeRunner::default();
            let mut host = FakeHostProbe::with_sequence([
                HostStatus::not_found(),
                ready_service_host(200, 1, Some("abc123")),
            ]);
            execute(ServiceCommand::Start, &mut io, &mut runner, &mut host).expect("start service");
            assert_eq!(runner.calls, vec![args(&["--user", "start", UNIT_NAME])]);
            assert!(runner.calls.iter().flatten().all(|arg| arg != "host"));
            assert_eq!(io.removed, Vec::<PathBuf>::new());
            assert_eq!(host.calls, 2);
        }

        // Stop does not probe or remove files.
        {
            let mut io = FakeIo::default();
            let mut runner = FakeRunner::default();
            let mut host = not_found_probe();
            execute(ServiceCommand::Stop, &mut io, &mut runner, &mut host).expect("stop service");
            assert_eq!(runner.calls, vec![args(&["--user", "stop", UNIT_NAME])]);
            assert_eq!(io.removed, Vec::<PathBuf>::new());
            assert_eq!(host.calls, 0);
        }

        // Restart observes previous identity and waits until identity changes.
        {
            let mut io = FakeIo::default();
            let mut runner = FakeRunner::default();
            let mut host = FakeHostProbe::with_sequence([
                ready_service_host(200, 1, Some("old")),
                ready_service_host(200, 1, Some("old")),
                ready_service_host(201, 2, Some("old")),
            ]);
            execute(ServiceCommand::Restart, &mut io, &mut runner, &mut host)
                .expect("restart service");
            assert_eq!(runner.calls, vec![args(&["--user", "restart", UNIT_NAME])]);
            assert_eq!(host.calls, 3);
        }
    }

    #[test]
    fn start_and_restart_fail_with_host_not_ready_when_service_never_comes_up() {
        let mut io = FakeIo::default();
        let mut runner = FakeRunner::default();
        let mut host = not_found_probe();
        let error = execute(ServiceCommand::Start, &mut io, &mut runner, &mut host)
            .expect_err("start should fail when Host never becomes ready");
        assert!(matches!(error, ServiceError::HostNotReady { .. }));

        let mut io = FakeIo::default();
        let mut runner = FakeRunner::default();
        // Restart stays stuck on the old PID/instance -> times out with HostNotReady.
        let mut host = FakeHostProbe {
            status: ready_service_host(500, 1, Some("sha1")),
            sequence: VecDeque::new(),
            calls: 0,
        };
        let error = execute(ServiceCommand::Restart, &mut io, &mut runner, &mut host)
            .expect_err("restart should fail if Host identity never changes");
        assert!(
            matches!(error, ServiceError::HostNotReady { ref detail, .. } if detail.contains("pid=500"))
        );
    }

    #[test]
    fn wait_for_host_ready_succeeds_after_polling_and_checks_identity_and_build_id() {
        let mut clock = FakeClock::fixed();
        let mut host = FakeHostProbe::with_sequence([
            HostStatus::not_found(),
            ready_service_host(100, 1, Some("old-sha")),
            ready_service_host(101, 2, Some("wrong-sha")),
            ready_service_host(101, 2, Some("target-sha")),
        ]);
        let expectation = HostReadyExpectation {
            previous_identity: Some((100, 1)),
            expected_build_id: Some("target-sha".to_owned()),
        };
        let ready = wait_for_host_ready(
            Path::new(METIS_HOME),
            &mut host,
            &mut clock,
            Duration::from_secs(5),
            Duration::from_millis(200),
            &expectation,
        )
        .expect("Host should become ready on fourth probe");
        assert_eq!(ready.pid, Some(101));
        assert_eq!(ready.build_id.as_deref(), Some("target-sha"));
        assert_eq!(clock.sleeps, vec![Duration::from_millis(200); 3]);
    }

    #[test]
    fn wait_for_host_ready_times_out_with_diagnostic_without_real_sleep() {
        let mut clock = FakeClock::fixed();
        let mut host = FakeHostProbe {
            status: ready_service_host(101, 2, Some("old-sha")),
            sequence: VecDeque::new(),
            calls: 0,
        };
        let expectation = HostReadyExpectation {
            previous_identity: Some((100, 1)),
            expected_build_id: Some("new-sha".to_owned()),
        };
        let error = wait_for_host_ready(
            Path::new(METIS_HOME),
            &mut host,
            &mut clock,
            Duration::from_secs(1),
            Duration::from_millis(250),
            &expectation,
        )
        .expect_err("wrong buildId must time out");
        assert!(matches!(
            error,
            ServiceError::HostNotReady { timeout_secs: 1, ref detail }
            if detail.contains("old-sha") && detail.contains("new-sha")
        ));
        assert_eq!(clock.sleeps, vec![Duration::from_millis(250); 4]);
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
        let mut runner = FakeRunner::with_outputs([
            output(0, "active\n"),
            output(1, "disabled\n"),
            output(
                0,
                "{ path=/opt/metis/bin/metis ; argv[]=/opt/metis/bin/metis host }\n",
            ),
        ]);
        let mut host = FakeHostProbe {
            status: HostStatus::discovered(
                HostMode::Private,
                false,
                Some("authentication refused".to_owned()),
            ),
            sequence: VecDeque::new(),
            calls: 0,
        };
        let report =
            execute(ServiceCommand::Status, &mut io, &mut runner, &mut host).expect("query status");

        assert_eq!(
            runner.calls,
            vec![
                args(&["--user", "is-active", UNIT_NAME]),
                args(&["--user", "is-enabled", UNIT_NAME]),
                args(&["--user", "show", "-p", "ExecStart", "--value", UNIT_NAME]),
            ]
        );
        let ServiceReport::Status(status) = report else {
            panic!("status report expected");
        };
        assert_eq!(status.unit.active, "active");
        assert_eq!(status.unit.enabled, "disabled");
        assert!(
            status
                .unit
                .exec_start
                .as_deref()
                .is_some_and(|value| value.contains("/opt/metis/bin/metis"))
        );
        assert_eq!(status.host.discovery, HostDiscovery::Found);
        assert!(!status.host.ready);
        assert_eq!(status.host.mode, Some(HostMode::Private));
        assert_eq!(status.last_upgrade, None);
        assert_eq!(host.calls, 1);
    }

    #[test]
    fn status_populates_extended_host_metadata_exec_start_and_last_upgrade() {
        let record = UpgradeRecord {
            id: "20261209T050000Z-42".to_owned(),
            status: UpgradeStatus::Succeeded,
            started_at: "2026-12-09T05:00:00Z".to_owned(),
            finished_at: Some("2026-12-09T05:00:04Z".to_owned()),
            from: None,
            to: Some(ReleaseRecord {
                release_id: "0.2.0-abc123-20261209T050000Z".to_owned(),
                dir: PathBuf::from("/state/metis/releases/0.2.0-abc123-20261209T050000Z"),
                binary: PathBuf::from(
                    "/state/metis/releases/0.2.0-abc123-20261209T050000Z/bin/metis",
                ),
                version: Some("0.2.0".to_owned()),
                build_id: Some("abc123".to_owned()),
                installed_at: "2026-12-09T05:00:00Z".to_owned(),
            }),
            backup_path: Some(PathBuf::from(
                "/state/metis/work/backups/ledger-20261209T050000Z-000.db",
            )),
            error: None,
        };
        let mut io = FakeIo::default().with_file(
            last_upgrade_path(Path::new(METIS_HOME)),
            serde_json::to_string_pretty(&record.to_json()).expect("serialize record"),
        );
        let mut runner = FakeRunner::with_outputs([
            output(0, "active\n"),
            output(0, "enabled\n"),
            output(
                0,
                "{ path=/state/metis/releases/0.2.0-abc123-20261209T050000Z/bin/metis }\n",
            ),
        ]);
        let mut host = FakeHostProbe {
            status: ready_service_host(4242, 7, Some("abc123")),
            sequence: VecDeque::new(),
            calls: 0,
        };

        let ServiceReport::Status(status) =
            execute(ServiceCommand::Status, &mut io, &mut runner, &mut host).expect("status")
        else {
            panic!("expected status report");
        };
        assert_eq!(status.host.version.as_deref(), Some("0.2.0"));
        assert_eq!(status.host.build_id.as_deref(), Some("abc123"));
        assert_eq!(status.host.pid, Some(4242));
        assert_eq!(
            status.host.started_at.as_deref(),
            Some("2026-12-09T05:00:00Z")
        );
        assert_eq!(status.last_upgrade, Some(record));
    }

    #[test]
    fn tar_validation_rejects_absolute_traversal_symlink_escape_and_special_types() {
        // Valid listing with safe relative symlink inside archive.
        validate_tar_listing(
            "pkg/\npkg/bin/metis\npkg/lib/link\n",
            "drwxr-xr-x u/g 0 2026-12-09 05:00 pkg/\n\
             -rwxr-xr-x u/g 10 2026-12-09 05:00 pkg/bin/metis\n\
             lrwxrwxrwx u/g 0 2026-12-09 05:00 pkg/lib/link -> ../bin/metis\n",
        )
        .expect("valid archive passes");

        // Absolute path.
        assert!(
            validate_tar_listing(
                "/etc/passwd\n",
                "-rw-r--r-- u/g 10 2026-12-09 05:00 /etc/passwd\n"
            )
            .is_err()
        );
        // Parent traversal `..`.
        assert!(
            validate_tar_listing(
                "pkg/../../evil\n",
                "-rw-r--r-- u/g 10 2026-12-09 05:00 pkg/../../evil\n"
            )
            .is_err()
        );
        // Symlink escaping target root.
        assert!(
            validate_tar_listing(
                "pkg/lib/escape\n",
                "lrwxrwxrwx u/g 0 2026-12-09 05:00 pkg/lib/escape -> ../../../etc/passwd\n"
            )
            .is_err()
        );
        // Absolute symlink target.
        assert!(
            validate_tar_listing(
                "pkg/lib/abs\n",
                "lrwxrwxrwx u/g 0 2026-12-09 05:00 pkg/lib/abs -> /etc/passwd\n"
            )
            .is_err()
        );
        // Unexpected entry type (FIFO / device).
        assert!(
            validate_tar_listing("pkg/fifo\n", "prw-r--r-- u/g 0 2026-12-09 05:00 pkg/fifo\n")
                .is_err()
        );
        // 2-hop chained symlink escape (`pkg/x/l1 -> ../..`, `pkg/x/l2 -> l1/..`, `pkg/x/l2/evil`).
        assert!(
            validate_tar_listing(
                "pkg/x/l1\npkg/x/l2\npkg/x/l2/evil\n",
                "lrwxrwxrwx u/g 0 2026-12-09 05:00 pkg/x/l1 -> ../..\n\
                 lrwxrwxrwx u/g 0 2026-12-09 05:00 pkg/x/l2 -> l1/..\n\
                 -rw-r--r-- u/g 5 2026-12-09 05:00 pkg/x/l2/evil\n",
            )
            .is_err(),
            "2-hop chained symlink escape must be rejected"
        );
        // 2-hop chained symlink escape even without a child file entry.
        assert!(
            validate_tar_listing(
                "pkg/x/l1\npkg/x/l2\n",
                "lrwxrwxrwx u/g 0 2026-12-09 05:00 pkg/x/l1 -> ../..\n\
                 lrwxrwxrwx u/g 0 2026-12-09 05:00 pkg/x/l2 -> l1/..\n",
            )
            .is_err(),
            "chained symlink resolving outside archive root must be rejected"
        );
        // Archive entry whose parent traverses a safe symlink is also rejected.
        assert!(
            validate_tar_listing(
                "pkg/lib/dirlink\npkg/lib/dirlink/file\n",
                "lrwxrwxrwx u/g 0 2026-12-09 05:00 pkg/lib/dirlink -> ../bin\n\
                 -rw-r--r-- u/g 5 2026-12-09 05:00 pkg/lib/dirlink/file\n",
            )
            .is_err(),
            "entry traversing symlink ancestor must be rejected"
        );
        // Legitimate pnpm/shared-lib relative symlinks remain allowed.
        validate_tar_listing(
            "pkg/\npkg/lib/metis-host/node_modules/.pnpm/foo/index.js\npkg/lib/metis-host/node_modules/foo\n",
            "drwxr-xr-x u/g 0 2026-12-09 05:00 pkg/\n\
             -rw-r--r-- u/g 10 2026-12-09 05:00 pkg/lib/metis-host/node_modules/.pnpm/foo/index.js\n\
             lrwxrwxrwx u/g 0 2026-12-09 05:00 pkg/lib/metis-host/node_modules/foo -> .pnpm/foo\n",
        )
        .expect("safe pnpm symlink inside archive passes");
    }

    fn create_valid_release_dir(root: &Path, version: &str, build_id: &str) {
        fs::create_dir_all(root.join("bin")).expect("create bin");
        fs::create_dir_all(root.join("lib/metis-host/lib")).expect("create host dir");
        for bin in ["bin/metis", "bin/node"] {
            let path = root.join(bin);
            fs::write(&path, "#!/bin/sh\nexit 0\n").expect("write bin");
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("chmod bin");
        }
        fs::write(root.join("lib/metis-host/lib/host.js"), "// host\n").expect("write host.js");
        fs::write(
            root.join("release.json"),
            serde_json::to_string_pretty(&json!({
                "version": version,
                "buildId": build_id,
            }))
            .expect("release.json"),
        )
        .expect("write release.json");
    }

    #[test]
    fn stage_release_stages_valid_tar_archive_and_reads_release_json() {
        let dir = temporary_directory();
        let metis_home = dir.0.join("metis-home");
        fs::create_dir_all(&metis_home).expect("create metis home");
        let pkg_parent = dir.0.join("src");
        let pkg_dir = pkg_parent.join("metis-headless-0.2.0-x86_64");
        create_valid_release_dir(&pkg_dir, "0.2.0", "deadbeef1234");
        let archive = dir.0.join("metis-headless-0.2.0.tar.gz");
        let status = Command::new("tar")
            .args([
                "-czf",
                archive.to_str().unwrap(),
                "-C",
                pkg_parent.to_str().unwrap(),
                "metis-headless-0.2.0-x86_64",
            ])
            .status()
            .expect("pack tar.gz");
        assert!(status.success());

        let wall = fixed_wall_time();
        let mut stager = SystemReleaseStager;
        let record = stager
            .stage(&archive, &metis_home, wall)
            .expect("stage valid archive");

        assert_eq!(record.release_id, "20261209T050000Z-0.2.0-deadbeef1234");
        assert_eq!(record.version.as_deref(), Some("0.2.0"));
        assert_eq!(record.build_id.as_deref(), Some("deadbeef1234"));
        assert!(record.binary.is_file());
        assert!(record.dir.join("bin/node").is_file());
        assert!(record.dir.join("lib/metis-host/lib/host.js").is_file());
        // No leftover `.staging-*` directories remain.
        let entries: Vec<_> = fs::read_dir(metis_home.join(RELEASES_DIR_NAME))
            .expect("read releases")
            .filter_map(Result::ok)
            .collect();
        assert_eq!(entries.len(), 1);
    }

    #[test]
    fn stage_release_rejects_malicious_tar_archives_without_leaving_temp_dirs() {
        let dir = temporary_directory();
        let metis_home = dir.0.join("metis-home");
        fs::create_dir_all(&metis_home).expect("create metis home");
        let archive = dir.0.join("evil.tar.gz");
        fs::write(&archive, b"fake").expect("placeholder archive");

        let mut fake_tar = FakeRunner::with_outputs([
            output(0, "pkg/\npkg/../../escape\n"),
            output(
                0,
                "drwxr-xr-x u/g 0 2026-12-09 05:00 pkg/\n\
                 -rw-r--r-- u/g 5 2026-12-09 05:00 pkg/../../escape\n",
            ),
        ])
        .allowing_any_program();

        let wall = fixed_wall_time();
        let error = stage_release_with(&archive, &metis_home, wall, &mut fake_tar)
            .expect_err("path traversal must be rejected before extraction");
        assert!(matches!(error, ServiceError::InvalidReleaseSource { .. }));
        // Ensure `tar -xzf` was NEVER invoked after validation failed.
        assert_eq!(fake_tar.calls.len(), 2);
        assert!(
            fs::read_dir(metis_home.join(RELEASES_DIR_NAME))
                .expect("releases dir")
                .next()
                .is_none(),
            "temp staging directory must be cleaned up on rejection"
        );
    }

    #[test]
    fn stage_release_stages_extracted_directory_and_rejects_escaping_symlink() {
        use std::os::unix::fs::symlink;

        let dir = temporary_directory();
        let metis_home = dir.0.join("metis-home");
        fs::create_dir_all(&metis_home).expect("create metis home");
        let extracted = dir.0.join("extracted");
        create_valid_release_dir(&extracted, "0.3.0", "cafe12345678");
        let wall = fixed_wall_time();

        let mut stager = SystemReleaseStager;
        let record = stager
            .stage(&extracted, &metis_home, wall)
            .expect("stage extracted directory");
        assert_eq!(record.version.as_deref(), Some("0.3.0"));
        assert!(record.binary.is_file());

        // Now add an escaping symlink inside the source dir and verify rejection.
        let bad_dir = dir.0.join("bad-extracted");
        create_valid_release_dir(&bad_dir, "0.3.1", "bad000000000");
        symlink("../../etc/passwd", bad_dir.join("lib/escape")).expect("create escaping symlink");
        let error = stager
            .stage(&bad_dir, &metis_home, wall)
            .expect_err("escaping symlink in directory must be rejected");
        assert!(matches!(error, ServiceError::InvalidReleaseSource { .. }));
    }

    #[test]
    fn upgrade_detach_stages_and_invokes_exact_systemd_run_unit() {
        let mut io = FakeIo::default().with_file(
            PathBuf::from(UNIT_PATH),
            render_unit(Path::new(EXECUTABLE), Path::new(METIS_HOME)).unwrap(),
        );
        let mut runner = FakeRunner::default().allowing_any_program();
        let mut host = not_found_probe();
        let mut control = FakeHostControl::default();
        let mut backuper = FakeBackuper::default();
        let mut stager = FakeStager::default();
        let mut clock = FakeClock::fixed();

        let report = execute_full(
            ServiceCommand::Upgrade(UpgradeArgs {
                source: PathBuf::from("/tmp/metis-0.2.0.tar.gz"),
                detach: true,
                drain: true,
                drain_timeout: 45,
                force: false,
            }),
            &mut io,
            &mut runner,
            &mut host,
            &mut control,
            &mut backuper,
            &mut stager,
            &mut clock,
        )
        .expect("detach upgrade");

        let ServiceReport::UpgradeDetached {
            upgrade_id,
            unit_name,
            target,
        } = report
        else {
            panic!("expected UpgradeDetached");
        };
        assert_eq!(unit_name, format!("metis-upgrade-{upgrade_id}"));
        assert_eq!(target.release_id, "20261209T050000Z-0.2.0-newbuild123");
        assert_eq!(stager.calls, vec![PathBuf::from("/tmp/metis-0.2.0.tar.gz")]);

        // Verify `last-upgrade.json` recorded `running`.
        let last = read_last_upgrade(&mut io, Path::new(METIS_HOME)).expect("last-upgrade.json");
        assert_eq!(last.status, UpgradeStatus::Running);
        assert_eq!(last.id, upgrade_id);

        // Verify exact `systemd-run` invocation.
        assert_eq!(runner.program_calls.len(), 1);
        let (program, argv) = &runner.program_calls[0];
        assert_eq!(program, Path::new("systemd-run"));
        assert_eq!(
            argv,
            &args(&[
                "--user",
                &format!("--unit={unit_name}"),
                "--service-type=oneshot",
                "--no-block",
                "--",
                EXECUTABLE,
                "service",
                "--home",
                METIS_HOME,
                "apply-upgrade",
                "--upgrade-id",
                &upgrade_id,
                "--release-dir",
                "/state/metis/releases/20261209T050000Z-0.2.0-newbuild123",
                "--release-id",
                "20261209T050000Z-0.2.0-newbuild123",
                "--target-binary",
                "/state/metis/releases/20261209T050000Z-0.2.0-newbuild123/bin/metis",
                "--version",
                "0.2.0",
                "--build-id",
                "newbuild123",
                "--drain",
                "--drain-timeout",
                "45",
            ])
        );
    }

    #[test]
    fn detach_spawn_failure_marks_last_upgrade_as_failed_for_upgrade_and_rollback() {
        // 1. Upgrade --detach where `systemd-run` exits non-zero.
        let mut io = FakeIo::default().with_file(
            PathBuf::from(UNIT_PATH),
            render_unit(Path::new(EXECUTABLE), Path::new(METIS_HOME)).unwrap(),
        );
        let mut runner = FakeRunner::with_outputs([output(1, "")]).allowing_any_program();
        let mut host = not_found_probe();
        let mut control = FakeHostControl::default();
        let mut backuper = FakeBackuper::default();
        let mut stager = FakeStager::default();
        let mut clock = FakeClock::fixed();

        let error = execute_full(
            ServiceCommand::Upgrade(UpgradeArgs {
                source: PathBuf::from("/tmp/metis-0.2.0.tar.gz"),
                detach: true,
                drain: false,
                drain_timeout: 60,
                force: false,
            }),
            &mut io,
            &mut runner,
            &mut host,
            &mut control,
            &mut backuper,
            &mut stager,
            &mut clock,
        )
        .expect_err("failed systemd-run must return error");
        assert!(matches!(error, ServiceError::DetachFailed { .. }));
        let last = read_last_upgrade(&mut io, Path::new(METIS_HOME)).expect("last-upgrade.json");
        assert_eq!(last.status, UpgradeStatus::Failed);
        assert!(last.finished_at.is_some());
        assert!(
            last.error
                .as_deref()
                .is_some_and(|msg| msg.contains("systemd-run")),
            "error must record detach failure: {:?}",
            last.error
        );

        // 2. Rollback --detach where `systemd-run` exits non-zero.
        let prev = ReleaseRecord {
            release_id: "20261208T000000Z-0.1.0-oldsha".to_owned(),
            dir: PathBuf::from("/state/metis/releases/20261208T000000Z-0.1.0-oldsha"),
            binary: PathBuf::from("/state/metis/releases/20261208T000000Z-0.1.0-oldsha/bin/metis"),
            version: Some("0.1.0".to_owned()),
            build_id: Some("oldsha".to_owned()),
            installed_at: "2026-12-08T00:00:00Z".to_owned(),
        };
        let deployment = DeploymentState {
            current: None,
            previous: Some(prev.clone()),
        };
        let mut io = FakeIo::default()
            .with_file(
                deployment_path(Path::new(METIS_HOME)),
                serde_json::to_string_pretty(&deployment.to_json()).unwrap(),
            )
            .with_existing_file(prev.binary);
        let mut runner = FakeRunner::with_outputs([output(1, "")]).allowing_any_program();
        let mut host = not_found_probe();

        let error = execute(
            ServiceCommand::Rollback(RollbackArgs {
                detach: true,
                force: false,
            }),
            &mut io,
            &mut runner,
            &mut host,
        )
        .expect_err("failed rollback systemd-run must return error");
        assert!(matches!(error, ServiceError::DetachFailed { .. }));
        let last = read_last_upgrade(&mut io, Path::new(METIS_HOME)).expect("last-upgrade.json");
        assert_eq!(last.status, UpgradeStatus::Failed);
        assert!(last.finished_at.is_some());
        assert!(last.error.is_some());
    }

    #[test]
    fn upgrade_drain_waits_for_quiescence_then_prepares_backs_up_and_restarts() {
        let target_binary =
            PathBuf::from("/state/metis/releases/20261209T050000Z-0.2.0-newbuild123/bin/metis");
        let mut io = FakeIo::default()
            .with_file(
                PathBuf::from(UNIT_PATH),
                render_unit(Path::new(EXECUTABLE), Path::new(METIS_HOME)).unwrap(),
            )
            .with_existing_file(target_binary.clone());
        let mut runner = FakeRunner::default();
        let mut host = FakeHostProbe::with_sequence([
            ready_service_host(100, 1, Some("oldbuild")),
            ready_service_host(200, 2, Some("newbuild123")),
        ]);
        let mut control = FakeHostControl {
            activities: VecDeque::from([
                Ok(Some(HostActivitySnapshot {
                    running_sessions: 1,
                    ..HostActivitySnapshot::default()
                })),
                Ok(Some(HostActivitySnapshot::default())),
            ]),
            ..FakeHostControl::default()
        };
        let mut backuper = FakeBackuper::default();
        let mut stager = FakeStager::default();
        let mut clock = FakeClock::fixed();

        let report = execute_full(
            ServiceCommand::Upgrade(UpgradeArgs {
                source: PathBuf::from("/tmp/metis.tar.gz"),
                detach: false,
                drain: true,
                drain_timeout: 10,
                force: false,
            }),
            &mut io,
            &mut runner,
            &mut host,
            &mut control,
            &mut backuper,
            &mut stager,
            &mut clock,
        )
        .expect("drain upgrade succeeds");

        let ServiceReport::Upgraded { record } = report else {
            panic!("expected Upgraded report");
        };
        assert_eq!(record.status, UpgradeStatus::Succeeded);
        assert_eq!(clock.sleeps, vec![Duration::from_secs(1)]);
        assert_eq!(backuper.calls.len(), 1);
        assert_eq!(control.prepare_calls.len(), 1);
        assert_eq!(
            control.prepare_calls[0].old_build_sha.as_deref(),
            Some("oldbuild")
        );
        assert_eq!(
            control.prepare_calls[0].target_build_sha.as_deref(),
            Some("newbuild123")
        );
        assert_eq!(
            control.prepare_calls[0].reason.as_deref(),
            Some("service-upgrade")
        );
        assert_eq!(
            runner.calls,
            vec![
                args(&["--user", "daemon-reload"]),
                args(&["--user", "restart", UNIT_NAME]),
            ]
        );
    }

    #[test]
    fn upgrade_drain_timeout_without_force_aborts_with_activity_summary() {
        let target_binary =
            PathBuf::from("/state/metis/releases/20261209T050000Z-0.2.0-newbuild123/bin/metis");
        let mut io = FakeIo::default()
            .with_file(
                PathBuf::from(UNIT_PATH),
                render_unit(Path::new(EXECUTABLE), Path::new(METIS_HOME)).unwrap(),
            )
            .with_existing_file(target_binary);
        let mut runner = FakeRunner::default();
        let mut host = FakeHostProbe::with_sequence([ready_service_host(100, 1, Some("oldbuild"))]);
        let busy = HostActivitySnapshot {
            running_sessions: 2,
            queued_prompt_count: 1,
            pending_inputs: 0,
            running_jobs: 1,
            verifying_deliveries: 0,
        };
        let mut control = FakeHostControl {
            activities: VecDeque::from([Ok(Some(busy)), Ok(Some(busy)), Ok(Some(busy))]),
            ..FakeHostControl::default()
        };
        let mut backuper = FakeBackuper::default();
        let mut stager = FakeStager::default();
        let mut clock = FakeClock::fixed();

        let error = execute_full(
            ServiceCommand::Upgrade(UpgradeArgs {
                source: PathBuf::from("/tmp/metis.tar.gz"),
                detach: false,
                drain: true,
                drain_timeout: 2,
                force: false,
            }),
            &mut io,
            &mut runner,
            &mut host,
            &mut control,
            &mut backuper,
            &mut stager,
            &mut clock,
        )
        .expect_err("drain timeout must abort without --force");

        assert!(matches!(
            error,
            ServiceError::DrainTimeout { timeout_secs: 2, ref activity }
            if activity.contains("2 running sessions") && activity.contains("1 running job")
        ));
        assert!(runner.calls.is_empty(), "must not restart when drain fails");
        assert_eq!(control.prepare_calls.len(), 0);
        assert_eq!(backuper.calls.len(), 0);
        let last = read_last_upgrade(&mut io, Path::new(METIS_HOME)).expect("last-upgrade");
        assert_eq!(last.status, UpgradeStatus::Failed);
    }

    #[test]
    fn upgrade_default_snapshots_active_host_and_updates_deployment_and_prunes_releases() {
        let target_binary =
            PathBuf::from("/state/metis/releases/20261209T050000Z-0.2.0-newbuild123/bin/metis");
        let mut io = FakeIo::default()
            .with_file(
                PathBuf::from(UNIT_PATH),
                render_unit(Path::new(EXECUTABLE), Path::new(METIS_HOME)).unwrap(),
            )
            .with_existing_file(target_binary.clone());
        io.dirs.insert(
            PathBuf::from(METIS_HOME).join(RELEASES_DIR_NAME),
            vec![
                "20261201T000000Z-0.1.0-a".to_owned(),
                "20261202T000000Z-0.2.0-b".to_owned(),
                "20261203T000000Z-0.9.0-c".to_owned(),
                "20261204T000000Z-0.10.0-d".to_owned(),
                "20261209T050000Z-0.2.0-newbuild123".to_owned(),
            ],
        );
        let mut runner = FakeRunner::default();
        let mut host = FakeHostProbe::with_sequence([
            ready_service_host(100, 1, Some("oldbuild")),
            ready_service_host(200, 2, Some("newbuild123")),
        ]);
        let mut control = FakeHostControl {
            activities: VecDeque::from([Ok(Some(HostActivitySnapshot {
                running_sessions: 3,
                ..HostActivitySnapshot::default()
            }))]),
            ..FakeHostControl::default()
        };
        let mut backuper = FakeBackuper::default();
        let mut stager = FakeStager::default();
        let mut clock = FakeClock::fixed();

        let report = execute_full(
            ServiceCommand::Upgrade(UpgradeArgs {
                source: PathBuf::from("/tmp/metis.tar.gz"),
                detach: false,
                drain: false,
                drain_timeout: 60,
                force: false,
            }),
            &mut io,
            &mut runner,
            &mut host,
            &mut control,
            &mut backuper,
            &mut stager,
            &mut clock,
        )
        .expect("default upgrade with active sessions snapshots and succeeds");

        assert!(matches!(report, ServiceReport::Upgraded { .. }));
        assert_eq!(control.prepare_calls.len(), 1);
        assert_eq!(backuper.calls.len(), 1);

        // Verify legacy previous captured in deployment.json.
        let deployment = read_deployment(&mut io, Path::new(METIS_HOME));
        assert_eq!(
            deployment.current.as_ref().map(|r| r.binary.as_path()),
            Some(target_binary.as_path())
        );
        let prev = deployment
            .previous
            .expect("previous captured from legacy unit");
        assert_eq!(prev.release_id, "legacy");
        assert_eq!(prev.binary, PathBuf::from(EXECUTABLE));

        // Verify oldest 2 releases pruned while newest 3 (including `0.10.0`) are retained.
        assert_eq!(
            io.removed_dirs,
            vec![
                PathBuf::from("/state/metis/releases/20261202T000000Z-0.2.0-b"),
                PathBuf::from("/state/metis/releases/20261201T000000Z-0.1.0-a"),
            ]
        );
    }

    #[test]
    fn prune_old_releases_orders_by_timestamp_so_0_10_0_is_not_pruned_before_0_2_0() {
        let dir = temporary_directory();
        let releases_dir = dir.0.join(RELEASES_DIR_NAME);
        fs::create_dir_all(&releases_dir).expect("create releases dir");
        let base = fixed_wall_time();
        let id_020 = allocate_release_id(&releases_dir, Some("0.2.0"), Some("sha1"), base);
        let id_030 = allocate_release_id(
            &releases_dir,
            Some("0.3.0"),
            Some("sha2"),
            base + Duration::from_secs(60),
        );
        let id_090 = allocate_release_id(
            &releases_dir,
            Some("0.9.0"),
            Some("sha3"),
            base + Duration::from_secs(120),
        );
        let id_0100 = allocate_release_id(
            &releases_dir,
            Some("0.10.0"),
            Some("sha4"),
            base + Duration::from_secs(180),
        );

        let mut io = FakeIo::default();
        io.dirs.insert(
            PathBuf::from(METIS_HOME).join(RELEASES_DIR_NAME),
            vec![id_020.clone(), id_030, id_090, id_0100],
        );
        prune_old_releases(&mut io, Path::new(METIS_HOME), &DeploymentState::default());

        assert_eq!(
            io.removed_dirs,
            vec![
                PathBuf::from(METIS_HOME)
                    .join(RELEASES_DIR_NAME)
                    .join(id_020)
            ],
            "0.2.0 (oldest timestamp) must be pruned, keeping 0.10.0"
        );
    }

    #[test]
    fn upgrade_health_check_failure_automatically_rolls_back_and_records_rolled_back() {
        let original_unit = render_unit(Path::new(EXECUTABLE), Path::new(METIS_HOME)).unwrap();
        let target_binary =
            PathBuf::from("/state/metis/releases/20261209T050000Z-0.2.0-newbuild123/bin/metis");
        let recovery_path = restart_recovery_path(Path::new(METIS_HOME));
        let unconsumed_recovery = serde_json::to_string_pretty(&json!({
            "version": 1,
            "token": "tok-123",
            "createdAt": "2026-12-09T05:00:00Z",
            "expiresAt": "2026-12-09T05:05:00Z",
            "oldBuildSha": "oldbuild",
            "targetBuildSha": "newbuild123",
            "reason": "service-upgrade",
            "sessions": []
        }))
        .expect("serialize restart-recovery.json");
        let mut io = FakeIo::default()
            .with_file(PathBuf::from(UNIT_PATH), original_unit.clone())
            .with_file(recovery_path.clone(), unconsumed_recovery)
            .with_existing_file(target_binary);
        let mut runner = FakeRunner::default();
        // Probe 1 (before): old host live.
        // Probes 2..=12 (wait for new host over 2s/200ms = 11 probes): not found -> timeout.
        // Probe 13 (after rollback restart): old host back up and ready!
        let mut seq = Vec::new();
        seq.push(ready_service_host(100, 1, Some("oldbuild")));
        for _ in 0..11 {
            seq.push(HostStatus::not_found());
        }
        seq.push(ready_service_host(150, 2, Some("oldbuild")));
        let mut host = FakeHostProbe::with_sequence(seq);
        let mut control = FakeHostControl::default();
        let mut backuper = FakeBackuper::default();
        let mut stager = FakeStager::default();
        let mut clock = FakeClock::fixed();

        let error = execute_full(
            ServiceCommand::Upgrade(UpgradeArgs {
                source: PathBuf::from("/tmp/metis.tar.gz"),
                detach: false,
                drain: false,
                drain_timeout: 60,
                force: false,
            }),
            &mut io,
            &mut runner,
            &mut host,
            &mut control,
            &mut backuper,
            &mut stager,
            &mut clock,
        )
        .expect_err("failed health check must return UpgradeRolledBack");

        assert!(matches!(error, ServiceError::UpgradeRolledBack { .. }));
        // Final unit file on disk must be restored to the original unit.
        assert_eq!(io.files.get(Path::new(UNIT_PATH)), Some(&original_unit));
        assert_eq!(
            runner.calls,
            vec![
                args(&["--user", "daemon-reload"]),
                args(&["--user", "restart", UNIT_NAME]),
                args(&["--user", "daemon-reload"]),
                args(&["--user", "restart", UNIT_NAME]),
            ]
        );
        let last = read_last_upgrade(&mut io, Path::new(METIS_HOME)).expect("last-upgrade");
        assert_eq!(last.status, UpgradeStatus::RolledBack);
        assert!(last.error.is_some());

        // Verify unconsumed `restart-recovery.json` was atomically rewritten before
        // restarting the previous Host so resumed sessions see the rollback target.
        let rewritten_raw = io
            .files
            .get(&recovery_path)
            .expect("restart-recovery.json present");
        let rewritten: Value =
            serde_json::from_str(rewritten_raw).expect("valid restart-recovery.json");
        assert_eq!(
            rewritten.get("targetBuildSha").and_then(Value::as_str),
            Some("oldbuild")
        );
        assert_eq!(
            rewritten.get("reason").and_then(Value::as_str),
            Some("service-upgrade-rollback")
        );
        assert_eq!(
            rewritten.get("token").and_then(Value::as_str),
            Some("tok-123"),
            "other snapshot fields must be preserved"
        );
        assert!(
            io.private_writes
                .iter()
                .any(|(path, _)| path == &recovery_path),
            "restart-recovery.json must be written via atomic_write_private (0o600)"
        );
    }

    #[test]
    fn rollback_switches_back_to_previous_and_rejects_when_no_previous_exists() {
        // Without deployment.json / previous -> NoPreviousRelease.
        let mut io = FakeIo::default();
        let mut runner = FakeRunner::default();
        let mut host = not_found_probe();
        let error = execute(
            ServiceCommand::Rollback(RollbackArgs {
                detach: false,
                force: false,
            }),
            &mut io,
            &mut runner,
            &mut host,
        )
        .expect_err("rollback without previous must fail");
        assert!(matches!(error, ServiceError::NoPreviousRelease));

        // With deployment.json containing `previous` -> switches back cleanly.
        let prev = ReleaseRecord {
            release_id: "0.1.0-oldsha-20261208T000000Z".to_owned(),
            dir: PathBuf::from("/state/metis/releases/0.1.0-oldsha-20261208T000000Z"),
            binary: PathBuf::from("/state/metis/releases/0.1.0-oldsha-20261208T000000Z/bin/metis"),
            version: Some("0.1.0".to_owned()),
            build_id: Some("oldsha".to_owned()),
            installed_at: "2026-12-08T00:00:00Z".to_owned(),
        };
        let curr = ReleaseRecord {
            release_id: "0.2.0-newsha-20261209T000000Z".to_owned(),
            dir: PathBuf::from("/state/metis/releases/0.2.0-newsha-20261209T000000Z"),
            binary: PathBuf::from("/state/metis/releases/0.2.0-newsha-20261209T000000Z/bin/metis"),
            version: Some("0.2.0".to_owned()),
            build_id: Some("newsha".to_owned()),
            installed_at: "2026-12-09T00:00:00Z".to_owned(),
        };
        let deployment = DeploymentState {
            current: Some(curr.clone()),
            previous: Some(prev.clone()),
        };
        let mut io = FakeIo::default()
            .with_file(
                deployment_path(Path::new(METIS_HOME)),
                serde_json::to_string_pretty(&deployment.to_json()).unwrap(),
            )
            .with_existing_file(prev.binary.clone());
        let mut runner = FakeRunner::default();
        let mut host = FakeHostProbe::with_sequence([
            ready_service_host(300, 1, Some("newsha")),
            ready_service_host(301, 2, Some("oldsha")),
        ]);
        let mut control = FakeHostControl::default();
        let mut backuper = FakeBackuper::default();
        let mut stager = FakeStager::default();
        let mut clock = FakeClock::fixed();

        let report = execute_full(
            ServiceCommand::Rollback(RollbackArgs {
                detach: false,
                force: false,
            }),
            &mut io,
            &mut runner,
            &mut host,
            &mut control,
            &mut backuper,
            &mut stager,
            &mut clock,
        )
        .expect("rollback succeeds");

        let ServiceReport::RolledBack { record } = report else {
            panic!("expected RolledBack report");
        };
        assert_eq!(record.status, UpgradeStatus::Succeeded);
        assert_eq!(
            control.prepare_calls[0].reason.as_deref(),
            Some("service-rollback")
        );
        assert!(
            io.files
                .get(Path::new(UNIT_PATH))
                .expect("unit written")
                .contains(&prev.binary.to_string_lossy().into_owned())
        );
        let updated = read_deployment(&mut io, Path::new(METIS_HOME));
        assert_eq!(
            updated.current.as_ref().map(|r| &r.binary),
            Some(&prev.binary)
        );
        assert_eq!(
            updated.previous.as_ref().map(|r| &r.binary),
            Some(&curr.binary)
        );
    }

    #[test]
    fn rollback_detach_invokes_systemd_run_with_rollback_flag() {
        let prev = ReleaseRecord {
            release_id: "legacy".to_owned(),
            dir: PathBuf::from("/opt/metis"),
            binary: PathBuf::from("/opt/metis/bin/metis"),
            version: None,
            build_id: None,
            installed_at: "2026-12-08T00:00:00Z".to_owned(),
        };
        let deployment = DeploymentState {
            current: None,
            previous: Some(prev.clone()),
        };
        let mut io = FakeIo::default()
            .with_file(
                deployment_path(Path::new(METIS_HOME)),
                serde_json::to_string_pretty(&deployment.to_json()).unwrap(),
            )
            .with_existing_file(prev.binary.clone());
        let mut runner = FakeRunner::default().allowing_any_program();
        let mut host = not_found_probe();

        let report = execute(
            ServiceCommand::Rollback(RollbackArgs {
                detach: true,
                force: true,
            }),
            &mut io,
            &mut runner,
            &mut host,
        )
        .expect("detach rollback");

        assert!(matches!(report, ServiceReport::UpgradeDetached { .. }));
        assert_eq!(runner.program_calls.len(), 1);
        let (program, argv) = &runner.program_calls[0];
        assert_eq!(program, Path::new("systemd-run"));
        assert!(argv.iter().any(|arg| arg == "--rollback"));
        assert!(argv.iter().any(|arg| arg == "--force"));
    }

    #[test]
    fn ledger_hot_backup_uses_wal_safe_vacuum_into_and_prunes_to_latest_ten() {
        let dir = temporary_directory();
        let metis_home = dir.0.join("metis-home");
        let work_dir = metis_home.join(WORK_DIR_NAME);
        fs::create_dir_all(&work_dir).expect("create work dir");
        let ledger_path = work_dir.join(LEDGER_FILE_NAME);

        // Seed a real WAL-mode SQLite database with an uncheckpointed write.
        let seed_script = r#"
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA wal_autocheckpoint = 0;");
db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL);");
db.prepare("INSERT INTO items (id, title) VALUES (?, ?)").run("T-1", "WAL hot backup row");
db.close();
"#;
        let status = Command::new("node")
            .args(["-e", seed_script, "--", ledger_path.to_str().unwrap()])
            .status()
            .expect("seed WAL ledger.db");
        assert!(status.success(), "seed WAL ledger.db must succeed");

        // Run 12 consecutive hot backups and verify each succeeds, has 0o600 permissions,
        // contains the WAL row, and retains only the latest 10 backups.
        let mut backuper = SqliteLedgerBackuper;
        let base_time = fixed_wall_time();
        let mut latest_backup = None;
        for step in 0..12_u64 {
            let backup = backuper
                .backup(
                    &metis_home,
                    Path::new("node"),
                    base_time + Duration::from_secs(step),
                )
                .expect("WAL hot backup")
                .expect("backup path created");
            let mode = fs::metadata(&backup)
                .expect("backup meta")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
            latest_backup = Some(backup);
        }

        let backups_dir = work_dir.join(BACKUPS_DIR_NAME);
        let mut backup_names: Vec<String> = fs::read_dir(&backups_dir)
            .expect("read backups dir")
            .filter_map(Result::ok)
            .filter_map(|e| e.file_name().to_str().map(ToOwned::to_owned))
            .collect();
        backup_names.sort();
        assert_eq!(backup_names.len(), MAX_RETAINED_BACKUPS);
        assert!(
            backup_names[0].starts_with("ledger-20261209T050002Z-"),
            "oldest two backups should be pruned: {backup_names:?}"
        );

        // Verify the latest backup is a valid standalone SQLite database containing the WAL row.
        let verify_script = r#"
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const rows = db.prepare("SELECT id, title FROM items").all();
db.close();
process.stdout.write(JSON.stringify(rows));
"#;
        let verify = Command::new("node")
            .args([
                "-e",
                verify_script,
                "--",
                latest_backup.unwrap().to_str().unwrap(),
            ])
            .output()
            .expect("verify SQLite backup");
        assert!(verify.status.success());
        assert_eq!(
            String::from_utf8_lossy(&verify.stdout),
            r#"[{"id":"T-1","title":"WAL hot backup row"}]"#
        );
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

    #[test]
    fn timeout_kills_and_reaps_without_real_sleep() {
        let started = Instant::now();
        let mut clock = FakeClock {
            now: started,
            wall: UNIX_EPOCH,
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
        assert_eq!(status.unit.exec_start, None);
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
        let mut permissions = fs::metadata(&path)
            .expect("connection metadata")
            .permissions();
        permissions.set_mode(0o600);
        fs::set_permissions(&path, permissions).expect("secure connection");
        path
    }

    fn connection_fixture(pid: u32, instance: u32) -> serde_json::Value {
        serde_json::json!({
            "webUrl": "http://127.0.0.1:12345/",
            "authUrl": "http://127.0.0.1:12345/connect?token=test",
            "controlAddress": "127.0.0.1:12346",
            "protocol": SUPPORTED_HOST_PROTOCOL,
            "version": env!("CARGO_PKG_VERSION"),
            "buildId": "abc123def456",
            "pid": pid,
            "instance": instance,
            "mode": "service",
            "startedAt": 1_796_792_400_000_u64,
        })
    }

    fn write_connection(home: &Path, pid: u32, instance: u32) -> PathBuf {
        write_connection_value(home, &connection_fixture(pid, instance))
    }

    fn hold_host_lock(home: &Path) -> fs::File {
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
        assert_eq!(status.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
        assert_eq!(status.build_id.as_deref(), Some("abc123def456"));
        assert_eq!(status.pid, Some(101));
        assert_eq!(status.instance, Some(7));
        assert_eq!(status.started_at.as_deref(), Some("2026-12-09T05:00:00Z"));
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
        use std::os::unix::fs::symlink;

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
        assert_eq!(
            fs::metadata(&unit)
                .expect("unit metadata")
                .permissions()
                .mode()
                & 0o777,
            0o644
        );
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
