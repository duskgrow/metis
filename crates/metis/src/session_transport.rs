//! Asynchronous Host Session transport on a dedicated tokio thread.
//!
//! The transport forwards ordered follow frames and `$events` unchanged;
//! interpreting them belongs to the UI-thread projection. Bounded queues apply
//! backpressure instead of dropping ordered frames. The command worker owns
//! the `DshClient` exclusively, so the pump loop cannot execute RPCs even by
//! accident: streams and the independent close signal always keep progress.

use std::{
    collections::{HashMap, VecDeque},
    fmt,
    future::Future,
    io,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard, Weak,
        atomic::{AtomicU64, Ordering},
    },
    thread,
    time::{Duration, SystemTime},
};

use futures_util::stream::{FuturesUnordered, StreamExt as _};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::sync::{mpsc, oneshot, watch};

#[path = "host_discovery.rs"]
pub mod host_discovery;

pub use host_discovery::LocalHostRegistry;

use crate::{
    client::{
        ApprovalOutcome, ApprovalRequest, AttachmentErrorReason, ClientError, ClientResult,
        CommandDescriptor, CommandExecuteResponse, CommandSubmitAttachment, ConfigurableProvider,
        CredentialInfo, DiscoveredModel, DshClient, DshClientConfig, DshStream,
        FileReferenceCandidate, GitDiffFileResponse, GitStatusEntry, GitStatusResponse, HostEvent,
        HostEvents, ImageAttachmentData, ImageAttachmentRef, JobFollowFrame, JobFollowStream,
        JobKillOutcome, JobListFrame, JobListStream, JobView, ModelCatalog, ModelDiscoveryRequest,
        ModelSelection, PermissionCatalog, Project, ProjectReadPreview, PromptMode, PromptPart,
        QueueUpdateAction, SessionForkResult, SessionObserveProjectionsStream,
        SessionObserveStateStream, SessionProjectionUpdate, SessionProjections,
        SessionSearchResult, SessionStateSnapshot, SessionSummary, SettingsDescription,
        SettingsNamespaceView, SettingsPathOp, TerminalErrorKind, TextBudgetError,
        TransportErrorDisposition, UploadedAttachment, UserQuestionOutcome, UserQuestionRequest,
        parse_git_status_porcelain_z, validate_permission_preset, validate_prompt_parts,
    },
    headless::{HostMode, HostState},
    remote_ssh::{RemoteSshConfig, RemoteSshError, SshRunner, SshTunnelGuard, SystemSshRunner},
    runtime::{
        DshRuntime, DshRuntimeConfig, DshSupervisor, RuntimePlatform, SUPPORTED_HOST_PROTOCOL,
        SystemPlatform,
    },
};

/// Ordered events are never dropped; a full queue slows the Host stream.
const EVENT_CAPACITY: usize = 16;
/// User intents are low-frequency; a full queue is reported to the sender.
const COMMAND_CAPACITY: usize = 16;
/// Snapshot budget for the visible Session window.
const FOLLOW_MESSAGE_LIMIT: u64 = 200;

const MAX_RELEASE_DIAGNOSTIC_BYTES: usize = 64;

/// Release metadata is untrusted and appears in user-facing diagnostics.
#[derive(Clone, Eq, PartialEq)]
pub struct ReleaseVersion(String);

impl ReleaseVersion {
    fn from_metadata(value: Option<&Value>) -> Self {
        value
            .and_then(Value::as_str)
            .map_or_else(|| Self("unknown".to_owned()), Self::from)
    }
}

impl From<&str> for ReleaseVersion {
    fn from(version: &str) -> Self {
        let valid = !version.is_empty()
            && version.len() <= MAX_RELEASE_DIAGNOSTIC_BYTES
            && version.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'+' | b'_')
            });
        Self(if valid {
            version.to_owned()
        } else {
            "redacted".to_owned()
        })
    }
}

impl From<String> for ReleaseVersion {
    fn from(version: String) -> Self {
        Self::from(version.as_str())
    }
}

impl fmt::Display for ReleaseVersion {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl fmt::Debug for ReleaseVersion {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_tuple("ReleaseVersion")
            .field(&self.0)
            .finish()
    }
}

/// Target Host that a Workbench window attaches to: either a local Host
/// managed/discovered on disk or a remote Host reached over OpenSSH port
/// forwarding.
#[derive(Clone, Debug)]
pub enum SessionHostTarget {
    Local(DshRuntimeConfig),
    Remote(RemoteSshConfig),
}

impl SessionHostTarget {
    /// Stable host identifier used for projection and restore-state isolation.
    #[must_use]
    pub fn host_id(&self) -> String {
        match self {
            Self::Local(_) => "local".to_owned(),
            Self::Remote(remote) => remote.host_id(),
        }
    }

    /// Whether this target attaches to a remote Host over SSH.
    #[must_use]
    pub const fn is_remote(&self) -> bool {
        matches!(self, Self::Remote(_))
    }

    /// Return the local runtime configuration when targeting a local Host.
    #[must_use]
    pub const fn local_runtime(&self) -> Option<&DshRuntimeConfig> {
        match self {
            Self::Local(runtime) => Some(runtime),
            Self::Remote(_) => None,
        }
    }

    /// Mutably borrow the local runtime configuration when targeting a local Host.
    #[must_use]
    pub const fn local_runtime_mut(&mut self) -> Option<&mut DshRuntimeConfig> {
        match self {
            Self::Local(runtime) => Some(runtime),
            Self::Remote(_) => None,
        }
    }

    /// Return the remote SSH configuration when targeting a remote Host.
    #[must_use]
    pub const fn remote(&self) -> Option<&RemoteSshConfig> {
        match self {
            Self::Local(_) => None,
            Self::Remote(remote) => Some(remote),
        }
    }

    /// Effective discovery / connect timeout budget for this Host target.
    #[must_use]
    pub const fn startup_timeout(&self) -> Duration {
        match self {
            Self::Local(runtime) => runtime.startup_timeout,
            Self::Remote(remote) => remote.connect_timeout,
        }
    }
}

/// Everything needed to attach to or start a Workbench Host and optionally open
/// an initial project-attached Session. Construction is blocking; graphical
/// callers run it on a background executor.
#[derive(Clone, Debug)]
pub struct LocalSessionConfig {
    pub target: SessionHostTarget,
    /// Local Metis state root (`<METIS_HOME>`) used for desktop-local state
    /// such as restore snapshots.
    pub local_state_root: PathBuf,
    pub client: DshClientConfig,
    /// Optional initial project path on the target Host. When `None`, the
    /// session attaches to the Host without opening a project immediately.
    pub project_path: Option<String>,
    pub started_at: SystemTime,
}

impl LocalSessionConfig {
    /// Construct a local-Host session configuration with an optional initial
    /// UTF-8 project path.
    #[must_use]
    pub fn local(
        runtime: DshRuntimeConfig,
        project_path: Option<String>,
        client: DshClientConfig,
        started_at: SystemTime,
    ) -> Self {
        let local_state_root = runtime
            .home
            .parent()
            .map_or_else(|| runtime.home.clone(), Path::to_path_buf);
        Self {
            target: SessionHostTarget::Local(runtime),
            local_state_root,
            client,
            project_path,
            started_at,
        }
    }

    /// Compatibility helper for local callers and tests starting from a [`Path`].
    pub fn local_path(
        runtime: DshRuntimeConfig,
        project_path: &Path,
        client: DshClientConfig,
        started_at: SystemTime,
    ) -> Result<Self, LocalSessionError> {
        let project_path = project_path
            .to_str()
            .ok_or(LocalSessionError::ProjectPathNotUtf8)?
            .to_owned();
        Ok(Self::local(runtime, Some(project_path), client, started_at))
    }

    /// Construct a remote-SSH Host session configuration.
    #[must_use]
    pub fn remote(
        remote: RemoteSshConfig,
        project_path: Option<String>,
        local_state_root: PathBuf,
        client: DshClientConfig,
        started_at: SystemTime,
    ) -> Self {
        Self {
            target: SessionHostTarget::Remote(remote),
            local_state_root,
            client,
            project_path,
            started_at,
        }
    }

    /// Stable host identifier (`"local"` or `"ssh:<target>"`).
    #[must_use]
    pub fn host_id(&self) -> String {
        self.target.host_id()
    }

    /// Whether this configuration targets a remote SSH Host.
    #[must_use]
    pub const fn is_remote(&self) -> bool {
        self.target.is_remote()
    }

    /// Borrow the local [`DshRuntimeConfig`] if targeting a local Host.
    #[must_use]
    pub const fn local_runtime(&self) -> Option<&DshRuntimeConfig> {
        self.target.local_runtime()
    }

    /// Mutably borrow the local [`DshRuntimeConfig`] if targeting a local Host.
    #[must_use]
    pub const fn local_runtime_mut(&mut self) -> Option<&mut DshRuntimeConfig> {
        self.target.local_runtime_mut()
    }
}

/// A Host Session handle bound to a shared local or remote Host. Each window
/// owns one handle; only the last handle can stop a desktop-owned private Host
/// or close a shared local SSH tunnel.
pub struct LocalSession {
    shared: Option<Arc<SharedHost>>,
    slot: Arc<host_discovery::HostSlot>,
    project: Option<Project>,
    session_id: Option<String>,
}

/// A synchronous window-lease reservation held across cold-start scheduling.
/// Dropping it before start is still a per-slot release, not an ownerless gap.
pub struct LocalSessionStart {
    slot_key: host_discovery::HostSlotKey,
    slot: Arc<host_discovery::HostSlot>,
    reserved: Option<Arc<SharedHost>>,
    armed: bool,
}

pub(super) struct SharedHost {
    pub(super) client: LocalProjectClient,
    pub(super) private: RwLock<Option<PrivateHost>>,
    pub(super) tunnel: RwLock<Option<SshTunnelGuard>>,
}

/// Borrow guard over the desktop-owned private [`DshRuntime`] held by a
/// [`LocalSession`].
pub struct PrivateRuntimeGuard<'a> {
    guard: RwLockReadGuard<'a, Option<PrivateHost>>,
}

impl std::ops::Deref for PrivateRuntimeGuard<'_> {
    type Target = DshRuntime;

    fn deref(&self) -> &Self::Target {
        &self
            .guard
            .as_ref()
            .expect("an attached Host has no desktop-owned runtime")
            .runtime
    }
}

pub(super) struct PrivateHost {
    pub(super) runtime: DshRuntime,
    pub(super) host_state: Arc<Mutex<HostState>>,
}

struct HostEndpointState {
    auth_url: String,
    ownership: LocalHostOwnership,
    revision: u64,
}

enum RediscoveryTarget {
    Local {
        home: PathBuf,
        runtime_config: DshRuntimeConfig,
        started_at: SystemTime,
    },
    Remote {
        remote_config: RemoteSshConfig,
        ssh_runner: Arc<dyn SshRunner>,
    },
}

struct RediscoveryContext {
    target: RediscoveryTarget,
    slot: Arc<host_discovery::HostSlot>,
    shared: Weak<SharedHost>,
}

/// Result of a single-flight Host rediscovery attempt.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HostRediscoveryOutcome {
    /// Current ownership mode of the discovered or started Host.
    pub ownership: LocalHostOwnership,
    /// Whether the active Host endpoint (`auth_url`) or ownership changed
    /// relative to what the caller had observed before rediscovery.
    pub endpoint_changed: bool,
    /// Monotonic endpoint revision after rediscovery completed.
    pub revision: u64,
}

/// Whether this window attached to an existing local Host, shares its desktop's
/// private runtime owner, or attaches to a remote Host over SSH.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum LocalHostOwnership {
    Attached(HostMode),
    DesktopPrivate,
    Remote {
        target: String,
        remote_home: Option<String>,
    },
}

impl LocalHostOwnership {
    /// Stable host identifier (`"local"`, `"ssh:<target>"`, or
    /// `"ssh:<target>?home=<path>"`). Always matches [`SessionHostTarget::host_id`].
    #[must_use]
    pub fn host_id(&self) -> String {
        match self {
            Self::Attached(_) | Self::DesktopPrivate => "local".to_owned(),
            Self::Remote {
                target,
                remote_home,
            } => crate::remote_ssh::format_remote_host_id(target, remote_home.as_deref()),
        }
    }

    /// Whether this ownership represents a remote SSH Host.
    #[must_use]
    pub const fn is_remote(&self) -> bool {
        matches!(self, Self::Remote { .. })
    }
}

fn host_mode_label(mode: HostMode) -> &'static str {
    match mode {
        HostMode::Service => "service",
        HostMode::Private => "private",
    }
}

enum HostProtocolRelation {
    Older,
    Newer,
    Unknown,
}

fn incompatible_host_action(mode: HostMode, protocol: Option<&str>) -> &'static str {
    let relation = match protocol {
        None => HostProtocolRelation::Older,
        Some(raw) => match raw
            .bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| raw.parse::<u64>().ok())
            .flatten()
        {
            Some(found) if found < u64::from(SUPPORTED_HOST_PROTOCOL) => {
                HostProtocolRelation::Older
            }
            Some(found) if found > u64::from(SUPPORTED_HOST_PROTOCOL) => {
                HostProtocolRelation::Newer
            }
            _ => HostProtocolRelation::Unknown,
        },
    };
    match (relation, mode) {
        (HostProtocolRelation::Older, HostMode::Private) => {
            "close the old Metis desktop that owns this private Host, then restart Metis"
        }
        (HostProtocolRelation::Older, HostMode::Service) => {
            "the service owner must run `metis service install` to update the unit, then `metis service restart`"
        }
        (HostProtocolRelation::Newer, HostMode::Private) => {
            "use the newer Metis desktop that owns this private Host, or close it before starting this older Metis desktop"
        }
        (HostProtocolRelation::Newer, HostMode::Service) => {
            "upgrade this Metis desktop to match the running service, or have the service owner switch the service release and run `metis service restart`"
        }
        (HostProtocolRelation::Unknown, HostMode::Private) => {
            "close the existing Metis desktop that owns this private Host, then restart Metis"
        }
        (HostProtocolRelation::Unknown, HostMode::Service) => {
            "the service owner must inspect the running service and align it with `metis service install` and `metis service restart`"
        }
    }
}

#[derive(Debug, Error)]
pub enum LocalSessionError {
    #[error("failed to start the local Host: {0}")]
    Runtime(#[source] Box<crate::Error>),
    #[error("failed to create the local Host executor: {0}")]
    Executor(#[source] io::Error),
    #[error("the local project path is not valid UTF-8")]
    ProjectPathNotUtf8,
    #[error("local Host {operation} failed: {source}")]
    Client {
        operation: &'static str,
        #[source]
        source: Box<ClientError>,
    },
    #[error(
        "legacy {} Host at `{}` (release {}) has no numeric protocol; this desktop requires protocol {}; {}",
        host_mode_label(*.mode),
        .home.display(),
        .version,
        SUPPORTED_HOST_PROTOCOL,
        incompatible_host_action(*.mode, None)
    )]
    LegacyHost {
        home: PathBuf,
        version: ReleaseVersion,
        mode: HostMode,
    },
    #[error(
        "incompatible {} Host at `{}` uses protocol {} (release {}); this desktop supports protocol {}; {}",
        host_mode_label(*.mode),
        .home.display(),
        .protocol,
        .version,
        SUPPORTED_HOST_PROTOCOL,
        incompatible_host_action(*.mode, Some(.protocol.as_str()))
    )]
    UnsupportedHostProtocol {
        home: PathBuf,
        protocol: String,
        version: ReleaseVersion,
        mode: HostMode,
    },
    #[error("Host discovery at `{}` failed: {reason}", .home.display())]
    Discovery { home: PathBuf, reason: String },
    #[error(
        "Host at `{}` held the ownership lock but did not become attachable within {timeout:?}: {reason}",
        .home.display()
    )]
    DiscoveryTimeout {
        home: PathBuf,
        timeout: Duration,
        reason: String,
    },
    #[error("{0}")]
    RemoteSsh(#[source] Box<RemoteSshError>),
}

impl From<RemoteSshError> for LocalSessionError {
    fn from(error: RemoteSshError) -> Self {
        Self::RemoteSsh(Box::new(error))
    }
}

impl LocalSessionError {
    /// Classify how a caller should react to a Host discovery or session setup failure.
    #[must_use]
    pub fn classify(&self) -> TransportErrorDisposition {
        match self {
            Self::Client { source, .. } => source.classify(),
            Self::LegacyHost { .. } | Self::UnsupportedHostProtocol { .. } => {
                TransportErrorDisposition::Terminal(TerminalErrorKind::ProtocolError)
            }
            Self::ProjectPathNotUtf8 => {
                TransportErrorDisposition::Terminal(TerminalErrorKind::ProjectUnavailable)
            }
            Self::DiscoveryTimeout { .. } => TransportErrorDisposition::RediscoverHost,
            Self::RemoteSsh(error) => match error.as_ref() {
                RemoteSshError::MissingProtocol { .. }
                | RemoteSshError::UnsupportedProtocol { .. }
                | RemoteSshError::InvalidTarget { .. }
                | RemoteSshError::InvalidRemoteHome { .. } => {
                    TransportErrorDisposition::Terminal(TerminalErrorKind::ProtocolError)
                }
                RemoteSshError::Spawn { source, .. }
                    if matches!(
                        source.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
                    ) =>
                {
                    TransportErrorDisposition::Terminal(TerminalErrorKind::ProtocolError)
                }
                RemoteSshError::Timeout { .. } => TransportErrorDisposition::RediscoverHost,
                RemoteSshError::Spawn { .. }
                | RemoteSshError::LocalPortBind(_)
                | RemoteSshError::ProbeFailed { .. }
                | RemoteSshError::InvalidConnection { .. }
                | RemoteSshError::TunnelExited { .. } => TransportErrorDisposition::RetryTransient,
            },
            Self::Discovery { .. } | Self::Runtime(_) | Self::Executor(_) => {
                TransportErrorDisposition::RetryTransient
            }
        }
    }

    /// Whether this failure is non-recoverable and automatic retry/rediscovery must stop.
    #[must_use]
    pub fn is_terminal(&self) -> bool {
        matches!(self.classify(), TransportErrorDisposition::Terminal(_))
    }

    /// Concise, user-actionable attribution suitable for Workbench status notices.
    #[must_use]
    pub fn user_message(&self) -> String {
        match self {
            Self::LegacyHost { .. } | Self::UnsupportedHostProtocol { .. } => self.to_string(),
            Self::ProjectPathNotUtf8 => {
                "The selected project path is not valid UTF-8 and cannot be opened.".to_owned()
            }
            Self::Client { source, .. } => source.user_message(),
            Self::DiscoveryTimeout { .. } => {
                "Timed out waiting for the local Host to become ready; retrying…".to_owned()
            }
            Self::RemoteSsh(error) => error.to_string(),
            Self::Discovery { .. } | Self::Runtime(_) | Self::Executor(_) => {
                "Failed to reach or start the local Host.".to_owned()
            }
        }
    }
}

fn read_endpoint(lock: &RwLock<HostEndpointState>) -> RwLockReadGuard<'_, HostEndpointState> {
    lock.read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn write_endpoint(lock: &RwLock<HostEndpointState>) -> RwLockWriteGuard<'_, HostEndpointState> {
    lock.write()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn read_private(lock: &RwLock<Option<PrivateHost>>) -> RwLockReadGuard<'_, Option<PrivateHost>> {
    lock.read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn write_private(lock: &RwLock<Option<PrivateHost>>) -> RwLockWriteGuard<'_, Option<PrivateHost>> {
    lock.write()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn write_tunnel(
    lock: &RwLock<Option<SshTunnelGuard>>,
) -> RwLockWriteGuard<'_, Option<SshTunnelGuard>> {
    lock.write()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn lock_host_state(state: &Arc<Mutex<HostState>>) -> MutexGuard<'_, HostState> {
    state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn stop_failed_start(runtime: &mut DshRuntime, state: &Arc<Mutex<HostState>>) {
    let cleanup = runtime.shutdown();
    let mut state = lock_host_state(state);
    if cleanup.is_ok() {
        let _ = state.retire_and_release();
    } else {
        state.retain_failed_cleanup();
    }
}

impl Drop for LocalSessionStart {
    fn drop(&mut self) {
        if self.armed {
            let _operation = self.slot.operation();
            self.reserved.take();
        }
    }
}

#[cfg(debug_assertions)]
static PRIVATE_RETIRE_HOOK: Mutex<Option<Arc<dyn Fn() + Send + Sync>>> = Mutex::new(None);

#[cfg(debug_assertions)]
#[doc(hidden)]
pub fn set_private_retire_hook_for_tests(hook: Option<Arc<dyn Fn() + Send + Sync>>) {
    *PRIVATE_RETIRE_HOOK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = hook;
}

fn before_private_retire() {
    #[cfg(debug_assertions)]
    {
        let hook = PRIVATE_RETIRE_HOOK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if let Some(hook) = hook {
            hook();
        }
    }
}

impl LocalSession {
    /// Compatibility entry point for Workbench cold start. Despite the historic
    /// name, this attaches to an existing Host or uses the stable private home.
    pub fn start_ephemeral(
        supervisor: &DshSupervisor,
        config: &LocalSessionConfig,
    ) -> Result<Self, LocalSessionError> {
        Self::start(supervisor, config)
    }

    /// Discover the configured Host with an isolated sharing registry.
    pub fn start(
        supervisor: &DshSupervisor,
        config: &LocalSessionConfig,
    ) -> Result<Self, LocalSessionError> {
        Self::start_shared(supervisor, config, &LocalHostRegistry::default())
    }

    /// Discover once per registry and canonical Host home. Windows using the same
    /// registry share private ownership instead of attaching to one another.
    pub fn start_shared(
        supervisor: &DshSupervisor,
        config: &LocalSessionConfig,
        registry: &LocalHostRegistry,
    ) -> Result<Self, LocalSessionError> {
        let start = Self::prepare_shared(config, registry)?;
        Self::start_prepared(supervisor, config, start)
    }

    /// Reserve any live owner before a graphical caller schedules cold start.
    /// This closes the ownerless interval between UI creation and its worker.
    pub fn prepare_shared(
        config: &LocalSessionConfig,
        registry: &LocalHostRegistry,
    ) -> Result<LocalSessionStart, LocalSessionError> {
        host_discovery::prepare(config, registry)
    }

    /// Finish a previously reserved cold start. Discovery and owner retirement
    /// are serialized by the slot until the returned window lease is installed.
    pub fn start_prepared(
        supervisor: &DshSupervisor,
        config: &LocalSessionConfig,
        start: LocalSessionStart,
    ) -> Result<Self, LocalSessionError> {
        let ssh_runner: Arc<dyn SshRunner> = Arc::new(SystemSshRunner);
        host_discovery::start_prepared(
            supervisor,
            &crate::runtime::SystemPlatform,
            &ssh_runner,
            config,
            start,
        )
    }

    /// Testable entry point for finishing a reserved cold start with an
    /// injected [`SshRunner`] and [`RuntimePlatform`].
    pub fn start_prepared_with(
        supervisor: &DshSupervisor,
        platform: &dyn RuntimePlatform,
        ssh_runner: &Arc<dyn SshRunner>,
        config: &LocalSessionConfig,
        start: LocalSessionStart,
    ) -> Result<Self, LocalSessionError> {
        host_discovery::start_prepared(supervisor, platform, ssh_runner, config, start)
    }

    fn from_shared(
        shared: Arc<SharedHost>,
        slot: Arc<host_discovery::HostSlot>,
        project: Option<Project>,
        session_id: Option<String>,
    ) -> Self {
        Self {
            shared: Some(shared),
            slot,
            project,
            session_id,
        }
    }

    fn shared(&self) -> &SharedHost {
        self.shared
            .as_deref()
            .expect("local Session Host handle is active")
    }

    /// Initial project opened during cold start, if one was requested.
    #[must_use]
    pub const fn project(&self) -> Option<&Project> {
        self.project.as_ref()
    }

    /// Initial Session ID opened during cold start, if an initial project was
    /// requested.
    #[must_use]
    pub fn session_id(&self) -> Option<&str> {
        self.session_id.as_deref()
    }

    /// Desktop-private runtime diagnostics. Attached and remote Hosts
    /// deliberately expose no owner runtime because their lifecycle belongs to
    /// another process.
    #[must_use]
    pub fn runtime(&self) -> PrivateRuntimeGuard<'_> {
        let guard = read_private(&self.shared().private);
        assert!(
            guard.is_some(),
            "an attached Host has no desktop-owned runtime"
        );
        PrivateRuntimeGuard { guard }
    }

    #[must_use]
    pub fn ownership(&self) -> LocalHostOwnership {
        self.shared().client.ownership()
    }

    /// Stable host identifier (`"local"` or `"ssh:<target>"`).
    #[must_use]
    pub fn host_id(&self) -> String {
        self.shared().client.host_id()
    }

    /// Whether this Session is attached to a remote SSH Host.
    #[must_use]
    pub fn is_remote(&self) -> bool {
        self.shared().client.is_remote()
    }

    /// Monotonic revision of the active Host endpoint for this Session.
    #[must_use]
    pub fn endpoint_revision(&self) -> u64 {
        self.shared().client.endpoint_revision()
    }

    /// Perform single-flight Host rediscovery for this Session's shared Host.
    /// Updates the shared endpoint atomically on success so subsequent
    /// transports and RPCs automatically dial the refreshed Host.
    pub fn rediscover(&self) -> Result<HostRediscoveryOutcome, LocalSessionError> {
        self.shared().client.rediscover()
    }

    /// Start a new client generation bound to the prepared initial Session,
    /// returning `None` when the Host was attached without an initial project.
    #[must_use]
    pub fn spawn_transport(&self) -> Option<SessionTransport> {
        self.session_id
            .as_deref()
            .map(|session_id| self.shared().client.spawn_transport(session_id))
    }

    /// Get a handle for opening more projects without moving the Host owner.
    #[must_use]
    pub fn project_client(&self) -> LocalProjectClient {
        self.shared().client.clone()
    }

    /// Release this window's handle. The last desktop owner stops its private
    /// Host; attached and non-last handles never stop the shared Host.
    pub fn shutdown(&mut self) -> crate::Result<()> {
        let _operation = self.slot.operation();
        let Some(shared) = self.shared.take() else {
            return Ok(());
        };
        match Arc::try_unwrap(shared) {
            Err(shared) => {
                drop(shared);
                Ok(())
            }
            Ok(mut shared) => {
                if shared.has_private() {
                    before_private_retire();
                }
                let result = shared.shutdown();
                if result.is_err() {
                    // Preserve the retryable runtime and its deliberately retained
                    // ownership lock just as the previous single-owner API did.
                    self.shared = Some(Arc::new(shared));
                }
                result
            }
        }
    }
}

impl Drop for LocalSession {
    fn drop(&mut self) {
        let _operation = self.slot.operation();
        // The last strong owner drops `SharedHost` while holding the same slot
        // lock used by discovery and explicit shutdown.
        self.shared.take();
    }
}

impl SharedHost {
    fn has_private(&self) -> bool {
        read_private(&self.private).is_some()
    }

    fn shutdown(&mut self) -> crate::Result<()> {
        // Dropping a remote tunnel only terminates the local `ssh` forwarder
        // and never touches the remote Host process.
        write_tunnel(&self.tunnel).take();
        let mut slot = write_private(&self.private);
        let Some(private) = slot.as_mut() else {
            return Ok(());
        };
        private.shutdown()?;
        slot.take();
        Ok(())
    }
}

impl Drop for SharedHost {
    fn drop(&mut self) {
        write_tunnel(&self.tunnel).take();
        if let Some(mut private) = write_private(&self.private).take()
            && let Err(error) = private.shutdown_on_drop()
        {
            tracing::warn!(%error, "failed to stop the desktop-owned private Host during drop");
        }
    }
}

impl PrivateHost {
    fn shutdown(&mut self) -> crate::Result<()> {
        lock_host_state(&self.host_state).stop_monitoring();
        let cleanup = self.runtime.shutdown();
        let mut state = lock_host_state(&self.host_state);
        match cleanup {
            Ok(()) => state.retire_and_release(),
            Err(error) => {
                let _ = state.retire();
                Err(error)
            }
        }
    }

    fn shutdown_on_drop(&mut self) -> crate::Result<()> {
        lock_host_state(&self.host_state).stop_monitoring();
        let cleanup = self.runtime.shutdown();
        let mut state = lock_host_state(&self.host_state);
        match cleanup {
            Ok(()) => state.retire_and_release(),
            Err(error) => {
                // Field destruction must not release ownership unless the whole
                // runtime tree was proven clean. The OS releases the forgotten
                // lock only when this desktop process itself exits.
                state.retain_failed_cleanup();
                Err(error)
            }
        }
    }
}

/// Optimistic-concurrency conflict returned by `settings/update` or `settings/mutate`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SettingsRevisionConflict {
    pub ns: String,
    pub expected: Option<u64>,
    pub actual: Option<u64>,
    pub message: String,
}

impl fmt::Display for SettingsRevisionConflict {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match (self.expected, self.actual) {
            (Some(expected), Some(actual)) => write!(
                formatter,
                "settings namespace `{}` changed (expected revision {expected}, actual {actual}): {}",
                self.ns, self.message
            ),
            _ => write!(
                formatter,
                "settings namespace `{}` changed: {}",
                self.ns, self.message
            ),
        }
    }
}

/// Branchable failures for Host-level settings, credential, and provider RPCs.
/// Secret values are redacted before entering this error type.
#[derive(Debug, Error)]
pub enum HostConfigError {
    /// No reachable online Host, or the connection/RPC timed out or dropped.
    #[error("Host is offline during {operation}: {reason}")]
    Offline {
        operation: &'static str,
        reason: String,
    },
    /// The Host rejected a mutation because the settings or credential store is read-only.
    #[error("Host {operation} is read-only: {message}")]
    ReadOnly {
        operation: &'static str,
        message: String,
    },
    /// `settings/update` or `settings/mutate` failed optimistic concurrency (`expectedRevision`).
    #[error("{0}")]
    RevisionConflict(SettingsRevisionConflict),
    /// Failed to create the local single-threaded executor for a blocking Host RPC.
    #[error("failed to create the local Host executor: {0}")]
    Executor(#[source] io::Error),
    /// Another Host RPC failure (for example invalid payload, rejected value, or remote error).
    #[error("Host {operation} failed: {source}")]
    Client {
        operation: &'static str,
        #[source]
        source: Box<ClientError>,
    },
}

impl HostConfigError {
    /// Returns the revision conflict details when `expectedRevision` was stale.
    #[must_use]
    pub const fn revision_conflict(&self) -> Option<&SettingsRevisionConflict> {
        match self {
            Self::RevisionConflict(conflict) => Some(conflict),
            _ => None,
        }
    }

    /// Whether the failure indicates the Host is unreachable or offline.
    #[must_use]
    pub const fn is_offline(&self) -> bool {
        matches!(self, Self::Offline { .. })
    }

    /// Whether the Host refused a mutation because the target is read-only.
    #[must_use]
    pub const fn is_read_only(&self) -> bool {
        matches!(self, Self::ReadOnly { .. })
    }

    /// Whether the Host does not expose or support the requested RPC endpoint.
    #[must_use]
    pub fn is_endpoint_unsupported(&self) -> bool {
        matches!(self, Self::Client { source, .. } if source.is_endpoint_unsupported())
    }

    /// Whether the failure came from a local file validation or read error before upload.
    #[must_use]
    pub fn is_local_io(&self) -> bool {
        matches!(
            self,
            Self::Client { source, .. } if matches!(source.as_ref(), ClientError::LocalIo { .. })
        )
    }

    /// Typed attachment rejection reason when the Host returned
    /// `session/attachment-invalid` or `subagent/attachment-invalid`.
    #[must_use]
    pub fn attachment_error_reason(&self) -> Option<AttachmentErrorReason> {
        match self {
            Self::Client { source, .. } => source.attachment_error_reason(),
            _ => None,
        }
    }

    /// Typed text-budget overflow details when the Host returned
    /// `git/budget-exceeded` or `project/budget-exceeded`.
    #[must_use]
    pub fn text_budget_error(&self) -> Option<TextBudgetError> {
        match self {
            Self::Client { source, .. } => source.text_budget_error(),
            _ => None,
        }
    }
}

/// Whole-workspace diff acquisition mode returned by
/// [`LocalProjectClient::workspace_diff_overview`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WorkspaceDiffMode {
    /// Whole-workspace tracked patch fit within the Host text budget.
    FullPatch(String),
    /// Whole-workspace `git/diff` exceeded the Host text budget; callers should
    /// inspect `entries` and load individual files on demand via `git_diff_file`.
    BudgetFallback {
        limit_bytes: u64,
        actual_bytes: Option<u64>,
    },
}

/// Composite workspace diff snapshot combining `git/status` entries (including
/// untracked files) with whole-workspace `git/diff` or its budget-fallback state.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkspaceDiffOverview {
    pub mode: WorkspaceDiffMode,
    pub entries: Vec<GitStatusEntry>,
}

fn strip_repo_prefix(path: &str, prefix_with_slash: &str) -> Option<String> {
    path.strip_prefix(prefix_with_slash)
        .filter(|rest| !rest.is_empty())
        .map(str::to_owned)
}

fn normalize_git_status_entries(
    mut entries: Vec<GitStatusEntry>,
    repo_prefix: Option<&str>,
) -> Vec<GitStatusEntry> {
    let Some(prefix) = repo_prefix
        .map(|prefix| prefix.trim_end_matches('/'))
        .filter(|prefix| !prefix.is_empty())
    else {
        return entries;
    };
    let prefix_with_slash = format!("{prefix}/");
    for entry in &mut entries {
        if let Some(stripped) = strip_repo_prefix(&entry.path, &prefix_with_slash) {
            entry.path = stripped;
        }
        if let Some(orig) = entry.orig_path.as_deref()
            && let Some(stripped) = strip_repo_prefix(orig, &prefix_with_slash)
        {
            entry.orig_path = Some(stripped);
        }
    }
    entries
}

fn resolve_workspace_diff_overview(
    status_result: ClientResult<GitStatusResponse>,
    diff_result: ClientResult<String>,
) -> Result<WorkspaceDiffOverview, HostConfigError> {
    let (entries, status_supported) = match status_result {
        Ok(status) => (
            normalize_git_status_entries(
                parse_git_status_porcelain_z(&status.status),
                status.repo_prefix.as_deref(),
            ),
            true,
        ),
        Err(error) if error.is_endpoint_unsupported() => (Vec::new(), false),
        Err(error) => return Err(classify_host_config_error("git/status", None, None, error)),
    };
    match diff_result {
        Ok(patch) => Ok(WorkspaceDiffOverview {
            mode: WorkspaceDiffMode::FullPatch(patch),
            entries,
        }),
        Err(error) => {
            if status_supported && let Some(budget) = error.text_budget_error() {
                return Ok(WorkspaceDiffOverview {
                    mode: WorkspaceDiffMode::BudgetFallback {
                        limit_bytes: budget.limit_bytes,
                        actual_bytes: budget.actual_bytes,
                    },
                    entries,
                });
            }
            Err(classify_host_config_error("git/diff", None, None, error))
        }
    }
}

fn is_read_only_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("read-only")
        || lower.contains("readonly")
        || lower.contains("read only")
        || lower.contains("not writable")
        || lower.contains("erofs")
        || lower.contains("eacces")
        || lower.contains("eperm")
        || lower.contains("permission denied")
        || lower.contains("operation not permitted")
}

// `dsh-api-settings-controller` maps every non-conflict settings/credential
// write refusal to `settings/rejected` or `credential/rejected` while keeping
// the underlying provider/filesystem error message (e.g. Node `EACCES`/`EROFS`/
// `EPERM`). Inspecting the message on those rejection codes catches read-only
// storage without misclassifying schema or protected-namespace rejections.
fn is_read_only_remote_error(code: &str, message: &str) -> bool {
    matches!(
        code,
        "settings/readonly"
            | "settings/read-only"
            | "credential/readonly"
            | "credential/read-only"
            | "credentials/readonly"
            | "credentials/read-only"
    ) || (matches!(
        code,
        "settings/rejected" | "credential/rejected" | "gateway/forbidden"
    ) && is_read_only_message(message))
}

fn classify_host_config_error(
    operation: &'static str,
    context_ns: Option<&str>,
    expected_revision: Option<u64>,
    error: ClientError,
) -> HostConfigError {
    match error {
        ClientError::Transport { .. }
        | ClientError::Timeout { .. }
        | ClientError::ConnectionClosed => HostConfigError::Offline {
            operation,
            reason: error.to_string(),
        },
        ClientError::Remote {
            code,
            message,
            details,
        } => {
            if code == "settings/conflict" {
                let ns = details
                    .get("ns")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .or_else(|| context_ns.map(str::to_owned))
                    .unwrap_or_default();
                let expected = details
                    .get("expected")
                    .and_then(Value::as_u64)
                    .or(expected_revision);
                let actual = details.get("actual").and_then(Value::as_u64);
                return HostConfigError::RevisionConflict(SettingsRevisionConflict {
                    ns,
                    expected,
                    actual,
                    message,
                });
            }
            if is_read_only_remote_error(&code, &message) {
                return HostConfigError::ReadOnly { operation, message };
            }
            HostConfigError::Client {
                operation,
                source: Box::new(ClientError::Remote {
                    code,
                    message,
                    details,
                }),
            }
        }
        other => HostConfigError::Client {
            operation,
            source: Box::new(other),
        },
    }
}

/// Operations on an already-running Workbench Host without exposing its credentials.
#[derive(Clone)]
pub struct LocalProjectClient {
    endpoint: Arc<RwLock<HostEndpointState>>,
    config: DshClientConfig,
    /// Host-scoped catalog refresh counter shared across every transport and
    /// window attached to the same `SharedHost`.
    catalog_refresh: Arc<watch::Sender<u64>>,
    /// Present for clients created via Host discovery so they can refresh a
    /// stale endpoint through single-flight rediscovery.
    rediscovery: Option<Arc<RediscoveryContext>>,
}

impl fmt::Debug for LocalProjectClient {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let state = read_endpoint(&self.endpoint);
        formatter
            .debug_struct("LocalProjectClient")
            .field("auth_url", &"[redacted]")
            .field("ownership", &state.ownership)
            .field("revision", &state.revision)
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl LocalProjectClient {
    pub(super) fn new(auth_url: String, config: DshClientConfig) -> Self {
        Self::with_state(
            auth_url,
            LocalHostOwnership::Attached(HostMode::Service),
            config,
            None,
        )
    }

    pub(super) fn client_config(&self) -> DshClientConfig {
        self.config
    }

    fn with_rediscovery(
        auth_url: String,
        ownership: LocalHostOwnership,
        config: DshClientConfig,
        rediscovery: Arc<RediscoveryContext>,
    ) -> Self {
        Self::with_state(auth_url, ownership, config, Some(rediscovery))
    }

    fn with_state(
        auth_url: String,
        ownership: LocalHostOwnership,
        config: DshClientConfig,
        rediscovery: Option<Arc<RediscoveryContext>>,
    ) -> Self {
        let (catalog_refresh, _) = watch::channel(0u64);
        Self {
            endpoint: Arc::new(RwLock::new(HostEndpointState {
                auth_url,
                ownership,
                revision: 0,
            })),
            config,
            catalog_refresh: Arc::new(catalog_refresh),
            rediscovery,
        }
    }

    pub(super) fn current_auth_url(&self) -> String {
        read_endpoint(&self.endpoint).auth_url.clone()
    }

    pub(super) fn endpoint_snapshot(&self) -> (String, LocalHostOwnership, u64) {
        let state = read_endpoint(&self.endpoint);
        (
            state.auth_url.clone(),
            state.ownership.clone(),
            state.revision,
        )
    }

    pub(super) fn update_endpoint(
        &self,
        auth_url: String,
        ownership: LocalHostOwnership,
    ) -> HostRediscoveryOutcome {
        let mut state = write_endpoint(&self.endpoint);
        let endpoint_changed = state.auth_url != auth_url || state.ownership != ownership;
        state.auth_url = auth_url;
        state.ownership = ownership;
        state.revision = state.revision.wrapping_add(1);
        HostRediscoveryOutcome {
            ownership: state.ownership.clone(),
            endpoint_changed,
            revision: state.revision,
        }
    }

    /// Current ownership mode of the Host backing this client.
    #[must_use]
    pub fn ownership(&self) -> LocalHostOwnership {
        read_endpoint(&self.endpoint).ownership.clone()
    }

    /// Stable host identifier (`"local"` or `"ssh:<target>"`).
    #[must_use]
    pub fn host_id(&self) -> String {
        read_endpoint(&self.endpoint).ownership.host_id()
    }

    /// Whether this client talks to a remote SSH Host.
    #[must_use]
    pub fn is_remote(&self) -> bool {
        read_endpoint(&self.endpoint).ownership.is_remote()
    }

    /// Monotonic revision bumped whenever single-flight rediscovery refreshes
    /// or re-verifies the Host endpoint.
    #[must_use]
    pub fn endpoint_revision(&self) -> u64 {
        read_endpoint(&self.endpoint).revision
    }

    /// Perform single-flight Host rediscovery using the system supervisor and
    /// platform. Concurrent callers share one in-flight rediscovery under the
    /// Host slot lock and observe the refreshed endpoint atomically.
    pub fn rediscover(&self) -> Result<HostRediscoveryOutcome, LocalSessionError> {
        let observed_revision = self.endpoint_revision();
        self.rediscover_if_stale_with(observed_revision, &DshSupervisor::system(), &SystemPlatform)
    }

    /// Like [`Self::rediscover`], but returns immediately without probing the
    /// Host if another caller already advanced the endpoint past
    /// `observed_revision`.
    pub fn rediscover_if_stale(
        &self,
        observed_revision: u64,
    ) -> Result<HostRediscoveryOutcome, LocalSessionError> {
        self.rediscover_if_stale_with(observed_revision, &DshSupervisor::system(), &SystemPlatform)
    }

    /// Testable entry point for single-flight Host rediscovery with injected
    /// supervisor and platform seams.
    pub fn rediscover_with(
        &self,
        supervisor: &DshSupervisor,
        platform: &dyn RuntimePlatform,
    ) -> Result<HostRediscoveryOutcome, LocalSessionError> {
        let observed_revision = self.endpoint_revision();
        self.rediscover_if_stale_with(observed_revision, supervisor, platform)
    }

    /// Testable entry point for revision-guarded single-flight Host rediscovery.
    pub fn rediscover_if_stale_with(
        &self,
        observed_revision: u64,
        supervisor: &DshSupervisor,
        platform: &dyn RuntimePlatform,
    ) -> Result<HostRediscoveryOutcome, LocalSessionError> {
        let Some(context) = self.rediscovery.as_deref() else {
            return Err(LocalSessionError::Discovery {
                home: PathBuf::new(),
                reason: "Host rediscovery is not configured for this client".to_owned(),
            });
        };
        host_discovery::rediscover_client(context, self, observed_revision, supervisor, platform)
    }

    /// Notify every live [`SessionTransport`] spawned for this Host to re-read
    /// the Host model catalog on its existing connection without reconnecting.
    pub fn notify_model_catalog_refresh(&self) {
        self.catalog_refresh
            .send_modify(|version| *version = version.wrapping_add(1));
    }

    /// Start a dedicated client generation bound to a Session on this Host.
    #[must_use]
    pub fn spawn_transport(&self, session_id: &str) -> SessionTransport {
        self.spawn_transport_with_limit(session_id, FOLLOW_MESSAGE_LIMIT)
    }

    /// Start a dedicated client generation with a caller-selected snapshot budget.
    #[must_use]
    pub fn spawn_transport_with_limit(
        &self,
        session_id: &str,
        max_messages: u64,
    ) -> SessionTransport {
        let auth_url = self.current_auth_url();
        SessionTransport::spawn_with_limit_and_host_refresh(
            &auth_url,
            session_id,
            max_messages,
            self.config,
            Some(self.catalog_refresh.subscribe()),
        )
    }

    /// Open a project and select its most recent Session, creating one if needed.
    /// Accepts a UTF-8 path string so remote POSIX paths work verbatim on Windows.
    /// This is blocking; graphical callers run it on a background executor.
    pub fn open_project(&self, project_path: &str) -> Result<(Project, String), LocalSessionError> {
        let auth_url = self.current_auth_url();
        let executor = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(LocalSessionError::Executor)?;
        executor.block_on(async {
            let client = DshClient::connect(&auth_url, self.config)
                .await
                .map_err(|source| LocalSessionError::Client {
                    operation: "connection",
                    source: Box::new(source),
                })?;
            let opened = Self::open_with_client(&client, project_path).await?;
            // The follow transport owns its own connection; setup close does
            // not invalidate the Host's project and Session response.
            let _ = client.close().await;
            Ok(opened)
        })
    }

    /// Describe every configurable settings namespace with secrets redacted (`settings/describe`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn describe_settings(&self) -> Result<SettingsDescription, HostConfigError> {
        self.run_config_rpc("settings/describe", None, None, async |client| {
            client.describe_settings().await
        })
    }

    /// Merge `patch` into one settings namespace (`settings/update`).
    /// On success, notifies every live transport sharing this Host to refresh
    /// its model catalog without reconnecting.
    /// This is blocking; graphical callers run it on a background executor.
    pub fn update_settings(
        &self,
        ns: &str,
        patch: Value,
        expected_revision: Option<u64>,
    ) -> Result<SettingsNamespaceView, HostConfigError> {
        let updated = self.run_config_rpc(
            "settings/update",
            Some(ns),
            expected_revision,
            async move |client| client.update_settings(ns, patch, expected_revision).await,
        )?;
        self.notify_model_catalog_refresh();
        Ok(updated)
    }

    /// Apply path-addressed edits to one settings namespace (`settings/mutate`).
    /// On success, notifies every live transport sharing this Host to refresh
    /// its model catalog without reconnecting.
    /// This is blocking; graphical callers run it on a background executor.
    pub fn mutate_settings(
        &self,
        ns: &str,
        ops: &[SettingsPathOp],
        expected_revision: Option<u64>,
    ) -> Result<SettingsNamespaceView, HostConfigError> {
        let updated = self.run_config_rpc(
            "settings/mutate",
            Some(ns),
            expected_revision,
            async move |client| client.mutate_settings(ns, ops, expected_revision).await,
        )?;
        self.notify_model_catalog_refresh();
        Ok(updated)
    }

    /// Describe one batch of Host credential references with masked metadata (`credentials/describe`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn describe_credentials(
        &self,
        refs: &[&str],
    ) -> Result<HashMap<String, CredentialInfo>, HostConfigError> {
        self.run_config_rpc("credentials/describe", None, None, async move |client| {
            client.describe_credentials(refs).await
        })
    }

    /// Store one API key under `reference` in the Host credential store (`credentials/set`).
    /// Secret values are never logged and are redacted from any error response.
    /// On success, notifies every live transport sharing this Host to refresh
    /// its model catalog without reconnecting.
    /// This is blocking; graphical callers run it on a background executor.
    pub fn set_credential(&self, reference: &str, value: &str) -> Result<(), HostConfigError> {
        self.run_config_rpc("credentials/set", None, None, async move |client| {
            client.set_credential(reference, value).await
        })?;
        self.notify_model_catalog_refresh();
        Ok(())
    }

    /// Remove one stored API key reference from the Host credential store (`credentials/unset`).
    /// On success, notifies every live transport sharing this Host to refresh
    /// its model catalog without reconnecting.
    /// This is blocking; graphical callers run it on a background executor.
    pub fn unset_credential(&self, reference: &str) -> Result<(), HostConfigError> {
        self.run_config_rpc("credentials/unset", None, None, async move |client| {
            client.unset_credential(reference).await
        })?;
        self.notify_model_catalog_refresh();
        Ok(())
    }

    /// List every declared configurable LLM provider (`llm/listConfigurableProviders`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn list_configurable_providers(
        &self,
    ) -> Result<Vec<ConfigurableProvider>, HostConfigError> {
        self.run_config_rpc(
            "llm/listConfigurableProviders",
            None,
            None,
            async |client| client.list_configurable_providers().await,
        )
    }

    /// Discover candidate models from a draft provider endpoint (`llm/discoverModels`).
    /// Any draft `api_key` is redacted from debug output and error responses.
    /// This is blocking; graphical callers run it on a background executor.
    pub fn discover_models(
        &self,
        settings_ns: &str,
        request: &ModelDiscoveryRequest,
    ) -> Result<Vec<DiscoveredModel>, HostConfigError> {
        self.run_config_rpc(
            "llm/discoverModels",
            Some(settings_ns),
            None,
            async move |client| client.discover_models(settings_ns, request).await,
        )
    }

    /// Read the Host's current routable model catalog (`session/modelCatalog`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn model_catalog(&self) -> Result<ModelCatalog, HostConfigError> {
        self.run_config_rpc("session/modelCatalog", None, None, async |client| {
            client.model_catalog().await
        })
    }

    /// Read the Host's current process-level permission preset catalog
    /// (`permissionPresets/catalog`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn permission_presets_catalog(&self) -> Result<PermissionCatalog, HostConfigError> {
        self.run_config_rpc("permissionPresets/catalog", None, None, async |client| {
            client.permission_presets_catalog().await
        })
    }

    /// List the effective slash-command descriptors for `session_id` (`commands/list`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn list_commands(
        &self,
        session_id: &str,
    ) -> Result<Vec<CommandDescriptor>, HostConfigError> {
        self.run_config_rpc("commands/list", None, None, async move |client| {
            client.list_commands(session_id).await
        })
    }

    /// Connect a standalone [`DshClient`] against this Host's current auth endpoint.
    /// Intended for background sidebar stream workers (`workspace/follow`, `session/control`).
    pub async fn connect_client(&self) -> ClientResult<DshClient> {
        let auth_url = self.current_auth_url();
        DshClient::connect(&auth_url, self.config).await
    }

    /// Upload an in-memory attachment payload to `POST /api/session/uploadFileBinary`
    /// without blocking the session transport command worker.
    ///
    /// Supplying `media_type` stages the payload as a normalized prompt image; omitting it
    /// stores the bytes verbatim as a staged file receipt.
    pub async fn upload_file_bytes(
        &self,
        session_id: &str,
        name: Option<&str>,
        media_type: Option<&str>,
        bytes: Vec<u8>,
    ) -> Result<UploadedAttachment, HostConfigError> {
        const OP: &str = "session/uploadFileBinary";
        let client = self.connect_classified(OP).await?;
        let result = client
            .upload_file_bytes(session_id, name, media_type, bytes)
            .await;
        let _ = client.close().await;
        result.map_err(|error| classify_host_config_error(OP, None, None, error))
    }

    /// Stream a local file from `path` to `POST /api/session/uploadFileBinary`
    /// without buffering the entire file in memory or blocking the session worker.
    pub async fn upload_file_path(
        &self,
        session_id: &str,
        path: &Path,
        name: Option<&str>,
        media_type: Option<&str>,
    ) -> Result<UploadedAttachment, HostConfigError> {
        const OP: &str = "session/uploadFileBinary";
        let client = self.connect_classified(OP).await?;
        let result = client
            .upload_file_path(session_id, path, name, media_type)
            .await;
        let _ = client.close().await;
        result.map_err(|error| classify_host_config_error(OP, None, None, error))
    }

    /// Read back a stored image attachment via `session/attachment` and decode its raw bytes
    /// without blocking the session transport command worker.
    pub async fn session_attachment(
        &self,
        session_id: &str,
        attachment: &ImageAttachmentRef,
    ) -> Result<ImageAttachmentData, HostConfigError> {
        const OP: &str = "session/attachment";
        let client = self.connect_classified(OP).await?;
        let result = client.session_attachment(session_id, attachment).await;
        let _ = client.close().await;
        result.map_err(|error| classify_host_config_error(OP, None, None, error))
    }

    /// Query workspace file and directory candidates for `@` completion via `fileReferences/list`
    /// without blocking the session transport command worker.
    pub async fn list_file_references(
        &self,
        session_id: &str,
        query: &str,
    ) -> Result<Vec<FileReferenceCandidate>, HostConfigError> {
        const OP: &str = "fileReferences/list";
        let client = self.connect_classified(OP).await?;
        let result = client.list_file_references(session_id, query).await;
        let _ = client.close().await;
        result.map_err(|error| classify_host_config_error(OP, None, None, error))
    }

    /// Fetch a composite workspace diff overview (`git/status` + `git/diff`) without
    /// blocking the session transport command worker.
    ///
    /// When whole-workspace `git/diff` exceeds the Host text budget, returns
    /// [`WorkspaceDiffMode::BudgetFallback`] alongside parsed `git/status` entries
    /// (including untracked files) so callers can load individual files on demand.
    /// Older Hosts that do not expose `git/status` degrade with an empty status list
    /// when `git/diff` succeeds.
    pub async fn workspace_diff_overview(
        &self,
        project_id: &str,
    ) -> Result<WorkspaceDiffOverview, HostConfigError> {
        let client = self.connect_classified("git/diff").await?;
        let status_result = client.git_status_response(project_id).await;
        let result = match status_result {
            Ok(status) => {
                let diff_result = client.git_diff(project_id).await;
                resolve_workspace_diff_overview(Ok(status), diff_result)
            }
            Err(error) if error.is_endpoint_unsupported() => {
                let diff_result = client.git_diff(project_id).await;
                resolve_workspace_diff_overview(Err(error), diff_result)
            }
            Err(error) => Err(classify_host_config_error("git/status", None, None, error)),
        };
        let _ = client.close().await;
        result
    }

    /// Fetch one file's Git diff patch and metadata via `git/diff` without blocking
    /// the session transport command worker.
    pub async fn git_diff_file(
        &self,
        project_id: &str,
        path: &str,
        allow_truncated: bool,
    ) -> Result<GitDiffFileResponse, HostConfigError> {
        const OP: &str = "git/diff";
        let client = self.connect_classified(OP).await?;
        let result = client
            .git_diff_file(project_id, path, allow_truncated)
            .await;
        let _ = client.close().await;
        result.map_err(|error| classify_host_config_error(OP, None, None, error))
    }

    /// Read a bounded UTF-8 file preview via `project/read` (`allowTruncated: true`)
    /// without blocking the session transport command worker.
    pub async fn read_project_file_preview(
        &self,
        project_id: &str,
        path: &str,
        max_bytes: Option<usize>,
    ) -> Result<ProjectReadPreview, HostConfigError> {
        const OP: &str = "project/read";
        let client = self.connect_classified(OP).await?;
        let result = client
            .read_project_file_preview(project_id, path, max_bytes)
            .await;
        let _ = client.close().await;
        result.map_err(|error| classify_host_config_error(OP, None, None, error))
    }

    async fn connect_classified(
        &self,
        operation: &'static str,
    ) -> Result<DshClient, HostConfigError> {
        let auth_url = self.current_auth_url();
        DshClient::connect(&auth_url, self.config)
            .await
            .map_err(|error| classify_host_config_error(operation, None, None, error))
    }

    /// Read all visible Session summaries without activating an Agent (`session/list`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn list_sessions(&self) -> Result<Vec<SessionSummary>, HostConfigError> {
        self.run_config_rpc("session/list", None, None, async |client| {
            client.list_sessions().await
        })
    }

    /// Search visible Session content without activating any Session (`session/search`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn search_sessions(&self, query: &str) -> Result<SessionSearchResult, HostConfigError> {
        self.run_config_rpc("session/search", None, None, async move |client| {
            client.search_sessions(query).await
        })
    }

    /// Create or reuse a Session attached to `project_id` (`session/create`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn create_session(&self, project_id: &str) -> Result<String, HostConfigError> {
        self.run_config_rpc("session/create", None, None, async move |client| {
            client.create_session(project_id).await
        })
    }

    /// Read the current projection snapshot for `session_id` (`session/projections`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn session_projections(
        &self,
        session_id: &str,
    ) -> Result<Option<SessionProjections>, HostConfigError> {
        self.run_config_rpc("session/projections", None, None, async move |client| {
            client.session_projections(session_id).await
        })
    }

    /// Rename one Session and wait for the Host to commit the title event (`session/rename`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn rename_session(&self, session_id: &str, title: &str) -> Result<(), HostConfigError> {
        self.run_config_rpc("session/rename", None, None, async move |client| {
            client.rename_session(session_id, title).await
        })
    }

    /// Fork one Session from `at_seq` or the latest completed-turn prefix (`session/fork`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn fork_session(
        &self,
        session_id: &str,
        at_seq: Option<i64>,
        allow_migration: Option<bool>,
    ) -> Result<SessionForkResult, HostConfigError> {
        self.run_config_rpc("session/fork", None, None, async move |client| {
            client
                .fork_session(session_id, at_seq, allow_migration)
                .await
        })
    }

    /// Archive a Session from Workspace grouping surfaces (`workspace/archiveSession`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn archive_session(
        &self,
        session_id: &str,
        stop_activity: bool,
    ) -> Result<(), HostConfigError> {
        self.run_config_rpc(
            "workspace/archiveSession",
            None,
            None,
            async move |client| client.archive_session(session_id, stop_activity).await,
        )
    }

    /// Restore an archived Session to Workspace grouping surfaces (`workspace/unarchiveSession`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn unarchive_session(&self, session_id: &str) -> Result<(), HostConfigError> {
        self.run_config_rpc(
            "workspace/unarchiveSession",
            None,
            None,
            async move |client| client.unarchive_session(session_id).await,
        )
    }

    /// Pin an unarchived Session ahead of unpinned Sessions (`workspace/pinSession`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn pin_session(&self, session_id: &str) -> Result<(), HostConfigError> {
        self.run_config_rpc("workspace/pinSession", None, None, async move |client| {
            client.pin_session(session_id).await
        })
    }

    /// Remove a Session from the Workspace pin set (`workspace/unpinSession`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn unpin_session(&self, session_id: &str) -> Result<(), HostConfigError> {
        self.run_config_rpc("workspace/unpinSession", None, None, async move |client| {
            client.unpin_session(session_id).await
        })
    }

    /// Rename one Workspace to a unique non-blank title (`workspace/rename`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn rename_workspace(&self, workspace_id: &str, title: &str) -> Result<(), HostConfigError> {
        self.run_config_rpc("workspace/rename", None, None, async move |client| {
            client.rename_workspace(workspace_id, title).await
        })
    }

    /// Delete one Workspace registration while retaining its directory and Sessions (`workspace/delete`).
    /// This is blocking; graphical callers run it on a background executor.
    pub fn delete_workspace(&self, workspace_id: &str) -> Result<(), HostConfigError> {
        self.run_config_rpc("workspace/delete", None, None, async move |client| {
            client.delete_workspace(workspace_id).await
        })
    }

    fn run_config_rpc<T, F>(
        &self,
        operation: &'static str,
        context_ns: Option<&str>,
        expected_revision: Option<u64>,
        call: F,
    ) -> Result<T, HostConfigError>
    where
        F: AsyncFnOnce(&DshClient) -> ClientResult<T>,
    {
        let executor = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(HostConfigError::Executor)?;
        let auth_url = self.current_auth_url();
        executor.block_on(async {
            let client = DshClient::connect(&auth_url, self.config)
                .await
                .map_err(|error| classify_host_config_error(operation, None, None, error))?;
            let result = call(&client).await;
            let _ = client.close().await;
            result.map_err(|error| {
                classify_host_config_error(operation, context_ns, expected_revision, error)
            })
        })
    }

    async fn open_with_client(
        client: &DshClient,
        project_path: &str,
    ) -> Result<(Project, String), LocalSessionError> {
        let project = client.open_project(project_path).await.map_err(|source| {
            LocalSessionError::Client {
                operation: "project/open",
                source: Box::new(source),
            }
        })?;
        let session_id = match project.recent_session_ids.first() {
            Some(id) => id.clone(),
            None => client
                .create_session(&project.project_id)
                .await
                .map_err(|source| LocalSessionError::Client {
                    operation: "session/create",
                    source: Box::new(source),
                })?,
        };
        Ok((project, session_id))
    }
}

/// Intents accepted by the transport. Session identity is bound at spawn time.
/// The caller owns prompt request ids so a retry can reuse the same identity.
#[derive(Debug)]
pub enum TransportCommand {
    Prompt {
        request_id: String,
        text: String,
        mode: PromptMode,
    },
    /// Submit a multi-part prompt (text, staged file receipts, or inline images) via
    /// `session/prompt` with explicit delivery mode (`queue` or `steer`).
    PromptParts {
        request_id: String,
        parts: Vec<PromptPart>,
        mode: PromptMode,
    },
    /// Update the Session's shared model and optional reasoning effort via `session/selectModel`.
    SelectModel { selection: ModelSelection },
    /// Switch the Session's active permission preset via `/permission <preset>` (`commands/execute`).
    SetPermissionPreset { request_id: u64, preset: String },
    /// Re-fetch the active Session's slash-command descriptors via `commands/list`
    /// and emit a fresh [`TransportEvent::CommandsCatalog`].
    RefreshCommands,
    /// Execute one slash-command line against this Session via `commands/execute`.
    /// Runs concurrently with other unary RPCs so long-running handlers (such as
    /// `/compact`) never block prompts, cancellations, approvals, or pagination.
    ExecuteCommand {
        request_id: u64,
        line: String,
        attachments: Vec<CommandSubmitAttachment>,
    },
    /// Cancel an in-flight or queued [`TransportCommand::ExecuteCommand`] by `request_id`.
    /// Dropping the in-flight HTTP request closes the connection so the Host triggers
    /// the handler's `AbortSignal`.
    CancelCommand { request_id: u64 },
    /// Mutate a still-pending Host queue item (`edit`, `remove`, or `steer`) via `session/updateQueue`.
    UpdateQueue {
        item_id: String,
        action: QueueUpdateAction,
    },
    Answer {
        request: ApprovalRequest,
        outcome: ApprovalOutcome,
    },
    AnswerUserQuestion {
        request: UserQuestionRequest,
        outcome: UserQuestionOutcome,
    },
    /// Request cancellation of the active turn. Acceptance means the Host
    /// received the request, not that the turn already stopped.
    Cancel,
    /// Cancel the active turn and sequentially remove pending Host queue items
    /// inside the worker so large queues cannot overflow the bounded command channel.
    CancelAndClearQueue { item_ids: Vec<String> },
    /// Read the patch for a project already opened on this Host.
    GitDiff { request_id: u64, project_id: String },
    /// Read an older durable Session page ending at inclusive `through_seq`.
    /// Results are delivered on `reply` instead of the shared event stream.
    SessionPage {
        through_seq: i64,
        before_seq: Option<i64>,
        reply: oneshot::Sender<ClientResult<Value>>,
    },
    /// Re-fetch the Host's model catalog on this connection without reconnecting
    /// and emit a fresh [`TransportEvent::ModelCatalog`].
    RefreshModelCatalog,
    /// Open or replace the on-demand `job/follow` stream for `job_id`.
    FollowJobOutput {
        job_id: String,
        follow_id: u64,
        from: Option<u64>,
    },
    /// Cancel any active `job/follow` stream for `job_id` (and matching `follow_id` if given).
    UnfollowJobOutput {
        job_id: String,
        follow_id: Option<u64>,
    },
    /// Terminate one background job visible to this session via `job/kill`.
    KillJob { job_id: String },
}

/// Terminal or degraded status of the per-session projection observation loop.
#[derive(Debug)]
pub enum ProjectionObserveState {
    /// The Host does not expose `session/observeProjections` or `session/projections`
    /// (older or heterogeneous Host); `session/follow` continues unaffected.
    Unsupported,
    /// The observation stream ended cleanly or the Session was absent.
    Ended,
    /// Projection observation or baseline sync failed without interrupting `session/follow`.
    Failed(ClientError),
}

/// Ordered transport notifications. Frames retain the Host JSON unchanged.
#[derive(Debug)]
pub enum TransportEvent {
    /// The follow stream opened and carries the current client generation.
    Connected {
        client_id: String,
    },
    FollowFrame(Value),
    Host(HostEvent),
    /// The model catalog is read on connect and again on
    /// [`TransportCommand::RefreshModelCatalog`], independently of follow.
    ModelCatalog(ClientResult<ModelCatalog>),
    /// Whole-set live background job roster for the active session from `job/list`.
    JobList {
        jobs: Vec<JobView>,
    },
    /// The per-session `job/list` stream ended or failed without interrupting
    /// `session/follow` or other commands.
    JobListStatus {
        error: Option<ClientError>,
    },
    /// One frame from the active on-demand `job/follow` stream.
    JobFollowFrame {
        job_id: String,
        follow_id: u64,
        frame: JobFollowFrame,
    },
    /// The active on-demand `job/follow` stream ended (naturally, on replace/unfollow, or on error).
    JobFollowEnded {
        job_id: String,
        follow_id: u64,
        error: Option<ClientError>,
    },
    /// Receipt from `job/kill` for `job_id`.
    JobKillResult {
        job_id: String,
        outcome: JobKillOutcome,
    },
    /// Complete Session state snapshot from `session/observeState` (including Host queue).
    StateObserved(SessionStateSnapshot),
    /// The per-session `session/observeState` stream ended or failed without
    /// interrupting `session/follow` or other commands.
    StateObserveStatus {
        error: Option<ClientError>,
    },
    /// Authoritative projection snapshot synchronized via `session/projections`
    /// immediately after `session/observeProjections` signaled `ready`.
    ProjectionsSnapshot(SessionProjections),
    /// Incremental projection change frame from `session/observeProjections`
    /// strictly newer than the synchronized baseline (`seq > as_of_seq`).
    ProjectionUpdated(SessionProjectionUpdate),
    /// The per-session projection observation loop degraded or stopped without
    /// interrupting `session/follow` or other commands.
    ProjectionObserveStatus(ProjectionObserveState),
    /// Host acknowledgment from `session/selectModel` with the normalized selection.
    ModelSelected(ModelSelection),
    /// Completion of a `/permission <preset>` switch via `commands/execute`.
    /// Authoritative current value arrives via the `permissions` Session projection.
    PermissionPresetResult {
        request_id: u64,
        preset: String,
        result: ClientResult<()>,
    },
    /// Effective slash-command descriptors for the active Session from `commands/list`,
    /// delivered on [`TransportCommand::RefreshCommands`].
    CommandsCatalog(ClientResult<Vec<CommandDescriptor>>),
    /// Completion (or cancellation / queue-full rejection) of a generic slash command
    /// dispatched via [`TransportCommand::ExecuteCommand`].
    CommandExecuted {
        request_id: u64,
        line: String,
        result: ClientResult<CommandExecuteResponse>,
    },
    /// Host acknowledgment from `session/prompt`.
    PromptAccepted {
        request_id: String,
    },
    /// Host acknowledgment that a `session/updateQueue` mutation committed.
    QueueUpdated {
        item_id: String,
    },
    /// A `session/updateQueue` mutation failed (for example `session/queue-item-not-found`).
    QueueUpdateFailed {
        item_id: String,
        error: ClientError,
    },
    /// Host acknowledgment that an approval waterfall response was accepted.
    ApprovalAnswered {
        event_id: String,
    },
    /// Host acknowledgment that a user-question waterfall response was accepted.
    UserQuestionAnswered {
        event_id: String,
    },
    /// A recorded intent failed; no success state is inferred. `request_id`
    /// correlates a failed prompt, approval, or user-question response so the
    /// caller can retry or surface errors accurately.
    CommandFailed {
        operation: &'static str,
        error: ClientError,
        request_id: Option<String>,
    },
    /// Completion of a project-scoped Git diff request, including rejection
    /// by the bounded RPC queue.
    GitDiff {
        request_id: u64,
        result: ClientResult<String>,
    },
    /// Terminal state: no further events follow. `reason` is `None` for an
    /// orderly local or Host-side close. After a local close the notification
    /// is best-effort; joining the thread is the reliable confirmation.
    Closed {
        reason: Option<ClientError>,
    },
}

/// Classify a [`TransportEvent::Closed`] reason into a recovery disposition.
/// An orderly close (`None`) is treated as a transient disconnect so callers
/// that did not initiate shutdown can reconnect with backoff.
#[must_use]
pub fn classify_transport_close(reason: Option<&ClientError>) -> TransportErrorDisposition {
    match reason {
        Some(error) => error.classify(),
        None => TransportErrorDisposition::RetryTransient,
    }
}

impl TransportEvent {
    /// If this event is [`TransportEvent::Closed`], return its recovery
    /// disposition. Returns `None` for all non-`Closed` variants.
    #[must_use]
    pub fn closed_disposition(&self) -> Option<TransportErrorDisposition> {
        match self {
            Self::Closed { reason } => Some(classify_transport_close(reason.as_ref())),
            _ => None,
        }
    }

    /// If this event is [`TransportEvent::Closed`] with a failure reason,
    /// return a concise user-actionable attribution message.
    #[must_use]
    pub fn closed_user_message(&self) -> Option<String> {
        match self {
            Self::Closed {
                reason: Some(error),
            } => Some(error.user_message()),
            _ => None,
        }
    }
}

/// Owns the transport thread. The UI consumes events through
/// [`SessionTransport::take_events`] and wakes on [`SessionTransport::wake`].
pub struct SessionTransport {
    commands: mpsc::Sender<TransportCommand>,
    events: Option<mpsc::Receiver<TransportEvent>>,
    wake: Option<mpsc::Receiver<()>>,
    close: watch::Sender<bool>,
    thread: Option<thread::JoinHandle<()>>,
    next_job_follow_id: AtomicU64,
}

impl SessionTransport {
    /// Connect and follow `session_id` on a new thread. Failures surface as
    /// [`TransportEvent::Closed`] instead of panicking across the thread boundary.
    #[must_use]
    pub fn spawn(auth_url: &str, session_id: &str, config: DshClientConfig) -> Self {
        Self::spawn_with_limit(auth_url, session_id, FOLLOW_MESSAGE_LIMIT, config)
    }

    /// Connect and follow `session_id` on a new thread with a caller-selected
    /// snapshot message budget. Failures surface as [`TransportEvent::Closed`].
    #[must_use]
    pub fn spawn_with_limit(
        auth_url: &str,
        session_id: &str,
        max_messages: u64,
        config: DshClientConfig,
    ) -> Self {
        Self::spawn_with_limit_and_host_refresh(auth_url, session_id, max_messages, config, None)
    }

    fn spawn_with_limit_and_host_refresh(
        auth_url: &str,
        session_id: &str,
        max_messages: u64,
        config: DshClientConfig,
        host_refresh: Option<watch::Receiver<u64>>,
    ) -> Self {
        let (command_sender, command_receiver) = mpsc::channel(COMMAND_CAPACITY);
        let (event_sender, event_receiver) = mpsc::channel(EVENT_CAPACITY);
        let (wake_sender, wake_receiver) = mpsc::channel(1);
        let (close_sender, close_receiver) = watch::channel(false);
        let auth_url = auth_url.to_owned();
        let session_id = session_id.to_owned();
        let thread = thread::spawn(move || {
            let outbox = Outbox {
                events: event_sender,
                wake: wake_sender,
            };
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build();
            match runtime {
                Ok(runtime) => runtime.block_on(run(
                    &auth_url,
                    &session_id,
                    max_messages,
                    config,
                    command_receiver,
                    host_refresh,
                    &outbox,
                    close_receiver,
                )),
                Err(_) => {
                    let _ = outbox.publish_sync(TransportEvent::Closed {
                        reason: Some(ClientError::Transport {
                            operation: "async runtime construction",
                        }),
                    });
                }
            }
        });
        Self {
            commands: command_sender,
            events: Some(event_receiver),
            wake: Some(wake_receiver),
            close: close_sender,
            thread: Some(thread),
            next_job_follow_id: AtomicU64::new(0),
        }
    }

    /// Cloneable intent endpoint for the UI-thread effect handler.
    #[must_use]
    pub fn commands(&self) -> mpsc::Sender<TransportCommand> {
        self.commands.clone()
    }

    /// Request an older durable Session page at inclusive `through_seq` over
    /// this transport's authenticated Host connection.
    pub fn request_page(
        &self,
        through_seq: i64,
        before_seq: Option<i64>,
    ) -> ClientResult<oneshot::Receiver<ClientResult<Value>>> {
        let (reply, receiver) = oneshot::channel();
        self.commands
            .try_send(TransportCommand::SessionPage {
                through_seq,
                before_seq,
                reply,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::Transport {
                    operation: "session/events",
                },
            })?;
        Ok(receiver)
    }

    /// Ask the worker to re-read the Host model catalog on the existing
    /// connection without reconnecting.
    pub fn refresh_model_catalog(&self) -> ClientResult<()> {
        self.commands
            .try_send(TransportCommand::RefreshModelCatalog)
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Update the Session's shared model selection via `session/selectModel`.
    pub fn select_model(&self, selection: ModelSelection) -> ClientResult<()> {
        self.commands
            .try_send(TransportCommand::SelectModel { selection })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Switch the Session's active permission preset via `/permission <preset>`.
    ///
    /// Validates `preset` before queuing so malformed or injection-shaped values
    /// are rejected immediately without reaching the Host.
    pub fn set_permission_preset(
        &self,
        request_id: u64,
        preset: impl Into<String>,
    ) -> ClientResult<()> {
        let preset = preset.into();
        validate_permission_preset(&preset)?;
        self.commands
            .try_send(TransportCommand::SetPermissionPreset { request_id, preset })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Re-fetch the active Session's slash-command descriptors via `commands/list`
    /// without reconnecting.
    pub fn refresh_commands(&self) -> ClientResult<()> {
        self.commands
            .try_send(TransportCommand::RefreshCommands)
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Execute one slash-command line with optional submitted attachments via
    /// `commands/execute` without blocking other transport commands.
    pub fn execute_command(
        &self,
        request_id: u64,
        line: impl Into<String>,
        attachments: Vec<CommandSubmitAttachment>,
    ) -> ClientResult<()> {
        self.commands
            .try_send(TransportCommand::ExecuteCommand {
                request_id,
                line: line.into(),
                attachments,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Cancel an in-flight or queued [`SessionTransport::execute_command`] by `request_id`.
    pub fn cancel_command(&self, request_id: u64) -> ClientResult<()> {
        self.commands
            .try_send(TransportCommand::CancelCommand { request_id })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Submit a prompt with explicit delivery mode (`queue` or `steer`) via `session/prompt`.
    pub fn prompt_with_mode(
        &self,
        request_id: impl Into<String>,
        text: impl Into<String>,
        mode: PromptMode,
    ) -> ClientResult<()> {
        self.commands
            .try_send(TransportCommand::Prompt {
                request_id: request_id.into(),
                text: text.into(),
                mode,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Submit a multi-part prompt (text, staged file receipts, or inline images) with
    /// explicit delivery mode (`queue` or `steer`) via `session/prompt`.
    ///
    /// Rejects empty `parts` immediately without queuing onto the worker.
    pub fn prompt_parts_with_mode(
        &self,
        request_id: impl Into<String>,
        parts: Vec<PromptPart>,
        mode: PromptMode,
    ) -> ClientResult<()> {
        validate_prompt_parts(&parts)?;
        self.commands
            .try_send(TransportCommand::PromptParts {
                request_id: request_id.into(),
                parts,
                mode,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Mutate a pending Host queue item via `session/updateQueue`.
    pub fn update_queue(
        &self,
        item_id: impl Into<String>,
        action: QueueUpdateAction,
    ) -> ClientResult<()> {
        self.commands
            .try_send(TransportCommand::UpdateQueue {
                item_id: item_id.into(),
                action,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Cancel the active turn and sequentially remove the listed pending queue
    /// items inside the worker using a single bounded command slot.
    pub fn cancel_and_clear_queue(&self, item_ids: Vec<String>) -> ClientResult<()> {
        self.commands
            .try_send(TransportCommand::CancelAndClearQueue { item_ids })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Enqueue a user-question answer, rejection, or delegation for `$events/result`.
    pub fn answer_user_question(
        &self,
        request: UserQuestionRequest,
        outcome: UserQuestionOutcome,
    ) -> ClientResult<()> {
        self.commands
            .try_send(TransportCommand::AnswerUserQuestion { request, outcome })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Open or replace the active on-demand `job/follow` stream for `job_id`.
    pub fn follow_job_output(
        &self,
        job_id: impl Into<String>,
        from: Option<u64>,
    ) -> ClientResult<()> {
        let follow_id = self
            .next_job_follow_id
            .fetch_add(1, Ordering::Relaxed)
            .wrapping_add(1);
        self.commands
            .try_send(TransportCommand::FollowJobOutput {
                job_id: job_id.into(),
                follow_id,
                from,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Cancel any active on-demand `job/follow` stream for `job_id`.
    pub fn unfollow_job_output(&self, job_id: impl Into<String>) -> ClientResult<()> {
        self.commands
            .try_send(TransportCommand::UnfollowJobOutput {
                job_id: job_id.into(),
                follow_id: None,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Request human cancellation of `job_id` via `job/kill`.
    pub fn kill_job(&self, job_id: impl Into<String>) -> ClientResult<()> {
        self.commands
            .try_send(TransportCommand::KillJob {
                job_id: job_id.into(),
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => ClientError::CommandQueueFull,
                mpsc::error::TrySendError::Closed(_) => ClientError::ConnectionClosed,
            })
    }

    /// Take the ordered event stream exactly once, for the UI-thread bridge.
    pub fn take_events(&mut self) -> Option<mpsc::Receiver<TransportEvent>> {
        self.events.take()
    }

    /// Coalesced wake signal: after receiving, drain all pending events.
    /// A full signal slot is fine because one wake covers every queued event.
    #[must_use]
    pub fn wake(&mut self) -> &mut mpsc::Receiver<()> {
        self.wake.as_mut().expect("transport wake is available")
    }

    /// Move the coalesced wake signal to a UI event pump exactly once. The
    /// receiver is `Send`, so waiting can stay off the UI thread.
    pub fn take_wake(&mut self) -> Option<mpsc::Receiver<()>> {
        self.wake.take()
    }

    /// Take the thread handle for diagnostics or a custom join; the close
    /// signal still works after the handle is taken.
    pub fn thread(&mut self) -> Option<thread::JoinHandle<()>> {
        self.thread.take()
    }

    /// Signal shutdown without waiting for the transport thread.
    pub fn request_close(&self) {
        let _ = self.close.send(true);
    }

    /// Close orderly and join the thread. The close signal interrupts
    /// backpressured publishes, so this cannot deadlock on an undrained event
    /// queue; never call from the transport thread itself.
    pub fn close_and_join(&mut self) {
        self.events.take();
        self.request_close();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for SessionTransport {
    fn drop(&mut self) {
        // Detached on purpose: a UI drop must not block on Host shutdown. The
        // signal plus the sender's own drop both wake the transport thread.
        self.request_close();
    }
}

#[derive(Clone)]
struct Outbox {
    events: mpsc::Sender<TransportEvent>,
    wake: mpsc::Sender<()>,
}

impl Outbox {
    /// Publish in order, interruptibly. A closed receiver or a close signal
    /// stops the transport instead of buffering or blocking without bound.
    async fn publish(
        &self,
        event: TransportEvent,
        close: &mut watch::Receiver<bool>,
    ) -> Result<(), ()> {
        tokio::select! {
            result = self.events.send(event) => result.map_err(|_| ())?,
            () = closed(close) => return Err(()),
        }
        let _ = self.wake.try_send(());
        Ok(())
    }

    fn publish_sync(&self, event: TransportEvent) -> Result<(), ()> {
        self.events.blocking_send(event).map_err(|_| ())?;
        let _ = self.wake.try_send(());
        Ok(())
    }
}

/// Resolve once the close flag is set or every close sender has dropped.
async fn closed(close: &mut watch::Receiver<bool>) {
    if *close.borrow() {
        return;
    }
    while close.changed().await.is_ok() {
        if *close.borrow() {
            return;
        }
    }
}

trait JobListFrameStream: Send + 'static {
    fn next(
        &mut self,
    ) -> impl std::future::Future<Output = ClientResult<Option<JobListFrame>>> + Send;
    fn cancel(&mut self);
}

impl JobListFrameStream for JobListStream {
    async fn next(&mut self) -> ClientResult<Option<JobListFrame>> {
        JobListStream::next(self).await
    }

    fn cancel(&mut self) {
        JobListStream::cancel(self);
    }
}

trait JobFollowFrameStream: Send + 'static {
    fn next(
        &mut self,
    ) -> impl std::future::Future<Output = ClientResult<Option<JobFollowFrame>>> + Send;
    fn cancel(&mut self);
}

impl JobFollowFrameStream for JobFollowStream {
    async fn next(&mut self) -> ClientResult<Option<JobFollowFrame>> {
        JobFollowStream::next(self).await
    }

    fn cancel(&mut self) {
        JobFollowStream::cancel(self);
    }
}

trait StateObserveStream: Send + 'static {
    fn next(
        &mut self,
    ) -> impl std::future::Future<Output = ClientResult<Option<SessionStateSnapshot>>> + Send;
    fn cancel(&mut self);
}

impl StateObserveStream for SessionObserveStateStream {
    async fn next(&mut self) -> ClientResult<Option<SessionStateSnapshot>> {
        SessionObserveStateStream::next(self).await
    }

    fn cancel(&mut self) {
        SessionObserveStateStream::cancel(self);
    }
}

trait ProjectionsObserveStream: Send + 'static {
    fn next(
        &mut self,
    ) -> impl std::future::Future<Output = ClientResult<Option<SessionProjectionUpdate>>> + Send;
    fn cancel(&mut self);
}

impl ProjectionsObserveStream for SessionObserveProjectionsStream {
    async fn next(&mut self) -> ClientResult<Option<SessionProjectionUpdate>> {
        SessionObserveProjectionsStream::next(self).await
    }

    fn cancel(&mut self) {
        SessionObserveProjectionsStream::cancel(self);
    }
}

/// The RPC surface the command worker needs; tests substitute a scripted
/// implementation instead of standing up a fake Host.
trait SessionCommands: Send + Sync + 'static {
    type JobList: JobListFrameStream;
    type JobFollow: JobFollowFrameStream;
    type StateStream: StateObserveStream;
    type ProjectionsStream: ProjectionsObserveStream;

    fn model_catalog(&self)
    -> impl std::future::Future<Output = ClientResult<ModelCatalog>> + Send;
    fn open_job_list(
        &self,
        session_id: &str,
    ) -> impl std::future::Future<Output = ClientResult<Self::JobList>> + Send;
    fn open_job_follow(
        &self,
        session_id: Option<&str>,
        job_id: &str,
        from: Option<u64>,
    ) -> impl std::future::Future<Output = ClientResult<Self::JobFollow>> + Send;
    fn observe_state(
        &self,
        session_id: &str,
    ) -> impl std::future::Future<Output = ClientResult<Self::StateStream>> + Send;
    fn session_projections(
        &self,
        session_id: &str,
    ) -> impl std::future::Future<Output = ClientResult<Option<SessionProjections>>> + Send;
    fn observe_projections(
        &self,
        session_id: &str,
    ) -> impl std::future::Future<Output = ClientResult<Self::ProjectionsStream>> + Send;
    fn kill_job(
        &self,
        session_id: &str,
        job_id: &str,
    ) -> impl std::future::Future<Output = ClientResult<JobKillOutcome>> + Send;
    fn select_model(
        &self,
        session_id: &str,
        selection: &ModelSelection,
    ) -> impl std::future::Future<Output = ClientResult<ModelSelection>> + Send;
    fn set_permission_preset(
        &self,
        session_id: &str,
        preset: &str,
    ) -> impl std::future::Future<Output = ClientResult<()>> + Send;
    fn list_commands(
        &self,
        session_id: &str,
    ) -> impl std::future::Future<Output = ClientResult<Vec<CommandDescriptor>>> + Send;
    fn execute_command(
        &self,
        session_id: &str,
        line: &str,
        attachments: &[CommandSubmitAttachment],
    ) -> impl std::future::Future<Output = ClientResult<CommandExecuteResponse>> + Send;
    fn prompt_parts(
        &self,
        session_id: &str,
        request_id: &str,
        parts: &[PromptPart],
        mode: PromptMode,
    ) -> impl std::future::Future<Output = ClientResult<()>> + Send;
    fn update_queue(
        &self,
        session_id: &str,
        item_id: &str,
        action: QueueUpdateAction,
    ) -> impl std::future::Future<Output = ClientResult<()>> + Send;
    fn answer(
        &self,
        request: &ApprovalRequest,
        outcome: ApprovalOutcome,
    ) -> impl std::future::Future<Output = ClientResult<()>> + Send;
    fn answer_user_question(
        &self,
        request: &UserQuestionRequest,
        outcome: &UserQuestionOutcome,
    ) -> impl std::future::Future<Output = ClientResult<()>> + Send;
    fn cancel(
        &self,
        session_id: &str,
    ) -> impl std::future::Future<Output = ClientResult<()>> + Send;
    fn git_diff(
        &self,
        project_id: &str,
    ) -> impl std::future::Future<Output = ClientResult<String>> + Send;
    fn session_page(
        &self,
        session_id: &str,
        through_seq: i64,
        before_seq: Option<i64>,
    ) -> impl std::future::Future<Output = ClientResult<Value>> + Send;
    fn close(self) -> impl std::future::Future<Output = ()> + Send;
}

impl SessionCommands for DshClient {
    type JobList = JobListStream;
    type JobFollow = JobFollowStream;
    type StateStream = SessionObserveStateStream;
    type ProjectionsStream = SessionObserveProjectionsStream;

    async fn model_catalog(&self) -> ClientResult<ModelCatalog> {
        DshClient::model_catalog(self).await
    }

    async fn open_job_list(&self, session_id: &str) -> ClientResult<JobListStream> {
        DshClient::open_job_list(self, session_id).await
    }

    async fn open_job_follow(
        &self,
        session_id: Option<&str>,
        job_id: &str,
        from: Option<u64>,
    ) -> ClientResult<JobFollowStream> {
        DshClient::open_job_follow(self, session_id, job_id, from).await
    }

    async fn observe_state(&self, session_id: &str) -> ClientResult<SessionObserveStateStream> {
        DshClient::observe_state(self, session_id).await
    }

    async fn session_projections(
        &self,
        session_id: &str,
    ) -> ClientResult<Option<SessionProjections>> {
        DshClient::session_projections(self, session_id).await
    }

    async fn observe_projections(
        &self,
        session_id: &str,
    ) -> ClientResult<SessionObserveProjectionsStream> {
        DshClient::observe_projections(self, session_id).await
    }

    async fn kill_job(&self, session_id: &str, job_id: &str) -> ClientResult<JobKillOutcome> {
        DshClient::kill_job(self, session_id, job_id).await
    }

    async fn select_model(
        &self,
        session_id: &str,
        selection: &ModelSelection,
    ) -> ClientResult<ModelSelection> {
        DshClient::select_model(self, session_id, selection).await
    }

    async fn set_permission_preset(&self, session_id: &str, preset: &str) -> ClientResult<()> {
        DshClient::set_permission_preset(self, session_id, preset).await
    }

    async fn list_commands(&self, session_id: &str) -> ClientResult<Vec<CommandDescriptor>> {
        DshClient::list_commands(self, session_id).await
    }

    async fn execute_command(
        &self,
        session_id: &str,
        line: &str,
        attachments: &[CommandSubmitAttachment],
    ) -> ClientResult<CommandExecuteResponse> {
        DshClient::execute_command_with_attachments(self, session_id, line, attachments).await
    }

    async fn prompt_parts(
        &self,
        session_id: &str,
        request_id: &str,
        parts: &[PromptPart],
        mode: PromptMode,
    ) -> ClientResult<()> {
        DshClient::prompt_parts(self, session_id, request_id, parts, mode).await
    }

    async fn update_queue(
        &self,
        session_id: &str,
        item_id: &str,
        action: QueueUpdateAction,
    ) -> ClientResult<()> {
        DshClient::update_queue(self, session_id, item_id, action).await
    }

    fn answer(
        &self,
        request: &ApprovalRequest,
        outcome: ApprovalOutcome,
    ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
        DshClient::answer(self, request, outcome)
    }

    fn answer_user_question(
        &self,
        request: &UserQuestionRequest,
        outcome: &UserQuestionOutcome,
    ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
        DshClient::answer_user_question(self, request, outcome)
    }

    fn cancel(
        &self,
        session_id: &str,
    ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
        DshClient::cancel(self, session_id)
    }

    fn git_diff(
        &self,
        project_id: &str,
    ) -> impl std::future::Future<Output = ClientResult<String>> + Send {
        DshClient::git_diff(self, project_id)
    }

    fn session_page(
        &self,
        session_id: &str,
        through_seq: i64,
        before_seq: Option<i64>,
    ) -> impl std::future::Future<Output = ClientResult<Value>> + Send {
        DshClient::session_page(self, session_id, through_seq, before_seq)
    }

    async fn close(self) {
        // A close failure adds no actionable information beyond `Closed`.
        let _ = DshClient::close(self).await;
    }
}

/// Minimal stream seams so the pump loop is testable without a real Host.
trait FrameStream: Send + 'static {
    fn next(&mut self) -> impl std::future::Future<Output = ClientResult<Option<Value>>> + Send;
    fn cancel(&mut self);
}

impl FrameStream for DshStream {
    async fn next(&mut self) -> ClientResult<Option<Value>> {
        DshStream::next(self).await
    }

    fn cancel(&mut self) {
        DshStream::cancel(self);
    }
}

trait EventStream: Send + 'static {
    fn next(&mut self) -> impl std::future::Future<Output = ClientResult<HostEvent>> + Send;
    fn cancel(&mut self);
}

impl EventStream for HostEvents {
    async fn next(&mut self) -> ClientResult<HostEvent> {
        HostEvents::next(self).await
    }

    fn cancel(&mut self) {
        HostEvents::cancel(self);
    }
}

struct OpenedSession {
    client: DshClient,
    follow: DshStream,
    host_events: Option<HostEvents>,
}

/// Connect, open the follow stream, and publish `Connected`; `None` means the
/// attempt failed (already reported) or close was signalled. Every wait,
/// including error-path shutdown, honors the close signal.
async fn open_session(
    auth_url: &str,
    session_id: &str,
    max_messages: u64,
    config: DshClientConfig,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) -> Option<OpenedSession> {
    let mut client = match tokio::select! {
        result = DshClient::connect(auth_url, config) => result,
        () = closed(close) => return None,
    } {
        Ok(client) => client,
        Err(error) => {
            close_with_reason(outbox, close, error).await;
            return None;
        }
    };
    let host_events = client.take_events();
    let follow = match tokio::select! {
        result = client.follow_with_limit(session_id, max_messages) => result,
        () = closed(close) => return None,
    } {
        Ok(follow) => follow,
        Err(error) => {
            tokio::select! {
                () = SessionCommands::close(client) => {}
                () = closed(close) => {}
            }
            close_with_reason(outbox, close, error).await;
            return None;
        }
    };
    let client_id = client.client_id().to_owned();
    outbox
        .publish(TransportEvent::Connected { client_id }, close)
        .await
        .ok()?;
    Some(OpenedSession {
        client,
        follow,
        host_events,
    })
}

async fn close_with_reason(outbox: &Outbox, close: &mut watch::Receiver<bool>, error: ClientError) {
    let _ = outbox
        .publish(
            TransportEvent::Closed {
                reason: Some(error),
            },
            close,
        )
        .await;
}

/// Maximum number of slash commands executing concurrently per Session transport.
/// Additional queued requests wait in FIFO order and remain cancellable while queued.
const MAX_INFLIGHT_SLASH_COMMANDS: usize = 8;
/// Bounded FIFO capacity for combined slash-command signals (`Execute` + `Cancel`),
/// preserving strict execution/cancellation ordering without an unbounded queue.
const SLASH_SIGNAL_CAPACITY: usize = COMMAND_CAPACITY * 2;

#[derive(Clone, Debug, Default, Eq, PartialEq)]
struct JobFollowState {
    generation: u64,
    target: Option<JobFollowTarget>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct JobFollowTarget {
    job_id: String,
    follow_id: u64,
    from: Option<u64>,
}

enum SlashCommandSignal {
    Execute {
        request_id: u64,
        line: String,
        attachments: Vec<CommandSubmitAttachment>,
    },
    Cancel {
        request_id: u64,
    },
}

struct SlashCommandRequest {
    request_id: u64,
    line: String,
    attachments: Vec<CommandSubmitAttachment>,
}

struct SlashCommandSettlement {
    slot_token: u64,
    request_id: u64,
    line: String,
    result: ClientResult<CommandExecuteResponse>,
}

struct PumpRouter {
    rpc: mpsc::Sender<TransportCommand>,
    refresh_catalog: watch::Sender<u64>,
    refresh_commands: Option<watch::Sender<u64>>,
    job_follow: watch::Sender<JobFollowState>,
    slash_signals: Option<mpsc::Sender<SlashCommandSignal>>,
}

struct DirectSlashForwarders {
    refresh_commands: watch::Sender<u64>,
    slash_signals: mpsc::Sender<SlashCommandSignal>,
}

fn command_cancelled_error() -> ClientError {
    ClientError::Remote {
        code: "gateway/cancelled".to_owned(),
        message: "slash command execution was cancelled".to_owned(),
        details: json!({}),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run(
    auth_url: &str,
    session_id: &str,
    max_messages: u64,
    config: DshClientConfig,
    commands: mpsc::Receiver<TransportCommand>,
    host_refresh: Option<watch::Receiver<u64>>,
    outbox: &Outbox,
    mut close: watch::Receiver<bool>,
) {
    let Some(opened) = open_session(
        auth_url,
        session_id,
        max_messages,
        config,
        outbox,
        &mut close,
    )
    .await
    else {
        return;
    };
    let (rpc_sender, rpc_receiver) = mpsc::channel(COMMAND_CAPACITY);
    let (refresh_tx, refresh_rx) = watch::channel(0u64);
    let (commands_refresh_tx, commands_refresh_rx) = watch::channel(0u64);
    let (job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
    let (slash_tx, slash_rx) = mpsc::channel(SLASH_SIGNAL_CAPACITY);
    let worker = tokio::spawn(run_worker_routed(
        opened.client,
        session_id.to_owned(),
        rpc_receiver,
        refresh_rx,
        host_refresh,
        commands_refresh_rx,
        job_follow_rx,
        slash_rx,
        None,
        outbox.clone(),
        close.clone(),
    ));
    let router = PumpRouter {
        rpc: rpc_sender.clone(),
        refresh_catalog: refresh_tx,
        refresh_commands: Some(commands_refresh_tx),
        job_follow: job_follow_tx,
        slash_signals: Some(slash_tx),
    };
    let reason = pump_routed(
        opened.follow,
        opened.host_events,
        commands,
        router,
        outbox,
        &mut close,
    )
    .await;
    shutdown_worker(worker, rpc_sender).await;
    let _ = outbox
        .publish(TransportEvent::Closed { reason }, &mut close)
        .await;
}

/// Forward frames, events, and commands without ever awaiting an RPC: command
/// execution lives only in the worker, by ownership.
#[cfg_attr(not(test), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
async fn pump<F: FrameStream, E: EventStream>(
    follow: F,
    host_events: Option<E>,
    commands: mpsc::Receiver<TransportCommand>,
    rpc_sender: mpsc::Sender<TransportCommand>,
    refresh_catalog: watch::Sender<u64>,
    job_follow: watch::Sender<JobFollowState>,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) -> Option<ClientError> {
    let router = PumpRouter {
        rpc: rpc_sender,
        refresh_catalog,
        refresh_commands: None,
        job_follow,
        slash_signals: None,
    };
    pump_routed(follow, host_events, commands, router, outbox, close).await
}

async fn pump_routed<F: FrameStream, E: EventStream>(
    mut follow: F,
    mut host_events: Option<E>,
    mut commands: mpsc::Receiver<TransportCommand>,
    router: PumpRouter,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) -> Option<ClientError> {
    let reason = loop {
        tokio::select! {
            command = commands.recv() => {
                match command {
                    None => break None,
                    Some(command) => {
                        if let Some(overflow) = route_pump_command_with_router(command, &router)
                            && outbox.publish(overflow, close).await.is_err()
                        {
                            break None;
                        }
                    }
                }
            }
            () = closed(close) => break None,
            frame = follow.next() => {
                match frame {
                    Ok(Some(frame)) => {
                        if outbox.publish(TransportEvent::FollowFrame(frame), close).await.is_err() {
                            break None;
                        }
                    }
                    Ok(None) => break None,
                    Err(error) => break Some(error),
                }
            }
            event = async {
                match &mut host_events {
                    Some(events) => events.next().await,
                    None => std::future::pending().await,
                }
            } => {
                match event {
                    Ok(event) => {
                        if outbox.publish(TransportEvent::Host(event), close).await.is_err() {
                            break None;
                        }
                    }
                    Err(error) => break Some(error),
                }
            }
        }
    };
    follow.cancel();
    if let Some(events) = &mut host_events {
        events.cancel();
    }
    reason
}

#[cfg(test)]
fn route_pump_command(
    command: TransportCommand,
    rpc_sender: &mpsc::Sender<TransportCommand>,
    refresh_catalog: &watch::Sender<u64>,
    job_follow: &watch::Sender<JobFollowState>,
) -> Option<TransportEvent> {
    let router = PumpRouter {
        rpc: rpc_sender.clone(),
        refresh_catalog: refresh_catalog.clone(),
        refresh_commands: None,
        job_follow: job_follow.clone(),
        slash_signals: None,
    };
    route_pump_command_with_router(command, &router)
}

fn try_send_slash_execute(
    slash_sender: &mpsc::Sender<SlashCommandSignal>,
    request_id: u64,
    line: String,
    attachments: Vec<CommandSubmitAttachment>,
) -> Option<TransportEvent> {
    let Err(full) = slash_sender.try_send(SlashCommandSignal::Execute {
        request_id,
        line,
        attachments,
    }) else {
        return None;
    };
    match full.into_inner() {
        SlashCommandSignal::Execute {
            request_id, line, ..
        } => Some(TransportEvent::CommandExecuted {
            request_id,
            line,
            result: Err(ClientError::CommandQueueFull),
        }),
        SlashCommandSignal::Cancel { .. } => {
            unreachable!("sent Execute signal into slash_signals")
        }
    }
}

fn route_pump_command_with_router(
    command: TransportCommand,
    router: &PumpRouter,
) -> Option<TransportEvent> {
    match command {
        // Coalesce catalog refreshes directly into the watch channel so
        // they never wait behind slow RPCs or fail with CommandQueueFull.
        TransportCommand::RefreshModelCatalog => {
            router
                .refresh_catalog
                .send_modify(|version| *version = version.wrapping_add(1));
            None
        }
        TransportCommand::RefreshCommands => {
            if let Some(refresh_commands) = &router.refresh_commands {
                refresh_commands.send_modify(|version| *version = version.wrapping_add(1));
                None
            } else {
                let Err(full) = router.rpc.try_send(TransportCommand::RefreshCommands) else {
                    return None;
                };
                overflow_event_for_command(full.into_inner(), ClientError::CommandQueueFull)
            }
        }
        // Route slash commands and cancellations through one bounded FIFO signal
        // channel so long-running handlers (such as `/compact`) never block unary
        // RPCs and a Cancel can never overtake an earlier Execute.
        TransportCommand::ExecuteCommand {
            request_id,
            line,
            attachments,
        } => {
            if let Some(slash_sender) = &router.slash_signals {
                try_send_slash_execute(slash_sender, request_id, line, attachments)
            } else {
                let Err(full) = router.rpc.try_send(TransportCommand::ExecuteCommand {
                    request_id,
                    line,
                    attachments,
                }) else {
                    return None;
                };
                overflow_event_for_command(full.into_inner(), ClientError::CommandQueueFull)
            }
        }
        TransportCommand::CancelCommand { request_id } => {
            if let Some(slash_sender) = &router.slash_signals {
                let _ = slash_sender.try_send(SlashCommandSignal::Cancel { request_id });
                None
            } else {
                let Err(full) = router
                    .rpc
                    .try_send(TransportCommand::CancelCommand { request_id })
                else {
                    return None;
                };
                overflow_event_for_command(full.into_inner(), ClientError::CommandQueueFull)
            }
        }
        // Route job/follow stream switches independently of unary RPCs so
        // inspecting or collapsing a job never stalls behind a slow prompt/diff.
        TransportCommand::FollowJobOutput {
            job_id,
            follow_id,
            from,
        } => {
            router.job_follow.send_modify(|state| {
                state.generation = state.generation.wrapping_add(1);
                state.target = Some(JobFollowTarget {
                    job_id,
                    follow_id,
                    from,
                });
            });
            None
        }
        TransportCommand::UnfollowJobOutput { job_id, follow_id } => {
            router.job_follow.send_if_modified(|state| {
                if state.target.as_ref().is_some_and(|target| {
                    target.job_id == job_id && follow_id.is_none_or(|id| target.follow_id == id)
                }) {
                    state.generation = state.generation.wrapping_add(1);
                    state.target = None;
                    true
                } else {
                    false
                }
            });
            None
        }
        other => {
            let Err(full) = router.rpc.try_send(other) else {
                return None;
            };
            overflow_event_for_command(full.into_inner(), ClientError::CommandQueueFull)
        }
    }
}

fn overflow_event_for_command(
    command: TransportCommand,
    error: ClientError,
) -> Option<TransportEvent> {
    match command {
        TransportCommand::Prompt { request_id, .. }
        | TransportCommand::PromptParts { request_id, .. } => Some(TransportEvent::CommandFailed {
            operation: "prompt submission",
            error,
            request_id: Some(request_id),
        }),
        TransportCommand::SelectModel { .. } => Some(TransportEvent::CommandFailed {
            operation: "session/selectModel",
            error,
            request_id: None,
        }),
        TransportCommand::SetPermissionPreset { request_id, preset } => {
            Some(TransportEvent::PermissionPresetResult {
                request_id,
                preset,
                result: Err(error),
            })
        }
        TransportCommand::ExecuteCommand {
            request_id, line, ..
        } => Some(TransportEvent::CommandExecuted {
            request_id,
            line,
            result: Err(error),
        }),
        TransportCommand::CancelCommand { .. } | TransportCommand::RefreshCommands => None,
        TransportCommand::UpdateQueue { item_id, .. } => {
            Some(TransportEvent::QueueUpdateFailed { item_id, error })
        }
        TransportCommand::Answer { request, .. } => Some(TransportEvent::CommandFailed {
            operation: "$events/result",
            error,
            request_id: Some(request.event_id),
        }),
        TransportCommand::AnswerUserQuestion { request, .. } => {
            Some(TransportEvent::CommandFailed {
                operation: "$events/result",
                error,
                request_id: Some(request.event_id),
            })
        }
        TransportCommand::Cancel | TransportCommand::CancelAndClearQueue { .. } => {
            Some(TransportEvent::CommandFailed {
                operation: "session/cancel",
                error,
                request_id: None,
            })
        }
        TransportCommand::KillJob { job_id } => Some(TransportEvent::CommandFailed {
            operation: "job/kill",
            error,
            request_id: Some(job_id),
        }),
        TransportCommand::GitDiff { request_id, .. } => Some(TransportEvent::GitDiff {
            request_id,
            result: Err(error),
        }),
        TransportCommand::SessionPage { reply, .. } => {
            let _ = reply.send(Err(error));
            None
        }
        TransportCommand::RefreshModelCatalog
        | TransportCommand::FollowJobOutput { .. }
        | TransportCommand::UnfollowJobOutput { .. } => {
            unreachable!("watch-routed commands never enter rpc_sender")
        }
    }
}

/// Abort in-flight work so a slow RPC cannot delay shutdown, then wait for
/// the worker to release the client.
async fn shutdown_worker(
    worker: tokio::task::JoinHandle<()>,
    rpc_sender: mpsc::Sender<TransportCommand>,
) {
    drop(rpc_sender);
    worker.abort();
    let _ = worker.await;
}

/// Model discovery, slash-command execution, and background job observation run
/// concurrently with unary commands so none blocks prompts, approvals, questions,
/// or Git diffs.
#[cfg_attr(not(test), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
async fn run_worker<C: SessionCommands>(
    client: C,
    session_id: String,
    commands: mpsc::Receiver<TransportCommand>,
    local_refresh: watch::Receiver<u64>,
    host_refresh: Option<watch::Receiver<u64>>,
    job_follow: watch::Receiver<JobFollowState>,
    outbox: Outbox,
    close: watch::Receiver<bool>,
) {
    let (commands_refresh_tx, commands_refresh_rx) = watch::channel(0u64);
    let (slash_tx, slash_rx) = mpsc::channel(SLASH_SIGNAL_CAPACITY);
    run_worker_routed(
        client,
        session_id,
        commands,
        local_refresh,
        host_refresh,
        commands_refresh_rx,
        job_follow,
        slash_rx,
        Some(DirectSlashForwarders {
            refresh_commands: commands_refresh_tx,
            slash_signals: slash_tx,
        }),
        outbox,
        close,
    )
    .await;
}

#[allow(clippy::too_many_arguments)]
async fn run_worker_routed<C: SessionCommands>(
    client: C,
    session_id: String,
    commands: mpsc::Receiver<TransportCommand>,
    local_refresh: watch::Receiver<u64>,
    host_refresh: Option<watch::Receiver<u64>>,
    commands_refresh: watch::Receiver<u64>,
    job_follow: watch::Receiver<JobFollowState>,
    slash_signals: mpsc::Receiver<SlashCommandSignal>,
    direct_slash_forwarders: Option<DirectSlashForwarders>,
    outbox: Outbox,
    mut close: watch::Receiver<bool>,
) {
    let mut catalog_close = close.clone();
    let mut commands_catalog_close = close.clone();
    let mut slash_close = close.clone();
    let mut job_list_close = close.clone();
    let mut job_follow_close = close.clone();
    let mut state_observe_close = close.clone();
    let mut projections_observe_close = close.clone();
    {
        let work = run_commands(
            &client,
            &session_id,
            commands,
            direct_slash_forwarders,
            &outbox,
            &mut close,
        );
        let catalog = run_catalog_loop(
            &client,
            local_refresh,
            host_refresh,
            &outbox,
            &mut catalog_close,
        );
        let commands_catalog = run_commands_catalog_loop(
            &client,
            &session_id,
            commands_refresh,
            &outbox,
            &mut commands_catalog_close,
        );
        let slash = run_slash_commands_loop(
            &client,
            &session_id,
            slash_signals,
            &outbox,
            &mut slash_close,
        );
        let job_list = run_job_list_loop(&client, &session_id, &outbox, &mut job_list_close);
        let job_follow = run_job_follow_loop(
            &client,
            &session_id,
            job_follow,
            &outbox,
            &mut job_follow_close,
        );
        let state_observe =
            run_state_observe_loop(&client, &session_id, &outbox, &mut state_observe_close);
        let projections_observe = run_projections_observe_loop(
            &client,
            &session_id,
            &outbox,
            &mut projections_observe_close,
        );
        tokio::select! {
            () = work => {},
            () = catalog => {},
            () = commands_catalog => {},
            () = slash => {},
            () = job_list => {},
            () = job_follow => {},
            () = state_observe => {},
            () = projections_observe => {},
        }
    }
    tokio::select! {
        () = client.close() => {}
        () = closed(&mut close) => {}
    }
}

/// Maintain the per-session `session/observeState` stream independently of
/// `session/follow`. Transient stream failures surface as
/// [`TransportEvent::StateObserveStatus`] without terminating the worker or
/// interrupting the session follow stream.
async fn run_state_observe_loop<C: SessionCommands>(
    client: &C,
    session_id: &str,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) {
    let mut stream = match tokio::select! {
        result = client.observe_state(session_id) => result,
        () = closed(close) => return,
    } {
        Ok(stream) => stream,
        Err(error) => {
            if outbox
                .publish(
                    TransportEvent::StateObserveStatus { error: Some(error) },
                    close,
                )
                .await
                .is_err()
            {
                return;
            }
            closed(close).await;
            return;
        }
    };
    let end_error = loop {
        let next = tokio::select! {
            frame = stream.next() => frame,
            () = closed(close) => {
                stream.cancel();
                return;
            }
        };
        match next {
            Ok(Some(snapshot)) => {
                if outbox
                    .publish(TransportEvent::StateObserved(snapshot), close)
                    .await
                    .is_err()
                {
                    stream.cancel();
                    return;
                }
            }
            Ok(None) => break None,
            Err(error) => break Some(error),
        }
    };
    stream.cancel();
    if outbox
        .publish(
            TransportEvent::StateObserveStatus { error: end_error },
            close,
        )
        .await
        .is_err()
    {
        return;
    }
    closed(close).await;
}

fn classify_projection_observe_error(
    error: ClientError,
    session_id: &str,
) -> ProjectionObserveState {
    if error.is_endpoint_unsupported() {
        tracing::debug!(
            %error,
            session_id,
            "Host does not support live Session projections; continuing with follow snapshot projections"
        );
        ProjectionObserveState::Unsupported
    } else {
        ProjectionObserveState::Failed(error)
    }
}

async fn finish_projection_observe(
    status: ProjectionObserveState,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) {
    if outbox
        .publish(TransportEvent::ProjectionObserveStatus(status), close)
        .await
        .is_ok()
    {
        closed(close).await;
    }
}

/// Maintain per-session projection observation independently of `session/follow`.
///
/// Opens `session/observeProjections` first and waits for its `{ "type": "ready" }`
/// confirmation before reading the `session/projections` baseline. That ordering
/// guarantees no committed projection change can be lost between the `follow`
/// snapshot and stream registration; any buffered update with `seq <= as_of_seq`
/// is skipped so downstream consumers receive a strictly monotonic sequence.
///
/// Older or heterogeneous Hosts that do not expose these endpoints degrade cleanly
/// to [`ProjectionObserveState::Unsupported`] without interrupting `session/follow`.
async fn run_projections_observe_loop<C: SessionCommands>(
    client: &C,
    session_id: &str,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) {
    let mut stream = match tokio::select! {
        result = client.observe_projections(session_id) => result,
        () = closed(close) => return,
    } {
        Ok(stream) => stream,
        Err(error) => {
            let status = classify_projection_observe_error(error, session_id);
            finish_projection_observe(status, outbox, close).await;
            return;
        }
    };

    let baseline = match tokio::select! {
        result = client.session_projections(session_id) => result,
        () = closed(close) => {
            stream.cancel();
            return;
        }
    } {
        Ok(Some(snapshot)) => snapshot,
        Ok(None) => {
            stream.cancel();
            finish_projection_observe(ProjectionObserveState::Ended, outbox, close).await;
            return;
        }
        Err(error) => {
            stream.cancel();
            let status = classify_projection_observe_error(error, session_id);
            finish_projection_observe(status, outbox, close).await;
            return;
        }
    };

    let mut last_seq = baseline.as_of_seq();
    if outbox
        .publish(TransportEvent::ProjectionsSnapshot(baseline), close)
        .await
        .is_err()
    {
        stream.cancel();
        return;
    }

    let end_status = loop {
        let next = tokio::select! {
            frame = stream.next() => frame,
            () = closed(close) => {
                stream.cancel();
                return;
            }
        };
        match next {
            Ok(Some(update)) => {
                if last_seq.is_some_and(|cursor| update.seq <= cursor) {
                    continue;
                }
                last_seq = Some(update.seq);
                if outbox
                    .publish(TransportEvent::ProjectionUpdated(update), close)
                    .await
                    .is_err()
                {
                    stream.cancel();
                    return;
                }
            }
            Ok(None) => break ProjectionObserveState::Ended,
            Err(error) => break classify_projection_observe_error(error, session_id),
        }
    };
    stream.cancel();
    finish_projection_observe(end_status, outbox, close).await;
}

/// Maintain the per-session `job/list` stream independently of `session/follow`.
/// Stream failures surface honestly as [`TransportEvent::JobListStatus`] without
/// terminating the worker or interrupting the session follow stream.
async fn run_job_list_loop<C: SessionCommands>(
    client: &C,
    session_id: &str,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) {
    let mut stream = match tokio::select! {
        result = client.open_job_list(session_id) => result,
        () = closed(close) => return,
    } {
        Ok(stream) => stream,
        Err(error) => {
            if outbox
                .publish(TransportEvent::JobListStatus { error: Some(error) }, close)
                .await
                .is_err()
            {
                return;
            }
            closed(close).await;
            return;
        }
    };
    let end_error = loop {
        let next = tokio::select! {
            frame = stream.next() => frame,
            () = closed(close) => {
                stream.cancel();
                return;
            }
        };
        match next {
            Ok(Some(JobListFrame::Rows { jobs })) => {
                if outbox
                    .publish(TransportEvent::JobList { jobs }, close)
                    .await
                    .is_err()
                {
                    stream.cancel();
                    return;
                }
            }
            Ok(None) => break None,
            Err(error) => break Some(error),
        }
    };
    stream.cancel();
    if outbox
        .publish(TransportEvent::JobListStatus { error: end_error }, close)
        .await
        .is_err()
    {
        return;
    }
    closed(close).await;
}

/// Drive at most one on-demand `job/follow` stream at a time. Switching targets
/// or unfollowing cancels the previous stream immediately so idle sessions and
/// collapsed jobs carry zero output-stream overhead.
async fn run_job_follow_loop<C: SessionCommands>(
    client: &C,
    session_id: &str,
    mut watch: watch::Receiver<JobFollowState>,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) {
    let mut seen_generation = 0u64;
    loop {
        let state = watch.borrow_and_update().clone();
        let target = if state.generation == seen_generation {
            tokio::select! {
                () = closed(close) => return,
                changed = watch.changed() => {
                    if changed.is_err() {
                        closed(close).await;
                        return;
                    }
                    continue;
                }
            }
        } else {
            seen_generation = state.generation;
            state.target
        };
        let Some(target) = target else {
            continue;
        };
        if !follow_one_job(client, session_id, target, &mut watch, outbox, close).await {
            return;
        }
    }
}

async fn follow_one_job<C: SessionCommands>(
    client: &C,
    session_id: &str,
    target: JobFollowTarget,
    watch: &mut watch::Receiver<JobFollowState>,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) -> bool {
    let job_id = target.job_id;
    let follow_id = target.follow_id;
    let opened = {
        let open = client.open_job_follow(Some(session_id), &job_id, target.from);
        tokio::pin!(open);
        tokio::select! {
            biased;
            () = closed(close) => return false,
            changed = watch.changed() => {
                if changed.is_err() {
                    closed(close).await;
                    return false;
                }
                None
            }
            result = &mut open => Some(result),
        }
    };
    let mut stream = match opened {
        None => {
            return outbox
                .publish(
                    TransportEvent::JobFollowEnded {
                        job_id,
                        follow_id,
                        error: None,
                    },
                    close,
                )
                .await
                .is_ok();
        }
        Some(Ok(stream)) => stream,
        Some(Err(error)) => {
            return outbox
                .publish(
                    TransportEvent::JobFollowEnded {
                        job_id,
                        follow_id,
                        error: Some(error),
                    },
                    close,
                )
                .await
                .is_ok();
        }
    };

    let end_error = loop {
        tokio::select! {
            biased;
            () = closed(close) => {
                stream.cancel();
                return false;
            }
            changed = watch.changed() => {
                stream.cancel();
                if changed.is_err() {
                    closed(close).await;
                    return false;
                }
                break None;
            }
            next = stream.next() => match next {
                Ok(Some(frame)) => {
                    if outbox
                        .publish(
                            TransportEvent::JobFollowFrame {
                                job_id: job_id.clone(),
                                follow_id,
                                frame,
                            },
                            close,
                        )
                        .await
                        .is_err()
                    {
                        stream.cancel();
                        return false;
                    }
                }
                Ok(None) => break None,
                Err(error) => break Some(error),
            }
        }
    };
    stream.cancel();
    outbox
        .publish(
            TransportEvent::JobFollowEnded {
                job_id,
                follow_id,
                error: end_error,
            },
            close,
        )
        .await
        .is_ok()
}

/// Resolves when either the per-transport or Host-shared refresh counter
/// advances. A dropped sender disables only that channel so dropping all
/// `LocalProjectClient` handles never cancels an in-flight fetch or aborts the
/// worker prematurely.
async fn next_catalog_refresh(
    local_refresh: &mut Option<watch::Receiver<u64>>,
    host_refresh: &mut Option<watch::Receiver<u64>>,
) {
    async fn changed_or_pending(receiver: &mut Option<watch::Receiver<u64>>) {
        let Some(rx) = receiver.as_mut() else {
            std::future::pending::<()>().await;
            return;
        };
        if rx.changed().await.is_err() {
            *receiver = None;
            std::future::pending::<()>().await;
        }
    }

    tokio::select! {
        () = changed_or_pending(local_refresh) => {}
        () = changed_or_pending(host_refresh) => {}
    }
}

/// Runs the initial model catalog read and any subsequent refreshes serialized
/// against each other, superseding an in-flight read when a newer refresh arrives
/// so stale catalog data cannot overwrite post-save state.
async fn run_catalog_loop<C: SessionCommands>(
    client: &C,
    local_refresh: watch::Receiver<u64>,
    mut host_refresh: Option<watch::Receiver<u64>>,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) {
    let mut local_refresh = Some(local_refresh);
    loop {
        let local_version = local_refresh.as_mut().map(|rx| *rx.borrow_and_update());
        let host_version = host_refresh.as_mut().map(|rx| *rx.borrow_and_update());
        let fetch = client.model_catalog();
        tokio::pin!(fetch);
        let result = tokio::select! {
            biased;
            () = closed(close) => return,
            () = next_catalog_refresh(&mut local_refresh, &mut host_refresh) => None,
            result = &mut fetch => Some(result),
        };
        let Some(result) = result else {
            continue;
        };
        let superseded = local_refresh
            .as_ref()
            .is_some_and(|rx| Some(*rx.borrow()) != local_version)
            || host_refresh
                .as_ref()
                .is_some_and(|rx| Some(*rx.borrow()) != host_version);
        if superseded {
            continue;
        }
        if outbox
            .publish(TransportEvent::ModelCatalog(result), close)
            .await
            .is_err()
        {
            return;
        }
        tokio::select! {
            () = closed(close) => return,
            () = next_catalog_refresh(&mut local_refresh, &mut host_refresh) => {}
        }
    }
}

/// Fetches `commands/list` on demand whenever [`TransportCommand::RefreshCommands`]
/// advances `commands_refresh`, superseding any stale in-flight read when a newer
/// refresh arrives.
async fn run_commands_catalog_loop<C: SessionCommands>(
    client: &C,
    session_id: &str,
    mut commands_refresh: watch::Receiver<u64>,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            () = closed(close) => return,
            changed = commands_refresh.changed() => {
                if changed.is_err() {
                    closed(close).await;
                    return;
                }
            }
        }
        loop {
            let version = *commands_refresh.borrow_and_update();
            let fetch = client.list_commands(session_id);
            tokio::pin!(fetch);
            let result = tokio::select! {
                biased;
                () = closed(close) => return,
                changed = commands_refresh.changed() => {
                    if changed.is_err() {
                        closed(close).await;
                        return;
                    }
                    None
                }
                result = &mut fetch => Some(result),
            };
            let Some(result) = result else {
                continue;
            };
            if *commands_refresh.borrow() != version {
                continue;
            }
            if outbox
                .publish(TransportEvent::CommandsCatalog(result), close)
                .await
                .is_err()
            {
                return;
            }
            break;
        }
    }
}

type InFlightSlashFuture<'a> = Pin<Box<dyn Future<Output = SlashCommandSettlement> + Send + 'a>>;

struct ActiveSlashCancel {
    slot_token: u64,
    cancel_tx: oneshot::Sender<()>,
}

struct SlashCommandPool<'a> {
    inflight: FuturesUnordered<InFlightSlashFuture<'a>>,
    cancel_handles: HashMap<u64, ActiveSlashCancel>,
    queued: VecDeque<SlashCommandRequest>,
    next_slot_token: u64,
}

impl<'a> SlashCommandPool<'a> {
    fn new() -> Self {
        Self {
            inflight: FuturesUnordered::new(),
            cancel_handles: HashMap::new(),
            queued: VecDeque::new(),
            next_slot_token: 1,
        }
    }

    fn is_idle(&self) -> bool {
        self.inflight.is_empty() && self.queued.is_empty()
    }

    fn allocate_slot_token(&mut self) -> u64 {
        let token = self.next_slot_token;
        self.next_slot_token = self.next_slot_token.wrapping_add(1);
        token
    }

    fn start<C: SessionCommands>(
        &mut self,
        client: &'a C,
        session_id: &'a str,
        req: SlashCommandRequest,
    ) {
        let slot_token = self.allocate_slot_token();
        let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
        self.cancel_handles.insert(
            req.request_id,
            ActiveSlashCancel {
                slot_token,
                cancel_tx,
            },
        );
        let request_id = req.request_id;
        let line = req.line;
        let attachments = req.attachments;
        self.inflight.push(Box::pin(async move {
            let result = tokio::select! {
                biased;
                _ = cancel_rx => Err(command_cancelled_error()),
                result = client.execute_command(session_id, &line, &attachments) => result,
            };
            SlashCommandSettlement {
                slot_token,
                request_id,
                line,
                result,
            }
        }));
    }

    /// Removes the cancel handle only when `slot_token` matches, so an older
    /// cancelled future settling after `request_id` reuse can never evict the
    /// newer request's cancel handle.
    fn finish_inflight(&mut self, request_id: u64, slot_token: u64) {
        if self
            .cancel_handles
            .get(&request_id)
            .is_some_and(|handle| handle.slot_token == slot_token)
        {
            self.cancel_handles.remove(&request_id);
        }
    }

    fn enqueue<C: SessionCommands>(
        &mut self,
        client: &'a C,
        session_id: &'a str,
        req: SlashCommandRequest,
    ) -> Option<TransportEvent> {
        let duplicate = self.cancel_handles.contains_key(&req.request_id)
            || self
                .queued
                .iter()
                .any(|pending| pending.request_id == req.request_id);
        if duplicate {
            return Some(TransportEvent::CommandExecuted {
                request_id: req.request_id,
                line: req.line,
                result: Err(ClientError::Protocol(
                    "duplicate in-flight slash command request_id",
                )),
            });
        }
        if self.inflight.len() < MAX_INFLIGHT_SLASH_COMMANDS {
            self.start(client, session_id, req);
            None
        } else if self.queued.len() < COMMAND_CAPACITY {
            self.queued.push_back(req);
            None
        } else {
            Some(TransportEvent::CommandExecuted {
                request_id: req.request_id,
                line: req.line,
                result: Err(ClientError::CommandQueueFull),
            })
        }
    }

    fn promote_queued<C: SessionCommands>(&mut self, client: &'a C, session_id: &'a str) {
        while self.inflight.len() < MAX_INFLIGHT_SLASH_COMMANDS {
            let Some(next_req) = self.queued.pop_front() else {
                break;
            };
            self.start(client, session_id, next_req);
        }
    }

    fn cancel(&mut self, request_id: u64) -> Option<TransportEvent> {
        if let Some(handle) = self.cancel_handles.remove(&request_id) {
            let _ = handle.cancel_tx.send(());
            return None;
        }
        let pos = self
            .queued
            .iter()
            .position(|pending| pending.request_id == request_id)?;
        let removed = self.queued.remove(pos)?;
        Some(TransportEvent::CommandExecuted {
            request_id: removed.request_id,
            line: removed.line,
            result: Err(command_cancelled_error()),
        })
    }
}

/// Executes slash commands (`commands/execute`) concurrently with `run_commands`
/// so long-running handlers such as `/compact` never block prompts, cancellations,
/// approvals, or pagination. Dropping an in-flight future on `CancelCommand` or
/// transport close aborts the HTTP request so the Host triggers `AbortSignal`.
async fn run_slash_commands_loop<C: SessionCommands>(
    client: &C,
    session_id: &str,
    mut signals: mpsc::Receiver<SlashCommandSignal>,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) {
    let mut pool = SlashCommandPool::new();
    let mut signals_closed = false;

    loop {
        if signals_closed && pool.is_idle() {
            closed(close).await;
            return;
        }

        tokio::select! {
            biased;
            () = closed(close) => return,
            Some(settlement) = pool.inflight.next(), if !pool.inflight.is_empty() => {
                pool.finish_inflight(settlement.request_id, settlement.slot_token);
                if outbox
                    .publish(
                        TransportEvent::CommandExecuted {
                            request_id: settlement.request_id,
                            line: settlement.line,
                            result: settlement.result,
                        },
                        close,
                    )
                    .await
                    .is_err()
                {
                    return;
                }
                pool.promote_queued(client, session_id);
            }
            maybe_signal = signals.recv(), if !signals_closed => {
                let Some(signal) = maybe_signal else {
                    signals_closed = true;
                    continue;
                };
                let immediate = match signal {
                    SlashCommandSignal::Execute {
                        request_id,
                        line,
                        attachments,
                    } => pool.enqueue(
                        client,
                        session_id,
                        SlashCommandRequest {
                            request_id,
                            line,
                            attachments,
                        },
                    ),
                    SlashCommandSignal::Cancel { request_id } => pool.cancel(request_id),
                };
                if let Some(event) = immediate
                    && outbox.publish(event, close).await.is_err()
                {
                    return;
                }
            }
        }
    }
}

async fn run_commands<C: SessionCommands>(
    client: &C,
    session_id: &str,
    mut commands: mpsc::Receiver<TransportCommand>,
    direct_slash_forwarders: Option<DirectSlashForwarders>,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) {
    loop {
        let command = tokio::select! {
            command = commands.recv() => command,
            () = closed(close) => return,
        };
        let Some(command) = command else {
            break;
        };
        match command {
            TransportCommand::RefreshCommands => {
                if let Some(forwarders) = &direct_slash_forwarders {
                    forwarders
                        .refresh_commands
                        .send_modify(|version| *version = version.wrapping_add(1));
                }
            }
            TransportCommand::ExecuteCommand {
                request_id,
                line,
                attachments,
            } => {
                if let Some(forwarders) = &direct_slash_forwarders
                    && let Some(overflow) = try_send_slash_execute(
                        &forwarders.slash_signals,
                        request_id,
                        line,
                        attachments,
                    )
                    && outbox.publish(overflow, close).await.is_err()
                {
                    return;
                }
            }
            TransportCommand::CancelCommand { request_id } => {
                if let Some(forwarders) = &direct_slash_forwarders {
                    let _ = forwarders
                        .slash_signals
                        .try_send(SlashCommandSignal::Cancel { request_id });
                }
            }
            TransportCommand::CancelAndClearQueue { item_ids } => {
                if !execute_cancel_and_clear_queue(client, session_id, item_ids, outbox, close)
                    .await
                {
                    return;
                }
            }
            other => {
                if let Some(event) = execute_command(client, session_id, other).await
                    && outbox.publish(event, close).await.is_err()
                {
                    return;
                }
            }
        }
    }
}

async fn execute_cancel_and_clear_queue<C: SessionCommands>(
    client: &C,
    session_id: &str,
    item_ids: Vec<String>,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) -> bool {
    if let Err(error) = client.cancel(session_id).await
        && outbox
            .publish(
                TransportEvent::CommandFailed {
                    operation: "session/cancel",
                    error,
                    request_id: None,
                },
                close,
            )
            .await
            .is_err()
    {
        return false;
    }
    for item_id in item_ids {
        if *close.borrow() {
            return false;
        }
        match client
            .update_queue(session_id, &item_id, QueueUpdateAction::Remove)
            .await
        {
            Ok(()) => {
                if outbox
                    .publish(TransportEvent::QueueUpdated { item_id }, close)
                    .await
                    .is_err()
                {
                    return false;
                }
            }
            Err(ClientError::Remote { ref code, .. }) if code == "session/queue-item-not-found" => {
                // Item was already claimed or removed concurrently while cancelling.
            }
            Err(error) => {
                if outbox
                    .publish(TransportEvent::QueueUpdateFailed { item_id, error }, close)
                    .await
                    .is_err()
                {
                    return false;
                }
            }
        }
    }
    true
}

async fn execute_command<C: SessionCommands>(
    client: &C,
    session_id: &str,
    command: TransportCommand,
) -> Option<TransportEvent> {
    match command {
        TransportCommand::Prompt {
            request_id,
            text,
            mode,
        } => {
            let parts = [PromptPart::Text(text)];
            Some(submit_prompt_parts(client, session_id, request_id, &parts, mode).await)
        }
        TransportCommand::PromptParts {
            request_id,
            parts,
            mode,
        } => Some(submit_prompt_parts(client, session_id, request_id, &parts, mode).await),
        TransportCommand::SelectModel { selection } => {
            Some(match client.select_model(session_id, &selection).await {
                Ok(selected) => TransportEvent::ModelSelected(selected),
                Err(error) => TransportEvent::CommandFailed {
                    operation: "session/selectModel",
                    error,
                    request_id: None,
                },
            })
        }
        TransportCommand::SetPermissionPreset { request_id, preset } => {
            Some(submit_permission_preset(client, session_id, request_id, preset).await)
        }
        TransportCommand::UpdateQueue { item_id, action } => Some(
            match client.update_queue(session_id, &item_id, action).await {
                Ok(()) => TransportEvent::QueueUpdated { item_id },
                Err(error) => TransportEvent::QueueUpdateFailed { item_id, error },
            },
        ),
        TransportCommand::Answer { request, outcome } => {
            Some(submit_approval_answer(client, &request, outcome).await)
        }
        TransportCommand::AnswerUserQuestion { request, outcome } => {
            Some(submit_user_question_answer(client, &request, &outcome).await)
        }
        TransportCommand::Cancel => {
            client
                .cancel(session_id)
                .await
                .err()
                .map(|error| TransportEvent::CommandFailed {
                    operation: "session/cancel",
                    error,
                    request_id: None,
                })
        }
        TransportCommand::KillJob { job_id } => {
            Some(match client.kill_job(session_id, &job_id).await {
                Ok(outcome) => TransportEvent::JobKillResult { job_id, outcome },
                Err(error) => TransportEvent::CommandFailed {
                    operation: "job/kill",
                    error,
                    request_id: Some(job_id),
                },
            })
        }
        TransportCommand::GitDiff {
            request_id,
            project_id,
        } => Some(TransportEvent::GitDiff {
            request_id,
            result: client.git_diff(&project_id).await,
        }),
        TransportCommand::SessionPage {
            through_seq,
            before_seq,
            reply,
        } => {
            let _ = reply.send(
                client
                    .session_page(session_id, through_seq, before_seq)
                    .await,
            );
            None
        }
        TransportCommand::RefreshModelCatalog
        | TransportCommand::RefreshCommands
        | TransportCommand::ExecuteCommand { .. }
        | TransportCommand::CancelCommand { .. }
        | TransportCommand::FollowJobOutput { .. }
        | TransportCommand::UnfollowJobOutput { .. }
        | TransportCommand::CancelAndClearQueue { .. } => None,
    }
}

async fn submit_approval_answer<C: SessionCommands>(
    client: &C,
    request: &ApprovalRequest,
    outcome: ApprovalOutcome,
) -> TransportEvent {
    let event_id = request.event_id.clone();
    match client.answer(request, outcome).await {
        Ok(()) => TransportEvent::ApprovalAnswered { event_id },
        Err(error) => TransportEvent::CommandFailed {
            operation: "$events/result",
            error,
            request_id: Some(event_id),
        },
    }
}

async fn submit_user_question_answer<C: SessionCommands>(
    client: &C,
    request: &UserQuestionRequest,
    outcome: &UserQuestionOutcome,
) -> TransportEvent {
    let event_id = request.event_id.clone();
    match client.answer_user_question(request, outcome).await {
        Ok(()) => TransportEvent::UserQuestionAnswered { event_id },
        Err(error) => TransportEvent::CommandFailed {
            operation: "$events/result",
            error,
            request_id: Some(event_id),
        },
    }
}

async fn submit_permission_preset<C: SessionCommands>(
    client: &C,
    session_id: &str,
    request_id: u64,
    preset: String,
) -> TransportEvent {
    let result = match validate_permission_preset(&preset) {
        Ok(()) => client.set_permission_preset(session_id, &preset).await,
        Err(error) => Err(error),
    };
    TransportEvent::PermissionPresetResult {
        request_id,
        preset,
        result,
    }
}

async fn submit_prompt_parts<C: SessionCommands>(
    client: &C,
    session_id: &str,
    request_id: String,
    parts: &[PromptPart],
    mode: PromptMode,
) -> TransportEvent {
    let result = match validate_prompt_parts(parts) {
        Ok(()) => {
            client
                .prompt_parts(session_id, &request_id, parts, mode)
                .await
        }
        Err(error) => Err(error),
    };
    match result {
        Ok(()) => TransportEvent::PromptAccepted { request_id },
        Err(error) => TransportEvent::CommandFailed {
            operation: "session/prompt",
            error,
            request_id: Some(request_id),
        },
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::VecDeque,
        sync::{Arc, Mutex},
        time::Duration,
    };

    use serde_json::json;

    use super::*;

    fn outbox_channels(
        capacity: usize,
    ) -> (Outbox, mpsc::Receiver<TransportEvent>, mpsc::Receiver<()>) {
        let (events, receiver) = mpsc::channel(capacity);
        let (wake, wake_receiver) = mpsc::channel(1);
        (Outbox { events, wake }, receiver, wake_receiver)
    }

    #[tokio::test]
    async fn publish_wakes_once_per_burst_and_applies_backpressure() {
        let (outbox, mut receiver, mut wake) = outbox_channels(2);
        let (_close_sender, mut close) = watch::channel(false);
        for _ in 0..2 {
            outbox
                .publish(TransportEvent::Closed { reason: None }, &mut close)
                .await
                .expect("publish within capacity");
        }
        // One wake covers the whole burst; the queue holds every event.
        assert!(wake.try_recv().is_ok());
        assert!(wake.try_recv().is_err());

        // A full queue pends the publish instead of dropping the event.
        let pending = outbox.publish(TransportEvent::Closed { reason: None }, &mut close);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), pending)
                .await
                .is_err(),
            "the third publish must wait for capacity"
        );
        assert!(receiver.try_recv().is_ok());
        outbox
            .publish(TransportEvent::Closed { reason: None }, &mut close)
            .await
            .expect("publish after draining one event");
        assert!(receiver.try_recv().is_ok());
        assert!(receiver.try_recv().is_ok());
    }

    #[tokio::test]
    async fn publish_stops_on_receiver_drop_and_close_signal() {
        let (outbox, receiver, _wake) = outbox_channels(1);
        let (_close_sender, mut close) = watch::channel(false);
        drop(receiver);
        assert!(
            outbox
                .publish(TransportEvent::Closed { reason: None }, &mut close)
                .await
                .is_err()
        );

        let (outbox, _receiver, _wake) = outbox_channels(1);
        let (close_sender, mut close) = watch::channel(false);
        outbox
            .publish(TransportEvent::Closed { reason: None }, &mut close)
            .await
            .expect("fill the queue");
        close_sender.send(true).expect("signal close");
        assert!(
            tokio::time::timeout(
                Duration::from_secs(1),
                outbox.publish(TransportEvent::Closed { reason: None }, &mut close),
            )
            .await
            .expect("close interrupts a backpressured publish")
            .is_err()
        );
    }

    struct FakeFrames {
        frames: VecDeque<ClientResult<Option<Value>>>,
    }

    impl FrameStream for FakeFrames {
        async fn next(&mut self) -> ClientResult<Option<Value>> {
            // Pop only on poll: like DshStream::next, this future must stay
            // cancellation-safe when select! drops an unpolled branch.
            match self.frames.pop_front() {
                Some(frame) => frame,
                // No more frames: stay open like a live Host stream.
                None => std::future::pending().await,
            }
        }

        fn cancel(&mut self) {}
    }

    #[derive(Default)]
    struct FakeState {
        calls: Vec<String>,
        prompt_parts: Vec<(String, Vec<PromptPart>, PromptMode)>,
        closed: bool,
    }

    struct FakeCommands {
        state: Arc<Mutex<FakeState>>,
        prompt_error: bool,
        prompt_attachment_error_reason: Option<&'static str>,

        answer_error: bool,
        expected_client_id: Option<String>,
        pending: bool,
    }

    impl FakeCommands {
        fn recording() -> (Self, Arc<Mutex<FakeState>>) {
            let state = Arc::new(Mutex::new(FakeState::default()));
            (
                Self {
                    state: Arc::clone(&state),
                    prompt_error: false,
                    prompt_attachment_error_reason: None,

                    answer_error: false,
                    expected_client_id: None,
                    pending: false,
                },
                state,
            )
        }

        fn pending() -> Self {
            let (mut commands, _) = Self::recording();
            commands.pending = true;
            commands
        }
    }

    struct PendingJobList;
    impl JobListFrameStream for PendingJobList {
        async fn next(&mut self) -> ClientResult<Option<JobListFrame>> {
            std::future::pending().await
        }
        fn cancel(&mut self) {}
    }

    struct PendingJobFollow;
    impl JobFollowFrameStream for PendingJobFollow {
        async fn next(&mut self) -> ClientResult<Option<JobFollowFrame>> {
            std::future::pending().await
        }
        fn cancel(&mut self) {}
    }

    struct PendingStateObserve;
    impl StateObserveStream for PendingStateObserve {
        async fn next(&mut self) -> ClientResult<Option<SessionStateSnapshot>> {
            std::future::pending().await
        }
        fn cancel(&mut self) {}
    }

    struct PendingProjectionsObserve;
    impl ProjectionsObserveStream for PendingProjectionsObserve {
        async fn next(&mut self) -> ClientResult<Option<SessionProjectionUpdate>> {
            std::future::pending().await
        }
        fn cancel(&mut self) {}
    }

    impl SessionCommands for FakeCommands {
        type JobList = PendingJobList;
        type JobFollow = PendingJobFollow;
        type StateStream = PendingStateObserve;
        type ProjectionsStream = PendingProjectionsObserve;

        async fn model_catalog(&self) -> ClientResult<ModelCatalog> {
            std::future::pending().await
        }

        async fn open_job_list(&self, _session_id: &str) -> ClientResult<PendingJobList> {
            std::future::pending().await
        }

        async fn open_job_follow(
            &self,
            _session_id: Option<&str>,
            _job_id: &str,
            _from: Option<u64>,
        ) -> ClientResult<PendingJobFollow> {
            std::future::pending().await
        }

        async fn observe_state(&self, _session_id: &str) -> ClientResult<PendingStateObserve> {
            std::future::pending().await
        }

        async fn session_projections(
            &self,
            _session_id: &str,
        ) -> ClientResult<Option<SessionProjections>> {
            std::future::pending().await
        }

        async fn observe_projections(
            &self,
            _session_id: &str,
        ) -> ClientResult<PendingProjectionsObserve> {
            std::future::pending().await
        }

        fn kill_job(
            &self,
            _session_id: &str,
            job_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<JobKillOutcome>> + Send {
            self.state
                .lock()
                .expect("fake state")
                .calls
                .push(format!("kill-job:{job_id}"));
            std::future::ready(Ok(JobKillOutcome::Requested))
        }

        fn select_model(
            &self,
            _session_id: &str,
            selection: &ModelSelection,
        ) -> impl std::future::Future<Output = ClientResult<ModelSelection>> + Send {
            self.state.lock().expect("fake state").calls.push(format!(
                "select-model:{}/{}",
                selection.route.provider, selection.route.model
            ));
            std::future::ready(Ok(selection.clone()))
        }

        fn set_permission_preset(
            &self,
            _session_id: &str,
            preset: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.state
                .lock()
                .expect("fake state")
                .calls
                .push(format!("set-permission-preset:{preset}"));
            let result = if preset == "unknown-preset" {
                Err(ClientError::Remote {
                    code: "permission/rejected".to_owned(),
                    message: "unknown preset \"unknown-preset\"".to_owned(),
                    details: json!({ "preset": preset }),
                })
            } else {
                Ok(())
            };
            std::future::ready(result)
        }

        fn list_commands(
            &self,
            _session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<Vec<CommandDescriptor>>> + Send
        {
            std::future::ready(Ok(Vec::new()))
        }

        fn execute_command(
            &self,
            _session_id: &str,
            _line: &str,
            _attachments: &[CommandSubmitAttachment],
        ) -> impl std::future::Future<Output = ClientResult<CommandExecuteResponse>> + Send
        {
            std::future::ready(Ok(CommandExecuteResponse::NotMatched))
        }

        fn prompt_parts(
            &self,
            _session_id: &str,
            request_id: &str,
            parts: &[PromptPart],
            mode: PromptMode,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            {
                let mut state = self.state.lock().expect("fake state");
                state
                    .calls
                    .push(format!("prompt:{request_id}:{}", mode.as_str()));
                state
                    .prompt_parts
                    .push((request_id.to_owned(), parts.to_vec(), mode));
            }
            let error = self.prompt_error;
            let attachment_reason = self.prompt_attachment_error_reason;
            let pending = self.pending;
            async move {
                if pending {
                    std::future::pending::<()>().await;
                }
                if let Some(reason) = attachment_reason {
                    Err(ClientError::Remote {
                        code: "session/attachment-invalid".to_owned(),
                        message: format!("rejected attachment: {reason}"),
                        details: json!({ "reason": reason }),
                    })
                } else if error {
                    Err(ClientError::Protocol("scripted prompt failure"))
                } else {
                    Ok(())
                }
            }
        }

        fn update_queue(
            &self,
            _session_id: &str,
            item_id: &str,
            action: QueueUpdateAction,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            let kind = match action {
                QueueUpdateAction::Edit { .. } => "edit",
                QueueUpdateAction::Remove => "remove",
                QueueUpdateAction::Steer => "steer",
            };
            self.state
                .lock()
                .expect("fake state")
                .calls
                .push(format!("update-queue:{item_id}:{kind}"));
            std::future::ready(Ok(()))
        }

        fn answer(
            &self,
            request: &ApprovalRequest,
            _outcome: ApprovalOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.state
                .lock()
                .expect("fake state")
                .calls
                .push(format!("answer:{}", request.event_id));
            let error = self.answer_error;
            async move {
                if error {
                    Err(ClientError::Protocol("scripted answer failure"))
                } else {
                    Ok(())
                }
            }
        }

        fn answer_user_question(
            &self,
            request: &UserQuestionRequest,
            _outcome: &UserQuestionOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.state
                .lock()
                .expect("fake state")
                .calls
                .push(format!("user-question:{}", request.event_id));
            let error = self.answer_error;
            let mismatch = self
                .expected_client_id
                .as_deref()
                .is_some_and(|expected| expected != request.client_id);
            async move {
                if mismatch {
                    Err(ClientError::Protocol(
                        "user question belongs to a different event generation",
                    ))
                } else if error {
                    Err(ClientError::Protocol("scripted user question failure"))
                } else {
                    Ok(())
                }
            }
        }

        fn cancel(
            &self,
            _session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.state
                .lock()
                .expect("fake state")
                .calls
                .push("cancel".to_owned());
            async { Ok(()) }
        }

        fn git_diff(
            &self,
            project_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<String>> + Send {
            self.state
                .lock()
                .expect("fake state")
                .calls
                .push(format!("git-diff:{project_id}"));
            async { Ok("diff --git a/a.txt b/a.txt".to_owned()) }
        }

        fn session_page(
            &self,
            session_id: &str,
            through_seq: i64,
            before_seq: Option<i64>,
        ) -> impl std::future::Future<Output = ClientResult<Value>> + Send {
            self.state
                .lock()
                .expect("fake state")
                .calls
                .push(format!("page:{session_id}:{through_seq}:{before_seq:?}"));
            async move {
                Ok(json!({
                    "cursor": through_seq,
                    "hasMore": false,
                    "records": [],
                }))
            }
        }

        async fn close(self) {
            self.state.lock().expect("fake state").closed = true;
        }
    }

    fn prompt(request_id: &str) -> TransportCommand {
        TransportCommand::Prompt {
            request_id: request_id.to_owned(),
            text: "text".to_owned(),
            mode: PromptMode::Queue,
        }
    }

    fn answer() -> TransportCommand {
        TransportCommand::Answer {
            request: ApprovalRequest {
                client_id: "client-a".to_owned(),
                event_id: "event-1".to_owned(),
                agent_id: "session-1".to_owned(),
                request: json!({ "callId": "call-1" }),
            },
            outcome: ApprovalOutcome::AllowedOnce,
        }
    }

    #[tokio::test]
    async fn worker_preserves_order_and_correlates_failures() {
        let (mut commands, state) = FakeCommands::recording();
        commands.prompt_error = true;
        commands.answer_error = true;
        let (command_sender, command_receiver) = mpsc::channel(8);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, mut events, _wake) = outbox_channels(8);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close,
        ));

        for request_id in ["id-1", "id-2"] {
            command_sender
                .send(prompt(request_id))
                .await
                .expect("send prompt");
        }
        command_sender.send(answer()).await.expect("send answer");
        drop(command_sender);
        worker.await.expect("worker finishes after sender drop");

        let failures = std::iter::from_fn(|| events.try_recv().ok())
            .map(|event| match event {
                TransportEvent::CommandFailed {
                    operation,
                    request_id,
                    ..
                } => (operation, request_id),
                other => panic!("expected command failure, got {other:?}"),
            })
            .collect::<Vec<_>>();
        assert_eq!(
            failures,
            [
                ("session/prompt", Some("id-1".to_owned())),
                ("session/prompt", Some("id-2".to_owned())),
                ("$events/result", Some("event-1".to_owned())),
            ]
        );
        let state = state.lock().expect("fake state");
        assert_eq!(
            state.calls,
            ["prompt:id-1:queue", "prompt:id-2:queue", "answer:event-1"]
        );
        assert!(state.closed, "the worker closes the owned client");
    }

    #[tokio::test]
    async fn worker_emits_approval_answered_with_event_id_on_success() {
        let (commands, state) = FakeCommands::recording();
        let (command_sender, command_receiver) = mpsc::channel(4);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, mut events, _wake) = outbox_channels(4);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close,
        ));

        command_sender.send(answer()).await.expect("send answer");
        drop(command_sender);
        worker.await.expect("worker finishes after sender drop");

        assert!(matches!(
            events.try_recv(),
            Ok(TransportEvent::ApprovalAnswered { ref event_id }) if event_id == "event-1"
        ));
        assert_eq!(state.lock().expect("fake state").calls, ["answer:event-1"]);
    }

    #[tokio::test]
    async fn worker_returns_git_diff_with_its_request_identity() {
        let (commands, state) = FakeCommands::recording();
        let (command_sender, command_receiver) = mpsc::channel(2);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, mut events, _wake) = outbox_channels(2);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close,
        ));
        command_sender
            .send(TransportCommand::GitDiff {
                request_id: 7,
                project_id: "project-1".to_owned(),
            })
            .await
            .expect("send git diff request");
        drop(command_sender);
        worker.await.expect("worker finishes");

        assert!(matches!(
            events.try_recv(),
            Ok(TransportEvent::GitDiff { request_id: 7, result: Ok(patch) })
                if patch.contains("diff --git")
        ));
        assert_eq!(
            state.lock().expect("fake state").calls,
            ["git-diff:project-1"]
        );
    }

    #[tokio::test]
    async fn host_history_worker_returns_session_page_with_its_cutoff_and_bounds() {
        let (commands, state) = FakeCommands::recording();
        let (command_sender, command_receiver) = mpsc::channel(2);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, mut events, _wake) = outbox_channels(2);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close,
        ));
        let (reply, receiver) = oneshot::channel();
        command_sender
            .send(TransportCommand::SessionPage {
                through_seq: 9,
                before_seq: Some(6),
                reply,
            })
            .await
            .expect("send session page request");
        drop(command_sender);
        worker.await.expect("worker finishes");

        let page = receiver
            .await
            .expect("page reply received")
            .expect("page succeeds");
        assert_eq!(page["cursor"], json!(9));
        assert_eq!(page["hasMore"], json!(false));
        assert!(
            events.try_recv().is_err(),
            "session page replies stay off the shared event stream"
        );
        assert_eq!(
            state.lock().expect("fake state").calls,
            ["page:session-1:9:Some(6)"]
        );
    }

    #[tokio::test]
    async fn host_history_page_request_reports_queue_full_without_blocking() {
        let (command_sender, command_receiver) = mpsc::channel(32);
        let (rpc_sender, rpc_receiver) = mpsc::channel(COMMAND_CAPACITY);
        let (refresh_tx, refresh_rx) = watch::channel(0u64);
        let (job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let shutdown_sender = rpc_sender.clone();
        let (outbox, mut events, _wake) = outbox_channels(64);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            FakeCommands::pending(),
            "session-1".to_owned(),
            rpc_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox.clone(),
            close.clone(),
        ));
        let follow = FakeFrames {
            frames: VecDeque::from([Ok(Some(json!({ "type": "snapshot" })))]),
        };
        let mut pump_close = close.clone();
        let pump_outbox = outbox.clone();
        let pump = tokio::spawn(async move {
            pump(
                follow,
                None::<HostEvents>,
                command_receiver,
                rpc_sender,
                refresh_tx,
                job_follow_tx,
                &pump_outbox,
                &mut pump_close,
            )
            .await
        });

        command_sender
            .send(prompt("blocking"))
            .await
            .expect("send blocking prompt");
        let _ = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .expect("snapshot arrives while worker is blocked");
        for index in 0..COMMAND_CAPACITY {
            command_sender
                .send(prompt(&format!("queued-{index}")))
                .await
                .expect("fill worker queue");
        }
        let (reply, receiver) = oneshot::channel();
        command_sender
            .send(TransportCommand::SessionPage {
                through_seq: 12,
                before_seq: Some(8),
                reply,
            })
            .await
            .expect("send overflow page request");
        let error = tokio::time::timeout(Duration::from_secs(1), receiver)
            .await
            .expect("page overflow resolves immediately")
            .expect("reply channel stays open")
            .expect_err("full worker queue rejects page request");
        assert!(matches!(error, ClientError::CommandQueueFull));

        drop(command_sender);
        tokio::time::timeout(
            Duration::from_secs(1),
            shutdown_worker(worker, shutdown_sender),
        )
        .await
        .expect("shutdown aborts stuck worker");
        tokio::time::timeout(Duration::from_secs(5), pump)
            .await
            .expect("pump stops")
            .expect("pump task joins");
    }

    #[tokio::test]
    async fn worker_forwards_cancel_without_inventing_execution_state() {
        let (commands, state) = FakeCommands::recording();
        let (command_sender, command_receiver) = mpsc::channel(2);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, mut events, _wake) = outbox_channels(2);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close,
        ));
        command_sender
            .send(TransportCommand::Cancel)
            .await
            .expect("send cancel");
        drop(command_sender);
        worker.await.expect("worker finishes");

        assert!(
            events.try_recv().is_err(),
            "an accepted cancel must not synthesize an execution state"
        );
        assert_eq!(state.lock().expect("fake state").calls, ["cancel"]);
    }

    #[tokio::test]
    async fn slow_worker_neither_blocks_frames_nor_overflows_silently() {
        let (command_sender, command_receiver) = mpsc::channel(32);
        let (rpc_sender, rpc_receiver) = mpsc::channel(COMMAND_CAPACITY);
        let (refresh_tx, refresh_rx) = watch::channel(0u64);
        let (job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let shutdown_sender = rpc_sender.clone();
        let (outbox, mut events, _wake) = outbox_channels(64);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            FakeCommands::pending(),
            "session-1".to_owned(),
            rpc_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox.clone(),
            close.clone(),
        ));
        let follow = FakeFrames {
            frames: VecDeque::from([Ok(Some(json!({ "type": "snapshot" })))]),
        };
        let mut pump_close = close.clone();
        let pump_outbox = outbox.clone();
        let pump = tokio::spawn(async move {
            pump(
                follow,
                None::<HostEvents>,
                command_receiver,
                rpc_sender,
                refresh_tx,
                job_follow_tx,
                &pump_outbox,
                &mut pump_close,
            )
            .await
        });

        // The worker is stuck in its first RPC, yet the follow frame flows.
        command_sender
            .send(prompt("blocking"))
            .await
            .expect("send blocking prompt");
        let event = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .expect("follow frame arrives while the worker is blocked");
        match event.expect("follow frame event") {
            TransportEvent::FollowFrame(frame) => {
                assert_eq!(frame["type"], json!("snapshot"));
            }
            other => panic!("expected follow frame, got {other:?}"),
        }

        // Fill the worker queue while its RPC stays pending; the next command
        // is reported with its own request id instead of vanishing.
        for index in 0..COMMAND_CAPACITY {
            command_sender
                .send(prompt(&format!("queued-{index}")))
                .await
                .expect("fill worker queue");
        }
        command_sender
            .send(prompt("overflow"))
            .await
            .expect("send overflow prompt");
        let failure = tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                match events.recv().await {
                    Some(TransportEvent::CommandFailed {
                        operation,
                        error: ClientError::CommandQueueFull,
                        request_id,
                    }) => break (operation, request_id),
                    Some(_) => {}
                    None => panic!("event stream ended"),
                }
            }
        })
        .await
        .expect("queue-full report is not blocked by the stuck RPC");
        assert_eq!(failure, ("prompt submission", Some("overflow".to_owned())));

        // Aborting a stuck worker must not delay shutdown; the pump stops
        // once the intent sender is gone.
        drop(command_sender);
        tokio::time::timeout(
            Duration::from_secs(1),
            shutdown_worker(worker, shutdown_sender),
        )
        .await
        .expect("shutdown aborts the stuck worker");
        tokio::time::timeout(Duration::from_secs(5), pump)
            .await
            .expect("pump stops after the command sender drops")
            .expect("pump task joins");
    }

    #[test]
    fn provider_bridge_local_project_client_debug_redacts_auth_url() {
        let secret_token = "connect-secret-token-99887766";
        let client = LocalProjectClient::new(
            format!("http://127.0.0.1:4321/connect?token={secret_token}"),
            DshClientConfig::default(),
        );
        let debug = format!("{client:?}");
        assert!(
            !debug.contains(secret_token),
            "LocalProjectClient Debug must not expose auth_url: {debug}"
        );
        assert!(debug.contains("[redacted]"), "{debug}");
    }

    #[test]
    fn provider_bridge_classify_host_config_error_maps_conflict_readonly_and_offline() {
        for offline_error in [
            ClientError::Transport {
                operation: "RPC request",
            },
            ClientError::Timeout {
                operation: "RPC request",
                timeout: Duration::from_secs(1),
            },
            ClientError::ConnectionClosed,
        ] {
            let classified =
                classify_host_config_error("settings/describe", None, None, offline_error);
            assert!(classified.is_offline(), "{classified:?}");
            assert!(!classified.is_read_only());
            assert!(classified.revision_conflict().is_none());
        }

        let conflict = classify_host_config_error(
            "settings/update",
            Some("llm-pi-ai"),
            Some(2),
            ClientError::Remote {
                code: "settings/conflict".to_owned(),
                message: "settings namespace \"llm-pi-ai\" changed".to_owned(),
                details: json!({
                    "ns": "llm-pi-ai",
                    "expected": 2,
                    "actual": 5,
                }),
            },
        );
        let details = conflict
            .revision_conflict()
            .expect("settings/conflict maps to RevisionConflict");
        assert_eq!(details.ns, "llm-pi-ai");
        assert_eq!(details.expected, Some(2));
        assert_eq!(details.actual, Some(5));
        assert!(!conflict.is_offline());
        assert!(!conflict.is_read_only());

        for (code, message) in [
            ("settings/readonly", "settings store is locked"),
            ("settings/read-only", "settings store is locked"),
            ("credential/readonly", "credentials store is locked"),
            ("credential/read-only", "credentials store is locked"),
            ("settings/rejected", "Host profile is read-only (EROFS)"),
            (
                "settings/rejected",
                "EACCES: permission denied, open '/tmp/host-profile/package.json.lock'",
            ),
            (
                "credential/rejected",
                "EPERM: operation not permitted, open '/tmp/credentials.yaml.lock'",
            ),
            (
                "credential/rejected",
                "credentials store is not writable: EACCES permission denied",
            ),
        ] {
            let readonly = classify_host_config_error(
                "settings/update",
                Some("llm-pi-ai"),
                None,
                ClientError::Remote {
                    code: code.to_owned(),
                    message: message.to_owned(),
                    details: json!({}),
                },
            );
            assert!(
                readonly.is_read_only(),
                "expected ReadOnly for {code}/{message}, got {readonly:?}"
            );
        }

        let ordinary_rejection = classify_host_config_error(
            "settings/update",
            Some("webserver"),
            None,
            ClientError::Remote {
                code: "settings/rejected".to_owned(),
                message: "No configurable plugin entry \"webserver\"".to_owned(),
                details: json!({ "ns": "webserver" }),
            },
        );
        assert!(
            matches!(
                ordinary_rejection,
                HostConfigError::Client {
                    operation: "settings/update",
                    ..
                }
            ),
            "ordinary rejection must not be misclassified as ReadOnly: {ordinary_rejection:?}"
        );
    }

    async fn handle_stub_ws(stream: tokio::net::TcpStream, head: &str) {
        use futures_util::{SinkExt as _, StreamExt as _};
        use tokio::io::AsyncWriteExt as _;
        use tokio_tungstenite::tungstenite::Message;

        let mut stream = stream;
        let ws_key = head
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.eq_ignore_ascii_case("sec-websocket-key")
                    .then(|| v.trim().to_owned())
            })
            .unwrap_or_default();
        let accept =
            tokio_tungstenite::tungstenite::handshake::derive_accept_key(ws_key.as_bytes());
        let response = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        );
        if stream.write_all(response.as_bytes()).await.is_err() {
            return;
        }
        let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
            stream,
            tokio_tungstenite::tungstenite::protocol::Role::Server,
            None,
        )
        .await;
        while let Some(Ok(Message::Text(text))) = ws.next().await {
            let Ok(frame) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if frame.get("type").and_then(Value::as_str) == Some("open")
                && let Some(stream_id) = frame.get("streamId").and_then(Value::as_str)
            {
                let ready = json!({
                    "type": "item",
                    "streamId": stream_id,
                    "value": { "type": "ready", "clientId": "stub-client-1" }
                });
                let _ = ws.send(Message::Text(ready.to_string().into())).await;
            }
        }
    }

    fn stub_rpc_result(path: &str, cred_secret: &str, discovery_secret: &str) -> Value {
        match path {
            "/api/settings/describe" => json!({
                "ok": true,
                "value": {
                    "writable": false,
                    "hasDocument": true,
                    "namespaces": [{
                        "ns": "llm-pi-ai",
                        "autoGenerate": false,
                        "schema": {},
                        "value": { "providers": {} },
                        "revision": 3
                    }]
                }
            }),
            "/api/credentials/describe" => json!({
                "ok": true,
                "value": {
                    "OPENAI_API_KEY": {
                        "configured": true,
                        "source": "env",
                        "writable": false
                    }
                }
            }),
            "/api/llm/listConfigurableProviders" => json!({
                "ok": true,
                "value": [{
                    "provider": "openai",
                    "displayName": "OpenAI",
                    "settingsNs": "llm-pi-ai",
                    "settingsPath": ["providers", "openai"],
                    "declared": true,
                    "defaultBaseURL": "https://api.openai.com/v1",
                    "nativeAuth": {
                        "env": ["OPENAI_API_KEY"],
                        "oauth": true
                    },
                    "baseURLEnv": ["OPENAI_BASE_URL"]
                }]
            }),
            "/api/settings/update" => json!({
                "ok": false,
                "error": {
                    "code": "settings/conflict",
                    "message": "settings namespace \"llm-pi-ai\" changed since it was read (expected revision 1, now 3)",
                    "details": { "ns": "llm-pi-ai", "expected": 1, "actual": 3 }
                }
            }),
            "/api/settings/mutate" => json!({
                "ok": false,
                "error": {
                    "code": "settings/rejected",
                    "message": "profile patch is read-only",
                    "details": { "ns": "llm-pi-ai" }
                }
            }),
            "/api/credentials/set" => json!({
                "ok": false,
                "error": {
                    "code": "credential/rejected",
                    "message": format!("rejected credential value {cred_secret}"),
                    "details": { "ref": "OPENAI_API_KEY", "echo": cred_secret }
                }
            }),
            "/api/credentials/unset" => json!({ "ok": true, "value": null }),
            "/api/llm/discoverModels" => json!({
                "ok": false,
                "error": {
                    "code": "llm/discovery-failed",
                    "message": format!("upstream rejected key {discovery_secret}"),
                    "details": { "echo": discovery_secret }
                }
            }),
            _ => json!({
                "ok": false,
                "error": { "code": "gateway/not-found", "message": format!("unknown path {path}"), "details": {} }
            }),
        }
    }

    async fn handle_stub_connection(
        mut stream: tokio::net::TcpStream,
        cred_secret: String,
        discovery_secret: String,
    ) {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                }
            }
        };
        let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
        let request_line = head.lines().next().unwrap_or_default().to_owned();
        if request_line.starts_with("GET /connect") {
            let response = "HTTP/1.1 302 Found\r\nLocation: /\r\nSet-Cookie: dsh_session=stub-cookie-val; Path=/; HttpOnly\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(response.as_bytes()).await;
            return;
        }
        if request_line.starts_with("GET /api/remote.mux ") {
            handle_stub_ws(stream, &head).await;
            return;
        }
        let content_length = head
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.eq_ignore_ascii_case("content-length")
                    .then(|| v.trim().parse::<usize>().ok())?
            })
            .unwrap_or(0);
        while buf.len() < header_end + content_length {
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        }
        let Ok(envelope) =
            serde_json::from_slice::<Value>(&buf[header_end..header_end + content_length])
        else {
            return;
        };
        let rpc_id = envelope["rpcId"].as_str().unwrap_or_default();
        let path = request_line.split_whitespace().nth(1).unwrap_or_default();
        let body = json!({
            "type": "server-response",
            "rpcId": rpc_id,
            "result": stub_rpc_result(path, &cred_secret, &discovery_secret),
        })
        .to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes()).await;
    }

    async fn spawn_stub_config_host(
        cred_secret: String,
        discovery_secret: String,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind stub config host");
        let addr = listener.local_addr().expect("stub host addr");
        let auth_url = format!("http://{addr}/connect?token=stub-connect-token");
        let handle = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(handle_stub_connection(
                    stream,
                    cred_secret.clone(),
                    discovery_secret.clone(),
                ));
            }
        });
        (auth_url, handle)
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn provider_bridge_local_project_client_propagates_readonly_conflict_offline_and_redacts_secrets()
     {
        let cred_secret = "opaque-non-sk-credential-secret-987654";
        let discovery_secret = "opaque-non-sk-discovery-secret-123456";
        let server_rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("build stub host runtime");
        let (auth_url, server_handle) = server_rt.block_on(spawn_stub_config_host(
            cred_secret.to_owned(),
            discovery_secret.to_owned(),
        ));
        let client = LocalProjectClient::new(auth_url, DshClientConfig::default());

        let settings = client
            .describe_settings()
            .expect("describe_settings succeeds");
        assert!(!settings.writable);
        assert_eq!(settings.namespaces[0].ns, "llm-pi-ai");
        assert_eq!(settings.namespaces[0].revision, 3);

        let creds = client
            .describe_credentials(&["OPENAI_API_KEY"])
            .expect("describe_credentials succeeds");
        let openai = creds.get("OPENAI_API_KEY").expect("OPENAI_API_KEY entry");
        assert!(openai.configured && !openai.writable);
        assert_eq!(openai.source.as_deref(), Some("env"));

        let providers = client
            .list_configurable_providers()
            .expect("list_configurable_providers succeeds");
        assert_eq!(providers[0].provider, "openai");
        assert_eq!(
            providers[0].native_auth,
            Some(crate::client::NativeAuth {
                env: vec!["OPENAI_API_KEY".to_owned()],
                oauth: true,
            })
        );
        assert_eq!(
            providers[0].base_url_env,
            vec!["OPENAI_BASE_URL".to_owned()]
        );

        let conflict_err = client
            .update_settings("llm-pi-ai", json!({ "providers": {} }), Some(1))
            .expect_err("stale revision must surface RevisionConflict");
        let conflict = conflict_err
            .revision_conflict()
            .expect("expected RevisionConflict");
        assert_eq!(
            (conflict.ns.as_str(), conflict.expected, conflict.actual),
            ("llm-pi-ai", Some(1), Some(3))
        );

        let readonly_err = client
            .mutate_settings(
                "llm-pi-ai",
                &[SettingsPathOp::Unset {
                    path: vec!["providers".to_owned(), "openai".to_owned()],
                }],
                Some(3),
            )
            .expect_err("read-only mutate must surface ReadOnly");
        assert!(readonly_err.is_read_only(), "{readonly_err:?}");

        let cred_err = client
            .set_credential("OPENAI_API_KEY", cred_secret)
            .expect_err("stub set_credential fails");
        let rendered_cred = format!("{cred_err:?} {cred_err}");
        assert!(!rendered_cred.contains(cred_secret) && rendered_cred.contains("[redacted]"));

        let discovery_request = ModelDiscoveryRequest {
            provider: Some("openai".to_owned()),
            base_url: Some("https://api.openai.com/v1".to_owned()),
            api: Some("openai-completions".to_owned()),
            api_key: Some(discovery_secret.to_owned()),
        };
        assert!(!format!("{discovery_request:?}").contains(discovery_secret));
        let discovery_err = client
            .discover_models("llm-pi-ai", &discovery_request)
            .expect_err("stub discover_models fails");
        let rendered_discovery = format!("{discovery_err:?} {discovery_err}");
        assert!(
            !rendered_discovery.contains(discovery_secret)
                && rendered_discovery.contains("[redacted]")
        );

        client
            .unset_credential("OPENAI_API_KEY")
            .expect("unset_credential succeeds");

        server_handle.abort();
        drop(server_rt);

        let closed_listener =
            std::net::TcpListener::bind("127.0.0.1:0").expect("allocate unused port");
        let closed_addr = closed_listener.local_addr().expect("unused port addr");
        drop(closed_listener);
        let offline_client = LocalProjectClient::new(
            format!("http://{closed_addr}/connect?token=unused"),
            DshClientConfig::default(),
        );
        let offline_err = offline_client
            .describe_settings()
            .expect_err("closed Host must report Offline");
        assert!(
            matches!(
                offline_err,
                HostConfigError::Offline {
                    operation: "settings/describe",
                    ..
                }
            ),
            "expected Offline with operation settings/describe, got {offline_err:?}"
        );
    }

    struct RefreshingCommands {
        catalog_calls: Arc<Mutex<usize>>,
        first_gate: Option<Arc<tokio::sync::Notify>>,
        first_started: Arc<tokio::sync::Notify>,
        prompt_started: Option<Arc<tokio::sync::Notify>>,
        block_prompt: bool,
        state: Arc<Mutex<FakeState>>,
    }

    impl RefreshingCommands {
        fn blocking_prompts(prompt_started: Arc<tokio::sync::Notify>) -> Self {
            Self {
                catalog_calls: Arc::new(Mutex::new(0)),
                first_gate: None,
                first_started: Arc::new(tokio::sync::Notify::new()),
                prompt_started: Some(prompt_started),
                block_prompt: true,
                state: Arc::new(Mutex::new(FakeState::default())),
            }
        }

        fn catalog_for(model_id: &str) -> ModelCatalog {
            let route = crate::client::ModelRoute {
                provider: "acme-gateway".to_owned(),
                model: model_id.to_owned(),
            };
            ModelCatalog {
                default: ModelSelection {
                    route: route.clone(),
                    effort: None,
                },
                models: vec![crate::client::CatalogModel {
                    route,
                    name: model_id.to_owned(),
                    provider_name: "Acme Gateway".to_owned(),
                    efforts: Vec::new(),
                    default_effort: None,
                }],
                failures: Vec::new(),
            }
        }
    }

    impl SessionCommands for RefreshingCommands {
        type JobList = PendingJobList;
        type JobFollow = PendingJobFollow;
        type StateStream = PendingStateObserve;
        type ProjectionsStream = PendingProjectionsObserve;

        async fn model_catalog(&self) -> ClientResult<ModelCatalog> {
            let call_index = {
                let mut count = self.catalog_calls.lock().expect("catalog calls lock");
                *count += 1;
                *count
            };
            if call_index == 1 {
                self.first_started.notify_one();
                if let Some(gate) = &self.first_gate {
                    gate.notified().await;
                    return Ok(Self::catalog_for("stale-initial-model"));
                }
                return Ok(Self::catalog_for("initial-model-1"));
            }
            Ok(Self::catalog_for(&format!("refreshed-model-{call_index}")))
        }

        async fn open_job_list(&self, _session_id: &str) -> ClientResult<PendingJobList> {
            std::future::pending().await
        }

        async fn open_job_follow(
            &self,
            _session_id: Option<&str>,
            _job_id: &str,
            _from: Option<u64>,
        ) -> ClientResult<PendingJobFollow> {
            std::future::pending().await
        }

        async fn observe_state(&self, _session_id: &str) -> ClientResult<PendingStateObserve> {
            std::future::pending().await
        }

        async fn session_projections(
            &self,
            _session_id: &str,
        ) -> ClientResult<Option<SessionProjections>> {
            std::future::pending().await
        }

        async fn observe_projections(
            &self,
            _session_id: &str,
        ) -> ClientResult<PendingProjectionsObserve> {
            std::future::pending().await
        }

        fn kill_job(
            &self,
            _session_id: &str,
            _job_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<JobKillOutcome>> + Send {
            std::future::ready(Ok(JobKillOutcome::Requested))
        }

        fn select_model(
            &self,
            _session_id: &str,
            selection: &ModelSelection,
        ) -> impl std::future::Future<Output = ClientResult<ModelSelection>> + Send {
            std::future::ready(Ok(selection.clone()))
        }

        fn set_permission_preset(
            &self,
            _session_id: &str,
            _preset: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn list_commands(
            &self,
            _session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<Vec<CommandDescriptor>>> + Send
        {
            std::future::ready(Ok(Vec::new()))
        }

        fn execute_command(
            &self,
            _session_id: &str,
            _line: &str,
            _attachments: &[CommandSubmitAttachment],
        ) -> impl std::future::Future<Output = ClientResult<CommandExecuteResponse>> + Send
        {
            std::future::ready(Ok(CommandExecuteResponse::NotMatched))
        }

        fn prompt_parts(
            &self,
            _session_id: &str,
            _request_id: &str,
            _parts: &[PromptPart],
            _mode: PromptMode,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            if let Some(started) = &self.prompt_started {
                started.notify_one();
            }
            let block_prompt = self.block_prompt;
            async move {
                if block_prompt {
                    std::future::pending::<()>().await;
                }
                Ok(())
            }
        }

        fn update_queue(
            &self,
            _session_id: &str,
            _item_id: &str,
            _action: QueueUpdateAction,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn answer(
            &self,
            _request: &ApprovalRequest,
            _outcome: ApprovalOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn answer_user_question(
            &self,
            _request: &UserQuestionRequest,
            _outcome: &UserQuestionOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn cancel(
            &self,
            _session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn git_diff(
            &self,
            project_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<String>> + Send {
            self.state
                .lock()
                .expect("fake state")
                .calls
                .push(format!("git-diff:{project_id}"));
            std::future::ready(Ok("diff --git a/x b/x".to_owned()))
        }

        fn session_page(
            &self,
            _session_id: &str,
            _through_seq: i64,
            _before_seq: Option<i64>,
        ) -> impl std::future::Future<Output = ClientResult<Value>> + Send {
            std::future::ready(Ok(json!({ "cursor": 0, "hasMore": false, "records": [] })))
        }

        async fn close(self) {
            self.state.lock().expect("fake state").closed = true;
        }
    }

    async fn expect_catalog_model(
        events: &mut mpsc::Receiver<TransportEvent>,
        expected_model: &str,
    ) {
        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("catalog refresh completes")
            .expect("catalog event");
        match event {
            TransportEvent::ModelCatalog(Ok(catalog)) => {
                assert_eq!(catalog.models.len(), 1);
                assert_eq!(catalog.models[0].route.model, expected_model);
            }
            other => panic!("expected refreshed ModelCatalog({expected_model}), got {other:?}"),
        }
    }

    #[tokio::test]
    async fn provider_bridge_worker_refreshes_model_catalog_without_blocking_commands_or_reconnecting()
     {
        let first_gate = Arc::new(tokio::sync::Notify::new());
        let first_started = Arc::new(tokio::sync::Notify::new());
        let state = Arc::new(Mutex::new(FakeState::default()));
        let commands = RefreshingCommands {
            catalog_calls: Arc::new(Mutex::new(0)),
            first_gate: Some(Arc::clone(&first_gate)),
            first_started: Arc::clone(&first_started),
            prompt_started: None,
            block_prompt: false,
            state: Arc::clone(&state),
        };
        let (command_sender, command_receiver) = mpsc::channel(8);
        let (rpc_sender, rpc_receiver) = mpsc::channel(COMMAND_CAPACITY);
        let shutdown_sender = rpc_sender.clone();
        let (refresh_tx, refresh_rx) = watch::channel(0u64);
        let (host_refresh_tx, host_refresh_rx) = watch::channel(0u64);
        let (job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, mut events, _wake) = outbox_channels(8);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            rpc_receiver,
            refresh_rx,
            Some(host_refresh_rx),
            job_follow_rx,
            outbox.clone(),
            close.clone(),
        ));
        let mut pump_close = close.clone();
        let pump_outbox = outbox.clone();
        let pump_task = tokio::spawn(async move {
            pump(
                FakeFrames {
                    frames: VecDeque::new(),
                },
                None::<HostEvents>,
                command_receiver,
                rpc_sender,
                refresh_tx,
                job_follow_tx,
                &pump_outbox,
                &mut pump_close,
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(2), first_started.notified())
            .await
            .expect("initial catalog fetch starts");

        // While the initial catalog fetch is blocked, normal commands still execute.
        command_sender
            .send(TransportCommand::GitDiff {
                request_id: 11,
                project_id: "proj-1".to_owned(),
            })
            .await
            .expect("send git diff");
        let diff_event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("git diff is not blocked by pending catalog")
            .expect("git diff event");
        assert!(matches!(
            diff_event,
            TransportEvent::GitDiff {
                request_id: 11,
                result: Ok(_)
            }
        ));

        // Sending RefreshModelCatalog supersedes the slow initial fetch.
        command_sender
            .send(TransportCommand::RefreshModelCatalog)
            .await
            .expect("send first refresh");
        expect_catalog_model(&mut events, "refreshed-model-2").await;

        // A Host-shared refresh signal (from another window saving settings)
        // updates again on the same worker without reconnecting.
        host_refresh_tx.send_modify(|version| *version = version.wrapping_add(1));
        expect_catalog_model(&mut events, "refreshed-model-3").await;

        // Dropping the Host-shared sender must leave explicit refreshes working.
        drop(host_refresh_tx);
        command_sender
            .send(TransportCommand::RefreshModelCatalog)
            .await
            .expect("send third refresh after host sender drop");
        expect_catalog_model(&mut events, "refreshed-model-4").await;

        drop(command_sender);
        tokio::time::timeout(Duration::from_secs(2), pump_task)
            .await
            .expect("pump stops")
            .expect("pump task joins");
        drop(shutdown_sender);
        tokio::time::timeout(Duration::from_secs(2), worker)
            .await
            .expect("worker finishes after sender drop")
            .expect("worker exits cleanly");
        assert!(state.lock().expect("state").closed);
    }

    #[tokio::test]
    async fn provider_bridge_refresh_model_catalog_bypasses_saturated_rpc_queue_without_wiping_catalog()
     {
        let prompt_started = Arc::new(tokio::sync::Notify::new());
        let commands = RefreshingCommands::blocking_prompts(Arc::clone(&prompt_started));
        let (command_sender, command_receiver) = mpsc::channel(32);
        let (rpc_sender, rpc_receiver) = mpsc::channel(COMMAND_CAPACITY);
        let (refresh_tx, refresh_rx) = watch::channel(0u64);
        let (job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let shutdown_sender = rpc_sender.clone();
        let (outbox, mut events, _wake) = outbox_channels(64);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            rpc_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox.clone(),
            close.clone(),
        ));
        let follow = FakeFrames {
            frames: VecDeque::from([Ok(Some(json!({ "type": "snapshot" })))]),
        };
        let mut pump_close = close.clone();
        let pump_outbox = outbox.clone();
        let pump_task = tokio::spawn(async move {
            pump(
                follow,
                None::<HostEvents>,
                command_receiver,
                rpc_sender,
                refresh_tx,
                job_follow_tx,
                &pump_outbox,
                &mut pump_close,
            )
            .await
        });

        let (mut saw_snapshot, mut saw_initial) = (false, false);
        tokio::time::timeout(Duration::from_secs(5), async {
            while !(saw_snapshot && saw_initial) {
                match events.recv().await.expect("initial transport event") {
                    TransportEvent::FollowFrame(_) => saw_snapshot = true,
                    TransportEvent::ModelCatalog(Ok(catalog)) => {
                        assert_eq!(catalog.models[0].route.model, "initial-model-1");
                        saw_initial = true;
                    }
                    other => panic!("unexpected initial event: {other:?}"),
                }
            }
        })
        .await
        .expect("initial snapshot and catalog arrive");

        // Block run_commands in a slow Prompt and saturate rpc_sender completely.
        command_sender.send(prompt("blocking")).await.unwrap();
        tokio::time::timeout(Duration::from_secs(2), prompt_started.notified())
            .await
            .expect("blocking prompt enters run_commands");
        for index in 0..COMMAND_CAPACITY {
            command_sender
                .send(prompt(&format!("queued-{index}")))
                .await
                .unwrap();
        }
        command_sender.send(prompt("overflow")).await.unwrap();
        command_sender
            .send(TransportCommand::RefreshModelCatalog)
            .await
            .unwrap();

        let (mut saw_queue_full, mut saw_refreshed) = (false, false);
        tokio::time::timeout(Duration::from_secs(2), async {
            while !(saw_queue_full && saw_refreshed) {
                match events.recv().await.expect("saturated queue event") {
                    TransportEvent::CommandFailed {
                        operation: "prompt submission",
                        error: ClientError::CommandQueueFull,
                        request_id,
                    } if request_id.as_deref() == Some("overflow") => saw_queue_full = true,
                    TransportEvent::ModelCatalog(Ok(catalog)) => {
                        assert_eq!(catalog.models[0].route.model, "refreshed-model-2");
                        saw_refreshed = true;
                    }
                    other => panic!("unexpected event under saturated rpc queue: {other:?}"),
                }
            }
        })
        .await
        .expect("RefreshModelCatalog refreshes promptly without head-of-line blocking");

        drop(command_sender);
        tokio::time::timeout(
            Duration::from_secs(1),
            shutdown_worker(worker, shutdown_sender),
        )
        .await
        .expect("shutdown aborts stuck worker");
        tokio::time::timeout(Duration::from_secs(5), pump_task)
            .await
            .expect("pump stops")
            .expect("pump task joins");
    }

    #[tokio::test]
    async fn user_question_worker_acks_correlates_failures_and_rejects_stale_client_id() {
        use crate::client::{UserQuestionAnswer, UserQuestionItem, UserQuestionWait};

        let (mut commands, state) = FakeCommands::recording();
        commands.expected_client_id = Some("client-live".to_owned());
        let (outbox, mut events, _wake) = outbox_channels(8);
        let (command_sender, command_receiver) = mpsc::channel(8);
        let (_local_refresh_tx, local_refresh_rx) = watch::channel(0);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (_close_sender, close_receiver) = watch::channel(false);

        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            local_refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close_receiver,
        ));

        let live_request = UserQuestionRequest {
            client_id: "client-live".to_owned(),
            event_id: "uq-1".to_owned(),
            agent_id: "session-1".to_owned(),
            questions: vec![UserQuestionItem {
                id: "q1".to_owned(),
                question: "Continue?".to_owned(),
                header: None,
                detail: None,
                options: Vec::new(),
                multi_select: false,
                intent: None,
            }],
            wait: Some(UserQuestionWait {
                call_id: "call-timed".to_owned(),
                timed: true,
            }),
        };
        let stale_request = UserQuestionRequest {
            client_id: "client-old".to_owned(),
            event_id: "uq-stale".to_owned(),
            ..live_request.clone()
        };

        command_sender
            .send(TransportCommand::AnswerUserQuestion {
                request: live_request,
                outcome: UserQuestionOutcome::Answered {
                    answers: vec![UserQuestionAnswer {
                        id: "q1".to_owned(),
                        selected: Vec::new(),
                        custom: Some("yes".to_owned()),
                    }],
                },
            })
            .await
            .expect("send live answer");
        command_sender
            .send(TransportCommand::AnswerUserQuestion {
                request: stale_request,
                outcome: UserQuestionOutcome::Delegate,
            })
            .await
            .expect("send stale answer");
        drop(command_sender);

        assert!(matches!(
            events.recv().await,
            Some(TransportEvent::UserQuestionAnswered { ref event_id }) if event_id == "uq-1"
        ));
        assert!(matches!(
            events.recv().await,
            Some(TransportEvent::CommandFailed {
                operation: "$events/result",
                error: ClientError::Protocol(_),
                request_id: Some(ref id),
            }) if id == "uq-stale"
        ));
        worker.await.expect("worker finishes");
        assert_eq!(
            state.lock().expect("fake state").calls,
            vec!["user-question:uq-1", "user-question:uq-stale"]
        );
    }

    #[tokio::test]
    async fn user_question_pump_preserves_event_id_on_queue_full_and_surfaces_timed_requests() {
        use crate::client::{UserQuestionItem, UserQuestionWait};

        struct OneShotEvents(Option<HostEvent>);
        impl EventStream for OneShotEvents {
            async fn next(&mut self) -> ClientResult<HostEvent> {
                match self.0.take() {
                    Some(event) => Ok(event),
                    None => std::future::pending().await,
                }
            }
            fn cancel(&mut self) {}
        }

        let timed_request = UserQuestionRequest {
            client_id: "client-1".to_owned(),
            event_id: "uq-timed".to_owned(),
            agent_id: "session-1".to_owned(),
            questions: vec![UserQuestionItem {
                id: "q1".to_owned(),
                question: "Timed prompt".to_owned(),
                header: None,
                detail: None,
                options: Vec::new(),
                multi_select: false,
                intent: None,
            }],
            wait: Some(UserQuestionWait {
                call_id: "call-9".to_owned(),
                timed: true,
            }),
        };

        let (outbox, mut events, _wake) = outbox_channels(8);
        let (command_sender, command_receiver) = mpsc::channel(4);
        let (rpc_sender, _rpc_receiver) = mpsc::channel(1);
        rpc_sender
            .try_send(prompt("blocker"))
            .expect("fill rpc queue");
        let (refresh_tx, _refresh_rx) = watch::channel(0);
        let (job_follow_tx, _job_follow_rx) = watch::channel(JobFollowState::default());
        let (_close_sender, mut close_receiver) = watch::channel(false);

        let pump_task = tokio::spawn(async move {
            pump(
                FakeFrames {
                    frames: VecDeque::new(),
                },
                Some(OneShotEvents(Some(HostEvent::UserQuestion(
                    timed_request.clone(),
                )))),
                command_receiver,
                rpc_sender,
                refresh_tx,
                job_follow_tx,
                &outbox,
                &mut close_receiver,
            )
            .await
        });

        let delivered = events.recv().await.expect("timed user question delivered");
        let TransportEvent::Host(HostEvent::UserQuestion(req)) = delivered else {
            panic!("expected HostEvent::UserQuestion, got {delivered:?}");
        };
        assert_eq!(req.event_id, "uq-timed");
        assert!(req.wait.as_ref().is_some_and(|w| w.timed));

        command_sender
            .send(TransportCommand::AnswerUserQuestion {
                request: req,
                outcome: UserQuestionOutcome::Delegate,
            })
            .await
            .expect("send overflow answer");
        drop(command_sender);

        let failed = events.recv().await.expect("queue-full failure");
        assert!(matches!(
            failed,
            TransportEvent::CommandFailed {
                operation: "$events/result",
                error: ClientError::CommandQueueFull,
                request_id: Some(ref id),
            } if id == "uq-timed"
        ));
        let _ = pump_task.await;
    }

    struct ScriptedJobListStream {
        frames: VecDeque<ClientResult<Option<JobListFrame>>>,
        cancelled: Arc<std::sync::atomic::AtomicBool>,
    }

    impl JobListFrameStream for ScriptedJobListStream {
        async fn next(&mut self) -> ClientResult<Option<JobListFrame>> {
            match self.frames.pop_front() {
                Some(item) => item,
                None => std::future::pending().await,
            }
        }

        fn cancel(&mut self) {
            self.cancelled
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    struct ScriptedJobFollowStream {
        frames: VecDeque<ClientResult<Option<JobFollowFrame>>>,
        cancelled: Arc<std::sync::atomic::AtomicBool>,
    }

    impl JobFollowFrameStream for ScriptedJobFollowStream {
        async fn next(&mut self) -> ClientResult<Option<JobFollowFrame>> {
            match self.frames.pop_front() {
                Some(item) => item,
                None => std::future::pending().await,
            }
        }

        fn cancel(&mut self) {
            self.cancelled
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }

    #[derive(Default)]
    struct JobCommandsState {
        list_open_result: Option<ClientResult<ScriptedJobListStream>>,
        follow_opens: Vec<(Option<String>, String, Option<u64>)>,
        follow_streams: VecDeque<ClientResult<ScriptedJobFollowStream>>,
        kill_results: VecDeque<ClientResult<JobKillOutcome>>,
        calls: Vec<String>,
        closed: bool,
    }

    struct FakeJobCommands {
        state: Arc<Mutex<JobCommandsState>>,
    }

    impl FakeJobCommands {
        fn new(state: JobCommandsState) -> (Self, Arc<Mutex<JobCommandsState>>) {
            let state = Arc::new(Mutex::new(state));
            (
                Self {
                    state: Arc::clone(&state),
                },
                state,
            )
        }
    }

    impl SessionCommands for FakeJobCommands {
        type JobList = ScriptedJobListStream;
        type JobFollow = ScriptedJobFollowStream;
        type StateStream = PendingStateObserve;
        type ProjectionsStream = PendingProjectionsObserve;

        async fn model_catalog(&self) -> ClientResult<ModelCatalog> {
            std::future::pending().await
        }

        fn open_job_list(
            &self,
            session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<ScriptedJobListStream>> + Send {
            let mut guard = self.state.lock().expect("job commands state");
            guard.calls.push(format!("job/list:{session_id}"));
            std::future::ready(guard.list_open_result.take().unwrap_or_else(|| {
                Ok(ScriptedJobListStream {
                    frames: VecDeque::new(),
                    cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                })
            }))
        }

        fn open_job_follow(
            &self,
            session_id: Option<&str>,
            job_id: &str,
            from: Option<u64>,
        ) -> impl std::future::Future<Output = ClientResult<ScriptedJobFollowStream>> + Send
        {
            let mut guard = self.state.lock().expect("job commands state");
            guard
                .follow_opens
                .push((session_id.map(str::to_owned), job_id.to_owned(), from));
            std::future::ready(
                guard
                    .follow_streams
                    .pop_front()
                    .unwrap_or_else(|| Err(ClientError::Protocol("no scripted follow stream"))),
            )
        }

        async fn observe_state(&self, _session_id: &str) -> ClientResult<PendingStateObserve> {
            std::future::pending().await
        }

        async fn session_projections(
            &self,
            _session_id: &str,
        ) -> ClientResult<Option<SessionProjections>> {
            std::future::pending().await
        }

        async fn observe_projections(
            &self,
            _session_id: &str,
        ) -> ClientResult<PendingProjectionsObserve> {
            std::future::pending().await
        }

        fn kill_job(
            &self,
            session_id: &str,
            job_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<JobKillOutcome>> + Send {
            let mut guard = self.state.lock().expect("job commands state");
            guard.calls.push(format!("job/kill:{session_id}:{job_id}"));
            std::future::ready(
                guard
                    .kill_results
                    .pop_front()
                    .unwrap_or(Ok(JobKillOutcome::Requested)),
            )
        }

        fn select_model(
            &self,
            _session_id: &str,
            selection: &ModelSelection,
        ) -> impl std::future::Future<Output = ClientResult<ModelSelection>> + Send {
            std::future::ready(Ok(selection.clone()))
        }

        fn set_permission_preset(
            &self,
            _session_id: &str,
            _preset: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn list_commands(
            &self,
            _session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<Vec<CommandDescriptor>>> + Send
        {
            std::future::ready(Ok(Vec::new()))
        }

        fn execute_command(
            &self,
            _session_id: &str,
            _line: &str,
            _attachments: &[CommandSubmitAttachment],
        ) -> impl std::future::Future<Output = ClientResult<CommandExecuteResponse>> + Send
        {
            std::future::ready(Ok(CommandExecuteResponse::NotMatched))
        }

        fn prompt_parts(
            &self,
            _session_id: &str,
            request_id: &str,
            _parts: &[PromptPart],
            _mode: PromptMode,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.state
                .lock()
                .expect("job commands state")
                .calls
                .push(format!("prompt:{request_id}"));
            std::future::ready(Ok(()))
        }

        fn update_queue(
            &self,
            _session_id: &str,
            _item_id: &str,
            _action: QueueUpdateAction,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn answer(
            &self,
            _request: &ApprovalRequest,
            _outcome: ApprovalOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn answer_user_question(
            &self,
            _request: &UserQuestionRequest,
            _outcome: &UserQuestionOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn cancel(
            &self,
            _session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn git_diff(
            &self,
            _project_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<String>> + Send {
            std::future::ready(Ok(String::new()))
        }

        fn session_page(
            &self,
            _session_id: &str,
            through_seq: i64,
            _before_seq: Option<i64>,
        ) -> impl std::future::Future<Output = ClientResult<Value>> + Send {
            std::future::ready(Ok(
                json!({ "cursor": through_seq, "hasMore": false, "records": [] }),
            ))
        }

        fn close(self) -> impl std::future::Future<Output = ()> + Send {
            self.state.lock().expect("job commands state").closed = true;
            std::future::ready(())
        }
    }

    fn sample_job_view(id: &str, status: crate::client::JobStatus) -> JobView {
        JobView {
            id: id.to_owned(),
            kind: "bash".to_owned(),
            label: format!("cmd {id}"),
            owner: Some("session-1".to_owned()),
            output_limit_bytes: None,
            status,
            progress: None,
            detail: None,
            started_at: 1000,
            finished_at: status.is_terminal().then_some(2000),
            output: crate::client::JobOutputMeta::default(),
        }
    }

    #[tokio::test]
    async fn job_list_streams_rows_and_isolates_errors_from_commands_and_follow() {
        use crate::client::JobStatus;

        let list_cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (commands, state) = FakeJobCommands::new(JobCommandsState {
            list_open_result: Some(Ok(ScriptedJobListStream {
                frames: VecDeque::from([
                    Ok(Some(JobListFrame::Rows {
                        jobs: vec![sample_job_view("bash-1", JobStatus::Running)],
                    })),
                    Err(ClientError::Protocol("simulated job/list failure")),
                ]),
                cancelled: Arc::clone(&list_cancelled),
            })),
            ..Default::default()
        });

        let (command_sender, command_receiver) = mpsc::channel(8);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, mut events, _wake) = outbox_channels(16);
        let (_close_sender, close) = watch::channel(false);

        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close,
        ));

        let first = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("job/list rows arrive")
            .expect("rows event");
        assert!(matches!(
            first,
            TransportEvent::JobList { ref jobs } if jobs.len() == 1 && jobs[0].id == "bash-1"
        ));

        let second = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("job/list error status arrives")
            .expect("status event");
        assert!(matches!(
            second,
            TransportEvent::JobListStatus {
                error: Some(ClientError::Protocol("simulated job/list failure"))
            }
        ));
        assert!(list_cancelled.load(std::sync::atomic::Ordering::SeqCst));

        // Even after job/list failed, unary commands continue to execute on the live worker.
        command_sender
            .send(prompt("after-list-error"))
            .await
            .expect("send prompt after job/list error");
        let third = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("prompt succeeds despite job/list failure")
            .expect("prompt event");
        assert!(matches!(
            third,
            TransportEvent::PromptAccepted { ref request_id, .. } if request_id == "after-list-error"
        ));

        drop(command_sender);
        worker.await.expect("worker exits cleanly");
        assert!(state.lock().expect("state").closed);
    }

    async fn recv_job_event(events: &mut mpsc::Receiver<TransportEvent>) -> TransportEvent {
        tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("job transport event arrives")
            .expect("job transport event")
    }

    fn scripted_follow_streams(
        first_cancelled: Arc<std::sync::atomic::AtomicBool>,
        second_cancelled: Arc<std::sync::atomic::AtomicBool>,
    ) -> VecDeque<ClientResult<ScriptedJobFollowStream>> {
        use crate::client::{JobChunk, JobChunkChannel, JobStatus};

        VecDeque::from([
            Ok(ScriptedJobFollowStream {
                frames: VecDeque::from([
                    Ok(Some(JobFollowFrame::Opened {
                        job: sample_job_view("bash-1", JobStatus::Running),
                        from: 0,
                    })),
                    Ok(Some(JobFollowFrame::Output {
                        chunks: vec![JobChunk {
                            at: 0,
                            text: "first\n".to_owned(),
                            channel: Some(JobChunkChannel::Stdout),
                            gap_before: false,
                        }],
                        next: 6,
                        lossy: false,
                    })),
                ]),
                cancelled: first_cancelled,
            }),
            Ok(ScriptedJobFollowStream {
                frames: VecDeque::from([Ok(Some(JobFollowFrame::Opened {
                    job: sample_job_view("bash-2", JobStatus::Running),
                    from: 10,
                }))]),
                cancelled: second_cancelled,
            }),
        ])
    }

    #[allow(clippy::type_complexity)]
    fn spawn_job_follow_harness(
        commands: FakeJobCommands,
    ) -> (
        mpsc::Sender<TransportCommand>,
        mpsc::Receiver<TransportEvent>,
        mpsc::Sender<TransportCommand>,
        tokio::task::JoinHandle<()>,
        tokio::task::JoinHandle<Option<ClientError>>,
        watch::Sender<bool>,
    ) {
        let (command_sender, command_receiver) = mpsc::channel(8);
        let (rpc_sender, rpc_receiver) = mpsc::channel(8);
        let shutdown_sender = rpc_sender.clone();
        let (refresh_tx, refresh_rx) = watch::channel(0u64);
        let (job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, events, _wake) = outbox_channels(16);
        let (close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            rpc_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox.clone(),
            close.clone(),
        ));
        let mut pump_close = close;
        let pump_task = tokio::spawn(async move {
            pump(
                FakeFrames {
                    frames: VecDeque::new(),
                },
                None::<HostEvents>,
                command_receiver,
                rpc_sender,
                refresh_tx,
                job_follow_tx,
                &outbox,
                &mut pump_close,
            )
            .await
        });
        (
            command_sender,
            events,
            shutdown_sender,
            worker,
            pump_task,
            close_sender,
        )
    }

    #[tokio::test]
    async fn job_follow_opens_on_demand_replaces_and_cancels_on_unfollow() {
        let first_cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let second_cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (commands, state) = FakeJobCommands::new(JobCommandsState {
            follow_streams: scripted_follow_streams(
                Arc::clone(&first_cancelled),
                Arc::clone(&second_cancelled),
            ),
            ..Default::default()
        });
        let (command_sender, mut events, shutdown_sender, worker, pump_task, _close) =
            spawn_job_follow_harness(commands);

        tokio::task::yield_now().await;
        assert_eq!(state.lock().expect("state").follow_opens, []);

        command_sender
            .send(TransportCommand::FollowJobOutput {
                job_id: "bash-1".to_owned(),
                follow_id: 1,
                from: None,
            })
            .await
            .expect("follow bash-1");
        assert!(matches!(
            recv_job_event(&mut events).await,
            TransportEvent::JobFollowFrame {
                ref job_id,
                follow_id: 1,
                frame: JobFollowFrame::Opened { from: 0, .. }
            } if job_id == "bash-1"
        ));
        assert!(matches!(
            recv_job_event(&mut events).await,
            TransportEvent::JobFollowFrame {
                ref job_id,
                follow_id: 1,
                frame: JobFollowFrame::Output { next: 6, .. }
            } if job_id == "bash-1"
        ));

        // Unfollowing a different job id or mismatched follow_id must NOT cancel bash-1.
        for (job_id, follow_id) in [("bash-other", None), ("bash-1", Some(99))] {
            command_sender
                .send(TransportCommand::UnfollowJobOutput {
                    job_id: job_id.to_owned(),
                    follow_id,
                })
                .await
                .expect("unfollow non-matching");
        }
        tokio::task::yield_now().await;
        assert!(!first_cancelled.load(std::sync::atomic::Ordering::SeqCst));

        // Following bash-2 replaces and immediately cancels bash-1.
        command_sender
            .send(TransportCommand::FollowJobOutput {
                job_id: "bash-2".to_owned(),
                follow_id: 2,
                from: Some(10),
            })
            .await
            .expect("follow bash-2");
        assert!(matches!(
            recv_job_event(&mut events).await,
            TransportEvent::JobFollowEnded {
                ref job_id,
                follow_id: 1,
                error: None
            } if job_id == "bash-1"
        ));
        assert!(first_cancelled.load(std::sync::atomic::Ordering::SeqCst));
        assert!(matches!(
            recv_job_event(&mut events).await,
            TransportEvent::JobFollowFrame {
                ref job_id,
                follow_id: 2,
                frame: JobFollowFrame::Opened { from: 10, .. }
            } if job_id == "bash-2"
        ));

        // Unfollowing bash-2 with its matching follow_id cancels it cleanly.
        command_sender
            .send(TransportCommand::UnfollowJobOutput {
                job_id: "bash-2".to_owned(),
                follow_id: Some(2),
            })
            .await
            .expect("unfollow bash-2");
        assert!(matches!(
            recv_job_event(&mut events).await,
            TransportEvent::JobFollowEnded {
                ref job_id,
                follow_id: 2,
                error: None
            } if job_id == "bash-2"
        ));
        assert!(second_cancelled.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(
            state.lock().expect("state").follow_opens,
            vec![
                (Some("session-1".to_owned()), "bash-1".to_owned(), None),
                (Some("session-1".to_owned()), "bash-2".to_owned(), Some(10)),
            ]
        );

        drop(command_sender);
        let _ = pump_task.await;
        shutdown_worker(worker, shutdown_sender).await;
    }

    #[tokio::test]
    async fn job_kill_reports_outcome_and_correlates_failures() {
        let (commands, state) = FakeJobCommands::new(JobCommandsState {
            kill_results: VecDeque::from([
                Ok(JobKillOutcome::Requested),
                Ok(JobKillOutcome::AlreadyFinished),
                Ok(JobKillOutcome::NotFound),
                Err(ClientError::Protocol("kill failed")),
            ]),
            ..Default::default()
        });

        let (command_sender, command_receiver) = mpsc::channel(8);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, mut events, _wake) = outbox_channels(8);
        let (_close_sender, close) = watch::channel(false);

        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close,
        ));

        for id in ["bash-1", "bash-2", "bash-3", "bash-4"] {
            command_sender
                .send(TransportCommand::KillJob {
                    job_id: id.to_owned(),
                })
                .await
                .expect("send kill job");
        }
        drop(command_sender);
        worker.await.expect("worker finishes");

        assert!(matches!(
            events.try_recv(),
            Ok(TransportEvent::JobKillResult {
                ref job_id,
                outcome: JobKillOutcome::Requested,
            }) if job_id == "bash-1"
        ));
        assert!(matches!(
            events.try_recv(),
            Ok(TransportEvent::JobKillResult {
                ref job_id,
                outcome: JobKillOutcome::AlreadyFinished,
            }) if job_id == "bash-2"
        ));
        assert!(matches!(
            events.try_recv(),
            Ok(TransportEvent::JobKillResult {
                ref job_id,
                outcome: JobKillOutcome::NotFound,
            }) if job_id == "bash-3"
        ));
        assert!(matches!(
            events.try_recv(),
            Ok(TransportEvent::CommandFailed {
                operation: "job/kill",
                error: ClientError::Protocol("kill failed"),
                request_id: Some(ref id),
            }) if id == "bash-4"
        ));
        assert_eq!(
            state
                .lock()
                .expect("state")
                .calls
                .iter()
                .filter(|c| c.starts_with("job/kill:"))
                .cloned()
                .collect::<Vec<_>>(),
            vec![
                "job/kill:session-1:bash-1",
                "job/kill:session-1:bash-2",
                "job/kill:session-1:bash-3",
                "job/kill:session-1:bash-4",
            ]
        );
    }

    #[test]
    fn session_error_classification_and_transport_event_helpers() {
        let unsupported = LocalSessionError::UnsupportedHostProtocol {
            home: PathBuf::from("/tmp/metis/host"),
            protocol: "2".to_owned(),
            version: ReleaseVersion::from("0.2.0"),
            mode: HostMode::Service,
        };
        assert_eq!(
            unsupported.classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::ProtocolError)
        );
        assert!(unsupported.is_terminal());
        assert!(unsupported.user_message().contains("metis service"));

        let legacy = LocalSessionError::LegacyHost {
            home: PathBuf::from("/tmp/metis/host"),
            version: ReleaseVersion::from("0.0.1"),
            mode: HostMode::Service,
        };
        assert!(legacy.is_terminal());

        let timeout = LocalSessionError::DiscoveryTimeout {
            home: PathBuf::from("/tmp/metis/host"),
            timeout: Duration::from_secs(1),
            reason: "connection metadata is not ready".to_owned(),
        };
        assert_eq!(
            timeout.classify(),
            TransportErrorDisposition::RediscoverHost
        );
        assert!(!timeout.is_terminal());

        let auth_client = LocalSessionError::Client {
            operation: "connection",
            source: Box::new(ClientError::Authentication {
                status: reqwest::StatusCode::UNAUTHORIZED,
            }),
        };
        assert_eq!(
            auth_client.classify(),
            TransportErrorDisposition::RediscoverHost
        );

        let not_found_client = LocalSessionError::Client {
            operation: "session/follow",
            source: Box::new(ClientError::Remote {
                code: "session/not-found".to_owned(),
                message: "session missing".to_owned(),
                details: json!({}),
            }),
        };
        assert_eq!(
            not_found_client.classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::SessionNotFound)
        );
        assert!(not_found_client.is_terminal());

        let clean_close = TransportEvent::Closed { reason: None };
        assert_eq!(
            clean_close.closed_disposition(),
            Some(TransportErrorDisposition::RetryTransient)
        );
        assert_eq!(clean_close.closed_user_message(), None);

        let auth_close = TransportEvent::Closed {
            reason: Some(ClientError::Authentication {
                status: reqwest::StatusCode::UNAUTHORIZED,
            }),
        };
        assert_eq!(
            auth_close.closed_disposition(),
            Some(TransportErrorDisposition::RediscoverHost)
        );
        assert!(
            auth_close
                .closed_user_message()
                .expect("user message")
                .contains("rediscovering")
        );

        let terminal_close = TransportEvent::Closed {
            reason: Some(ClientError::Protocol("bad frame secret")),
        };
        assert_eq!(
            terminal_close.closed_disposition(),
            Some(TransportErrorDisposition::Terminal(
                TerminalErrorKind::ProtocolError
            ))
        );
        assert!(
            !terminal_close
                .closed_user_message()
                .expect("user message")
                .contains("bad frame secret")
        );

        let connected = TransportEvent::Connected {
            client_id: "c1".to_owned(),
        };
        assert_eq!(connected.closed_disposition(), None);
        assert_eq!(connected.closed_user_message(), None);
    }

    struct ScriptedStateStream {
        frames: VecDeque<ClientResult<Option<SessionStateSnapshot>>>,
        cancelled: Arc<std::sync::atomic::AtomicBool>,
    }

    impl StateObserveStream for ScriptedStateStream {
        async fn next(&mut self) -> ClientResult<Option<SessionStateSnapshot>> {
            match self.frames.pop_front() {
                Some(frame) => frame,
                None => std::future::pending().await,
            }
        }

        fn cancel(&mut self) {
            self.cancelled.store(true, Ordering::SeqCst);
        }
    }

    struct StateCommands {
        state: Arc<Mutex<FakeState>>,
        observe_result: Arc<Mutex<Option<ClientResult<ScriptedStateStream>>>>,
        update_queue_error: Option<ClientError>,
    }

    impl SessionCommands for StateCommands {
        type JobList = PendingJobList;
        type JobFollow = PendingJobFollow;
        type StateStream = ScriptedStateStream;
        type ProjectionsStream = PendingProjectionsObserve;

        async fn model_catalog(&self) -> ClientResult<ModelCatalog> {
            std::future::pending().await
        }

        async fn open_job_list(&self, _session_id: &str) -> ClientResult<PendingJobList> {
            std::future::pending().await
        }

        async fn open_job_follow(
            &self,
            _session_id: Option<&str>,
            _job_id: &str,
            _from: Option<u64>,
        ) -> ClientResult<PendingJobFollow> {
            std::future::pending().await
        }

        fn observe_state(
            &self,
            session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<ScriptedStateStream>> + Send {
            self.state
                .lock()
                .expect("state")
                .calls
                .push(format!("observe-state:{session_id}"));
            let result = self
                .observe_result
                .lock()
                .expect("observe result")
                .take()
                .unwrap_or_else(|| Err(ClientError::Protocol("no scripted state stream")));
            std::future::ready(result)
        }

        async fn session_projections(
            &self,
            _session_id: &str,
        ) -> ClientResult<Option<SessionProjections>> {
            std::future::pending().await
        }

        async fn observe_projections(
            &self,
            _session_id: &str,
        ) -> ClientResult<PendingProjectionsObserve> {
            std::future::pending().await
        }

        fn kill_job(
            &self,
            _session_id: &str,
            _job_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<JobKillOutcome>> + Send {
            std::future::ready(Ok(JobKillOutcome::Requested))
        }

        fn select_model(
            &self,
            _session_id: &str,
            selection: &ModelSelection,
        ) -> impl std::future::Future<Output = ClientResult<ModelSelection>> + Send {
            self.state
                .lock()
                .expect("state")
                .calls
                .push(format!("select-model:{}", selection.route.model));
            std::future::ready(Ok(selection.clone()))
        }

        fn set_permission_preset(
            &self,
            _session_id: &str,
            _preset: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn list_commands(
            &self,
            _session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<Vec<CommandDescriptor>>> + Send
        {
            std::future::ready(Ok(Vec::new()))
        }

        fn execute_command(
            &self,
            _session_id: &str,
            _line: &str,
            _attachments: &[CommandSubmitAttachment],
        ) -> impl std::future::Future<Output = ClientResult<CommandExecuteResponse>> + Send
        {
            std::future::ready(Ok(CommandExecuteResponse::NotMatched))
        }

        fn prompt_parts(
            &self,
            _session_id: &str,
            request_id: &str,
            _parts: &[PromptPart],
            mode: PromptMode,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.state
                .lock()
                .expect("state")
                .calls
                .push(format!("prompt:{request_id}:{}", mode.as_str()));
            std::future::ready(Ok(()))
        }

        fn update_queue(
            &self,
            _session_id: &str,
            item_id: &str,
            _action: QueueUpdateAction,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.state
                .lock()
                .expect("state")
                .calls
                .push(format!("update-queue:{item_id}"));
            let error = self.update_queue_error.as_ref().map(|err| match err {
                ClientError::Remote {
                    code,
                    message,
                    details,
                } => ClientError::Remote {
                    code: code.clone(),
                    message: message.clone(),
                    details: details.clone(),
                },
                _ => ClientError::Protocol("scripted queue error"),
            });
            std::future::ready(match error {
                Some(err) => Err(err),
                None => Ok(()),
            })
        }

        fn answer(
            &self,
            _request: &ApprovalRequest,
            _outcome: ApprovalOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn answer_user_question(
            &self,
            _request: &UserQuestionRequest,
            _outcome: &UserQuestionOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn cancel(
            &self,
            session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.state
                .lock()
                .expect("state")
                .calls
                .push(format!("cancel:{session_id}"));
            std::future::ready(Ok(()))
        }

        fn git_diff(
            &self,
            _project_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<String>> + Send {
            std::future::ready(Ok(String::new()))
        }

        fn session_page(
            &self,
            _session_id: &str,
            through_seq: i64,
            _before_seq: Option<i64>,
        ) -> impl std::future::Future<Output = ClientResult<Value>> + Send {
            std::future::ready(Ok(
                json!({ "cursor": through_seq, "hasMore": false, "records": [] }),
            ))
        }

        fn close(self) -> impl std::future::Future<Output = ()> + Send {
            self.state.lock().expect("state").closed = true;
            std::future::ready(())
        }
    }

    async fn recv_event(
        events: &mut mpsc::Receiver<TransportEvent>,
        label: &str,
    ) -> TransportEvent {
        tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect(label)
            .expect("event channel open")
    }

    fn spawn_state_worker(
        commands: StateCommands,
        event_capacity: usize,
    ) -> (
        mpsc::Sender<TransportCommand>,
        mpsc::Receiver<TransportEvent>,
        watch::Sender<bool>,
        tokio::task::JoinHandle<()>,
    ) {
        let (command_sender, command_receiver) = mpsc::channel(COMMAND_CAPACITY);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, events, _wake) = outbox_channels(event_capacity);
        let (close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close,
        ));
        (command_sender, events, close_sender, worker)
    }

    #[tokio::test]
    async fn observe_state_streams_snapshots_and_isolates_errors_while_commands_continue() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let snapshot = SessionStateSnapshot {
            cursor: 3,
            active: true,
            running: false,
            queue: Some(vec![crate::client::SessionQueuedItem {
                id: "item-1".to_owned(),
                placement: crate::client::QueuePlacement::Queued,
                rpc_id: Some("metis:dev:1".to_owned()),
                content: vec![json!({ "type": "text", "text": "queued prompt" })],
            }]),
            pending_input: Vec::new(),
        };
        let stream = ScriptedStateStream {
            frames: VecDeque::from([
                Ok(Some(snapshot.clone())),
                Err(ClientError::Protocol("transient observeState failure")),
            ]),
            cancelled: Arc::clone(&cancelled),
        };
        let commands = StateCommands {
            state: Arc::clone(&state),
            observe_result: Arc::new(Mutex::new(Some(Ok(stream)))),
            update_queue_error: Some(ClientError::Remote {
                code: "session/queue-item-not-found".to_owned(),
                message: "queued item is no longer pending".to_owned(),
                details: json!({ "itemId": "item-1" }),
            }),
        };
        let (command_sender, mut events, close_sender, worker) = spawn_state_worker(commands, 8);

        let first = recv_event(&mut events, "first observeState event").await;
        assert!(matches!(first, TransportEvent::StateObserved(s) if s == snapshot));
        let second = recv_event(&mut events, "observeState status event").await;
        assert!(matches!(
            second,
            TransportEvent::StateObserveStatus {
                error: Some(ClientError::Protocol(_))
            }
        ));
        assert!(cancelled.load(Ordering::SeqCst));

        // Even after observeState fails, select_model, steer prompt, and update_queue still work.
        let selection = ModelSelection {
            route: crate::client::ModelRoute {
                provider: "deepseek-official".to_owned(),
                model: "deepseek-reasoner".to_owned(),
            },
            effort: Some("high".to_owned()),
        };
        command_sender
            .send(TransportCommand::SelectModel {
                selection: selection.clone(),
            })
            .await
            .expect("send select_model");
        command_sender
            .send(TransportCommand::Prompt {
                request_id: "steer-1".to_owned(),
                text: "pivot".to_owned(),
                mode: PromptMode::Steer,
            })
            .await
            .expect("send steer prompt");
        command_sender
            .send(TransportCommand::UpdateQueue {
                item_id: "item-1".to_owned(),
                action: QueueUpdateAction::Edit {
                    text: "edited".to_owned(),
                },
            })
            .await
            .expect("send update_queue");

        let selected_evt = recv_event(&mut events, "ModelSelected").await;
        assert!(matches!(selected_evt, TransportEvent::ModelSelected(s) if s == selection));
        let prompt_evt = recv_event(&mut events, "PromptAccepted").await;
        assert!(matches!(
            prompt_evt,
            TransportEvent::PromptAccepted { ref request_id } if request_id == "steer-1"
        ));
        let queue_evt = recv_event(&mut events, "QueueUpdateFailed").await;
        assert!(matches!(
            queue_evt,
            TransportEvent::QueueUpdateFailed {
                ref item_id,
                error: ClientError::Remote { ref code, .. }
            } if item_id == "item-1" && code == "session/queue-item-not-found"
        ));

        let _ = close_sender.send(true);
        worker.await.expect("worker finishes cleanly");
        assert!(state.lock().expect("state").closed);
    }

    #[tokio::test]
    async fn cancel_and_clear_queue_runs_sequentially_for_large_queues_and_ignores_not_found() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let commands = StateCommands {
            state: Arc::clone(&state),
            observe_result: Arc::new(Mutex::new(None)),
            update_queue_error: None,
        };
        let (command_sender, mut events, close_sender, worker) = spawn_state_worker(commands, 32);
        let _ = recv_event(&mut events, "observeState initial failure").await;

        let item_ids: Vec<String> = (0..20).map(|idx| format!("queued-{idx}")).collect();
        command_sender
            .try_send(TransportCommand::CancelAndClearQueue {
                item_ids: item_ids.clone(),
            })
            .expect("single CancelAndClearQueue command fits in bounded queue");

        let mut updated = Vec::new();
        for _ in 0..item_ids.len() {
            match recv_event(&mut events, "QueueUpdated").await {
                TransportEvent::QueueUpdated { item_id } => updated.push(item_id),
                other => panic!("expected QueueUpdated, got {other:?}"),
            }
        }
        assert_eq!(updated, item_ids);

        let calls = state.lock().expect("state").calls.clone();
        assert_eq!(calls[1], "cancel:session-1");
        assert_eq!(calls[2], "update-queue:queued-0");
        assert_eq!(calls[21], "update-queue:queued-19");

        let _ = close_sender.send(true);
        worker.await.expect("worker finishes cleanly");

        // Verify `session/queue-item-not-found` is silently tolerated without emitting failures.
        let missing_state = Arc::new(Mutex::new(FakeState::default()));
        let missing_commands = StateCommands {
            state: Arc::clone(&missing_state),
            observe_result: Arc::new(Mutex::new(None)),
            update_queue_error: Some(ClientError::Remote {
                code: "session/queue-item-not-found".to_owned(),
                message: "already removed".to_owned(),
                details: json!({}),
            }),
        };
        let (tx, mut rx, close_tx, handle) = spawn_state_worker(missing_commands, 8);
        let _ = recv_event(&mut rx, "observeState initial failure").await;
        tx.send(TransportCommand::CancelAndClearQueue {
            item_ids: vec!["gone-1".to_owned(), "gone-2".to_owned()],
        })
        .await
        .expect("send CancelAndClearQueue");
        tx.send(TransportCommand::Prompt {
            request_id: "after-clear".to_owned(),
            text: "ok".to_owned(),
            mode: PromptMode::Queue,
        })
        .await
        .expect("send follow-up prompt");
        let evt = recv_event(&mut rx, "PromptAccepted after ignored not-found").await;
        assert!(matches!(
            evt,
            TransportEvent::PromptAccepted { ref request_id } if request_id == "after-clear"
        ));
        let _ = close_tx.send(true);
        handle.await.expect("second worker finishes cleanly");
    }

    struct ScriptedProjectionsStream {
        frames: VecDeque<ClientResult<Option<SessionProjectionUpdate>>>,
        cancelled: Arc<std::sync::atomic::AtomicBool>,
    }

    impl ProjectionsObserveStream for ScriptedProjectionsStream {
        async fn next(&mut self) -> ClientResult<Option<SessionProjectionUpdate>> {
            match self.frames.pop_front() {
                Some(frame) => frame,
                None => std::future::pending().await,
            }
        }

        fn cancel(&mut self) {
            self.cancelled.store(true, Ordering::SeqCst);
        }
    }

    impl Drop for ScriptedProjectionsStream {
        fn drop(&mut self) {
            // Mirror `SessionObserveProjectionsStream` -> `DshStream::drop` cancellation semantics.
            self.cancel();
        }
    }

    struct ProjectionsCommands {
        state: Arc<Mutex<FakeState>>,
        observe_result: Arc<Mutex<Option<ClientResult<ScriptedProjectionsStream>>>>,
        baseline_result: Arc<Mutex<Option<ClientResult<Option<SessionProjections>>>>>,
        baseline_gate: Option<Arc<tokio::sync::Notify>>,
        baseline_started: Option<Arc<tokio::sync::Notify>>,
    }

    impl SessionCommands for ProjectionsCommands {
        type JobList = PendingJobList;
        type JobFollow = PendingJobFollow;
        type StateStream = PendingStateObserve;
        type ProjectionsStream = ScriptedProjectionsStream;

        async fn model_catalog(&self) -> ClientResult<ModelCatalog> {
            std::future::pending().await
        }

        async fn open_job_list(&self, _session_id: &str) -> ClientResult<PendingJobList> {
            std::future::pending().await
        }

        async fn open_job_follow(
            &self,
            _session_id: Option<&str>,
            _job_id: &str,
            _from: Option<u64>,
        ) -> ClientResult<PendingJobFollow> {
            std::future::pending().await
        }

        async fn observe_state(&self, _session_id: &str) -> ClientResult<PendingStateObserve> {
            std::future::pending().await
        }

        async fn session_projections(
            &self,
            session_id: &str,
        ) -> ClientResult<Option<SessionProjections>> {
            self.state
                .lock()
                .expect("state")
                .calls
                .push(format!("session-projections:{session_id}"));
            if let Some(started) = &self.baseline_started {
                started.notify_one();
            }
            if let Some(gate) = &self.baseline_gate {
                gate.notified().await;
            }
            self.baseline_result
                .lock()
                .expect("baseline result")
                .take()
                .unwrap_or(Ok(None))
        }

        fn observe_projections(
            &self,
            session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<ScriptedProjectionsStream>> + Send
        {
            self.state
                .lock()
                .expect("state")
                .calls
                .push(format!("observe-projections:{session_id}"));
            let result = self
                .observe_result
                .lock()
                .expect("observe projections result")
                .take()
                .unwrap_or_else(|| Err(ClientError::Protocol("no scripted projections stream")));
            std::future::ready(result)
        }

        fn kill_job(
            &self,
            _session_id: &str,
            _job_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<JobKillOutcome>> + Send {
            std::future::ready(Ok(JobKillOutcome::Requested))
        }

        fn select_model(
            &self,
            _session_id: &str,
            selection: &ModelSelection,
        ) -> impl std::future::Future<Output = ClientResult<ModelSelection>> + Send {
            std::future::ready(Ok(selection.clone()))
        }

        fn set_permission_preset(
            &self,
            _session_id: &str,
            _preset: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn list_commands(
            &self,
            _session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<Vec<CommandDescriptor>>> + Send
        {
            std::future::ready(Ok(Vec::new()))
        }

        fn execute_command(
            &self,
            _session_id: &str,
            _line: &str,
            _attachments: &[CommandSubmitAttachment],
        ) -> impl std::future::Future<Output = ClientResult<CommandExecuteResponse>> + Send
        {
            std::future::ready(Ok(CommandExecuteResponse::NotMatched))
        }

        fn prompt_parts(
            &self,
            _session_id: &str,
            request_id: &str,
            _parts: &[PromptPart],
            mode: PromptMode,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.state
                .lock()
                .expect("state")
                .calls
                .push(format!("prompt:{request_id}:{}", mode.as_str()));
            std::future::ready(Ok(()))
        }

        fn update_queue(
            &self,
            _session_id: &str,
            _item_id: &str,
            _action: QueueUpdateAction,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn answer(
            &self,
            _request: &ApprovalRequest,
            _outcome: ApprovalOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn answer_user_question(
            &self,
            _request: &UserQuestionRequest,
            _outcome: &UserQuestionOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn cancel(
            &self,
            _session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn git_diff(
            &self,
            _project_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<String>> + Send {
            std::future::ready(Ok(String::new()))
        }

        fn session_page(
            &self,
            _session_id: &str,
            through_seq: i64,
            _before_seq: Option<i64>,
        ) -> impl std::future::Future<Output = ClientResult<Value>> + Send {
            std::future::ready(Ok(
                json!({ "cursor": through_seq, "hasMore": false, "records": [] }),
            ))
        }

        fn close(self) -> impl std::future::Future<Output = ()> + Send {
            self.state.lock().expect("state").closed = true;
            std::future::ready(())
        }
    }

    fn spawn_projections_worker(
        commands: ProjectionsCommands,
        event_capacity: usize,
    ) -> (
        mpsc::Sender<TransportCommand>,
        mpsc::Receiver<TransportEvent>,
        watch::Sender<bool>,
        tokio::task::JoinHandle<()>,
    ) {
        let (command_sender, command_receiver) = mpsc::channel(COMMAND_CAPACITY);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, events, _wake) = outbox_channels(event_capacity);
        let (close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-proj-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close,
        ));
        (command_sender, events, close_sender, worker)
    }

    fn projection_update(seq: i64, key: &str, val: Value) -> SessionProjectionUpdate {
        SessionProjectionUpdate {
            seq,
            changes: vec![crate::client::SessionProjectionChange {
                key: key.to_owned(),
                val,
            }],
        }
    }

    #[tokio::test]
    async fn observe_projections_syncs_baseline_after_ready_dedups_stale_seqs_and_streams_updates()
    {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let baseline = SessionProjections::Sequenced(crate::client::SessionProjectionBaseline {
            as_of_seq: 10,
            values: HashMap::from([
                (
                    "tokenUsage".to_owned(),
                    json!({ "uncachedInputTokens": 5, "outputTokens": 2, "cacheReadTokens": 0, "cacheWriteTokens": 0 }),
                ),
                ("permissions".to_owned(), json!({ "currentValue": "auto" })),
            ]),
        });
        let update_11 = projection_update(
            11,
            "tokenUsage",
            json!({ "uncachedInputTokens": 12, "outputTokens": 8, "cacheReadTokens": 0, "cacheWriteTokens": 0 }),
        );
        let update_13 = projection_update(13, "permissions", json!({ "currentValue": "custom" }));
        let stream = ScriptedProjectionsStream {
            frames: VecDeque::from([
                // Buffered updates from the overlap window before/at baseline `as_of_seq = 10`
                // must be dropped without reaching consumers.
                Ok(Some(projection_update(9, "title", json!("stale-9")))),
                Ok(Some(projection_update(10, "title", json!("stale-10")))),
                Ok(Some(update_11.clone())),
                // Duplicate / non-monotonic seqs must also be ignored.
                Ok(Some(projection_update(11, "title", json!("dup-11")))),
                Ok(Some(update_13.clone())),
                Err(ClientError::Protocol("transient observeProjections error")),
            ]),
            cancelled: Arc::clone(&cancelled),
        };
        let commands = ProjectionsCommands {
            state: Arc::clone(&state),
            observe_result: Arc::new(Mutex::new(Some(Ok(stream)))),
            baseline_result: Arc::new(Mutex::new(Some(Ok(Some(baseline.clone()))))),
            baseline_gate: None,
            baseline_started: None,
        };
        let (command_sender, mut events, close_sender, worker) =
            spawn_projections_worker(commands, 16);

        let first = recv_event(&mut events, "ProjectionsSnapshot").await;
        assert!(matches!(first, TransportEvent::ProjectionsSnapshot(s) if s == baseline));
        let second = recv_event(&mut events, "ProjectionUpdated seq 11").await;
        assert!(matches!(second, TransportEvent::ProjectionUpdated(u) if u == update_11));
        let third = recv_event(&mut events, "ProjectionUpdated seq 13").await;
        assert!(matches!(third, TransportEvent::ProjectionUpdated(u) if u == update_13));
        let fourth = recv_event(&mut events, "ProjectionObserveStatus failed").await;
        assert!(matches!(
            fourth,
            TransportEvent::ProjectionObserveStatus(ProjectionObserveState::Failed(
                ClientError::Protocol(_)
            ))
        ));
        assert!(cancelled.load(Ordering::SeqCst));

        // Verify subscribe-before-snapshot order: `observeProjections` opened before `session/projections`.
        let calls = state.lock().expect("state").calls.clone();
        assert_eq!(
            &calls[..2],
            &[
                "observe-projections:session-proj-1".to_owned(),
                "session-projections:session-proj-1".to_owned(),
            ]
        );

        // Stream failure must remain isolated from unary commands on the same connection.
        command_sender
            .send(TransportCommand::Prompt {
                request_id: "after-proj-err".to_owned(),
                text: "still alive".to_owned(),
                mode: PromptMode::Queue,
            })
            .await
            .expect("send prompt after projection stream error");
        let prompt_evt = recv_event(&mut events, "PromptAccepted after projection failure").await;
        assert!(matches!(
            prompt_evt,
            TransportEvent::PromptAccepted { ref request_id } if request_id == "after-proj-err"
        ));

        let _ = close_sender.send(true);
        worker.await.expect("worker finishes cleanly");
        assert!(state.lock().expect("state").closed);
    }

    #[tokio::test]
    async fn observe_projections_degrades_gracefully_on_unsupported_host_endpoints() {
        // Case 1: older/heterogeneous Host rejects `session/observeProjections` as unsupported.
        let state_1 = Arc::new(Mutex::new(FakeState::default()));
        let commands_1 = ProjectionsCommands {
            state: Arc::clone(&state_1),
            observe_result: Arc::new(Mutex::new(Some(Err(ClientError::Remote {
                code: "gateway/invocation-unavailable".to_owned(),
                message: "unknown method session/observeProjections".to_owned(),
                details: json!({}),
            })))),
            baseline_result: Arc::new(Mutex::new(None)),
            baseline_gate: None,
            baseline_started: None,
        };
        let (tx_1, mut rx_1, close_1, worker_1) = spawn_projections_worker(commands_1, 8);
        let status_1 = recv_event(&mut rx_1, "Unsupported on observeProjections").await;
        assert!(matches!(
            status_1,
            TransportEvent::ProjectionObserveStatus(ProjectionObserveState::Unsupported)
        ));
        tx_1.send(TransportCommand::Prompt {
            request_id: "still-works-1".to_owned(),
            text: "ok".to_owned(),
            mode: PromptMode::Queue,
        })
        .await
        .expect("send prompt after unsupported observeProjections");
        assert!(matches!(
            recv_event(&mut rx_1, "PromptAccepted 1").await,
            TransportEvent::PromptAccepted { ref request_id } if request_id == "still-works-1"
        ));
        let _ = close_1.send(true);
        worker_1.await.expect("worker 1 finishes cleanly");

        // Case 2: `observeProjections` opens, but `session/projections` returns 404/unsupported.
        let state_2 = Arc::new(Mutex::new(FakeState::default()));
        let cancelled_2 = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stream_2 = ScriptedProjectionsStream {
            frames: VecDeque::new(),
            cancelled: Arc::clone(&cancelled_2),
        };
        let commands_2 = ProjectionsCommands {
            state: Arc::clone(&state_2),
            observe_result: Arc::new(Mutex::new(Some(Ok(stream_2)))),
            baseline_result: Arc::new(Mutex::new(Some(Err(ClientError::HttpStatus {
                status: reqwest::StatusCode::NOT_FOUND,
            })))),
            baseline_gate: None,
            baseline_started: None,
        };
        let (tx_2, mut rx_2, close_2, worker_2) = spawn_projections_worker(commands_2, 8);
        let status_2 = recv_event(&mut rx_2, "Unsupported on session/projections").await;
        assert!(matches!(
            status_2,
            TransportEvent::ProjectionObserveStatus(ProjectionObserveState::Unsupported)
        ));
        assert!(
            cancelled_2.load(Ordering::SeqCst),
            "open stream must be cancelled when baseline RPC is unsupported"
        );
        tx_2.send(TransportCommand::Prompt {
            request_id: "still-works-2".to_owned(),
            text: "ok".to_owned(),
            mode: PromptMode::Queue,
        })
        .await
        .expect("send prompt after unsupported session/projections");
        assert!(matches!(
            recv_event(&mut rx_2, "PromptAccepted 2").await,
            TransportEvent::PromptAccepted { ref request_id } if request_id == "still-works-2"
        ));
        let _ = close_2.send(true);
        worker_2.await.expect("worker 2 finishes cleanly");
    }

    #[tokio::test]
    async fn observe_projections_cancels_stream_on_close_during_baseline_and_handles_null_session()
    {
        // Case 1: `session/projections` returns `null` (session absent) -> Ended + cancel stream.
        let state_null = Arc::new(Mutex::new(FakeState::default()));
        let cancelled_null = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stream_null = ScriptedProjectionsStream {
            frames: VecDeque::new(),
            cancelled: Arc::clone(&cancelled_null),
        };
        let commands_null = ProjectionsCommands {
            state: Arc::clone(&state_null),
            observe_result: Arc::new(Mutex::new(Some(Ok(stream_null)))),
            baseline_result: Arc::new(Mutex::new(Some(Ok(None)))),
            baseline_gate: None,
            baseline_started: None,
        };
        let (_tx_null, mut rx_null, close_null, worker_null) =
            spawn_projections_worker(commands_null, 8);
        assert!(matches!(
            recv_event(&mut rx_null, "Ended on null baseline").await,
            TransportEvent::ProjectionObserveStatus(ProjectionObserveState::Ended)
        ));
        assert!(cancelled_null.load(Ordering::SeqCst));
        let _ = close_null.send(true);
        worker_null.await.expect("null-baseline worker finishes");

        // Case 2: close signal arrives while `session/projections` RPC is in flight -> cancels stream.
        let state_close = Arc::new(Mutex::new(FakeState::default()));
        let cancelled_close = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stream_close = ScriptedProjectionsStream {
            frames: VecDeque::new(),
            cancelled: Arc::clone(&cancelled_close),
        };
        let baseline_started = Arc::new(tokio::sync::Notify::new());
        let baseline_gate = Arc::new(tokio::sync::Notify::new());
        let commands_close = ProjectionsCommands {
            state: Arc::clone(&state_close),
            observe_result: Arc::new(Mutex::new(Some(Ok(stream_close)))),
            baseline_result: Arc::new(Mutex::new(None)),
            baseline_gate: Some(Arc::clone(&baseline_gate)),
            baseline_started: Some(Arc::clone(&baseline_started)),
        };
        let (_tx_close, _rx_close, close_tx, worker_close) =
            spawn_projections_worker(commands_close, 8);
        tokio::time::timeout(Duration::from_secs(2), baseline_started.notified())
            .await
            .expect("baseline RPC started");
        let _ = close_tx.send(true);
        worker_close.await.expect("worker exits promptly on close");
        assert!(cancelled_close.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn set_permission_preset_validates_executes_and_reports_errors_and_overflow() {
        let (commands, state) = FakeCommands::recording();
        let (outbox, mut events, _wake) = outbox_channels(8);
        let (command_sender, command_receiver) = mpsc::channel(8);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (close_sender, close_receiver) = watch::channel(false);

        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close_receiver,
        ));

        command_sender
            .send(TransportCommand::SetPermissionPreset {
                request_id: 1,
                preset: "read-only".to_owned(),
            })
            .await
            .expect("send valid preset");
        command_sender
            .send(TransportCommand::SetPermissionPreset {
                request_id: 2,
                preset: "read-only\n/compact".to_owned(),
            })
            .await
            .expect("send injection preset");
        command_sender
            .send(TransportCommand::SetPermissionPreset {
                request_id: 3,
                preset: "custom".to_owned(),
            })
            .await
            .expect("send reserved custom preset");
        command_sender
            .send(TransportCommand::SetPermissionPreset {
                request_id: 4,
                preset: "unknown-preset".to_owned(),
            })
            .await
            .expect("send Host-rejected preset");

        let first = recv_event(&mut events, "valid permission preset result").await;
        assert!(matches!(
            first,
            TransportEvent::PermissionPresetResult {
                request_id: 1,
                ref preset,
                result: Ok(()),
            } if preset == "read-only"
        ));

        let second = recv_event(&mut events, "injection rejection result").await;
        assert!(matches!(
            second,
            TransportEvent::PermissionPresetResult {
                request_id: 2,
                ref preset,
                result: Err(ClientError::Protocol(_)),
            } if preset == "read-only\n/compact"
        ));

        let third = recv_event(&mut events, "custom rejection result").await;
        assert!(matches!(
            third,
            TransportEvent::PermissionPresetResult {
                request_id: 3,
                ref preset,
                result: Err(ClientError::Protocol(_)),
            } if preset == "custom"
        ));

        let fourth = recv_event(&mut events, "Host-rejected preset result").await;
        assert!(matches!(
            fourth,
            TransportEvent::PermissionPresetResult {
                request_id: 4,
                ref preset,
                result: Err(ClientError::Remote { ref code, .. }),
            } if preset == "unknown-preset" && code == "permission/rejected"
        ));

        // Invalid/malformed presets must never reach the RPC layer.
        assert_eq!(
            state.lock().expect("fake state").calls,
            vec![
                "set-permission-preset:read-only",
                "set-permission-preset:unknown-preset",
            ]
        );

        let _ = close_sender.send(true);
        drop(command_sender);
        worker.await.expect("worker finishes");
    }

    #[test]
    fn set_permission_preset_overflow_correlates_preset() {
        let (full_sender, _full_receiver) = mpsc::channel(1);
        full_sender
            .try_send(TransportCommand::Cancel)
            .expect("fill bounded channel");
        let (refresh_tx, _refresh_rx) = watch::channel(0u64);
        let (job_follow_tx, _job_follow_rx) = watch::channel(JobFollowState::default());
        let overflow = route_pump_command(
            TransportCommand::SetPermissionPreset {
                request_id: 7,
                preset: "workspace-write".to_owned(),
            },
            &full_sender,
            &refresh_tx,
            &job_follow_tx,
        );
        assert!(matches!(
            overflow,
            Some(TransportEvent::PermissionPresetResult {
                request_id: 7,
                preset,
                result: Err(ClientError::CommandQueueFull),
            }) if preset == "workspace-write"
        ));
    }

    struct SlashTestCommands {
        calls: Arc<Mutex<Vec<String>>>,
        list_calls: Arc<Mutex<u32>>,
        first_list_started: Arc<tokio::sync::Notify>,
        first_list_gate: Option<Arc<tokio::sync::Notify>>,
        slow_started: Arc<tokio::sync::Notify>,
        slow_dropped: Arc<tokio::sync::Notify>,
        slow_release: Arc<tokio::sync::Notify>,
        hold_started_count: Arc<std::sync::atomic::AtomicUsize>,
        hold_started: Arc<tokio::sync::Notify>,
        hold_release: watch::Receiver<bool>,
    }

    struct DropNotify(Arc<tokio::sync::Notify>);
    impl Drop for DropNotify {
        fn drop(&mut self) {
            self.0.notify_one();
        }
    }

    impl SlashTestCommands {
        fn new(first_list_gate: Option<Arc<tokio::sync::Notify>>) -> Self {
            let (_hold_tx, hold_release) = watch::channel(false);
            Self {
                calls: Arc::new(Mutex::new(Vec::new())),
                list_calls: Arc::new(Mutex::new(0)),
                first_list_started: Arc::new(tokio::sync::Notify::new()),
                first_list_gate,
                slow_started: Arc::new(tokio::sync::Notify::new()),
                slow_dropped: Arc::new(tokio::sync::Notify::new()),
                slow_release: Arc::new(tokio::sync::Notify::new()),
                hold_started_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                hold_started: Arc::new(tokio::sync::Notify::new()),
                hold_release,
            }
        }

        fn with_hold_gate() -> (Self, watch::Sender<bool>) {
            let (hold_tx, hold_release) = watch::channel(false);
            let mut commands = Self::new(None);
            commands.hold_release = hold_release;
            (commands, hold_tx)
        }
    }

    impl SessionCommands for SlashTestCommands {
        type JobList = PendingJobList;
        type JobFollow = PendingJobFollow;
        type StateStream = PendingStateObserve;
        type ProjectionsStream = PendingProjectionsObserve;

        async fn model_catalog(&self) -> ClientResult<ModelCatalog> {
            std::future::pending().await
        }

        async fn open_job_list(&self, _session_id: &str) -> ClientResult<PendingJobList> {
            std::future::pending().await
        }

        async fn open_job_follow(
            &self,
            _session_id: Option<&str>,
            _job_id: &str,
            _from: Option<u64>,
        ) -> ClientResult<PendingJobFollow> {
            std::future::pending().await
        }

        async fn observe_state(&self, _session_id: &str) -> ClientResult<PendingStateObserve> {
            std::future::pending().await
        }

        async fn session_projections(
            &self,
            _session_id: &str,
        ) -> ClientResult<Option<SessionProjections>> {
            std::future::pending().await
        }

        async fn observe_projections(
            &self,
            _session_id: &str,
        ) -> ClientResult<PendingProjectionsObserve> {
            std::future::pending().await
        }

        fn kill_job(
            &self,
            _session_id: &str,
            _job_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<JobKillOutcome>> + Send {
            std::future::ready(Ok(JobKillOutcome::NotFound))
        }

        fn select_model(
            &self,
            _session_id: &str,
            selection: &ModelSelection,
        ) -> impl std::future::Future<Output = ClientResult<ModelSelection>> + Send {
            std::future::ready(Ok(selection.clone()))
        }

        fn set_permission_preset(
            &self,
            _session_id: &str,
            preset: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.calls
                .lock()
                .expect("calls")
                .push(format!("set-permission-preset:{preset}"));
            std::future::ready(Ok(()))
        }

        async fn list_commands(&self, _session_id: &str) -> ClientResult<Vec<CommandDescriptor>> {
            let call_num = {
                let mut guard = self.list_calls.lock().expect("list calls");
                *guard += 1;
                *guard
            };
            if call_num == 1 {
                self.first_list_started.notify_one();
                if let Some(gate) = &self.first_list_gate {
                    gate.notified().await;
                }
            }
            Ok(vec![CommandDescriptor {
                definition_id: Some("@deepseek-ai/dsh-command-compact".into()),
                name: format!("cmd-{call_num}"),
                description: format!("Catalog revision {call_num}"),
                input: None,
            }])
        }

        async fn execute_command(
            &self,
            _session_id: &str,
            line: &str,
            attachments: &[CommandSubmitAttachment],
        ) -> ClientResult<CommandExecuteResponse> {
            self.calls
                .lock()
                .expect("calls")
                .push(format!("exec:{line}:attachments={}", attachments.len()));
            match line {
                "/compact" => {
                    let _drop_guard = DropNotify(Arc::clone(&self.slow_dropped));
                    self.slow_started.notify_one();
                    self.slow_release.notified().await;
                    Ok(CommandExecuteResponse::Matched {
                        command_id: "cmd-compact-1".into(),
                        result: crate::client::CommandExecuteOutcome::Success {
                            text: Some("compacted".into()),
                            source_event_seq: Some(42),
                        },
                    })
                }
                held if held.starts_with("/hold") => {
                    self.hold_started_count
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    self.hold_started.notify_waiters();
                    let mut release = self.hold_release.clone();
                    let _ = release.wait_for(|released| *released).await;
                    Ok(CommandExecuteResponse::Matched {
                        command_id: format!("cmd-{held}"),
                        result: crate::client::CommandExecuteOutcome::Success {
                            text: Some(format!("ok:{held}")),
                            source_event_seq: None,
                        },
                    })
                }
                "/fail-remote" => Err(ClientError::Remote {
                    code: "gateway/internal".into(),
                    message: "boom".into(),
                    details: json!({}),
                }),
                "/unknown" => Ok(CommandExecuteResponse::NotMatched),
                _ => Ok(CommandExecuteResponse::Matched {
                    command_id: "cmd-fast-1".into(),
                    result: crate::client::CommandExecuteOutcome::Success {
                        text: Some(format!("ok:{line}")),
                        source_event_seq: None,
                    },
                }),
            }
        }

        fn prompt_parts(
            &self,
            _session_id: &str,
            request_id: &str,
            _parts: &[PromptPart],
            mode: PromptMode,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.calls
                .lock()
                .expect("calls")
                .push(format!("prompt:{request_id}:{}", mode.as_str()));
            std::future::ready(Ok(()))
        }

        fn update_queue(
            &self,
            _session_id: &str,
            _item_id: &str,
            _action: QueueUpdateAction,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn answer(
            &self,
            _request: &ApprovalRequest,
            _outcome: ApprovalOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn answer_user_question(
            &self,
            _request: &UserQuestionRequest,
            _outcome: &UserQuestionOutcome,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            std::future::ready(Ok(()))
        }

        fn cancel(
            &self,
            _session_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
            self.calls.lock().expect("calls").push("cancel".to_owned());
            std::future::ready(Ok(()))
        }

        fn git_diff(
            &self,
            _project_id: &str,
        ) -> impl std::future::Future<Output = ClientResult<String>> + Send {
            std::future::ready(Ok(String::new()))
        }

        fn session_page(
            &self,
            _session_id: &str,
            _through_seq: i64,
            _before_seq: Option<i64>,
        ) -> impl std::future::Future<Output = ClientResult<Value>> + Send {
            std::future::ready(Ok(json!({ "events": [] })))
        }

        fn close(self) -> impl std::future::Future<Output = ()> + Send {
            std::future::ready(())
        }
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn slash_command_executes_non_blocking_correlates_results_and_cancels_in_flight() {
        let commands = SlashTestCommands::new(None);
        let calls = Arc::clone(&commands.calls);
        let slow_started = Arc::clone(&commands.slow_started);
        let slow_dropped = Arc::clone(&commands.slow_dropped);

        let (command_sender, command_receiver) = mpsc::channel(16);
        let (rpc_sender, rpc_receiver) = mpsc::channel(COMMAND_CAPACITY);
        let (refresh_tx, refresh_rx) = watch::channel(0u64);
        let (commands_refresh_tx, commands_refresh_rx) = watch::channel(0u64);
        let (job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (slash_tx, slash_rx) = mpsc::channel(SLASH_SIGNAL_CAPACITY);
        let (outbox, mut events, _wake) = outbox_channels(32);
        let (close_sender, close) = watch::channel(false);

        let worker = tokio::spawn(run_worker_routed(
            commands,
            "session-1".to_owned(),
            rpc_receiver,
            refresh_rx,
            None,
            commands_refresh_rx,
            job_follow_rx,
            slash_rx,
            None,
            outbox.clone(),
            close.clone(),
        ));
        let router = PumpRouter {
            rpc: rpc_sender.clone(),
            refresh_catalog: refresh_tx,
            refresh_commands: Some(commands_refresh_tx),
            job_follow: job_follow_tx,
            slash_signals: Some(slash_tx),
        };
        let mut pump_close = close.clone();
        let pump_outbox = outbox.clone();
        let pump_task = tokio::spawn(async move {
            pump_routed(
                FakeFrames {
                    frames: VecDeque::new(),
                },
                None::<HostEvents>,
                command_receiver,
                router,
                &pump_outbox,
                &mut pump_close,
            )
            .await
        });

        // 1. Start a long-running `/compact` command.
        command_sender
            .send(TransportCommand::ExecuteCommand {
                request_id: 10,
                line: "/compact".to_owned(),
                attachments: Vec::new(),
            })
            .await
            .expect("send slow /compact");
        tokio::time::timeout(Duration::from_secs(2), slow_started.notified())
            .await
            .expect("/compact started in background");

        // 2. While `/compact` is still in-flight, Prompt, SetPermissionPreset, and
        //    other ExecuteCommands (with attachments & errors) MUST all progress immediately.
        command_sender
            .send(TransportCommand::Prompt {
                request_id: "p-1".to_owned(),
                text: "hello".to_owned(),
                mode: PromptMode::Queue,
            })
            .await
            .expect("send prompt while compacting");
        command_sender
            .send(TransportCommand::SetPermissionPreset {
                request_id: 11,
                preset: "read-only".to_owned(),
            })
            .await
            .expect("send preset while compacting");
        command_sender
            .send(TransportCommand::ExecuteCommand {
                request_id: 12,
                line: "/goal ship".to_owned(),
                attachments: vec![CommandSubmitAttachment::File {
                    receipt_id: "rcpt-1".into(),
                }],
            })
            .await
            .expect("send concurrent fast command");
        command_sender
            .send(TransportCommand::ExecuteCommand {
                request_id: 13,
                line: "/fail-remote".to_owned(),
                attachments: Vec::new(),
            })
            .await
            .expect("send failing command");
        command_sender
            .send(TransportCommand::ExecuteCommand {
                request_id: 14,
                line: "/unknown".to_owned(),
                attachments: Vec::new(),
            })
            .await
            .expect("send unmatched command");

        let mut saw_prompt = false;
        let mut saw_preset = false;
        let mut saw_goal = false;
        let mut saw_fail = false;
        let mut saw_unknown = false;
        while !(saw_prompt && saw_preset && saw_goal && saw_fail && saw_unknown) {
            let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
                .await
                .expect("concurrent event within deadline")
                .expect("event stream open");
            match event {
                TransportEvent::PromptAccepted { request_id } if request_id == "p-1" => {
                    saw_prompt = true;
                }
                TransportEvent::PermissionPresetResult {
                    request_id: 11,
                    preset,
                    result: Ok(()),
                } if preset == "read-only" => {
                    saw_preset = true;
                }
                TransportEvent::CommandExecuted {
                    request_id: 12,
                    line,
                    result:
                        Ok(CommandExecuteResponse::Matched {
                            command_id,
                            result:
                                crate::client::CommandExecuteOutcome::Success {
                                    text: Some(text),
                                    source_event_seq: None,
                                },
                        }),
                } if line == "/goal ship"
                    && command_id == "cmd-fast-1"
                    && text == "ok:/goal ship" =>
                {
                    saw_goal = true;
                }
                TransportEvent::CommandExecuted {
                    request_id: 13,
                    line,
                    result: Err(ClientError::Remote { code, .. }),
                } if line == "/fail-remote" && code == "gateway/internal" => {
                    saw_fail = true;
                }
                TransportEvent::CommandExecuted {
                    request_id: 14,
                    line,
                    result: Ok(CommandExecuteResponse::NotMatched),
                } if line == "/unknown" => {
                    saw_unknown = true;
                }
                other => panic!("unexpected event while /compact is in-flight: {other:?}"),
            }
        }

        // 3. Cancel the still-in-flight `/compact`: drops its future and emits cancelled settlement.
        command_sender
            .send(TransportCommand::CancelCommand { request_id: 10 })
            .await
            .expect("send CancelCommand");
        tokio::time::timeout(Duration::from_secs(2), slow_dropped.notified())
            .await
            .expect("in-flight /compact future must be dropped on CancelCommand");
        let cancelled = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("cancelled CommandExecuted within deadline")
            .expect("event stream open");
        assert!(matches!(
            cancelled,
            TransportEvent::CommandExecuted {
                request_id: 10,
                ref line,
                result: Err(ref error),
            } if line == "/compact" && error.is_cancelled()
        ));

        // 4. Verify attachments count was forwarded to `execute_command`.
        let recorded = calls.lock().expect("calls").clone();
        assert!(recorded.contains(&"exec:/goal ship:attachments=1".to_owned()));
        assert!(recorded.contains(&"prompt:p-1:queue".to_owned()));
        assert!(recorded.contains(&"set-permission-preset:read-only".to_owned()));

        let _ = close_sender.send(true);
        drop(command_sender);
        let _ = pump_task.await;
        shutdown_worker(worker, rpc_sender).await;
    }

    #[tokio::test]
    async fn slash_command_refresh_coalesces_and_supersedes_stale_list() {
        let gate = Arc::new(tokio::sync::Notify::new());
        let commands = SlashTestCommands::new(Some(Arc::clone(&gate)));
        let first_started = Arc::clone(&commands.first_list_started);

        let (command_sender, command_receiver) = mpsc::channel(8);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (outbox, mut events, _wake) = outbox_channels(8);
        let (close_sender, close) = watch::channel(false);

        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close,
        ));

        // No unsolicited CommandsCatalog is emitted until RefreshCommands is requested.
        tokio::task::yield_now().await;
        assert!(events.try_recv().is_err());

        command_sender
            .send(TransportCommand::RefreshCommands)
            .await
            .expect("send first RefreshCommands");
        tokio::time::timeout(Duration::from_secs(2), first_started.notified())
            .await
            .expect("first list_commands started");

        // Trigger a second refresh while the first is still pending: the first must be superseded.
        command_sender
            .send(TransportCommand::RefreshCommands)
            .await
            .expect("send second RefreshCommands");

        let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("CommandsCatalog within deadline")
            .expect("event open");
        match event {
            TransportEvent::CommandsCatalog(Ok(descriptors)) => {
                assert_eq!(descriptors.len(), 1);
                assert_eq!(descriptors[0].name, "cmd-2");
            }
            other => panic!("expected superseded CommandsCatalog(cmd-2), got {other:?}"),
        }

        let _ = close_sender.send(true);
        drop(command_sender);
        worker.await.expect("worker finishes");
    }

    #[test]
    fn slash_command_overflow_correlates_request_id_and_line() {
        let (rpc_sender, _rpc_receiver) = mpsc::channel(1);
        let (refresh_tx, _refresh_rx) = watch::channel(0u64);
        let (commands_refresh_tx, _commands_refresh_rx) = watch::channel(0u64);
        let (job_follow_tx, _job_follow_rx) = watch::channel(JobFollowState::default());
        let (full_slash_sender, _slash_receiver) = mpsc::channel(1);
        full_slash_sender
            .try_send(SlashCommandSignal::Execute {
                request_id: 1,
                line: "/compact".to_owned(),
                attachments: Vec::new(),
            })
            .expect("fill bounded slash channel");

        let router = PumpRouter {
            rpc: rpc_sender.clone(),
            refresh_catalog: refresh_tx.clone(),
            refresh_commands: Some(commands_refresh_tx.clone()),
            job_follow: job_follow_tx.clone(),
            slash_signals: Some(full_slash_sender),
        };

        let overflow = route_pump_command_with_router(
            TransportCommand::ExecuteCommand {
                request_id: 9,
                line: "/goal ship".to_owned(),
                attachments: Vec::new(),
            },
            &router,
        );
        assert!(matches!(
            overflow,
            Some(TransportEvent::CommandExecuted {
                request_id: 9,
                line,
                result: Err(ClientError::CommandQueueFull),
            }) if line == "/goal ship"
        ));

        // CancelCommand on a saturated signal channel returns None without panicking.
        assert!(
            route_pump_command_with_router(
                TransportCommand::CancelCommand { request_id: 1 },
                &router
            )
            .is_none()
        );

        // Execute followed by Cancel share a single FIFO channel so Cancel never overtakes Execute.
        let (fifo_sender, mut fifo_receiver) = mpsc::channel(2);
        let fifo_router = PumpRouter {
            rpc: rpc_sender,
            refresh_catalog: refresh_tx,
            refresh_commands: Some(commands_refresh_tx),
            job_follow: job_follow_tx,
            slash_signals: Some(fifo_sender),
        };
        assert!(
            route_pump_command_with_router(
                TransportCommand::ExecuteCommand {
                    request_id: 1,
                    line: "/compact".to_owned(),
                    attachments: Vec::new(),
                },
                &fifo_router,
            )
            .is_none()
        );
        assert!(
            route_pump_command_with_router(
                TransportCommand::CancelCommand { request_id: 1 },
                &fifo_router,
            )
            .is_none()
        );
        assert!(matches!(
            fifo_receiver.try_recv(),
            Ok(SlashCommandSignal::Execute { request_id: 1, .. })
        ));
        assert!(matches!(
            fifo_receiver.try_recv(),
            Ok(SlashCommandSignal::Cancel { request_id: 1 })
        ));
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn slash_command_full_queue_overflow_and_fifo_cancel_never_executes_cancelled_request() {
        let (commands, hold_release) = SlashTestCommands::with_hold_gate();
        let calls = Arc::clone(&commands.calls);
        let hold_started_count = Arc::clone(&commands.hold_started_count);
        let hold_started = Arc::clone(&commands.hold_started);

        let (command_sender, command_receiver) = mpsc::channel(64);
        let (rpc_sender, rpc_receiver) = mpsc::channel(COMMAND_CAPACITY);
        let (refresh_tx, refresh_rx) = watch::channel(0u64);
        let (commands_refresh_tx, commands_refresh_rx) = watch::channel(0u64);
        let (job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (slash_tx, slash_rx) = mpsc::channel(SLASH_SIGNAL_CAPACITY);
        let (outbox, mut events, _wake) = outbox_channels(64);
        let (close_sender, close) = watch::channel(false);

        let worker = tokio::spawn(run_worker_routed(
            commands,
            "session-1".to_owned(),
            rpc_receiver,
            refresh_rx,
            None,
            commands_refresh_rx,
            job_follow_rx,
            slash_rx,
            None,
            outbox.clone(),
            close.clone(),
        ));
        let router = PumpRouter {
            rpc: rpc_sender.clone(),
            refresh_catalog: refresh_tx,
            refresh_commands: Some(commands_refresh_tx),
            job_follow: job_follow_tx,
            slash_signals: Some(slash_tx),
        };
        let mut pump_close = close.clone();
        let pump_outbox = outbox.clone();
        let pump_task = tokio::spawn(async move {
            pump_routed(
                FakeFrames {
                    frames: VecDeque::new(),
                },
                None::<HostEvents>,
                command_receiver,
                router,
                &pump_outbox,
                &mut pump_close,
            )
            .await
        });

        // 1. Fill all MAX_INFLIGHT_SLASH_COMMANDS slots with held commands.
        for idx in 1..=(MAX_INFLIGHT_SLASH_COMMANDS as u64) {
            command_sender
                .send(TransportCommand::ExecuteCommand {
                    request_id: idx,
                    line: format!("/hold-{idx}"),
                    attachments: Vec::new(),
                })
                .await
                .expect("send held command");
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let notified = hold_started.notified();
                if hold_started_count.load(std::sync::atomic::Ordering::SeqCst)
                    >= MAX_INFLIGHT_SLASH_COMMANDS
                {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("all inflight slash slots started");

        // 2. Fill all COMMAND_CAPACITY queued slots while inflight slots remain busy.
        let queued_start = MAX_INFLIGHT_SLASH_COMMANDS as u64 + 1;
        let queued_end = (MAX_INFLIGHT_SLASH_COMMANDS + COMMAND_CAPACITY) as u64;
        for idx in queued_start..=queued_end {
            command_sender
                .send(TransportCommand::ExecuteCommand {
                    request_id: idx,
                    line: format!("/queued-{idx}"),
                    attachments: Vec::new(),
                })
                .await
                .expect("send queued command");
        }

        // 3. Overflow request beyond inflight + queued immediately reports CommandQueueFull
        //    with correlated request_id/line without stalling the signal channel.
        let overflow_id = queued_end + 1;
        command_sender
            .send(TransportCommand::ExecuteCommand {
                request_id: overflow_id,
                line: "/overflow-request".to_owned(),
                attachments: Vec::new(),
            })
            .await
            .expect("send overflow command");
        let overflow_event = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("overflow event within deadline")
            .expect("event stream open");
        assert!(matches!(
            overflow_event,
            TransportEvent::CommandExecuted {
                request_id,
                ref line,
                result: Err(ClientError::CommandQueueFull),
            } if request_id == overflow_id && line == "/overflow-request"
        ));

        // 4. Cancel the last queued request while inflight is still full; it settles immediately.
        command_sender
            .send(TransportCommand::CancelCommand {
                request_id: queued_end,
            })
            .await
            .expect("cancel queued request");
        let cancelled_queued = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("cancelled queued event within deadline")
            .expect("event stream open");
        assert!(matches!(
            cancelled_queued,
            TransportEvent::CommandExecuted {
                request_id,
                ref line,
                result: Err(ref error),
            } if request_id == queued_end
                && line == &format!("/queued-{queued_end}")
                && error.is_cancelled()
        ));

        // 5. Enqueue + immediately cancel a trailing request in back-to-back FIFO order:
        //    Cancel never overtakes Execute, and the cancelled request never executes.
        let trailing_id = overflow_id + 1;
        command_sender
            .send(TransportCommand::ExecuteCommand {
                request_id: trailing_id,
                line: "/trailing-cancelled".to_owned(),
                attachments: Vec::new(),
            })
            .await
            .expect("send trailing execute");
        command_sender
            .send(TransportCommand::CancelCommand {
                request_id: trailing_id,
            })
            .await
            .expect("send trailing cancel");
        let cancelled_trailing = tokio::time::timeout(Duration::from_secs(2), events.recv())
            .await
            .expect("cancelled trailing event within deadline")
            .expect("event stream open");
        assert!(matches!(
            cancelled_trailing,
            TransportEvent::CommandExecuted {
                request_id,
                ref line,
                result: Err(ref error),
            } if request_id == trailing_id
                && line == "/trailing-cancelled"
                && error.is_cancelled()
        ));

        // 6. Release held commands and drain the remaining 8 inflight + 15 queued completions.
        let _ = hold_release.send(true);
        let expected_remaining = MAX_INFLIGHT_SLASH_COMMANDS + COMMAND_CAPACITY - 1;
        let mut completed_ids = Vec::with_capacity(expected_remaining);
        for _ in 0..expected_remaining {
            let event = tokio::time::timeout(Duration::from_secs(2), events.recv())
                .await
                .expect("remaining completion within deadline")
                .expect("event stream open");
            match event {
                TransportEvent::CommandExecuted {
                    request_id,
                    result: Ok(CommandExecuteResponse::Matched { .. }),
                    ..
                } => completed_ids.push(request_id),
                other => panic!("expected successful completion, got {other:?}"),
            }
        }
        completed_ids.sort_unstable();
        let expected_ids: Vec<u64> = (1..queued_end).collect();
        assert_eq!(completed_ids, expected_ids);

        let recorded = calls.lock().expect("calls").clone();
        assert!(
            recorded.iter().all(|call| {
                !call.contains("/overflow-request")
                    && !call.contains(&format!("/queued-{queued_end}"))
                    && !call.contains("/trailing-cancelled")
            }),
            "overflowed and cancelled queued requests must never execute: {recorded:?}"
        );

        let _ = close_sender.send(true);
        drop(command_sender);
        let _ = pump_task.await;
        shutdown_worker(worker, rpc_sender).await;

        // 7. Reusing a request_id between cancel(id) and old-future settlement never
        //    evicts the newer request's cancel handle (protected by monotonic slot_token).
        let (reuse_client, _reuse_hold_tx) = SlashTestCommands::with_hold_gate();
        let mut pool = SlashCommandPool::new();
        assert!(
            pool.enqueue(
                &reuse_client,
                "session-reuse",
                SlashCommandRequest {
                    request_id: 100,
                    line: "/hold-old".to_owned(),
                    attachments: Vec::new(),
                },
            )
            .is_none()
        );
        assert!(pool.cancel(100).is_none());
        assert!(
            pool.enqueue(
                &reuse_client,
                "session-reuse",
                SlashCommandRequest {
                    request_id: 100,
                    line: "/hold-new".to_owned(),
                    attachments: Vec::new(),
                },
            )
            .is_none()
        );

        let old_settled = tokio::time::timeout(Duration::from_secs(2), pool.inflight.next())
            .await
            .expect("old cancelled future settles")
            .expect("inflight has old future");
        assert_eq!(old_settled.request_id, 100);
        assert_eq!(old_settled.line, "/hold-old");
        assert!(
            old_settled
                .result
                .as_ref()
                .is_err_and(ClientError::is_cancelled)
        );
        pool.finish_inflight(old_settled.request_id, old_settled.slot_token);

        assert!(pool.cancel(100).is_none());
        let new_settled = tokio::time::timeout(Duration::from_secs(2), pool.inflight.next())
            .await
            .expect("reused request_id remains cancellable after old settlement")
            .expect("inflight has new future");
        assert_eq!(new_settled.request_id, 100);
        assert_eq!(new_settled.line, "/hold-new");
        assert!(
            new_settled
                .result
                .as_ref()
                .is_err_and(ClientError::is_cancelled)
        );
        pool.finish_inflight(new_settled.request_id, new_settled.slot_token);
        assert!(pool.is_idle());
    }

    #[tokio::test]
    async fn attachment_prompt_parts_forwards_parts_correlates_failures_and_rejects_empty() {
        assert!(matches!(
            validate_prompt_parts(&[]),
            Err(ClientError::Protocol(_))
        ));
        assert!(matches!(
            validate_prompt_parts(&[
                PromptPart::Text("keep this".to_owned()),
                PromptPart::File {
                    receipt_id: "   ".to_owned(),
                },
            ]),
            Err(ClientError::Protocol(_))
        ));

        let (commands, state) = FakeCommands::recording();
        let (outbox, mut events, _wake) = outbox_channels(8);
        let (command_sender, command_receiver) = mpsc::channel(8);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (close_sender, close_receiver) = watch::channel(false);

        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close_receiver,
        ));

        let multipart = vec![
            PromptPart::Text("Inspect attachment".to_owned()),
            PromptPart::File {
                receipt_id: "rcpt-file-1".to_owned(),
            },
            PromptPart::Image {
                media_type: "image/png".to_owned(),
                data: "iVBORw0KGgo=".to_owned(),
                name: Some("diagram.png".to_owned()),
            },
        ];
        command_sender
            .send(TransportCommand::PromptParts {
                request_id: "parts-ok".to_owned(),
                parts: multipart.clone(),
                mode: PromptMode::Steer,
            })
            .await
            .expect("send valid multipart prompt");
        command_sender
            .send(TransportCommand::PromptParts {
                request_id: "parts-empty".to_owned(),
                parts: Vec::new(),
                mode: PromptMode::Queue,
            })
            .await
            .expect("send empty multipart prompt");

        let accepted = recv_event(&mut events, "PromptAccepted for multipart prompt").await;
        assert!(matches!(
            accepted,
            TransportEvent::PromptAccepted { ref request_id } if request_id == "parts-ok"
        ));

        let rejected = recv_event(&mut events, "CommandFailed for empty multipart prompt").await;
        assert!(matches!(
            rejected,
            TransportEvent::CommandFailed {
                operation: "session/prompt",
                error: ClientError::Protocol(_),
                request_id: Some(ref id),
            } if id == "parts-empty"
        ));

        {
            let recorded = state.lock().expect("fake state");
            assert_eq!(
                recorded.prompt_parts,
                vec![("parts-ok".to_owned(), multipart, PromptMode::Steer)]
            );
        }

        let _ = close_sender.send(true);
        drop(command_sender);
        worker.await.expect("worker finishes");
    }

    #[tokio::test]
    async fn attachment_prompt_parts_correlates_remote_attachment_error_reason() {
        let (mut failing, _fail_state) = FakeCommands::recording();
        failing.prompt_attachment_error_reason = Some("MODEL_DOES_NOT_SUPPORT_IMAGES");
        let (outbox, mut events, _wake) = outbox_channels(8);
        let (command_sender, command_receiver) = mpsc::channel(8);
        let (_refresh_tx, refresh_rx) = watch::channel(0u64);
        let (_job_follow_tx, job_follow_rx) = watch::channel(JobFollowState::default());
        let (close_sender, close_receiver) = watch::channel(false);

        let worker = tokio::spawn(run_worker(
            failing,
            "session-1".to_owned(),
            command_receiver,
            refresh_rx,
            None,
            job_follow_rx,
            outbox,
            close_receiver,
        ));
        command_sender
            .send(TransportCommand::PromptParts {
                request_id: "parts-fail".to_owned(),
                parts: vec![PromptPart::File {
                    receipt_id: "rcpt-img-1".to_owned(),
                }],
                mode: PromptMode::Queue,
            })
            .await
            .expect("send failing multipart prompt");
        let failed = recv_event(&mut events, "CommandFailed for attachment rejection").await;
        match failed {
            TransportEvent::CommandFailed {
                operation: "session/prompt",
                error,
                request_id: Some(id),
            } => {
                assert_eq!(id, "parts-fail");
                assert_eq!(
                    error.attachment_error_reason(),
                    Some(AttachmentErrorReason::ModelDoesNotSupportImages)
                );
            }
            other => panic!("expected CommandFailed for parts-fail, got {other:?}"),
        }
        let _ = close_sender.send(true);
        drop(command_sender);
        worker.await.expect("failing worker finishes");
    }

    #[test]
    fn attachment_prompt_parts_overflow_correlates_request_id() {
        let (full_sender, _full_receiver) = mpsc::channel(1);
        full_sender
            .try_send(TransportCommand::Cancel)
            .expect("fill bounded channel");
        let (refresh_tx, _refresh_rx) = watch::channel(0u64);
        let (job_follow_tx, _job_follow_rx) = watch::channel(JobFollowState::default());
        let overflow = route_pump_command(
            TransportCommand::PromptParts {
                request_id: "attach-overflow-1".to_owned(),
                parts: vec![PromptPart::File {
                    receipt_id: "rcpt-1".to_owned(),
                }],
                mode: PromptMode::Queue,
            },
            &full_sender,
            &refresh_tx,
            &job_follow_tx,
        );
        assert!(matches!(
            overflow,
            Some(TransportEvent::CommandFailed {
                operation: "prompt submission",
                error: ClientError::CommandQueueFull,
                request_id: Some(ref id),
            }) if id == "attach-overflow-1"
        ));
    }

    #[test]
    fn attachment_host_config_error_classifies_attachment_error_reasons() {
        let cases = [
            (
                "session/attachment-invalid",
                "MODEL_DOES_NOT_SUPPORT_IMAGES",
                AttachmentErrorReason::ModelDoesNotSupportImages,
            ),
            (
                "session/attachment-invalid",
                "UNSUPPORTED_IMAGE_TYPE",
                AttachmentErrorReason::UnsupportedImageType,
            ),
            (
                "session/attachment-invalid",
                "IMAGE_TOO_LARGE",
                AttachmentErrorReason::ImageTooLarge,
            ),
            (
                "session/attachment-invalid",
                "FILE_NOT_STAGED",
                AttachmentErrorReason::FileNotStaged,
            ),
            (
                "session/attachment-invalid",
                "QUEUE_EDIT_NON_TEXT",
                AttachmentErrorReason::QueueEditNonText,
            ),
            (
                "subagent/attachment-invalid",
                "SUBAGENT_FILE_UNSUPPORTED",
                AttachmentErrorReason::SubagentFileUnsupported,
            ),
        ];
        for (code, wire_reason, expected) in cases {
            let err = classify_host_config_error(
                "session/uploadFileBinary",
                None,
                None,
                ClientError::Remote {
                    code: code.to_owned(),
                    message: format!("attachment error: {wire_reason}"),
                    details: json!({ "reason": wire_reason }),
                },
            );
            assert_eq!(
                err.attachment_error_reason(),
                Some(expected),
                "code={code} reason={wire_reason}"
            );
        }

        let offline = classify_host_config_error(
            "session/uploadFileBinary",
            None,
            None,
            ClientError::ConnectionClosed,
        );
        assert_eq!(offline.attachment_error_reason(), None);

        let unrelated_remote = classify_host_config_error(
            "fileReferences/list",
            None,
            None,
            ClientError::Remote {
                code: "session/not-found".to_owned(),
                message: "missing".to_owned(),
                details: json!({}),
            },
        );
        assert_eq!(unrelated_remote.attachment_error_reason(), None);
    }

    #[test]
    fn attachment_local_io_error_is_terminal_and_not_offline() {
        let local_io = ClientError::LocalIo {
            operation: "file upload open",
            kind: std::io::ErrorKind::InvalidInput,
            message: "path is not a regular file".to_owned(),
        };
        assert_eq!(
            local_io.classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::Rejected)
        );
        assert_ne!(
            local_io.classify(),
            TransportErrorDisposition::RetryTransient
        );

        let classified =
            classify_host_config_error("session/uploadFileBinary", None, None, local_io);
        assert!(!classified.is_offline());
        assert!(classified.is_local_io());
        assert!(matches!(
            classified,
            HostConfigError::Client {
                operation: "session/uploadFileBinary",
                ..
            }
        ));
    }

    #[test]
    fn diff_budget_host_config_error_delegates_text_budget_error() {
        let git_budget = classify_host_config_error(
            "git/diff",
            None,
            None,
            ClientError::Remote {
                code: "git/budget-exceeded".to_owned(),
                message: "Workspace diff exceeds budget.".to_owned(),
                details: json!({
                    "projectId": "p1",
                    "operation": "diff",
                    "limitBytes": 524_288_u64,
                    "actualBytes": 800_000_u64,
                }),
            },
        );
        assert_eq!(
            git_budget.text_budget_error(),
            Some(TextBudgetError {
                limit_bytes: 524_288,
                actual_bytes: Some(800_000),
                operation: Some("diff".to_owned()),
                path: None,
            })
        );

        let project_budget = classify_host_config_error(
            "project/read",
            None,
            None,
            ClientError::Remote {
                code: "project/budget-exceeded".to_owned(),
                message: "File exceeds budget.".to_owned(),
                details: json!({
                    "projectId": "p1",
                    "path": "huge.txt",
                    "limitBytes": 524_288_u64,
                    "actualBytes": 900_000_u64,
                }),
            },
        );
        assert_eq!(
            project_budget.text_budget_error(),
            Some(TextBudgetError {
                limit_bytes: 524_288,
                actual_bytes: Some(900_000),
                operation: None,
                path: Some("huge.txt".to_owned()),
            })
        );

        let offline =
            classify_host_config_error("git/diff", None, None, ClientError::ConnectionClosed);
        assert_eq!(offline.text_budget_error(), None);
    }

    #[test]
    fn diff_budget_workspace_diff_overview_handles_full_fallback_legacy_and_errors() {
        // 1. Both git/status and git/diff succeed -> FullPatch + untracked entries preserved.
        let full = resolve_workspace_diff_overview(
            Ok(GitStatusResponse {
                status: " M tracked.rs\0?? untracked.md\0".to_owned(),
                repo_prefix: None,
            }),
            Ok("diff --git a/tracked.rs b/tracked.rs\n".to_owned()),
        )
        .expect("full overview");
        assert_eq!(
            full.mode,
            WorkspaceDiffMode::FullPatch("diff --git a/tracked.rs b/tracked.rs\n".to_owned())
        );
        assert_eq!(full.entries.len(), 2);
        assert!(!full.entries[0].is_untracked());
        assert!(full.entries[1].is_untracked());

        // 2. git/diff hits git/budget-exceeded -> BudgetFallback with full status entries.
        let fallback = resolve_workspace_diff_overview(
            Ok(GitStatusResponse {
                status: " M huge.txt\0?? new_note.md\0".to_owned(),
                repo_prefix: None,
            }),
            Err(ClientError::Remote {
                code: "git/budget-exceeded".to_owned(),
                message: "exceeded".to_owned(),
                details: json!({
                    "projectId": "p1",
                    "operation": "diff",
                    "limitBytes": 524_288_u64,
                    "actualBytes": 750_000_u64,
                }),
            }),
        )
        .expect("budget fallback overview");
        assert_eq!(
            fallback.mode,
            WorkspaceDiffMode::BudgetFallback {
                limit_bytes: 524_288,
                actual_bytes: Some(750_000),
            }
        );
        assert_eq!(fallback.entries.len(), 2);
        assert_eq!(fallback.entries[0].path, "huge.txt");
        assert_eq!(fallback.entries[1].path, "new_note.md");
        assert!(fallback.entries[1].is_untracked());

        // 3. Older Host lacks git/status -> degrades with empty entries when git/diff succeeds.
        let legacy = resolve_workspace_diff_overview(
            Err(ClientError::Remote {
                code: "gateway/method-unavailable".to_owned(),
                message: "no git/status".to_owned(),
                details: json!({}),
            }),
            Ok("diff --git a/a.rs b/a.rs\n".to_owned()),
        )
        .expect("legacy host fallback");
        assert_eq!(
            legacy.mode,
            WorkspaceDiffMode::FullPatch("diff --git a/a.rs b/a.rs\n".to_owned())
        );
        assert_eq!(legacy.entries, Vec::new());

        // 4. git/status budget overflow or git/command-failed propagates as HostConfigError.
        let status_budget = resolve_workspace_diff_overview(
            Err(ClientError::Remote {
                code: "git/budget-exceeded".to_owned(),
                message: "status too large".to_owned(),
                details: json!({
                    "projectId": "p1",
                    "operation": "status",
                    "limitBytes": 524_288_u64,
                }),
            }),
            Ok(String::new()),
        )
        .expect_err("status budget error must propagate");
        assert_eq!(
            status_budget.text_budget_error(),
            Some(TextBudgetError {
                limit_bytes: 524_288,
                actual_bytes: None,
                operation: Some("status".to_owned()),
                path: None,
            })
        );

        let diff_failed = resolve_workspace_diff_overview(
            Ok(GitStatusResponse {
                status: " M a.rs\0".to_owned(),
                repo_prefix: None,
            }),
            Err(ClientError::Remote {
                code: "git/command-failed".to_owned(),
                message: "not a git repo".to_owned(),
                details: json!({}),
            }),
        )
        .expect_err("non-budget git/diff failure must propagate");
        assert_eq!(diff_failed.text_budget_error(), None);
        assert!(!diff_failed.is_offline());
    }

    #[test]
    fn diff_budget_workspace_diff_overview_strips_subdir_repo_prefix() {
        let subdir = resolve_workspace_diff_overview(
            Ok(GitStatusResponse {
                status: concat!(
                    " M packages/foo/src/lib.rs\0",
                    "?? packages/foo/new.md\0",
                    "R  packages/foo/after.rs\0packages/foo/before.rs\0",
                    "R  packages/foo/moved_in.rs\0other/outside.rs\0",
                )
                .to_owned(),
                repo_prefix: Some("packages/foo".to_owned()),
            }),
            Ok("diff --git a/packages/foo/src/lib.rs b/packages/foo/src/lib.rs\n".to_owned()),
        )
        .expect("subdir overview");
        assert_eq!(subdir.entries.len(), 4);
        assert_eq!(subdir.entries[0].path, "src/lib.rs");
        assert_eq!(subdir.entries[1].path, "new.md");
        assert_eq!(subdir.entries[2].path, "after.rs");
        assert_eq!(subdir.entries[2].orig_path.as_deref(), Some("before.rs"));
        assert_eq!(subdir.entries[3].path, "moved_in.rs");
        assert_eq!(
            subdir.entries[3].orig_path.as_deref(),
            Some("other/outside.rs")
        );
    }
}
