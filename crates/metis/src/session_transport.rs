//! Asynchronous Host Session transport on a dedicated tokio thread.
//!
//! The transport forwards ordered follow frames and `$events` unchanged;
//! interpreting them belongs to the UI-thread projection. Bounded queues apply
//! backpressure instead of dropping ordered frames. The command worker owns
//! the `DshClient` exclusively, so the pump loop cannot execute RPCs even by
//! accident: streams and the independent close signal always keep progress.

use std::{
    fmt, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    thread,
    time::{Duration, SystemTime},
};

use serde_json::Value;
use thiserror::Error;
use tokio::sync::{mpsc, oneshot, watch};

#[path = "host_discovery.rs"]
pub mod host_discovery;

pub use host_discovery::LocalHostRegistry;

use crate::{
    client::{
        ApprovalOutcome, ApprovalRequest, ClientError, ClientResult, DshClient, DshClientConfig,
        DshStream, HostEvent, HostEvents, ModelCatalog, ModelSelection, Project,
    },
    headless::{HostMode, HostState},
    runtime::{DshRuntime, DshRuntimeConfig, DshSupervisor, SUPPORTED_HOST_PROTOCOL},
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

/// Everything needed to attach to or start the local Workbench Host and prepare
/// the first project-attached Session. Construction is blocking; graphical
/// callers run it on a background executor.
#[derive(Clone, Debug)]
pub struct LocalSessionConfig {
    pub runtime: DshRuntimeConfig,
    pub client: DshClientConfig,
    pub project_path: PathBuf,
    pub started_at: SystemTime,
}

/// A project Session bound to a shared local Host. Each window owns one handle;
/// only the last handle can stop a desktop-owned private Host.
pub struct LocalSession {
    shared: Option<Arc<SharedHost>>,
    slot: Arc<host_discovery::HostSlot>,
    project: Project,
    session_id: String,
}

/// A synchronous window-lease reservation held across cold-start scheduling.
/// Dropping it before start is still a per-slot release, not an ownerless gap.
pub struct LocalSessionStart {
    home: PathBuf,
    slot: Arc<host_discovery::HostSlot>,
    reserved: Option<Arc<SharedHost>>,
    armed: bool,
}

pub(super) struct SharedHost {
    client: LocalProjectClient,
    ownership: LocalHostOwnership,
    private: Option<PrivateHost>,
}

pub(super) struct PrivateHost {
    runtime: DshRuntime,
    host_state: Arc<Mutex<HostState>>,
}

/// Whether this window attached to an existing Host or shares its desktop's
/// private runtime owner.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LocalHostOwnership {
    Attached(HostMode),
    DesktopPrivate,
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
        host_discovery::start_prepared(supervisor, &crate::runtime::SystemPlatform, config, start)
    }

    fn from_shared(
        shared: Arc<SharedHost>,
        slot: Arc<host_discovery::HostSlot>,
        project: Project,
        session_id: String,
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

    #[must_use]
    pub fn project(&self) -> &Project {
        &self.project
    }

    #[must_use]
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Desktop-private runtime diagnostics. Attached Hosts deliberately expose
    /// no owner runtime because their lifecycle belongs to another process.
    #[must_use]
    pub fn runtime(&self) -> &DshRuntime {
        &self
            .shared()
            .private
            .as_ref()
            .expect("an attached Host has no desktop-owned runtime")
            .runtime
    }

    #[must_use]
    pub fn ownership(&self) -> LocalHostOwnership {
        self.shared().ownership
    }

    /// Start a new client generation bound to the prepared Session.
    #[must_use]
    pub fn spawn_transport(&self) -> SessionTransport {
        self.shared().client.spawn_transport(&self.session_id)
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
                if shared.private.is_some() {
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
    fn shutdown(&mut self) -> crate::Result<()> {
        let Some(private) = &mut self.private else {
            return Ok(());
        };
        private.shutdown()?;
        self.private.take();
        Ok(())
    }
}

impl Drop for SharedHost {
    fn drop(&mut self) {
        let Some(private) = &mut self.private else {
            return;
        };
        if let Err(error) = private.shutdown_on_drop() {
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

/// Operations on an already-running Workbench Host without exposing its credentials.
#[derive(Clone)]
pub struct LocalProjectClient {
    auth_url: String,
    config: DshClientConfig,
}

impl LocalProjectClient {
    fn new(auth_url: String, config: DshClientConfig) -> Self {
        Self { auth_url, config }
    }

    /// Start a dedicated client generation bound to a Session on this Host.
    #[must_use]
    pub fn spawn_transport(&self, session_id: &str) -> SessionTransport {
        SessionTransport::spawn(&self.auth_url, session_id, self.config)
    }

    /// Start a dedicated client generation with a caller-selected snapshot budget.
    #[must_use]
    pub fn spawn_transport_with_limit(
        &self,
        session_id: &str,
        max_messages: u64,
    ) -> SessionTransport {
        SessionTransport::spawn_with_limit(&self.auth_url, session_id, max_messages, self.config)
    }

    /// Open a project and select its most recent Session, creating one if needed.
    /// This is blocking; graphical callers run it on a background executor.
    pub fn open_project(&self, path: &Path) -> Result<(Project, String), LocalSessionError> {
        let project_path = path.to_str().ok_or(LocalSessionError::ProjectPathNotUtf8)?;
        let executor = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(LocalSessionError::Executor)?;
        executor.block_on(async {
            let client = DshClient::connect(&self.auth_url, self.config)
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
        /// Apply this Session selection before sending. `None` uses the Host's current selection.
        selection: Option<ModelSelection>,
    },
    Answer {
        request: ApprovalRequest,
        outcome: ApprovalOutcome,
    },
    /// Request cancellation of the active turn. Acceptance means the Host
    /// received the request, not that the turn already stopped.
    Cancel,
    /// Read the patch for a project already opened on this Host.
    GitDiff { request_id: u64, project_id: String },
    /// Read an older durable Session page ending at inclusive `through_seq`.
    /// Results are delivered on `reply` instead of the shared event stream.
    SessionPage {
        through_seq: i64,
        before_seq: Option<i64>,
        reply: oneshot::Sender<ClientResult<Value>>,
    },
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
    /// The model catalog is read once per connection, independently of follow.
    ModelCatalog(ClientResult<ModelCatalog>),
    /// Host acknowledgment. A new selected prompt also carries its admission cut.
    PromptAccepted {
        request_id: String,
        admitted_through: Option<i64>,
    },
    /// A recorded intent failed; no success state is inferred. `request_id`
    /// correlates a failed prompt so the caller can retry it unchanged.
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

/// Owns the transport thread. The UI consumes events through
/// [`SessionTransport::take_events`] and wakes on [`SessionTransport::wake`].
pub struct SessionTransport {
    commands: mpsc::Sender<TransportCommand>,
    events: Option<mpsc::Receiver<TransportEvent>>,
    wake: Option<mpsc::Receiver<()>>,
    close: watch::Sender<bool>,
    thread: Option<thread::JoinHandle<()>>,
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
                    operation: "session/page",
                },
            })?;
        Ok(receiver)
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

/// The RPC surface the command worker needs; tests substitute a scripted
/// implementation instead of standing up a fake Host.
trait SessionCommands: Send + Sync + 'static {
    fn model_catalog(&self)
    -> impl std::future::Future<Output = ClientResult<ModelCatalog>> + Send;
    fn prompt(
        &self,
        session_id: &str,
        request_id: &str,
        text: &str,
        selection: Option<&ModelSelection>,
    ) -> impl std::future::Future<Output = ClientResult<Option<i64>>> + Send;
    fn answer(
        &self,
        request: &ApprovalRequest,
        outcome: ApprovalOutcome,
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
    async fn model_catalog(&self) -> ClientResult<ModelCatalog> {
        DshClient::model_catalog(self).await
    }

    async fn prompt(
        &self,
        session_id: &str,
        request_id: &str,
        text: &str,
        selection: Option<&ModelSelection>,
    ) -> ClientResult<Option<i64>> {
        if let Some(selection) = selection {
            self.prompt_with_selection(session_id, request_id, text, selection)
                .await
        } else {
            DshClient::prompt(self, session_id, request_id, text).await?;
            Ok(None)
        }
    }

    fn answer(
        &self,
        request: &ApprovalRequest,
        outcome: ApprovalOutcome,
    ) -> impl std::future::Future<Output = ClientResult<()>> + Send {
        DshClient::answer(self, request, outcome)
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

async fn run(
    auth_url: &str,
    session_id: &str,
    max_messages: u64,
    config: DshClientConfig,
    commands: mpsc::Receiver<TransportCommand>,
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
    let worker = tokio::spawn(run_worker(
        opened.client,
        session_id.to_owned(),
        rpc_receiver,
        outbox.clone(),
        close.clone(),
    ));
    let reason = pump(
        opened.follow,
        opened.host_events,
        commands,
        rpc_sender.clone(),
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
async fn pump<F: FrameStream, E: EventStream>(
    mut follow: F,
    mut host_events: Option<E>,
    mut commands: mpsc::Receiver<TransportCommand>,
    rpc_sender: mpsc::Sender<TransportCommand>,
    outbox: &Outbox,
    close: &mut watch::Receiver<bool>,
) -> Option<ClientError> {
    let reason = loop {
        tokio::select! {
            command = commands.recv() => {
                match command {
                    None => break None,
                    Some(command) => {
                        if let Err(full) = rpc_sender.try_send(command) {
                            let error = ClientError::CommandQueueFull;
                            let event = match full.into_inner() {
                                TransportCommand::Prompt { request_id, .. } => {
                                    TransportEvent::CommandFailed {
                                        operation: "prompt submission",
                                        error,
                                        request_id: Some(request_id),
                                    }
                                }
                                TransportCommand::Answer { .. } => TransportEvent::CommandFailed {
                                    operation: "$events/result",
                                    error,
                                    request_id: None,
                                },
                                TransportCommand::Cancel => TransportEvent::CommandFailed {
                                    operation: "session/cancel",
                                    error,
                                    request_id: None,
                                },
                                TransportCommand::GitDiff { request_id, .. } => {
                                    TransportEvent::GitDiff { request_id, result: Err(error) }
                                }
                                TransportCommand::SessionPage { reply, .. } => {
                                    let _ = reply.send(Err(error));
                                    continue;
                                }
                            };
                            if outbox.publish(event, close).await.is_err() {
                                break None;
                            }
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

/// Model discovery can wait on providers while history, Git and approval actions proceed.
async fn run_worker<C: SessionCommands>(
    client: C,
    session_id: String,
    commands: mpsc::Receiver<TransportCommand>,
    outbox: Outbox,
    mut close: watch::Receiver<bool>,
) {
    let mut catalog_close = close.clone();
    let catalog = async {
        let result = client.model_catalog().await;
        let _ = outbox
            .publish(TransportEvent::ModelCatalog(result), &mut catalog_close)
            .await;
    };
    {
        let work = run_commands(&client, &session_id, commands, &outbox, &mut close);
        tokio::pin!(work);
        tokio::select! {
            () = catalog => work.await,
            () = &mut work => {},
        }
    }
    tokio::select! {
        () = client.close() => {}
        () = closed(&mut close) => {}
    }
}

async fn run_commands<C: SessionCommands>(
    client: &C,
    session_id: &str,
    mut commands: mpsc::Receiver<TransportCommand>,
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
        let event =
            match command {
                TransportCommand::Prompt {
                    request_id,
                    text,
                    selection,
                } => Some(
                    submit_prompt(client, session_id, request_id, &text, selection.as_ref()).await,
                ),
                TransportCommand::Answer { request, outcome } => {
                    client.answer(&request, outcome).await.err().map(|error| {
                        TransportEvent::CommandFailed {
                            operation: "$events/result",
                            error,
                            request_id: None,
                        }
                    })
                }
                TransportCommand::Cancel => client.cancel(session_id).await.err().map(|error| {
                    TransportEvent::CommandFailed {
                        operation: "session/cancel",
                        error,
                        request_id: None,
                    }
                }),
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
            };
        if let Some(event) = event
            && outbox.publish(event, close).await.is_err()
        {
            return;
        }
    }
}

async fn submit_prompt<C: SessionCommands>(
    client: &C,
    session_id: &str,
    request_id: String,
    text: &str,
    selection: Option<&ModelSelection>,
) -> TransportEvent {
    match client
        .prompt(session_id, &request_id, text, selection)
        .await
    {
        Ok(admitted_through) => TransportEvent::PromptAccepted {
            request_id,
            admitted_through,
        },
        Err(error) => TransportEvent::CommandFailed {
            operation: if selection.is_some() {
                "workbench/prompt"
            } else {
                "session/prompt"
            },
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
        closed: bool,
    }

    struct FakeCommands {
        state: Arc<Mutex<FakeState>>,
        prompt_error: bool,

        answer_error: bool,
        pending: bool,
    }

    impl FakeCommands {
        fn recording() -> (Self, Arc<Mutex<FakeState>>) {
            let state = Arc::new(Mutex::new(FakeState::default()));
            (
                Self {
                    state: Arc::clone(&state),
                    prompt_error: false,

                    answer_error: false,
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

    impl SessionCommands for FakeCommands {
        async fn model_catalog(&self) -> ClientResult<ModelCatalog> {
            std::future::pending().await
        }

        fn prompt(
            &self,
            _session_id: &str,
            request_id: &str,
            _text: &str,
            _selection: Option<&ModelSelection>,
        ) -> impl std::future::Future<Output = ClientResult<Option<i64>>> + Send {
            self.state
                .lock()
                .expect("fake state")
                .calls
                .push(format!("prompt:{request_id}"));
            let error = self.prompt_error;
            let pending = self.pending;
            async move {
                if pending {
                    std::future::pending::<()>().await;
                }
                if error {
                    Err(ClientError::Protocol("scripted prompt failure"))
                } else {
                    Ok(None)
                }
            }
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
            selection: None,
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
        let (outbox, mut events, _wake) = outbox_channels(8);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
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
                ("$events/result", None),
            ]
        );
        let state = state.lock().expect("fake state");
        assert_eq!(
            state.calls,
            ["prompt:id-1", "prompt:id-2", "answer:event-1"]
        );
        assert!(state.closed, "the worker closes the owned client");
    }

    #[tokio::test]
    async fn worker_returns_git_diff_with_its_request_identity() {
        let (commands, state) = FakeCommands::recording();
        let (command_sender, command_receiver) = mpsc::channel(2);
        let (outbox, mut events, _wake) = outbox_channels(2);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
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
        let (outbox, mut events, _wake) = outbox_channels(2);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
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
        let shutdown_sender = rpc_sender.clone();
        let (outbox, mut events, _wake) = outbox_channels(64);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            FakeCommands::pending(),
            "session-1".to_owned(),
            rpc_receiver,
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
        let (outbox, mut events, _wake) = outbox_channels(2);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            commands,
            "session-1".to_owned(),
            command_receiver,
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
        let shutdown_sender = rpc_sender.clone();
        let (outbox, mut events, _wake) = outbox_channels(64);
        let (_close_sender, close) = watch::channel(false);
        let worker = tokio::spawn(run_worker(
            FakeCommands::pending(),
            "session-1".to_owned(),
            rpc_receiver,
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
}
