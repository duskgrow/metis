//! Private Host lifetime and per-Session transport ownership for the Workbench.

use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    rc::Rc,
    thread,
    time::{Duration, SystemTime},
};

use gpui_kit::{BackgroundExecutor, Context, FocusHandle, SharedString, Task, Window};
use metis::{
    client::{
        ClientError, ClientResult, CommandSubmitAttachment, ConfigurableProvider, CredentialInfo,
        DiscoveredModel, FileReferenceCandidate, GitDiffFileResponse, ImageAttachmentData,
        ImageAttachmentRef, ImageLimitsProjection, ModelDiscoveryRequest, ModelSelection,
        PermissionCatalog, Project, ProjectReadPreview, PromptMode, PromptPart, QueueUpdateAction,
        SessionControlEvent, SessionControlStream, SessionForkResult, SessionQueuedItem,
        SessionSummary, SettingsDescription, SettingsNamespaceView, SettingsPathOp,
        TerminalErrorKind, TransportErrorDisposition, UploadedAttachment, WorkspaceFollowEvent,
        WorkspaceFollowStream, validate_permission_preset,
    },
    runtime::DshSupervisor,
    session_transport::{
        HostConfigError, HostRediscoveryOutcome, LocalHostOwnership, LocalHostRegistry,
        LocalProjectClient, LocalSession, LocalSessionConfig, LocalSessionError, SessionTransport,
        TransportCommand, TransportEvent, WorkspaceDiffOverview,
    },
};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot, watch};

use super::{
    ConnectionState, EffectHandler, EffectResult, ExecutionState, HostAccessState, SessionIntent,
    SessionKey, SessionProjection, Workbench, WorkbenchProjection, bounded_status,
    host_bridge::{
        GitDiffResult, HostCommandCatalogState, HostCommandCompletion, HostPermissionState,
        HostSessionBridge, PromptReceipt, QueueUpdateError,
    },
    host_projection::{HostCommandEntry, HostCompactionEntry, HostUserAttachment},
    is_absolute_host_path,
    restore_state::RestoreStateStore,
    session_catalog::{DEFAULT_MAX_ACTIVE_SESSIONS, LocalSessionUpsert},
    work_bridge::{WorkSpaceTarget, WorkSyncCommand, WorkSyncEvent, WorkSyncWorker},
};
use crate::workbench::identity::{ProjectKey, WorktreeKey};

// Each open Session keeps a transport and an owner subscription to Host events.
const MAX_LOCAL_SESSIONS: usize = DEFAULT_MAX_ACTIVE_SESSIONS;
const RECONNECT_MIN_DELAY: Duration = Duration::from_millis(250);
const RECONNECT_MAX_DELAY: Duration = Duration::from_secs(5);
const CATALOG_EVENT_CAPACITY: usize = 256;
const CATALOG_SEARCH_DEBOUNCE: Duration = Duration::from_millis(120);
const CATALOG_STREAM_MIN_BACKOFF: Duration = Duration::from_millis(250);
const CATALOG_STREAM_MAX_BACKOFF: Duration = Duration::from_secs(5);

/// Process-level Host permission preset catalog state from `permissionPresets/catalog`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(in crate::workbench) enum PermissionCatalogState {
    #[default]
    Loading,
    Ready(Rc<PermissionCatalog>),
    /// Host does not expose `permissionPresets/catalog`; UI hides the control silently.
    Unsupported,
    /// Bounded error copy when reading `permissionPresets/catalog` failed on a live Host.
    Failed(String),
}

/// Generation-guarded state machine for async `permissionPresets/catalog` fetches
/// attached to one `ActiveHost`.
pub(super) struct PermissionCatalogTracker {
    generation: u64,
    endpoint_revision: u64,
    needs_refresh_on_online: bool,
    state: PermissionCatalogState,
    task: Option<Task<()>>,
}

impl PermissionCatalogTracker {
    pub(super) fn new(endpoint_revision: u64) -> Self {
        Self {
            generation: 0,
            endpoint_revision,
            needs_refresh_on_online: false,
            state: PermissionCatalogState::Loading,
            task: None,
        }
    }

    pub(super) fn state(&self) -> PermissionCatalogState {
        self.state.clone()
    }

    pub(super) fn begin_fetch(&mut self, endpoint_revision: u64) -> (u64, bool) {
        self.generation = self.generation.wrapping_add(1);
        self.needs_refresh_on_online = false;
        let revision_changed = self.endpoint_revision != endpoint_revision;
        self.endpoint_revision = endpoint_revision;
        let state_changed =
            if revision_changed || matches!(self.state, PermissionCatalogState::Failed(_)) {
                let changed = self.state != PermissionCatalogState::Loading;
                self.state = PermissionCatalogState::Loading;
                changed
            } else {
                false
            };
        (self.generation, state_changed)
    }

    fn set_task(&mut self, generation: u64, task: Task<()>) -> Option<Task<()>> {
        if self.generation == generation {
            self.task.replace(task)
        } else {
            None
        }
    }

    pub(super) fn finish_fetch(
        &mut self,
        generation: u64,
        result: Result<PermissionCatalog, HostConfigError>,
    ) -> bool {
        if generation != self.generation {
            return false;
        }
        self.task = None;
        self.state = match result {
            Ok(catalog) => PermissionCatalogState::Ready(Rc::new(catalog)),
            Err(error) if error.is_endpoint_unsupported() => PermissionCatalogState::Unsupported,
            Err(error) => PermissionCatalogState::Failed(format_permission_catalog_error(&error)),
        };
        true
    }

    pub(super) fn note_reconnect_pending(&mut self) {
        self.needs_refresh_on_online = true;
    }

    pub(super) fn should_refresh_on_online(&self, endpoint_revision: u64) -> bool {
        self.needs_refresh_on_online
            || self.endpoint_revision != endpoint_revision
            || matches!(self.state, PermissionCatalogState::Failed(_))
    }
}

#[cfg(test)]
thread_local! {
    pub(super) static COLD_START_RESULTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[derive(Clone)]
pub(super) struct ColdStartTarget {
    pub(super) config: LocalSessionConfig,
    registry: LocalHostRegistry,
}

#[derive(Clone, Debug)]
enum StartupRecoveryTarget {
    ColdStart,
    InitialSession {
        key: SessionKey,
        project_title: String,
        observed_revision: u64,
        needs_rediscover: bool,
    },
}

/// Recoverable cold-start or initial-session failure surfaced in the empty shell
/// until the user retries or a Session snapshot lands.
#[derive(Clone, Debug)]
pub(super) struct StartupRecoveryState {
    pub(super) message: SharedString,
    pub(super) terminal: bool,
    target: StartupRecoveryTarget,
}

impl StartupRecoveryState {
    pub(super) const fn status_label(&self) -> &'static str {
        if self.terminal {
            "Host connection stopped"
        } else {
            "Host unavailable"
        }
    }

    pub(super) const fn action_label(&self) -> &'static str {
        if self.terminal { "Reconnect" } else { "Retry" }
    }
}

/// Per-Session recovery state owned by `ActiveSession` so attribution and
/// manual recovery actions survive Session switches.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum SessionRecoveryState {
    Reconnecting {
        message: SharedString,
        attempt: u32,
        in_flight: bool,
        needs_rediscover: bool,
    },
    Rediscovering {
        message: SharedString,
    },
    Terminal {
        kind: Option<TerminalErrorKind>,
        message: SharedString,
    },
}

impl SessionRecoveryState {
    pub(super) const fn status_label(&self) -> &'static str {
        match self {
            Self::Reconnecting { .. } => "Session offline · Reconnecting",
            Self::Rediscovering { .. } => "Session offline · Rediscovering Host",
            Self::Terminal { .. } => "Session offline · Reconnect required",
        }
    }

    pub(super) fn message(&self) -> &SharedString {
        match self {
            Self::Reconnecting { message, .. }
            | Self::Rediscovering { message }
            | Self::Terminal { message, .. } => message,
        }
    }

    pub(super) const fn action_label(&self) -> &'static str {
        match self {
            Self::Reconnecting {
                in_flight: true, ..
            } => "Reconnecting…",
            Self::Reconnecting {
                in_flight: false, ..
            } => "Retry now",
            Self::Rediscovering { .. } => "Rediscovering…",
            Self::Terminal { .. } => "Reconnect",
        }
    }

    pub(super) const fn is_busy(&self) -> bool {
        matches!(
            self,
            Self::Reconnecting {
                in_flight: true,
                ..
            } | Self::Rediscovering { .. }
        )
    }

    #[cfg(test)]
    pub(super) const fn is_terminal(&self) -> bool {
        matches!(self, Self::Terminal { .. })
    }
}

pub(super) struct ActiveSession {
    pub(super) transport: SessionTransport,
    pub(super) bridge: HostSessionBridge,
    // Authenticated transport access can recover before its fresh Session snapshot.
    connection: ConnectionState,
    // Endpoint revision observed when `transport` was spawned, so concurrent
    // Session rediscoveries coalesce cleanly via `rediscover_if_stale`.
    observed_revision: u64,
    pub(super) recovery: Option<SessionRecoveryState>,
    close_handled: bool,
    pump: Option<Task<()>>,
    pub(super) reconnect: Option<Task<()>>,
    older_page_task: Option<Task<()>>,
    reconnect_attempt: u32,
}

impl ActiveSession {
    #[cfg(test)]
    pub(super) fn replace_bridge_for_test(&mut self, bridge: HostSessionBridge) {
        // Scripted transport events must not race an already scheduled reconnect.
        self.reconnect = None;
        self.older_page_task = None;
        self.close_handled = false;
        self.recovery = None;
        self.reconnect_attempt = 0;
        self.bridge = bridge;
    }
}

impl Drop for ActiveSession {
    fn drop(&mut self) {
        self.pump.take();
        self.reconnect.take();
        self.older_page_task.take();
        self.transport.close_and_join();
    }
}

enum CatalogStreamEvent {
    SessionList(Vec<SessionSummary>),
    Workspace(WorkspaceFollowEvent),
    Control(SessionControlEvent),
    HostRediscovered {
        ownership: LocalHostOwnership,
        revision: u64,
    },
}

pub(super) struct CatalogWorker {
    revision: u64,
    shutdown: Option<watch::Sender<bool>>,
    pump: Option<Task<()>>,
    thread: Option<thread::JoinHandle<()>>,
}

impl CatalogWorker {
    fn request_close(&mut self) {
        self.pump.take();
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(true);
        }
    }

    fn close_and_join(&mut self) {
        self.request_close();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for CatalogWorker {
    fn drop(&mut self) {
        self.close_and_join();
    }
}

pub(super) struct WorkWorkerHandle {
    revision: u64,
    worker: WorkSyncWorker,
    pump: Option<Task<()>>,
}

impl WorkWorkerHandle {
    fn request_close(&mut self) {
        self.pump.take();
        self.worker.request_close();
    }
}

impl Drop for WorkWorkerHandle {
    fn drop(&mut self) {
        self.request_close();
        self.worker.shutdown();
    }
}

pub(super) struct ActiveHost {
    catalog_instance_token: Rc<()>,
    pub(super) local: LocalSession,
    pub(super) sessions: Rc<RefCell<BTreeMap<SessionKey, ActiveSession>>>,
    pub(super) catalog: RefCell<Option<CatalogWorker>>,
    pub(super) work: RefCell<Option<WorkWorkerHandle>>,
    pub(super) permission_catalog: RefCell<PermissionCatalogTracker>,
}

impl ActiveHost {
    pub(super) fn start_or_restart_catalog(
        &self,
        window: &mut Window,
        cx: &mut Context<Workbench>,
    ) {
        let client = self.local.project_client();
        let revision = client.endpoint_revision();
        let needs_restart = self
            .catalog
            .borrow()
            .as_ref()
            .is_none_or(|worker| worker.revision != revision);
        if !needs_restart {
            return;
        }
        let worker = spawn_catalog_worker(client, revision, window, cx);
        let replaced = self.catalog.borrow_mut().replace(worker);
        drop(replaced);
    }

    pub(super) fn start_or_restart_work(
        &self,
        initial_target: WorkSpaceTarget,
        window: &mut Window,
        cx: &mut Context<Workbench>,
    ) {
        let client = self.local.project_client();
        let revision = client.endpoint_revision();
        let needs_restart = self
            .work
            .borrow()
            .as_ref()
            .is_none_or(|worker| worker.revision != revision);
        if !needs_restart {
            return;
        }
        let worker = spawn_work_worker(client, revision, initial_target, window, cx);
        let replaced = self.work.borrow_mut().replace(worker);
        drop(replaced);
    }

    pub(super) fn send_work_command(&self, command: WorkSyncCommand) -> bool {
        self.work
            .borrow()
            .as_ref()
            .is_some_and(|handle| handle.worker.send(command))
    }

    pub(super) fn connection(&self) -> ConnectionState {
        if self
            .sessions
            .borrow()
            .values()
            .any(|session| session.connection == ConnectionState::Online)
        {
            ConnectionState::Online
        } else {
            ConnectionState::Offline
        }
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn client(&self) -> LocalProjectClient {
        self.local.project_client()
    }

    /// Snapshot of the Host-level `permissionPresets/catalog` state.
    pub(super) fn permission_catalog_state(&self) -> PermissionCatalogState {
        self.permission_catalog.borrow().state()
    }

    /// Snapshot of one active Session's permission projection and switch state.
    pub(super) fn session_permission_state(&self, key: &SessionKey) -> HostPermissionState {
        self.sessions
            .borrow()
            .get(key)
            .map_or_else(HostPermissionState::default, |active| {
                active.bridge.permission_state()
            })
    }

    /// Queue `/permission <preset>` onto one active Session's transport bridge.
    pub(super) fn set_permission_preset(&self, key: &SessionKey, preset: String) -> EffectResult {
        let mut sessions = self.sessions.borrow_mut();
        let Some(active) = sessions.get_mut(key) else {
            return EffectResult::Unavailable;
        };
        active.bridge.set_permission_preset(preset)
    }

    /// Snapshot of one active Session's slash-command catalog state (`commands/list`).
    #[allow(dead_code)] // Consumed by Workbench helpers and Composer slash-command menu.
    pub(super) fn session_command_catalog_state(
        &self,
        key: &SessionKey,
    ) -> HostCommandCatalogState {
        self.sessions
            .borrow()
            .get(key)
            .map_or(HostCommandCatalogState::Cold, |active| {
                active.bridge.command_catalog_state()
            })
    }

    /// Snapshot of one active Session's projected durable slash-command entries.
    #[allow(dead_code)] // Consumed by Workbench helpers and timeline command cards.
    pub(super) fn session_command_entries(&self, key: &SessionKey) -> Vec<HostCommandEntry> {
        self.sessions
            .borrow()
            .get(key)
            .map_or_else(Vec::new, |active| active.bridge.command_entries())
    }

    /// Snapshot of one active Session's projected durable context-compaction entries.
    #[allow(dead_code)] // Consumed by Workbench helpers and timeline compaction cards.
    pub(super) fn session_compaction_entries(&self, key: &SessionKey) -> Vec<HostCompactionEntry> {
        self.sessions
            .borrow()
            .get(key)
            .map_or_else(Vec::new, |active| active.bridge.compaction_entries())
    }

    /// True while one active Session has a `Running` durable compaction entry.
    #[allow(dead_code)] // Consumed by Workbench helpers and composer maintenance gating.
    pub(super) fn session_has_active_compaction(&self, key: &SessionKey) -> bool {
        self.sessions
            .borrow()
            .get(key)
            .is_some_and(|active| active.bridge.has_active_compaction())
    }

    /// Snapshot of one active Session's Host-projected `imageLimits`.
    #[allow(dead_code)] // Consumed by Workbench helpers and Composer attachment intake.
    pub(super) fn session_image_limits(&self, key: &SessionKey) -> Option<ImageLimitsProjection> {
        self.sessions
            .borrow()
            .get(key)
            .and_then(|active| active.bridge.image_limits())
    }

    /// Snapshot of one active Session's projected durable user-message attachments.
    #[allow(dead_code)] // Consumed by Workbench helpers and timeline user attachment rendering.
    pub(super) fn session_user_attachments(
        &self,
        key: &SessionKey,
    ) -> BTreeMap<String, Vec<HostUserAttachment>> {
        self.sessions
            .borrow()
            .get(key)
            .map_or_else(BTreeMap::new, |active| {
                active.bridge.user_message_attachments()
            })
    }

    /// Submit a multi-part prompt onto one active Session's transport bridge.
    #[allow(dead_code)] // Consumed by Workbench helpers and Composer attachment submission.
    pub(super) fn prompt_session_parts(
        &self,
        key: &SessionKey,
        request_id: String,
        parts: Vec<PromptPart>,
        mode: PromptMode,
    ) -> EffectResult {
        let mut sessions = self.sessions.borrow_mut();
        let Some(active) = sessions.get_mut(key) else {
            return EffectResult::Unavailable;
        };
        active
            .bridge
            .prompt_parts_with_mode(request_id, parts, mode)
    }

    /// Execute one generic slash command on an active Session's transport bridge.
    #[allow(dead_code)] // Consumed by Workbench helpers and Composer slash-command dispatch.
    pub(super) fn execute_session_slash_command(
        &self,
        key: &SessionKey,
        line: String,
        attachments: Vec<CommandSubmitAttachment>,
    ) -> Result<u64, EffectResult> {
        let mut sessions = self.sessions.borrow_mut();
        let Some(active) = sessions.get_mut(key) else {
            return Err(EffectResult::Unavailable);
        };
        active.bridge.execute_slash_command(line, attachments)
    }

    /// Request cancellation of an in-flight slash command on an active Session's bridge.
    #[allow(dead_code)] // Consumed by Workbench helpers and Composer slash-command cancellation.
    pub(super) fn cancel_session_slash_command(
        &self,
        key: &SessionKey,
        request_id: u64,
    ) -> EffectResult {
        let mut sessions = self.sessions.borrow_mut();
        let Some(active) = sessions.get_mut(key) else {
            return EffectResult::Unavailable;
        };
        active.bridge.cancel_slash_command(request_id)
    }

    /// Request a fresh `commands/list` snapshot on one active Session's bridge.
    #[allow(dead_code)] // Consumed by Workbench helpers and Composer slash-command refresh.
    pub(super) fn refresh_session_commands(&self, key: &SessionKey) {
        let mut sessions = self.sessions.borrow_mut();
        if let Some(active) = sessions.get_mut(key) {
            active.bridge.refresh_commands();
        }
    }

    /// In-flight local slash-command invocations for one active Session.
    #[allow(dead_code)] // Consumed by Workbench helpers and Composer slash-command UI.
    pub(super) fn session_in_flight_slash_commands(&self, key: &SessionKey) -> Vec<(u64, String)> {
        self.sessions
            .borrow()
            .get(key)
            .map_or_else(Vec::new, |active| active.bridge.in_flight_slash_commands())
    }

    /// Drain settled slash-command completions for one active Session.
    #[allow(dead_code)] // Consumed by Workbench helpers and Composer slash-command UI.
    pub(super) fn take_session_slash_command_completions(
        &self,
        key: &SessionKey,
    ) -> Vec<HostCommandCompletion> {
        let mut sessions = self.sessions.borrow_mut();
        let Some(active) = sessions.get_mut(key) else {
            return Vec::new();
        };
        active.bridge.take_slash_command_completions()
    }

    /// Ask every live Session bridge owned by this window to re-read the Host
    /// model catalog without reconnecting. Returns the number of local bridges notified.
    #[allow(dead_code)] // Invoked after Host-scoped saves and by broadcast_model_catalog_refresh.
    pub(super) fn broadcast_local_model_catalog_refresh(&self) -> usize {
        let mut notified = 0;
        for active in self.sessions.borrow_mut().values_mut() {
            if active.bridge.request_model_catalog_refresh() {
                notified += 1;
            }
        }
        notified
    }

    /// Ask every live Session bridge on this Host — both in this window and in
    /// any other window sharing the same `SharedHost` — to re-read the Host model
    /// catalog without reconnecting. Returns the number of local bridges notified.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn broadcast_model_catalog_refresh(&self) -> usize {
        self.local.project_client().notify_model_catalog_refresh();
        self.broadcast_local_model_catalog_refresh()
    }

    /// Describe Host settings namespaces (`settings/describe`).
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::describe_host_settings` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn describe_settings(&self) -> Result<SettingsDescription, HostConfigError> {
        self.client().describe_settings()
    }

    /// Merge `patch` into one Host settings namespace (`settings/update`) and
    /// refresh model catalogs across this window and any sibling windows sharing the Host.
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::update_host_settings` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn update_settings(
        &self,
        ns: &str,
        patch: Value,
        expected_revision: Option<u64>,
    ) -> Result<SettingsNamespaceView, HostConfigError> {
        let updated = self
            .client()
            .update_settings(ns, patch, expected_revision)?;
        // `LocalProjectClient::update_settings` already notified sibling windows via the
        // Host-scoped watch channel; notify this window's local bridges directly too.
        self.broadcast_local_model_catalog_refresh();
        Ok(updated)
    }

    /// Apply path-addressed edits to one Host settings namespace (`settings/mutate`) and
    /// refresh model catalogs across this window and any sibling windows sharing the Host.
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::mutate_host_settings` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn mutate_settings(
        &self,
        ns: &str,
        ops: &[SettingsPathOp],
        expected_revision: Option<u64>,
    ) -> Result<SettingsNamespaceView, HostConfigError> {
        let updated = self.client().mutate_settings(ns, ops, expected_revision)?;
        self.broadcast_local_model_catalog_refresh();
        Ok(updated)
    }

    /// Describe masked metadata for Host credential references (`credentials/describe`).
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::describe_host_credentials` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn describe_credentials(
        &self,
        refs: &[&str],
    ) -> Result<HashMap<String, CredentialInfo>, HostConfigError> {
        self.client().describe_credentials(refs)
    }

    /// Store one API key reference in the Host credential store (`credentials/set`) and
    /// refresh model catalogs across this window and any sibling windows sharing the Host.
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::set_host_credential` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn set_credential(
        &self,
        reference: &str,
        value: &str,
    ) -> Result<(), HostConfigError> {
        self.client().set_credential(reference, value)?;
        self.broadcast_local_model_catalog_refresh();
        Ok(())
    }

    /// Remove one stored API key reference from the Host credential store (`credentials/unset`)
    /// and refresh model catalogs across this window and any sibling windows sharing the Host.
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::unset_host_credential` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn unset_credential(&self, reference: &str) -> Result<(), HostConfigError> {
        self.client().unset_credential(reference)?;
        self.broadcast_local_model_catalog_refresh();
        Ok(())
    }

    /// List declared configurable LLM providers on the Host (`llm/listConfigurableProviders`).
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::list_configurable_providers` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn list_configurable_providers(
        &self,
    ) -> Result<Vec<ConfigurableProvider>, HostConfigError> {
        self.client().list_configurable_providers()
    }

    /// Discover candidate models from a draft provider endpoint (`llm/discoverModels`).
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::discover_host_models` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn discover_models(
        &self,
        settings_ns: &str,
        request: &ModelDiscoveryRequest,
    ) -> Result<Vec<DiscoveredModel>, HostConfigError> {
        self.client().discover_models(settings_ns, request)
    }

    fn effect_handler(&self) -> EffectHandler {
        let sessions = Rc::downgrade(&self.sessions);
        Rc::new(RefCell::new(move |intent| {
            let key = match &intent {
                SessionIntent::SelectModel { session, .. }
                | SessionIntent::SelectPermissionPreset { session, .. }
                | SessionIntent::Send { session, .. }
                | SessionIntent::SendParts { session, .. }
                | SessionIntent::EditQueued { session, .. }
                | SessionIntent::RemoveQueued { session, .. }
                | SessionIntent::SteerQueued { session, .. }
                | SessionIntent::Cancel { session, .. }
                | SessionIntent::CancelAndClearQueue { session, .. }
                | SessionIntent::ExecuteSlashCommand { session, .. }
                | SessionIntent::CancelSlashCommand { session, .. }
                | SessionIntent::RefreshSlashCommands { session }
                | SessionIntent::StandaloneApproval { session, .. }
                | SessionIntent::DismissStandaloneApproval { session, .. } => session,
                SessionIntent::Approval { call, .. } => &call.session,
                SessionIntent::GitDiff { origin, .. } => origin,
            };
            let Some(sessions) = sessions.upgrade() else {
                return EffectResult::Unavailable;
            };
            let mut sessions = sessions.borrow_mut();
            let Some(session) = sessions.get_mut(key) else {
                return EffectResult::Unavailable;
            };
            session.bridge.record(intent)
        }))
    }

    #[allow(clippy::too_many_arguments)]
    fn follow(
        &self,
        project_title: &str,
        key: SessionKey,
        previous_generation: u64,
        reconnect_attempt: u32,
        recovery: Option<SessionRecoveryState>,
        window: &mut Window,
        cx: &mut Context<Workbench>,
    ) {
        let client = self.local.project_client();
        let observed_revision = client.endpoint_revision();
        let mut transport = client.spawn_transport(&key.session_id);
        let events = transport.take_events().expect("new transport events");
        let mut wake = transport.take_wake().expect("new transport wake");
        let commands = transport.commands();
        let session = key.clone();
        let pump = cx.spawn_in(window, async move |this, cx| {
            loop {
                #[cfg(not(test))]
                let awake = wake.recv().await.is_some();
                #[cfg(test)]
                let awake = {
                    // The deterministic GPUI scheduler cannot receive cross-thread wakes.
                    cx.background_executor()
                        .timer(std::time::Duration::from_millis(5))
                        .await;
                    !matches!(
                        wake.try_recv(),
                        Err(tokio::sync::mpsc::error::TryRecvError::Disconnected)
                    )
                };
                // A stopped worker can close the channel without a terminal
                // event; drain once more so the UI can publish Offline.
                if this
                    .update_in(cx, |this, window, cx| {
                        this.drain_session(&session, window, cx);
                    })
                    .is_err()
                    || !awake
                {
                    break;
                }
            }
        });
        let replaced = {
            let mut sessions = self.sessions.borrow_mut();
            let bridge = follow_bridge_from_previous(
                sessions.get_mut(&key).map(|active| &mut active.bridge),
                key.clone(),
                project_title.to_owned(),
                previous_generation,
                commands,
                events,
            );
            sessions.insert(
                key,
                ActiveSession {
                    transport,
                    bridge,
                    connection: ConnectionState::Offline,
                    observed_revision,
                    recovery,
                    close_handled: false,
                    pump: Some(pump),
                    reconnect: None,
                    older_page_task: None,
                    reconnect_attempt,
                },
            )
        };
        drop(replaced);
    }
}

/// Build a replacement bridge for a Session, carrying any undismissed user
/// questions from the prior bridge as `Offline` until the new connection
/// transitions them to `Stale`, and preserving retained job output buffers so
/// re-following after reconnect resumes from `next_offset`.
pub(super) fn follow_bridge_from_previous(
    previous: Option<&mut HostSessionBridge>,
    key: SessionKey,
    project_title: String,
    previous_generation: u64,
    commands: mpsc::Sender<TransportCommand>,
    events: mpsc::Receiver<TransportEvent>,
) -> HostSessionBridge {
    let mut bridge =
        HostSessionBridge::new(key, project_title, previous_generation, commands, events);
    if let Some(previous) = previous {
        bridge.carry_standalone_approvals_from(previous);
        bridge.carry_user_questions_from(previous);
        bridge.carry_job_outputs_from(previous);
    }
    bridge
}

impl Drop for ActiveHost {
    fn drop(&mut self) {
        // Cancel all UI pumps and signal every worker before joining any of them.
        self.permission_catalog.get_mut().task.take();
        if let Some(catalog) = self.catalog.get_mut().as_mut() {
            catalog.request_close();
        }
        if let Some(work) = self.work.get_mut().as_mut() {
            work.request_close();
        }
        let mut sessions = self.sessions.borrow_mut();
        for session in sessions.values_mut() {
            session.pump.take();
            session.older_page_task.take();
            session.transport.request_close();
        }
        self.catalog.get_mut().take();
        self.work.get_mut().take();
        sessions.clear();
        if let Err(error) = self.local.shutdown() {
            tracing::warn!(%error, "failed to stop the local Workbench Host");
        }
    }
}

pub(super) enum ProjectOpen {
    Idle(Option<SharedString>),
    Opening {
        // Auto-selection is owned by the initiating control. Navigation or
        // moving focus elsewhere leaves the new Session in the sidebar.
        focus: Option<FocusHandle>,
        following: Option<SessionKey>,
    },
}

impl Default for ProjectOpen {
    fn default() -> Self {
        Self::Idle(None)
    }
}

fn catalog_backoff(attempt: u32) -> Duration {
    CATALOG_STREAM_MIN_BACKOFF
        .saturating_mul(1 << attempt.min(5))
        .min(CATALOG_STREAM_MAX_BACKOFF)
}

async fn send_catalog_event(
    events: &mpsc::Sender<CatalogStreamEvent>,
    wake: &mpsc::Sender<()>,
    shutdown: &mut watch::Receiver<bool>,
    event: CatalogStreamEvent,
) -> bool {
    tokio::select! {
        biased;
        _ = shutdown.changed() => false,
        result = events.send(event) => {
            if result.is_err() {
                return false;
            }
            let _ = wake.try_send(());
            true
        }
    }
}

async fn sleep_or_shutdown(delay: Duration, shutdown: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        biased;
        _ = shutdown.changed() => false,
        () = tokio::time::sleep(delay) => true,
    }
}

fn spawn_catalog_worker(
    client: LocalProjectClient,
    revision: u64,
    window: &mut Window,
    cx: &mut Context<Workbench>,
) -> CatalogWorker {
    let (event_tx, event_rx) = mpsc::channel(CATALOG_EVENT_CAPACITY);
    let (wake_tx, mut wake_rx) = mpsc::channel(1);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let pump_events = Rc::new(RefCell::new(event_rx));
    let pump = cx.spawn_in(window, async move |this, cx| {
        loop {
            #[cfg(not(test))]
            let awake = wake_rx.recv().await.is_some();
            #[cfg(test)]
            let awake = {
                cx.background_executor()
                    .timer(Duration::from_millis(5))
                    .await;
                !matches!(
                    wake_rx.try_recv(),
                    Err(tokio::sync::mpsc::error::TryRecvError::Disconnected)
                )
            };
            if this
                .update(cx, |this, cx| {
                    this.drain_catalog_events(&pump_events, cx);
                })
                .is_err()
                || !awake
            {
                break;
            }
        }
    });
    let thread = thread::Builder::new()
        .name("metis-catalog-sync".to_owned())
        .spawn(move || {
            let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            else {
                return;
            };
            runtime.block_on(run_catalog_sync(client, event_tx, wake_tx, shutdown_rx));
        })
        .ok();
    CatalogWorker {
        revision,
        shutdown: Some(shutdown_tx),
        pump: Some(pump),
        thread,
    }
}

fn spawn_work_worker(
    client: LocalProjectClient,
    revision: u64,
    initial_target: WorkSpaceTarget,
    window: &mut Window,
    cx: &mut Context<Workbench>,
) -> WorkWorkerHandle {
    let (worker, event_rx, mut wake_rx) = WorkSyncWorker::spawn(client, initial_target);
    let pump_events = Rc::new(RefCell::new(event_rx));
    let pump = cx.spawn_in(window, async move |this, cx| {
        loop {
            #[cfg(not(test))]
            let awake = wake_rx.recv().await.is_some();
            #[cfg(test)]
            let awake = {
                cx.background_executor()
                    .timer(Duration::from_millis(5))
                    .await;
                !matches!(
                    wake_rx.try_recv(),
                    Err(tokio::sync::mpsc::error::TryRecvError::Disconnected)
                )
            };
            if this
                .update(cx, |this, cx| {
                    this.drain_work_events(&pump_events, cx);
                })
                .is_err()
                || !awake
            {
                break;
            }
        }
    });
    WorkWorkerHandle {
        revision,
        worker,
        pump: Some(pump),
    }
}

enum CatalogCycleOutcome {
    Shutdown,
    Disconnected(Option<ClientError>),
}

async fn run_catalog_sync(
    client: LocalProjectClient,
    events: mpsc::Sender<CatalogStreamEvent>,
    wake: mpsc::Sender<()>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut attempt = 0u32;
    loop {
        if *shutdown.borrow() {
            return;
        }
        let observed_revision = client.endpoint_revision();
        let error = match run_catalog_connection_cycle(
            &client,
            &events,
            &wake,
            &mut shutdown,
            &mut attempt,
        )
        .await
        {
            CatalogCycleOutcome::Shutdown => return,
            CatalogCycleOutcome::Disconnected(error) => error,
        };
        if matches!(
            error.as_ref().map(ClientError::classify),
            Some(TransportErrorDisposition::RediscoverHost)
        ) {
            let rediscover_client = client.clone();
            let rediscovered = tokio::select! {
                biased;
                _ = shutdown.changed() => return,
                result = tokio::task::spawn_blocking(move || {
                    rediscover_client.rediscover_if_stale(observed_revision)
                }) => result,
            };
            match rediscovered {
                Ok(Ok(outcome)) => {
                    if !send_catalog_event(
                        &events,
                        &wake,
                        &mut shutdown,
                        CatalogStreamEvent::HostRediscovered {
                            ownership: outcome.ownership,
                            revision: outcome.revision,
                        },
                    )
                    .await
                    {
                        return;
                    }
                    if outcome.endpoint_changed {
                        attempt = 0;
                        continue;
                    }
                }
                Ok(Err(err)) if err.is_terminal() => return,
                Ok(Err(_)) | Err(_) => {}
            }
        }
        if !sleep_or_shutdown(catalog_backoff(attempt), &mut shutdown).await {
            return;
        }
        attempt = attempt.saturating_add(1);
    }
}

async fn run_catalog_connection_cycle(
    client: &LocalProjectClient,
    events: &mpsc::Sender<CatalogStreamEvent>,
    wake: &mpsc::Sender<()>,
    shutdown: &mut watch::Receiver<bool>,
    attempt: &mut u32,
) -> CatalogCycleOutcome {
    let dsh_client = match tokio::select! {
        biased;
        _ = shutdown.changed() => return CatalogCycleOutcome::Shutdown,
        result = client.connect_client() => result,
    } {
        Ok(connected) => connected,
        Err(error) => return CatalogCycleOutcome::Disconnected(Some(error)),
    };
    let opened = tokio::select! {
        biased;
        _ = shutdown.changed() => {
            let _ = dsh_client.close().await;
            return CatalogCycleOutcome::Shutdown;
        }
        result = async {
            tokio::try_join!(
                dsh_client.list_sessions(),
                dsh_client.follow_workspaces(),
                dsh_client.control_sessions(),
            )
        } => result,
    };
    let (sessions, mut workspaces, mut controls) = match opened {
        Ok(opened) => opened,
        Err(error) => {
            let _ = dsh_client.close().await;
            return CatalogCycleOutcome::Disconnected(Some(error));
        }
    };
    *attempt = 0;
    let outcome = if send_catalog_event(
        events,
        wake,
        shutdown,
        CatalogStreamEvent::SessionList(sessions),
    )
    .await
    {
        pump_catalog_streams(&mut workspaces, &mut controls, events, wake, shutdown).await
    } else {
        CatalogCycleOutcome::Shutdown
    };
    workspaces.cancel();
    controls.cancel();
    let _ = dsh_client.close().await;
    outcome
}

async fn pump_catalog_streams(
    workspaces: &mut WorkspaceFollowStream,
    controls: &mut SessionControlStream,
    events: &mpsc::Sender<CatalogStreamEvent>,
    wake: &mpsc::Sender<()>,
    shutdown: &mut watch::Receiver<bool>,
) -> CatalogCycleOutcome {
    loop {
        if *shutdown.borrow() {
            return CatalogCycleOutcome::Shutdown;
        }
        tokio::select! {
            _ = shutdown.changed() => return CatalogCycleOutcome::Shutdown,
            frame = workspaces.next() => match frame {
                Ok(Some(event)) => {
                    if !send_catalog_event(
                        events,
                        wake,
                        shutdown,
                        CatalogStreamEvent::Workspace(event),
                    )
                    .await
                    {
                        return CatalogCycleOutcome::Shutdown;
                    }
                }
                Ok(None) => return CatalogCycleOutcome::Disconnected(None),
                Err(error) => return CatalogCycleOutcome::Disconnected(Some(error)),
            },
            frame = controls.next() => match frame {
                Ok(Some(event)) => {
                    if !send_catalog_event(
                        events,
                        wake,
                        shutdown,
                        CatalogStreamEvent::Control(event),
                    )
                    .await
                    {
                        return CatalogCycleOutcome::Shutdown;
                    }
                }
                Ok(None) => return CatalogCycleOutcome::Disconnected(None),
                Err(error) => return CatalogCycleOutcome::Disconnected(Some(error)),
            },
        }
    }
}

fn reconnect_delay(attempt: u32) -> Duration {
    RECONNECT_MIN_DELAY
        .saturating_mul(1 << attempt.min(5))
        .min(RECONNECT_MAX_DELAY)
}

fn session_key(host_id: &str, project: &Project, session_id: impl Into<String>) -> SessionKey {
    SessionKey::new(
        WorktreeKey::new(ProjectKey::new(host_id, &project.project_id), &project.path),
        session_id,
    )
}

async fn await_older_page_reply(
    #[cfg_attr(not(test), allow(unused_mut))] mut receiver: oneshot::Receiver<ClientResult<Value>>,
    #[allow(unused_variables)] executor: &BackgroundExecutor,
) -> ClientResult<Value> {
    #[cfg(not(test))]
    {
        receiver.await.unwrap_or(Err(ClientError::ConnectionClosed))
    }
    #[cfg(test)]
    {
        // The deterministic GPUI test scheduler cannot receive cross-thread wakes
        // from the dedicated tokio transport worker, matching `ActiveHost::follow`.
        loop {
            match receiver.try_recv() {
                Ok(result) => return result,
                Err(oneshot::error::TryRecvError::Closed) => {
                    return Err(ClientError::ConnectionClosed);
                }
                Err(oneshot::error::TryRecvError::Empty) => {
                    executor.timer(Duration::from_millis(5)).await;
                }
            }
        }
    }
}

impl Workbench {
    #[cfg(test)]
    pub(crate) fn cold_start(
        config: LocalSessionConfig,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        Self::cold_start_shared(config, &LocalHostRegistry::default(), window, cx)
    }

    pub(crate) fn cold_start_shared(
        config: LocalSessionConfig,
        registry: &LocalHostRegistry,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let host_id = config.host_id();
        let effects: EffectHandler = Rc::new(RefCell::new(|_| EffectResult::Unavailable));
        let mut this = Self::new_with_host_id(
            WorkbenchProjection::default(),
            host_id.clone(),
            &effects,
            1.0,
            window,
            cx,
        );
        let restore_store = RestoreStateStore::for_host(
            &config.local_state_root,
            &host_id,
            Rc::new(SystemTime::now),
        );
        this.seed_restore_state(restore_store);
        this.cold_start = Some(ColdStartTarget {
            config: config.clone(),
            registry: registry.clone(),
        });
        let view = cx.weak_entity();
        let window_id = window.window_handle().window_id();
        this.close_subscription = Some(cx.on_window_closed(move |cx, closed_id| {
            if closed_id == window_id {
                let _ = view.update(cx, |this, cx| {
                    this.persist_restore_state_now(cx);
                    this.host.take();
                });
            }
        }));
        this.quit_subscription = Some(cx.on_app_quit(|this, cx| {
            this.persist_restore_state_now(cx);
            this.host.take();
            async {}
        }));
        this.begin_cold_start(config, registry, window, cx);
        this
    }

    fn begin_cold_start(
        &mut self,
        config: LocalSessionConfig,
        registry: &LocalHostRegistry,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.cold_start_attempt = self.cold_start_attempt.wrapping_add(1);
        let attempt = self.cold_start_attempt;
        self.host_access = Some(HostAccessState::Starting);
        self.startup_recovery = None;
        self.startup_retry_in_flight = false;
        self.status_notice = Some(if let Some(remote) = config.target.remote() {
            bounded_status(format!("Connecting to remote Host ({})…", remote.target))
        } else {
            "Discovering or starting the local Host…".into()
        });
        // Reserve the current owner before crossing to the background executor;
        // closing this window cancels the reservation through the same slot lock.
        let start = LocalSession::prepare_shared(&config, registry);
        cx.spawn_in(window, async move |this, cx| {
            let prepared = match start {
                Ok(start) => {
                    cx.background_executor()
                        .spawn(async move {
                            LocalSession::start_prepared(&DshSupervisor::system(), &config, start)
                        })
                        .await
                }
                Err(error) => Err(error),
            };
            #[cfg(test)]
            COLD_START_RESULTS.with(|count| count.set(count.get() + 1));
            let _ = this.update_in(cx, |this, window, cx| {
                if this.cold_start_attempt == attempt {
                    this.attach_local(prepared, window, cx);
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn attach_local(
        &mut self,
        prepared: Result<LocalSession, LocalSessionError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let local = match prepared {
            Ok(local) => local,
            Err(error) => {
                let terminal = error.is_terminal();
                let attribution = error.user_message();
                let remote_target = self
                    .cold_start
                    .as_ref()
                    .and_then(|target| target.config.target.remote())
                    .map(|remote| remote.target.clone());
                self.host_access = Some(match remote_target {
                    Some(target) => HostAccessState::OfflineRemote(target),
                    None => HostAccessState::Offline(None),
                });
                self.status_notice = Some(bounded_status(if self.is_remote_host() {
                    format!("Remote Host connection failed: {attribution}")
                } else {
                    format!("Local Host startup failed: {attribution}")
                }));
                self.startup_recovery = Some(StartupRecoveryState {
                    message: bounded_status(attribution),
                    terminal,
                    target: StartupRecoveryTarget::ColdStart,
                });
                cx.notify();
                return;
            }
        };
        self.startup_recovery = None;
        self.startup_retry_in_flight = false;
        self.host_access = Some(HostAccessState::connected(&local.ownership()));
        let initial_revision = local.endpoint_revision();
        let host_id = self.host_id.clone();
        let initial_project_and_session =
            local
                .project()
                .zip(local.session_id())
                .map(|(project, session_id)| {
                    (
                        project.project_id.clone(),
                        project.path.clone(),
                        project.title.clone(),
                        session_key(&host_id, project, session_id),
                    )
                });
        let initial_work_target = WorkSpaceTarget {
            cwd: initial_project_and_session
                .as_ref()
                .map(|(_, path, _, _)| path.clone()),
            space_id: None,
            global: initial_project_and_session.is_none(),
        };
        let host = ActiveHost {
            catalog_instance_token: Rc::new(()),
            local,
            sessions: Rc::default(),
            catalog: RefCell::new(None),
            work: RefCell::new(None),
            permission_catalog: RefCell::new(PermissionCatalogTracker::new(initial_revision)),
        };
        if let Some((_, _, ref title, ref key)) = initial_project_and_session {
            host.follow(title, key.clone(), 0, 0, None, window, cx);
        }
        host.start_or_restart_catalog(window, cx);
        self.work_active_target = initial_work_target.clone();
        host.start_or_restart_work(initial_work_target, window, cx);
        if let Some((project_id, path, _, key)) = initial_project_and_session {
            self.touch_active_session(&key.session_id);
            self.session_catalog
                .upsert_local_session(LocalSessionUpsert {
                    session_id: key.session_id.clone(),
                    workspace_id: Some(project_id),
                    cwd: Some(path),
                    host_id: Some(host_id),
                    ..LocalSessionUpsert::default()
                });
            self.effects = host.effect_handler();
            self.host = Some(host);
            self.refresh_permission_catalog(cx);
            self.status_notice = Some("Loading the first Session…".into());
            self.drain_session(&key, window, cx);
        } else {
            self.effects = host.effect_handler();
            self.host = Some(host);
            self.refresh_permission_catalog(cx);
            self.status_notice = Some(if self.pending_startup_restore.is_some() {
                "Loading Sessions from Host…".into()
            } else {
                "Open a project folder or select a Session in the sidebar.".into()
            });
        }
        cx.notify();
    }

    pub(super) fn retry_startup_recovery(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.host_access == Some(HostAccessState::Starting) || self.startup_retry_in_flight {
            return;
        }
        let Some(recovery) = self.startup_recovery.clone() else {
            return;
        };
        match recovery.target {
            StartupRecoveryTarget::ColdStart => {
                if self.host.is_some() {
                    return;
                }
                let Some(target) = self.cold_start.clone() else {
                    return;
                };
                self.begin_cold_start(target.config, &target.registry, window, cx);
            }
            StartupRecoveryTarget::InitialSession {
                key,
                project_title,
                observed_revision,
                needs_rediscover,
            } => {
                let Some(host) = self.host.as_ref() else {
                    if let Some(target) = self.cold_start.clone() {
                        self.begin_cold_start(target.config, &target.registry, window, cx);
                    }
                    return;
                };
                if needs_rediscover || recovery.terminal {
                    self.rediscover_initial_session(
                        key,
                        project_title,
                        observed_revision,
                        recovery.terminal,
                        window,
                        cx,
                    );
                } else {
                    self.startup_recovery = None;
                    self.status_notice =
                        Some(SharedString::new_static("Loading the first Session…"));
                    host.permission_catalog
                        .borrow_mut()
                        .note_reconnect_pending();
                    host.follow(&project_title, key.clone(), 0, 0, None, window, cx);
                    self.drain_session(&key, window, cx);
                    cx.notify();
                }
            }
        }
    }

    fn rediscover_initial_session(
        &mut self,
        key: SessionKey,
        project_title: String,
        observed_revision: u64,
        force_probe: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = self.host.as_ref() else {
            return;
        };
        let client = host.local.project_client();
        let attempt = self.cold_start_attempt;
        self.startup_retry_in_flight = true;
        self.status_notice = Some(SharedString::new_static(if self.is_remote_host() {
            "Rediscovering the remote Host…"
        } else {
            "Rediscovering the local Host…"
        }));
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    if force_probe {
                        client.rediscover()
                    } else {
                        client.rediscover_if_stale(observed_revision)
                    }
                })
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.startup_retry_in_flight = false;
                if this.cold_start_attempt != attempt {
                    return;
                }
                let Some(host) = this.host.as_ref() else {
                    return;
                };
                match result {
                    Ok(_outcome) => {
                        let connection = host.connection();
                        this.note_host_connection(connection, cx);
                        this.startup_recovery = None;
                        this.status_notice =
                            Some(SharedString::new_static("Loading the first Session…"));
                        let work_target = this.resolve_work_space_target();
                        if let Some(host) = this.host.as_ref() {
                            host.start_or_restart_catalog(window, cx);
                            host.start_or_restart_work(work_target.clone(), window, cx);
                            host.follow(&project_title, key.clone(), 0, 0, None, window, cx);
                        }
                        this.work_active_target = work_target;
                        this.refresh_permission_catalog(cx);
                        this.touch_active_session(&key.session_id);
                        this.drain_session(&key, window, cx);
                        cx.notify();
                    }
                    Err(error) => {
                        let terminal = error.is_terminal();
                        let attribution = error.user_message();
                        let latest_revision = host.local.endpoint_revision();
                        this.startup_recovery = Some(StartupRecoveryState {
                            message: bounded_status(attribution.clone()),
                            terminal,
                            target: StartupRecoveryTarget::InitialSession {
                                key,
                                project_title,
                                observed_revision: latest_revision,
                                needs_rediscover: true,
                            },
                        });
                        this.status_notice = Some(bounded_status(if this.is_remote_host() {
                            format!("Remote Host Session failed: {attribution}")
                        } else {
                            format!("Local Host Session failed: {attribution}")
                        }));
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn active_session_cap_notice() -> String {
        format!(
            "All {MAX_LOCAL_SESSIONS} active sessions are busy or selected. Finish or switch a session before opening another."
        )
    }

    fn has_active_session_capacity(&self) -> bool {
        let attached_len = self
            .host
            .as_ref()
            .map_or(0, |host| host.sessions.borrow().len());
        let at_cap = attached_len >= MAX_LOCAL_SESSIONS
            || self.active_session_lru.len() >= MAX_LOCAL_SESSIONS
            || self.projection.sessions.len() >= MAX_LOCAL_SESSIONS;
        if !at_cap {
            return true;
        }
        let protected = self.protected_active_session_ids();
        self.active_session_lru.can_make_room_for_one(&protected)
    }

    /// Unified 16-session protected-set LRU admission used by both catalog
    /// attach and `project/open` follow. Evicts oldest unprotected sessions
    /// and updates `host.sessions`, `active_session_lru`, and `projection.sessions`
    /// atomically in the same window turn so there is no cross-defer skew.
    pub(super) fn admit_active_session_capacity(
        &mut self,
        incoming_session_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let already_tracked = self.attached_session_key(incoming_session_id).is_some()
            || self
                .projection
                .sessions
                .iter()
                .any(|session| session.key.session_id == incoming_session_id);
        if already_tracked {
            return Ok(());
        }
        let attached_len = self
            .host
            .as_ref()
            .map_or(0, |host| host.sessions.borrow().len());
        let at_cap = attached_len >= MAX_LOCAL_SESSIONS
            || self.active_session_lru.len() >= MAX_LOCAL_SESSIONS
            || self.projection.sessions.len() >= MAX_LOCAL_SESSIONS;
        if !at_cap {
            return Ok(());
        }
        let protected = self.protected_active_session_ids();
        if !self.active_session_lru.can_make_room_for_one(&protected) {
            return Err(Self::active_session_cap_notice());
        }
        let victims = self.active_session_lru.plan_evictions(&protected);
        let mut evicted_ids = Vec::with_capacity(victims.len());
        for victim_id in victims {
            self.evict_active_session_by_id(&victim_id);
            evicted_ids.push(victim_id);
        }
        if !evicted_ids.is_empty() {
            let mut projection = self.projection.clone();
            let before = projection.sessions.len();
            projection
                .sessions
                .retain(|session| !evicted_ids.contains(&session.key.session_id));
            if projection.sessions.len() != before {
                self.replace_projection(projection, None, window, cx);
            }
        }
        Ok(())
    }

    pub(super) fn project_form_state(&self) -> (bool, bool, Option<SharedString>) {
        match &self.project_open {
            ProjectOpen::Idle(notice) => {
                let notice = if self.has_active_session_capacity() {
                    notice.clone()
                } else {
                    Some(Self::active_session_cap_notice().into())
                };
                (false, self.can_open_project(), notice)
            }
            ProjectOpen::Opening { .. } => (true, false, None),
        }
    }

    fn can_open_project(&self) -> bool {
        self.has_active_session_capacity()
            && self.host.as_ref().is_some_and(|host| {
                // Wait for cold start to resolve, but allow a new request even
                // if all previously followed Sessions have gone offline.
                !self.projection.sessions.is_empty() || host.sessions.borrow().is_empty()
            })
    }

    pub(super) fn open_project_from_navigation(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !matches!(self.project_open, ProjectOpen::Idle(_)) || !self.can_open_project() {
            return;
        }
        self.pending_startup_restore = None;
        let navigation = self.navigation.read(cx);
        let value = navigation.project_path(cx);
        let focus = navigation.project_path_focus(cx);
        focus.focus(window, cx);
        if !is_absolute_host_path(&value, self.is_remote_host()) {
            self.set_project_open(
                ProjectOpen::Idle(Some(if self.is_remote_host() {
                    "Enter an absolute POSIX folder path on this remote Host (starting with /, without ~)."
                        .into()
                } else {
                    "Enter an absolute folder path on this Host (without ~).".into()
                })),
                cx,
            );
            return;
        }
        let client = self
            .host
            .as_ref()
            .expect("ready local Host")
            .local
            .project_client();
        self.set_project_open(
            ProjectOpen::Opening {
                focus: Some(focus),
                following: None,
            },
            cx,
        );
        let project_path = value.clone();
        cx.spawn_in(window, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { client.open_project(&project_path) })
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.follow_project(result, window, cx);
            });
        })
        .detach();
    }

    fn set_project_open(&mut self, state: ProjectOpen, cx: &mut Context<Self>) {
        self.project_open = state;
        self.navigation.update(cx, |_, cx| cx.notify());
    }

    fn follow_project(
        &mut self,
        result: Result<(Project, String), LocalSessionError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (
            Some(host),
            ProjectOpen::Opening {
                following: None, ..
            },
        ) = (&self.host, &self.project_open)
        else {
            return;
        };
        let (project, id) = match result {
            Ok(project) => project,
            Err(error) => {
                self.project_open_failed(&error.to_string(), cx);
                return;
            }
        };
        let key = session_key(&self.host_id, &project, id);
        let cached_online = self
            .projection
            .session(&key)
            .is_some_and(|session| session.connection == ConnectionState::Online);
        if cached_online {
            self.touch_active_session(&key.session_id);
            self.project_opened(key, window, cx);
            return;
        }
        let needs_follow = host
            .sessions
            .borrow()
            .get(&key)
            .is_none_or(|active| active.bridge.has_terminated());
        if needs_follow {
            if let Err(reason) = self.admit_active_session_capacity(&key.session_id, window, cx) {
                self.set_project_open(ProjectOpen::Idle(Some(reason.into())), cx);
                return;
            }
            let Some(host) = self.host.as_ref() else {
                return;
            };
            // Explicit reopen retries a failed follow without reusing an
            // approval generation or discarding the cached Session's draft.
            let generation = self
                .projection
                .session(&key)
                .map_or(0, |session| session.generation);
            host.follow(&project.title, key.clone(), generation, 0, None, window, cx);
            self.touch_active_session(&key.session_id);
        }
        let host_id = self.host_id.clone();
        self.session_catalog
            .upsert_local_session(LocalSessionUpsert {
                session_id: key.session_id.clone(),
                workspace_id: Some(project.project_id.clone()),
                cwd: Some(project.path.clone()),
                host_id: Some(host_id),
                ..LocalSessionUpsert::default()
            });
        if let ProjectOpen::Opening { following, .. } = &mut self.project_open {
            *following = Some(key.clone());
        }
        self.drain_session(&key, window, cx);
    }

    fn project_opened(&mut self, key: SessionKey, window: &mut Window, cx: &mut Context<Self>) {
        let ProjectOpen::Opening { focus, .. } = &self.project_open else {
            return;
        };
        let select = focus.as_ref().is_some_and(|focus| focus.is_focused(window));
        self.navigation.update(cx, |navigation, cx| {
            navigation.clear_project_path(window, cx);
        });
        let notice = (!select).then(|| "Project opened. Select its Session in the sidebar.".into());
        self.set_project_open(ProjectOpen::Idle(notice), cx);
        if select {
            self.open_session(key, window, cx);
        } else {
            self.persist_restore_state_now(cx);
        }
    }

    fn project_open_failed(&mut self, reason: &str, cx: &mut Context<Self>) {
        self.set_project_open(
            ProjectOpen::Idle(Some(bounded_status(format!(
                "Could not open project: {reason}"
            )))),
            cx,
        );
    }

    pub(super) fn cancel_project_auto_selection(&mut self) {
        if let ProjectOpen::Opening { focus, .. } = &mut self.project_open {
            *focus = None;
        }
    }

    pub(super) fn session_recovery_for(&self, key: &SessionKey) -> Option<SessionRecoveryState> {
        self.host.as_ref().and_then(|host| {
            host.sessions
                .borrow()
                .get(key)
                .and_then(|active| active.recovery.clone())
        })
    }

    /// Manually retry or reconnect a Session whose transport is backing off or
    /// stopped on a terminal error. Cancels any pending backoff timer and resets
    /// the backoff counter without stealing focus.
    pub(super) fn retry_session_recovery(
        &mut self,
        key: &SessionKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((project_title, generation)) = self
            .projection
            .session(key)
            .map(|session| (session.project_title.clone(), session.generation))
        else {
            return;
        };
        let Some(host) = self.host.as_ref() else {
            return;
        };
        let should_rediscover = {
            let mut sessions = host.sessions.borrow_mut();
            let Some(active) = sessions.get_mut(key) else {
                return;
            };
            let Some(recovery) = active.recovery.as_ref() else {
                return;
            };
            if recovery.is_busy() {
                return;
            }
            let rediscover = matches!(
                recovery,
                SessionRecoveryState::Terminal { .. }
                    | SessionRecoveryState::Reconnecting {
                        needs_rediscover: true,
                        ..
                    }
            );
            active.reconnect.take();
            active.reconnect_attempt = 0;
            if rediscover {
                active.recovery = Some(SessionRecoveryState::Rediscovering {
                    message: SharedString::new_static("Rediscovering the local Host…"),
                });
            }
            rediscover
        };
        host.permission_catalog
            .borrow_mut()
            .note_reconnect_pending();
        if should_rediscover {
            let observed_revision = host.local.endpoint_revision();
            self.schedule_rediscover(key, observed_revision, 0, true, true, window, cx);
            cx.notify();
        } else {
            let recovery = SessionRecoveryState::Reconnecting {
                message: SharedString::new_static("Reconnecting to the local Host…"),
                attempt: 0,
                in_flight: true,
                needs_rediscover: false,
            };
            host.follow(
                &project_title,
                key.clone(),
                generation,
                0,
                Some(recovery),
                window,
                cx,
            );
            self.drain_session(key, window, cx);
            cx.notify();
        }
    }

    fn schedule_reconnect(
        &mut self,
        key: &SessionKey,
        attempt: u32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = &self.host else { return };
        let task_key = key.clone();
        let task = cx.spawn_in(window, async move |this, cx| {
            cx.background_executor()
                .timer(reconnect_delay(attempt))
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                let Some(host) = this.host.as_ref() else {
                    return;
                };
                let Some((project_title, generation)) = this
                    .projection
                    .session(&task_key)
                    .map(|session| (session.project_title.clone(), session.generation))
                else {
                    return;
                };
                let next_recovery = {
                    let sessions = host.sessions.borrow();
                    let Some(active) = sessions.get(&task_key) else {
                        return;
                    };
                    if !active.bridge.has_terminated() {
                        return;
                    }
                    let message = active.recovery.as_ref().map_or_else(
                        || SharedString::new_static("Reconnecting to the local Host…"),
                        |recovery| recovery.message().clone(),
                    );
                    SessionRecoveryState::Reconnecting {
                        message,
                        attempt: attempt.saturating_add(1),
                        in_flight: true,
                        needs_rediscover: false,
                    }
                };
                host.follow(
                    &project_title,
                    task_key.clone(),
                    generation,
                    attempt.saturating_add(1),
                    Some(next_recovery),
                    window,
                    cx,
                );
                this.drain_session(&task_key, window, cx);
                cx.notify();
            });
        });
        if let Some(active) = host.sessions.borrow_mut().get_mut(key) {
            active.reconnect = Some(task);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn schedule_rediscover(
        &mut self,
        key: &SessionKey,
        observed_revision: u64,
        attempt: u32,
        force_probe: bool,
        immediate: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = &self.host else { return };
        let client = host.local.project_client();
        let task_key = key.clone();
        let task = cx.spawn_in(window, async move |this, cx| {
            if !immediate {
                cx.background_executor()
                    .timer(reconnect_delay(attempt))
                    .await;
                let should_continue = this.update_in(cx, |this, _, cx| {
                    let Some(host) = this.host.as_ref() else {
                        return false;
                    };
                    let mut sessions = host.sessions.borrow_mut();
                    let Some(active) = sessions.get_mut(&task_key) else {
                        return false;
                    };
                    if !active.bridge.has_terminated() {
                        return false;
                    }
                    active.recovery = Some(SessionRecoveryState::Rediscovering {
                        message: SharedString::new_static("Rediscovering the local Host…"),
                    });
                    cx.notify();
                    true
                });
                if !matches!(should_continue, Ok(true)) {
                    return;
                }
            }
            let result = cx
                .background_executor()
                .spawn(async move {
                    if force_probe {
                        client.rediscover()
                    } else {
                        client.rediscover_if_stale(observed_revision)
                    }
                })
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.finish_session_rediscover(&task_key, attempt, result, window, cx);
            });
        });
        if let Some(active) = host.sessions.borrow_mut().get_mut(key) {
            active.reconnect = Some(task);
        }
    }

    fn finish_session_rediscover(
        &mut self,
        key: &SessionKey,
        attempt: u32,
        result: Result<HostRediscoveryOutcome, LocalSessionError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = self.host.as_ref() else {
            return;
        };
        let still_terminated = host
            .sessions
            .borrow()
            .get(key)
            .is_some_and(|active| active.bridge.has_terminated());
        if !still_terminated {
            return;
        }
        match result {
            Ok(_outcome) => {
                let connection = host.connection();
                self.note_host_connection(connection, cx);
                let Some((project_title, generation)) = self
                    .projection
                    .session(key)
                    .map(|session| (session.project_title.clone(), session.generation))
                else {
                    return;
                };
                let next_attempt = attempt.saturating_add(1);
                let recovery = SessionRecoveryState::Reconnecting {
                    message: SharedString::new_static("Reconnecting to the local Host…"),
                    attempt: next_attempt,
                    in_flight: true,
                    needs_rediscover: false,
                };
                let work_target = self.resolve_work_space_target();
                if let Some(host) = self.host.as_ref() {
                    host.start_or_restart_catalog(window, cx);
                    host.start_or_restart_work(work_target.clone(), window, cx);
                    host.follow(
                        &project_title,
                        key.clone(),
                        generation,
                        next_attempt,
                        Some(recovery),
                        window,
                        cx,
                    );
                }
                self.work_active_target = work_target;
                self.refresh_permission_catalog(cx);
                self.drain_session(key, window, cx);
                cx.notify();
            }
            Err(error) => {
                let is_terminal = error.is_terminal();
                let kind = match error.classify() {
                    TransportErrorDisposition::Terminal(kind) => Some(kind),
                    _ => None,
                };
                let message = bounded_status(error.user_message());
                let next_attempt = attempt.saturating_add(1);
                let latest_revision = host.local.endpoint_revision();
                {
                    let mut sessions = host.sessions.borrow_mut();
                    let Some(active) = sessions.get_mut(key) else {
                        return;
                    };
                    active.reconnect = None;
                    if is_terminal {
                        active.recovery = Some(SessionRecoveryState::Terminal {
                            kind,
                            message: message.clone(),
                        });
                        active.bridge.note_terminal_error(message.to_string());
                    } else {
                        active.reconnect_attempt = next_attempt;
                        active.recovery = Some(SessionRecoveryState::Reconnecting {
                            message,
                            attempt: next_attempt,
                            in_flight: false,
                            needs_rediscover: true,
                        });
                    }
                }
                if is_terminal {
                    if self
                        .current_projection()
                        .is_some_and(|session| &session.key == key)
                    {
                        self.show_current_host_notices(cx);
                    }
                } else {
                    self.schedule_rediscover(
                        key,
                        latest_revision,
                        next_attempt,
                        false,
                        false,
                        window,
                        cx,
                    );
                }
                cx.notify();
            }
        }
    }

    fn note_host_connection(&mut self, connection: ConnectionState, cx: &mut Context<Self>) {
        let ownership = self.host.as_ref().map(|host| host.local.ownership());
        let next = self.host_access.as_ref().map(|access| match &ownership {
            Some(ownership) => HostAccessState::with_ownership(ownership, connection),
            None => access.with_connection(connection),
        });
        if self.host_access != next {
            self.host_access = next;
            cx.notify();
        }
    }
}

enum ReconnectAction {
    Backoff {
        attempt: u32,
    },
    Rediscover {
        observed_revision: u64,
        attempt: u32,
        force_probe: bool,
        immediate: bool,
    },
}

#[derive(Clone, Copy)]
enum PermissionCatalogPollAction {
    None,
    MarkReconnectPending,
    RefreshInvalidated,
    RefreshIfStale,
}

impl PermissionCatalogPollAction {
    const fn from_poll(
        invalidated: bool,
        reconnected_online: bool,
        disconnect_handled: bool,
    ) -> Self {
        if invalidated {
            Self::RefreshInvalidated
        } else if reconnected_online {
            Self::RefreshIfStale
        } else if disconnect_handled {
            Self::MarkReconnectPending
        } else {
            Self::None
        }
    }
}

struct PolledSessionBridge {
    projection: Option<SessionProjection>,
    host_connection: Option<ConnectionState>,
    reconnected_online: bool,
    recovery_changed: bool,
    diff: Option<GitDiffResult>,
    receipt: Option<PromptReceipt>,
    queue_update_error: Option<QueueUpdateError>,
    slash_command_completions: Vec<HostCommandCompletion>,
    cancel_failed: bool,
    permission_catalog_action: PermissionCatalogPollAction,
    reconnect_action: Option<ReconnectAction>,
}

fn handle_terminated_bridge(
    bridge: &mut HostSessionBridge,
    observed_revision: u64,
    recovery: &mut Option<SessionRecoveryState>,
    reconnect_scheduled: bool,
    reconnect_attempt: u32,
) -> (bool, Option<ReconnectAction>) {
    let disposition = bridge
        .close_disposition()
        .unwrap_or(TransportErrorDisposition::RetryTransient);
    let close_message = bridge.close_message().map(str::to_owned);
    match disposition {
        TransportErrorDisposition::RetryTransient => {
            if reconnect_scheduled {
                return (false, None);
            }
            bridge.note_reconnect();
            let message = bounded_status(close_message.unwrap_or_else(|| {
                "Connection to the local Host was interrupted; reconnecting…".to_owned()
            }));
            *recovery = Some(SessionRecoveryState::Reconnecting {
                message,
                attempt: reconnect_attempt,
                in_flight: false,
                needs_rediscover: false,
            });
            (
                true,
                Some(ReconnectAction::Backoff {
                    attempt: reconnect_attempt,
                }),
            )
        }
        TransportErrorDisposition::RediscoverHost => {
            if reconnect_scheduled {
                return (false, None);
            }
            let was_rediscovering = matches!(
                recovery.as_ref(),
                Some(SessionRecoveryState::Reconnecting {
                    needs_rediscover: true,
                    ..
                })
            );
            let message = bounded_status(close_message.unwrap_or_else(|| {
                "The local Host endpoint or credentials changed; rediscovering the Host…".to_owned()
            }));
            *recovery = Some(SessionRecoveryState::Rediscovering { message });
            (
                true,
                Some(ReconnectAction::Rediscover {
                    observed_revision,
                    attempt: reconnect_attempt,
                    force_probe: false,
                    immediate: !was_rediscovering,
                }),
            )
        }
        TransportErrorDisposition::Terminal(kind) => {
            let message = bounded_status(close_message.unwrap_or_else(|| {
                "Automatic reconnect was stopped because the Host returned a non-recoverable error."
                    .to_owned()
            }));
            *recovery = Some(SessionRecoveryState::Terminal {
                kind: Some(kind),
                message,
            });
            (true, None)
        }
    }
}

impl Workbench {
    #[allow(clippy::too_many_arguments)]
    fn poll_session_bridge(
        &self,
        key: &SessionKey,
        allow_reconnect: bool,
        bridge: &mut HostSessionBridge,
        active_connection: &mut ConnectionState,
        observed_revision: u64,
        recovery: &mut Option<SessionRecoveryState>,
        close_handled: &mut bool,
        reconnect_scheduled: bool,
        reconnect_attempt: &mut u32,
    ) -> PolledSessionBridge {
        // Compare against the last published Session projection rather than socket-level
        // `active_connection`, because `Connected` can arrive one tick before `Snapshot`.
        let was_online = self
            .projection
            .session(key)
            .is_some_and(|session| session.connection == ConnectionState::Online);
        let projection = bridge.poll();
        let host_connection = projection.as_ref().map(|session| session.connection);
        if let Some(connection) = host_connection {
            *active_connection = connection;
        }
        let mut recovery_changed = false;
        let mut catalog_reconnect_pending = false;
        let mut reconnect_action = None;
        // Only a cached Session can recover in place; first-connect failures
        // keep the explicit startup and project-opening error paths.
        if allow_reconnect && bridge.has_terminated() && !*close_handled {
            *close_handled = true;
            catalog_reconnect_pending = true;
            let (changed, action) = handle_terminated_bridge(
                bridge,
                observed_revision,
                recovery,
                reconnect_scheduled,
                *reconnect_attempt,
            );
            recovery_changed = changed;
            reconnect_action = action;
        }
        let projection = projection.filter(|_| bridge.has_snapshot());
        // A socket without a fresh snapshot has not recovered the Session.
        let now_online = projection
            .as_ref()
            .is_some_and(|session| session.connection == ConnectionState::Online);
        if now_online {
            *reconnect_attempt = 0;
            if recovery.take().is_some() {
                recovery_changed = true;
            }
        }
        let reconnected_online = !was_online && now_online;
        let permission_catalog_action = PermissionCatalogPollAction::from_poll(
            bridge.take_permission_catalog_invalidated(),
            reconnected_online,
            catalog_reconnect_pending || reconnect_action.is_some(),
        );
        PolledSessionBridge {
            projection,
            host_connection,
            reconnected_online,
            recovery_changed,
            diff: bridge.take_git_diff_result(),
            receipt: bridge.take_prompt_receipt(),
            queue_update_error: bridge.take_queue_update_error(),
            slash_command_completions: bridge.take_slash_command_completions(),
            cancel_failed: bridge.take_cancel_failed(),
            permission_catalog_action,
            reconnect_action,
        }
    }

    fn apply_polled_bridge(
        &mut self,
        key: &SessionKey,
        following_project: bool,
        polled: PolledSessionBridge,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if polled.cancel_failed {
            self.stopping.remove(key);
        }
        // Apply an already-fetched patch before reporting a close in the same batch.
        if let Some(diff) = polled.diff {
            self.apply_git_diff_result(diff, cx);
        }
        self.deliver_polled_composer_events(
            key,
            polled.receipt,
            polled.queue_update_error,
            polled.slash_command_completions,
            window,
            cx,
        );
        if let Some(mut session) = polled.projection {
            if let Some(host) = self.host.as_ref() {
                session.permission.catalog = host.permission_catalog_state();
            }
            self.session_catalog
                .upsert_local_session(LocalSessionUpsert {
                    session_id: session.key.session_id.clone(),
                    workspace_id: Some(session.key.worktree.project.project_id.clone()),
                    title: (!session.title.is_empty()).then(|| session.title.clone()),
                    running: Some(session.execution == ExecutionState::Running),
                    cwd: Some(session.key.worktree.worktree_id.clone()),
                    host_id: Some(session.key.worktree.project.host_id.clone()),
                    ..LocalSessionUpsert::default()
                });
            let mut projection = self.projection.clone();
            if let Some(previous) = projection
                .sessions
                .iter_mut()
                .find(|previous| previous.key == session.key)
            {
                *previous = session;
            } else {
                projection.sessions.push(session);
            }
            self.status_notice = None;
            self.startup_recovery = None;
            self.replace_projection(projection, Some(key), window, cx);
            if polled.reconnected_online {
                self.resume_expanded_job_follow_if_needed(key, cx);
            }
            if following_project {
                self.project_opened(key.clone(), window, cx);
            }
            if self.pending_catalog_select.as_deref() == Some(key.session_id.as_str()) {
                self.pending_catalog_select = None;
                self.open_session(key.clone(), window, cx);
            }
        } else if polled.recovery_changed {
            cx.notify();
        }
        self.sync_permission_catalog_after_poll(polled.permission_catalog_action, cx);
        if self
            .current_projection()
            .is_some_and(|session| &session.key == key)
        {
            self.show_current_host_notices(cx);
        }
        match polled.reconnect_action {
            Some(ReconnectAction::Backoff { attempt }) => {
                self.schedule_reconnect(key, attempt, window, cx);
            }
            Some(ReconnectAction::Rediscover {
                observed_revision,
                attempt,
                force_probe,
                immediate,
            }) => {
                self.schedule_rediscover(
                    key,
                    observed_revision,
                    attempt,
                    force_probe,
                    immediate,
                    window,
                    cx,
                );
            }
            None => {}
        }
    }

    fn deliver_polled_composer_events(
        &mut self,
        key: &SessionKey,
        receipt: Option<PromptReceipt>,
        queue_update_error: Option<QueueUpdateError>,
        slash_command_completions: Vec<HostCommandCompletion>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(receipt) = receipt
            && let Some(composer) = &self.composer
        {
            composer.update(cx, |composer, cx| {
                composer.settle_prompt(&receipt, window, cx);
            });
        }
        if let Some(error) = queue_update_error
            && let Some(composer) = &self.composer
        {
            composer.update(cx, |composer, cx| {
                composer.handle_queue_update_error(&error, window, cx);
            });
        }
        for completion in slash_command_completions {
            self.deliver_slash_command_completion(key, completion, window, cx);
        }
    }

    #[cfg(test)]
    pub(super) fn drain_bridge_for_test(
        &mut self,
        key: &SessionKey,
        active_connection: &mut ConnectionState,
        bridge: &mut HostSessionBridge,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mut reconnect_attempt = 0;
        let mut recovery = None;
        let mut close_handled = false;
        let polled = self.poll_session_bridge(
            key,
            false,
            bridge,
            active_connection,
            0,
            &mut recovery,
            &mut close_handled,
            false,
            &mut reconnect_attempt,
        );
        self.apply_polled_bridge(key, false, polled, window, cx);
    }

    pub(super) fn drain_session(
        &mut self,
        key: &SessionKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let following_project = matches!(&self.project_open, ProjectOpen::Opening { following: Some(session), .. } if key == session);
        let initial = self.projection.session(key).is_none();
        let Some(host) = &self.host else { return };
        let polled = {
            let mut sessions = host.sessions.borrow_mut();
            let Some(active) = sessions.get_mut(key) else {
                return;
            };
            let polled = self.poll_session_bridge(
                key,
                !initial && !following_project,
                &mut active.bridge,
                &mut active.connection,
                active.observed_revision,
                &mut active.recovery,
                &mut active.close_handled,
                active.reconnect.is_some(),
                &mut active.reconnect_attempt,
            );
            if (initial || following_project) && active.bridge.has_terminated() {
                let disposition = active.bridge.close_disposition();
                let close_message = active.bridge.close_message().map(str::to_owned);
                let project_title = active.bridge.project_title().to_owned();
                let observed_revision = active.observed_revision;
                let notices = active.bridge.take_notices().join("\n");
                sessions.remove(key);
                drop(sessions);
                let connection = host.connection();
                self.remove_active_session(&key.session_id);
                let pending_catalog =
                    self.pending_catalog_select.as_deref() == Some(key.session_id.as_str());
                if pending_catalog {
                    self.pending_catalog_select = None;
                }
                self.note_host_connection(connection, cx);
                let reason = close_message
                    .filter(|msg| !msg.is_empty())
                    .or_else(|| (!notices.is_empty()).then_some(notices))
                    .unwrap_or_else(|| {
                        "The Session connection closed before its first snapshot.".to_owned()
                    });
                if following_project {
                    self.project_open_failed(&reason, cx);
                } else if pending_catalog && !self.projection.sessions.is_empty() {
                    self.set_catalog_notice(
                        Some(
                            bounded_status(format!("Could not open session: {reason}")).to_string(),
                        ),
                        cx,
                    );
                } else {
                    let terminal =
                        matches!(disposition, Some(TransportErrorDisposition::Terminal(_)));
                    let needs_rediscover =
                        matches!(disposition, Some(TransportErrorDisposition::RediscoverHost));
                    self.status_notice = Some(bounded_status(format!(
                        "Local Host Session failed: {reason}"
                    )));
                    self.startup_recovery = Some(StartupRecoveryState {
                        message: bounded_status(reason),
                        terminal,
                        target: StartupRecoveryTarget::InitialSession {
                            key: key.clone(),
                            project_title,
                            observed_revision,
                            needs_rediscover,
                        },
                    });
                    self.navigation.update(cx, |_, cx| cx.notify());
                    cx.notify();
                }
                return;
            }
            polled
        };
        if polled.host_connection.is_some() {
            let connection = host.connection();
            self.note_host_connection(connection, cx);
        }
        self.apply_polled_bridge(key, following_project, polled, window, cx);
    }

    /// Request one older durable history page for `key` off the UI thread.
    ///
    /// Deduplicates concurrent requests via `HostSessionBridge::begin_older_page_request`
    /// and discards stale replies if the Session reconnects or closes in flight.
    pub(super) fn load_older_history(
        &mut self,
        key: &SessionKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        #[cfg(test)]
        if self.host.is_none() {
            if let Some(handler) = self.load_older_handler_override.clone() {
                return handler(key.clone());
            }
            return false;
        }
        let Some(host) = self.host.as_ref() else {
            return false;
        };
        let request = {
            let mut sessions = host.sessions.borrow_mut();
            let Some(active) = sessions.get_mut(key) else {
                return false;
            };
            let Some(ticket) = active.bridge.begin_older_page_request() else {
                return false;
            };
            match active
                .transport
                .request_page(ticket.through_seq, Some(ticket.before_seq))
            {
                Ok(receiver) => Ok((ticket, receiver)),
                Err(error) => {
                    active.bridge.finish_older_page_request(ticket, Err(error));
                    Err(())
                }
            }
        };
        // Publish `loading_older` (or immediate enqueue failure) to Timeline right away.
        self.drain_session(key, window, cx);
        let Ok((ticket, receiver)) = request else {
            return false;
        };
        let task_key = key.clone();
        let task = cx.spawn_in(window, async move |this, cx| {
            let result = await_older_page_reply(receiver, cx.background_executor()).await;
            let _ = this.update_in(cx, |this, window, cx| {
                let applied = {
                    let Some(host) = this.host.as_ref() else {
                        return;
                    };
                    let mut sessions = host.sessions.borrow_mut();
                    let Some(active) = sessions.get_mut(&task_key) else {
                        return;
                    };
                    let applied = active.bridge.finish_older_page_request(ticket, result);
                    if applied {
                        active.older_page_task = None;
                    }
                    applied
                };
                if applied {
                    this.drain_session(&task_key, window, cx);
                }
            });
        });
        if let Some(host) = self.host.as_ref()
            && let Some(active) = host.sessions.borrow_mut().get_mut(key)
        {
            active.older_page_task = Some(task);
        }
        true
    }

    pub(super) fn show_current_host_notices(&self, cx: &mut Context<Self>) {
        let (Some(key), Some(composer), Some(host)) =
            (self.source_session(), &self.composer, &self.host)
        else {
            return;
        };
        let notices = host
            .sessions
            .borrow_mut()
            .get_mut(key)
            .map(|active| active.bridge.take_notices());
        if let Some(notices) = notices.filter(|notices| !notices.is_empty()) {
            composer.update(cx, |composer, cx| composer.show_notices(&notices, cx));
        }
    }

    /// Broadcast `TransportCommand::RefreshModelCatalog` to every active
    /// Session bridge attached to the current Host without reconnecting.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn broadcast_model_catalog_refresh(&self) -> usize {
        self.host
            .as_ref()
            .map_or(0, ActiveHost::broadcast_model_catalog_refresh)
    }

    /// Current Host-level `permissionPresets/catalog` state for UI rendering.
    pub(super) fn permission_catalog_state(&self) -> PermissionCatalogState {
        if let Some(host) = self.host.as_ref() {
            return host.permission_catalog_state();
        }
        match &self.host_access {
            Some(HostAccessState::Starting) => PermissionCatalogState::Loading,
            Some(
                HostAccessState::Connected(_)
                | HostAccessState::ConnectedRemote(_)
                | HostAccessState::Offline(_)
                | HostAccessState::OfflineRemote(_),
            )
            | None => PermissionCatalogState::Unsupported,
        }
    }

    /// Current Session `permissions` projection plus in-flight switch and error state.
    #[allow(dead_code)] // Direct Host snapshot accessor for tests and diagnostics.
    pub(super) fn session_permission_state(&self, key: &SessionKey) -> HostPermissionState {
        self.host
            .as_ref()
            .map_or_else(HostPermissionState::default, |host| {
                host.session_permission_state(key)
            })
    }

    /// Current per-Session slash-command catalog state from `commands/list`.
    #[allow(dead_code)] // Consumed by Composer slash-command menu and real-Host tests.
    pub(super) fn session_command_catalog_state(
        &self,
        key: &SessionKey,
    ) -> HostCommandCatalogState {
        self.host
            .as_ref()
            .map_or(HostCommandCatalogState::Cold, |host| {
                host.session_command_catalog_state(key)
            })
    }

    /// Projected durable slash-command entries for one active Session.
    #[allow(dead_code)] // Consumed by timeline command cards and real-Host tests.
    pub(super) fn session_command_entries(&self, key: &SessionKey) -> Vec<HostCommandEntry> {
        self.host
            .as_ref()
            .map_or_else(Vec::new, |host| host.session_command_entries(key))
    }

    /// Projected durable context-compaction entries for one active Session.
    #[allow(dead_code)] // Consumed by timeline compaction cards and real-Host tests.
    pub(super) fn session_compaction_entries(&self, key: &SessionKey) -> Vec<HostCompactionEntry> {
        self.host
            .as_ref()
            .map_or_else(Vec::new, |host| host.session_compaction_entries(key))
    }

    /// True while one active Session has a `Running` durable compaction entry.
    #[allow(dead_code)] // Consumed by composer maintenance gating and real-Host tests.
    pub(super) fn session_has_active_compaction(&self, key: &SessionKey) -> bool {
        self.host
            .as_ref()
            .is_some_and(|host| host.session_has_active_compaction(key))
    }

    /// Current Host-projected `imageLimits` for one active Session.
    #[allow(dead_code)] // Consumed by Composer attachment intake and real-Host tests.
    pub(super) fn session_image_limits(&self, key: &SessionKey) -> Option<ImageLimitsProjection> {
        self.host
            .as_ref()
            .and_then(|host| host.session_image_limits(key))
    }

    /// Projected durable user-message attachments for one active Session, keyed by
    /// `TimelineItem::User` id with `image/offload` state merged in.
    #[allow(dead_code)] // Consumed by timeline user attachment rendering and real-Host tests.
    pub(super) fn session_user_attachments(
        &self,
        key: &SessionKey,
    ) -> BTreeMap<String, Vec<HostUserAttachment>> {
        self.host
            .as_ref()
            .map_or_else(BTreeMap::new, |host| host.session_user_attachments(key))
    }

    /// Submit a multi-part prompt (text, staged file receipts, and/or inline images)
    /// via native `session/prompt` using a freshly minted device-scoped `request_id`.
    #[allow(dead_code)] // Consumed by Composer attachment submission and real-Host tests.
    pub(super) fn prompt_session_parts(
        &self,
        key: &SessionKey,
        parts: Vec<PromptPart>,
        mode: PromptMode,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        let Some(host) = self.host.as_ref() else {
            return EffectResult::Unavailable;
        };
        let nonce = (self.request_nonce)();
        let request_id = format!("metis:{}:{nonce}", self.device_id);
        let result = host.prompt_session_parts(key, request_id, parts, mode);
        if result == EffectResult::PromptSubmitted {
            cx.notify();
        }
        result
    }

    /// Shared `LocalProjectClient` for the currently attached local Host, if any.
    #[allow(dead_code)] // Consumed by attachment uploads, image previews, and @-file completion.
    pub(super) fn local_project_client(&self) -> Option<LocalProjectClient> {
        self.host.as_ref().map(ActiveHost::client)
    }

    /// Upload in-memory attachment bytes off the UI thread via `POST /api/session/uploadFileBinary`.
    #[allow(dead_code)] // Consumed by Composer attachment staging and real-Host tests.
    pub(super) fn upload_session_file_bytes(
        &self,
        session_id: String,
        name: Option<String>,
        media_type: Option<String>,
        bytes: Vec<u8>,
        cx: &mut Context<Self>,
    ) -> Task<Result<UploadedAttachment, HostConfigError>> {
        self.run_host_config(
            "session/uploadFileBinary",
            false,
            move |client| {
                block_on_host_rpc(|| async move {
                    client
                        .upload_file_bytes(
                            &session_id,
                            name.as_deref(),
                            media_type.as_deref(),
                            bytes,
                        )
                        .await
                })
            },
            cx,
        )
    }

    /// Stream a local file path off the UI thread via `POST /api/session/uploadFileBinary`.
    #[allow(dead_code)] // Consumed by Composer file picker/drop staging and real-Host tests.
    pub(super) fn upload_session_file_path(
        &self,
        session_id: String,
        path: PathBuf,
        name: Option<String>,
        media_type: Option<String>,
        cx: &mut Context<Self>,
    ) -> Task<Result<UploadedAttachment, HostConfigError>> {
        self.run_host_config(
            "session/uploadFileBinary",
            false,
            move |client| {
                block_on_host_rpc(|| async move {
                    client
                        .upload_file_path(
                            &session_id,
                            &path,
                            name.as_deref(),
                            media_type.as_deref(),
                        )
                        .await
                })
            },
            cx,
        )
    }

    /// Fetch and decode one stored image attachment off the UI thread via `session/attachment`.
    #[allow(dead_code)] // Consumed by timeline image previews and real-Host tests.
    pub(super) fn fetch_session_attachment(
        &self,
        session_id: String,
        attachment: ImageAttachmentRef,
        cx: &mut Context<Self>,
    ) -> Task<Result<ImageAttachmentData, HostConfigError>> {
        self.run_host_config(
            "session/attachment",
            false,
            move |client| {
                block_on_host_rpc(|| async move {
                    client.session_attachment(&session_id, &attachment).await
                })
            },
            cx,
        )
    }

    /// Query workspace file and directory candidates for `@` completion via `fileReferences/list`.
    pub(super) fn list_session_file_references(
        &self,
        session_id: String,
        query: String,
        cx: &mut Context<Self>,
    ) -> Task<Result<Vec<FileReferenceCandidate>, HostConfigError>> {
        self.run_host_config(
            "fileReferences/list",
            false,
            move |client| {
                block_on_host_rpc(|| async move {
                    client.list_file_references(&session_id, &query).await
                })
            },
            cx,
        )
    }

    /// Fetch a composite workspace diff overview (`git/status` + `git/diff`) off the UI thread.
    pub(super) fn fetch_workspace_diff_overview(
        &self,
        project_id: String,
        cx: &mut Context<Self>,
    ) -> Task<Result<WorkspaceDiffOverview, HostConfigError>> {
        self.run_host_config(
            "git/diff",
            false,
            move |client| {
                block_on_host_rpc(
                    || async move { client.workspace_diff_overview(&project_id).await },
                )
            },
            cx,
        )
    }

    /// Fetch one file's Git diff patch and metadata off the UI thread via `git/diff`.
    pub(super) fn fetch_project_file_diff(
        &self,
        project_id: String,
        path: String,
        allow_truncated: bool,
        cx: &mut Context<Self>,
    ) -> Task<Result<GitDiffFileResponse, HostConfigError>> {
        self.run_host_config(
            "git/diff",
            false,
            move |client| {
                block_on_host_rpc(|| async move {
                    client
                        .git_diff_file(&project_id, &path, allow_truncated)
                        .await
                })
            },
            cx,
        )
    }

    /// Fetch a bounded UTF-8 file preview off the UI thread via `project/read`.
    #[allow(dead_code)] // Consumed by ReviewRail file previews and real-Host tests.
    pub(super) fn fetch_project_file_preview(
        &self,
        project_id: String,
        path: String,
        max_bytes: Option<usize>,
        cx: &mut Context<Self>,
    ) -> Task<Result<ProjectReadPreview, HostConfigError>> {
        self.run_host_config(
            "project/read",
            false,
            move |client| {
                block_on_host_rpc(|| async move {
                    client
                        .read_project_file_preview(&project_id, &path, max_bytes)
                        .await
                })
            },
            cx,
        )
    }

    /// Dispatch a generic slash command via `commands/execute` on one active Session.
    #[allow(dead_code)] // Consumed by Composer slash-command dispatch and real-Host tests.
    pub(super) fn execute_session_slash_command(
        &self,
        key: &SessionKey,
        line: String,
        attachments: Vec<CommandSubmitAttachment>,
        cx: &mut Context<Self>,
    ) -> Result<u64, EffectResult> {
        let Some(host) = self.host.as_ref() else {
            return Err(EffectResult::Unavailable);
        };
        let result = host.execute_session_slash_command(key, line, attachments);
        if result.is_ok() {
            cx.notify();
        }
        result
    }

    /// Request cancellation of an in-flight slash command on one active Session.
    #[allow(dead_code)] // Consumed by Composer slash-command cancellation and real-Host tests.
    pub(super) fn cancel_session_slash_command(
        &self,
        key: &SessionKey,
        request_id: u64,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        let Some(host) = self.host.as_ref() else {
            return EffectResult::Unavailable;
        };
        let result = host.cancel_session_slash_command(key, request_id);
        if result == EffectResult::Recorded {
            cx.notify();
        }
        result
    }

    /// Request a fresh `commands/list` snapshot on one active Session.
    #[allow(dead_code)] // Consumed by Composer slash-command refresh and real-Host tests.
    pub(super) fn refresh_session_commands(&self, key: &SessionKey, cx: &mut Context<Self>) {
        if let Some(host) = self.host.as_ref() {
            host.refresh_session_commands(key);
            cx.notify();
        }
    }

    /// Currently in-flight local slash-command invocations for one active Session.
    #[allow(dead_code)] // Consumed by Composer slash-command UI and real-Host tests.
    pub(super) fn session_in_flight_slash_commands(&self, key: &SessionKey) -> Vec<(u64, String)> {
        self.host
            .as_ref()
            .map_or_else(Vec::new, |host| host.session_in_flight_slash_commands(key))
    }

    /// Drain settled slash-command completions for one active Session.
    #[allow(dead_code)] // Consumed by Composer slash-command UI and real-Host tests.
    pub(super) fn take_session_slash_command_completions(
        &self,
        key: &SessionKey,
    ) -> Vec<HostCommandCompletion> {
        let mut drained = self
            .recent_slash_command_completions
            .borrow_mut()
            .remove(key)
            .map_or_else(Vec::new, |queue| queue.into_iter().collect());
        if let Some(host) = self.host.as_ref() {
            drained.extend(host.take_session_slash_command_completions(key));
        }
        drained
    }

    /// Switch one active Session's permission preset via `/permission <preset>`.
    ///
    /// Routes through `SessionIntent::SelectPermissionPreset` when the Session
    /// is projected so live Host bridges (generation-guarded) and deterministic
    /// preview UI tests share one dispatch path.
    pub(super) fn set_session_permission_preset(
        &mut self,
        key: &SessionKey,
        preset: String,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        if validate_permission_preset(&preset).is_err() {
            return EffectResult::Unavailable;
        }
        let result = if let Some(session) = self.projection.session(key) {
            if session.connection != ConnectionState::Online {
                return EffectResult::Unavailable;
            }
            let generation = session.generation;
            (self.effects.borrow_mut())(SessionIntent::SelectPermissionPreset {
                session: key.clone(),
                generation,
                preset: preset.clone(),
            })
        } else if let Some(host) = self.host.as_ref() {
            host.set_permission_preset(key, preset.clone())
        } else {
            return EffectResult::Unavailable;
        };
        if self.host.is_some() {
            self.sync_session_permission_from_host(key, cx);
            self.show_current_host_notices(cx);
        } else if result == EffectResult::Recorded {
            if let Some(session) = self
                .projection
                .sessions
                .iter_mut()
                .find(|session| &session.key == key)
            {
                session.permission.pending_preset = Some(preset);
                session.permission.last_error = None;
            }
            self.sync_active_composer_permission(cx);
        }
        cx.notify();
        result
    }

    /// Asynchronously fetch or refresh the active Host's `permissionPresets/catalog`,
    /// discarding any response whose Host instance or fetch generation is stale.
    pub(super) fn refresh_permission_catalog(&mut self, cx: &mut Context<Self>) {
        let Some(host) = self.host.as_ref() else {
            return;
        };
        let client = host.client();
        let host_token = Rc::clone(&host.catalog_instance_token);
        let revision = client.endpoint_revision();
        let (generation, state_changed) =
            host.permission_catalog.borrow_mut().begin_fetch(revision);
        let task = cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { client.permission_presets_catalog() })
                .await;
            let _ = this.update(cx, |this, cx| {
                this.finish_permission_catalog_fetch(&host_token, generation, result, cx);
            });
        });
        let previous = host
            .permission_catalog
            .borrow_mut()
            .set_task(generation, task);
        drop(previous);
        if state_changed {
            self.sync_permission_catalog_to_sessions(cx);
            cx.notify();
        }
    }

    fn finish_permission_catalog_fetch(
        &mut self,
        host_token: &Rc<()>,
        generation: u64,
        result: Result<PermissionCatalog, HostConfigError>,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = self.host.as_ref() else {
            return;
        };
        if !Rc::ptr_eq(&host.catalog_instance_token, host_token) {
            return;
        }
        let applied = host
            .permission_catalog
            .borrow_mut()
            .finish_fetch(generation, result);
        if applied {
            self.sync_permission_catalog_to_sessions(cx);
            cx.notify();
        }
    }

    fn sync_permission_catalog_after_poll(
        &mut self,
        action: PermissionCatalogPollAction,
        cx: &mut Context<Self>,
    ) {
        match action {
            PermissionCatalogPollAction::None => {}
            PermissionCatalogPollAction::MarkReconnectPending => {
                if let Some(host) = self.host.as_ref() {
                    host.permission_catalog
                        .borrow_mut()
                        .note_reconnect_pending();
                }
            }
            PermissionCatalogPollAction::RefreshInvalidated => {
                self.refresh_permission_catalog(cx);
            }
            PermissionCatalogPollAction::RefreshIfStale => {
                let should_refresh = self.host.as_ref().is_some_and(|host| {
                    let revision = host.local.endpoint_revision();
                    host.permission_catalog
                        .borrow()
                        .should_refresh_on_online(revision)
                });
                if should_refresh {
                    self.refresh_permission_catalog(cx);
                }
            }
        }
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    fn host_config_client(
        &self,
        operation: &'static str,
    ) -> Result<LocalProjectClient, HostConfigError> {
        if let Some(host) = self.host.as_ref() {
            return Ok(host.client());
        }
        let reason = match self.host_access.as_ref() {
            Some(HostAccessState::Starting) => "Host is still starting".to_owned(),
            Some(HostAccessState::Offline(_)) | None => "local Host is offline".to_owned(),
            Some(HostAccessState::OfflineRemote(target)) => {
                format!("remote Host ({target}) is offline")
            }
            Some(HostAccessState::Connected(_) | HostAccessState::ConnectedRemote(_)) => {
                "Host handle is unavailable".to_owned()
            }
        };
        Err(HostConfigError::Offline { operation, reason })
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    fn run_host_config<T, F>(
        &self,
        operation: &'static str,
        refresh_on_success: bool,
        call: F,
        cx: &mut Context<Self>,
    ) -> Task<Result<T, HostConfigError>>
    where
        T: Send + 'static,
        F: FnOnce(LocalProjectClient) -> Result<T, HostConfigError> + Send + 'static,
    {
        let client = match self.host_config_client(operation) {
            Ok(client) => client,
            Err(error) => return Task::ready(Err(error)),
        };
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { call(client) })
                .await;
            if refresh_on_success && result.is_ok() {
                let _ = this.update(cx, |this, cx| {
                    // `LocalProjectClient` already signalled the Host-scoped watch
                    // channel for sibling windows; notify local bridges directly and
                    // surface any queue-full notice immediately.
                    if let Some(host) = this.host.as_ref() {
                        host.broadcast_local_model_catalog_refresh();
                    }
                    this.show_current_host_notices(cx);
                });
            }
            result
        })
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn describe_host_settings(
        &self,
        cx: &mut Context<Self>,
    ) -> Task<Result<SettingsDescription, HostConfigError>> {
        self.run_host_config(
            "settings/describe",
            false,
            |client| client.describe_settings(),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn update_host_settings(
        &self,
        ns: String,
        patch: Value,
        expected_revision: Option<u64>,
        cx: &mut Context<Self>,
    ) -> Task<Result<SettingsNamespaceView, HostConfigError>> {
        self.run_host_config(
            "settings/update",
            true,
            move |client| client.update_settings(&ns, patch, expected_revision),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn mutate_host_settings(
        &self,
        ns: String,
        ops: Vec<SettingsPathOp>,
        expected_revision: Option<u64>,
        cx: &mut Context<Self>,
    ) -> Task<Result<SettingsNamespaceView, HostConfigError>> {
        self.run_host_config(
            "settings/mutate",
            true,
            move |client| client.mutate_settings(&ns, &ops, expected_revision),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn describe_host_credentials(
        &self,
        refs: Vec<String>,
        cx: &mut Context<Self>,
    ) -> Task<Result<HashMap<String, CredentialInfo>, HostConfigError>> {
        self.run_host_config(
            "credentials/describe",
            false,
            move |client| {
                let borrowed: Vec<&str> = refs.iter().map(String::as_str).collect();
                client.describe_credentials(&borrowed)
            },
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn set_host_credential(
        &self,
        reference: String,
        value: String,
        cx: &mut Context<Self>,
    ) -> Task<Result<(), HostConfigError>> {
        self.run_host_config(
            "credentials/set",
            true,
            move |client| client.set_credential(&reference, &value),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn unset_host_credential(
        &self,
        reference: String,
        cx: &mut Context<Self>,
    ) -> Task<Result<(), HostConfigError>> {
        self.run_host_config(
            "credentials/unset",
            true,
            move |client| client.unset_credential(&reference),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn list_configurable_providers(
        &self,
        cx: &mut Context<Self>,
    ) -> Task<Result<Vec<ConfigurableProvider>, HostConfigError>> {
        self.run_host_config(
            "llm/listConfigurableProviders",
            false,
            |client| client.list_configurable_providers(),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn discover_host_models(
        &self,
        settings_ns: String,
        request: ModelDiscoveryRequest,
        cx: &mut Context<Self>,
    ) -> Task<Result<Vec<DiscoveredModel>, HostConfigError>> {
        self.run_host_config(
            "llm/discoverModels",
            false,
            move |client| client.discover_models(&settings_ns, &request),
            cx,
        )
    }

    /// Snapshot of the Host-observed queue for `key` from `session/observeState`.
    pub(super) fn host_queue_for(&self, key: &SessionKey) -> Vec<SessionQueuedItem> {
        let Some(host) = &self.host else {
            return Vec::new();
        };
        let sessions = host.sessions.borrow();
        sessions
            .get(key)
            .map_or_default(|active| active.bridge.host_queue().to_vec())
    }

    /// Whether `key` is in the paused Host queue state (`active && !running && !queue.is_empty()`).
    pub(super) fn host_queue_paused_for(&self, key: &SessionKey) -> bool {
        let Some(host) = &self.host else {
            return false;
        };
        let sessions = host.sessions.borrow();
        sessions
            .get(key)
            .is_some_and(|active| active.bridge.host_queue_paused())
    }

    /// Update the shared Session model selection via `session/selectModel`.
    #[allow(dead_code)] // Direct Host helper retained alongside SessionIntent::SelectModel.
    pub(super) fn select_session_model(
        &self,
        key: &SessionKey,
        selection: ModelSelection,
    ) -> EffectResult {
        let Some(host) = &self.host else {
            return EffectResult::Unavailable;
        };
        let mut sessions = host.sessions.borrow_mut();
        let Some(active) = sessions.get_mut(key) else {
            return EffectResult::Unavailable;
        };
        active.bridge.select_model(selection)
    }

    /// Submit a prompt via native `session/prompt` (`Queue` or `Steer`).
    #[allow(dead_code)] // Direct Host helper retained alongside SessionIntent::Send.
    pub(super) fn submit_session_prompt(
        &self,
        key: &SessionKey,
        request_id: String,
        text: String,
        mode: PromptMode,
    ) -> EffectResult {
        let Some(host) = &self.host else {
            return EffectResult::Unavailable;
        };
        let mut sessions = host.sessions.borrow_mut();
        let Some(active) = sessions.get_mut(key) else {
            return EffectResult::Unavailable;
        };
        active.bridge.prompt_with_mode(request_id, text, mode)
    }

    /// Mutate one pending Host queue item via `session/updateQueue`.
    #[allow(dead_code)] // Direct Host helper retained alongside SessionIntent queue variants.
    pub(super) fn update_session_queue(
        &self,
        key: &SessionKey,
        item_id: String,
        action: QueueUpdateAction,
    ) -> EffectResult {
        let Some(host) = &self.host else {
            return EffectResult::Unavailable;
        };
        let mut sessions = host.sessions.borrow_mut();
        let Some(active) = sessions.get_mut(key) else {
            return EffectResult::Unavailable;
        };
        active.bridge.update_queue(item_id, action)
    }

    fn drain_catalog_events(
        &mut self,
        events: &Rc<RefCell<mpsc::Receiver<CatalogStreamEvent>>>,
        cx: &mut Context<Self>,
    ) {
        let mut changed = false;
        let mut saw_session_list = false;
        let mut receiver = events.borrow_mut();
        while let Ok(event) = receiver.try_recv() {
            match event {
                CatalogStreamEvent::SessionList(list) => {
                    self.session_catalog.apply_session_list(list);
                    saw_session_list = true;
                }
                CatalogStreamEvent::Workspace(event) => {
                    self.session_catalog.apply_workspace_event(event);
                }
                CatalogStreamEvent::Control(event) => {
                    self.session_catalog.apply_control_event(event);
                }
                CatalogStreamEvent::HostRediscovered {
                    ownership,
                    revision,
                } => {
                    self.apply_catalog_host_rediscovered(&ownership, revision, cx);
                }
            }
            changed = true;
        }
        drop(receiver);
        if saw_session_list {
            let catalog = &self.session_catalog;
            self.evicted_cold_sessions
                .retain(|id| catalog.session_metadata(id).is_some());
            self.prune_preserved_cold_state();
            self.apply_pending_startup_restore(cx);
        }
        if changed {
            self.navigation.update(cx, |_, cx| cx.notify());
            cx.notify();
        }
    }

    fn drain_work_events(
        &mut self,
        events: &Rc<RefCell<mpsc::Receiver<WorkSyncEvent>>>,
        cx: &mut Context<Self>,
    ) {
        let mut changed = false;
        let mut drained = Vec::new();
        {
            let mut receiver = events.borrow_mut();
            while let Ok(event) = receiver.try_recv() {
                drained.push(event);
            }
        }
        for event in drained {
            self.apply_work_sync_event(event);
            changed = true;
        }
        if changed {
            cx.notify();
        }
    }

    fn apply_catalog_host_rediscovered(
        &mut self,
        ownership: &LocalHostOwnership,
        revision: u64,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = self.host.as_ref() else {
            return;
        };
        if let Some(worker) = host.catalog.borrow_mut().as_mut() {
            worker.revision = worker.revision.max(revision);
        }
        let connection = if host.sessions.borrow().is_empty()
            || self
                .host_access
                .as_ref()
                .is_some_and(HostAccessState::is_connected)
        {
            ConnectionState::Online
        } else {
            host.connection()
        };
        let next = Some(HostAccessState::with_ownership(ownership, connection));
        if self.host_access != next {
            self.host_access = next;
        }
        self.refresh_permission_catalog(cx);
    }

    #[allow(dead_code)] // Consumed by T5b-2 sidebar search input (navigation.rs).
    pub(super) fn set_catalog_query(&mut self, query: String, cx: &mut Context<Self>) {
        let trimmed = query.trim().to_owned();
        self.catalog_filter.query = query;
        self.catalog_search_generation = self.catalog_search_generation.wrapping_add(1);
        let generation = self.catalog_search_generation;
        if trimmed.is_empty() {
            self.catalog_search_task = None;
            self.session_catalog.search_overlay_mut().clear();
            self.navigation.update(cx, |_, cx| cx.notify());
            cx.notify();
            return;
        }
        self.session_catalog
            .search_overlay_mut()
            .begin_search(trimmed.clone());
        let Some(client) = self.host.as_ref().map(ActiveHost::client) else {
            self.catalog_search_task = None;
            self.session_catalog
                .search_overlay_mut()
                .apply_error(&trimmed, "Host is offline.");
            self.navigation.update(cx, |_, cx| cx.notify());
            cx.notify();
            return;
        };
        let query_for_rpc = trimmed.clone();
        self.catalog_search_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(CATALOG_SEARCH_DEBOUNCE)
                .await;
            let rpc_query = query_for_rpc.clone();
            let result = cx
                .background_executor()
                .spawn(async move { client.search_sessions(&rpc_query) })
                .await;
            let _ = this.update(cx, |this, cx| {
                if this.catalog_search_generation != generation {
                    return;
                }
                match result {
                    Ok(search_result) => {
                        this.session_catalog
                            .search_overlay_mut()
                            .apply_result(&query_for_rpc, search_result);
                    }
                    Err(error) => {
                        let message = format_catalog_rpc_error("search sessions", &error);
                        this.session_catalog
                            .search_overlay_mut()
                            .apply_error(&query_for_rpc, message);
                    }
                }
                this.navigation.update(cx, |_, cx| cx.notify());
                cx.notify();
            });
        }));
        self.navigation.update(cx, |_, cx| cx.notify());
        cx.notify();
    }

    #[allow(dead_code)] // Consumed by T5b-2 sidebar archive toggle (navigation.rs).
    pub(super) fn toggle_catalog_archived(&mut self, cx: &mut Context<Self>) {
        self.catalog_filter.include_archived = !self.catalog_filter.include_archived;
        self.navigation.update(cx, |_, cx| cx.notify());
        cx.notify();
    }

    #[allow(dead_code)] // Consumed by T5b-2 sidebar session list (navigation.rs).
    pub(super) fn open_or_attach_catalog_session(
        &mut self,
        session_id: String,
        workspace_id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if let Some(existing_key) = self.attached_session_key(&session_id) {
            self.touch_active_session(&session_id);
            self.catalog_notice = None;
            if self.projection.session(&existing_key).is_some() {
                self.pending_catalog_select = None;
                let window_handle = self.window_handle;
                let weak = cx.weak_entity();
                cx.defer(move |cx| {
                    let _ = window_handle.update(cx, |_, window, cx| {
                        if let Some(workbench) = weak.upgrade() {
                            workbench.update(cx, |this, cx| {
                                this.open_session(existing_key, window, cx);
                            });
                        }
                    });
                });
            } else {
                self.pending_catalog_select = Some(session_id);
            }
            self.navigation.update(cx, |_, cx| cx.notify());
            cx.notify();
            return;
        }

        if self.host.is_none() {
            if let Some(existing_key) = self
                .projection
                .sessions
                .iter()
                .find(|session| session.key.session_id == session_id)
                .map(|session| session.key.clone())
            {
                self.touch_active_session(&session_id);
                let window_handle = self.window_handle;
                let weak = cx.weak_entity();
                cx.defer(move |cx| {
                    let _ = window_handle.update(cx, |_, window, cx| {
                        if let Some(workbench) = weak.upgrade() {
                            workbench.update(cx, |this, cx| {
                                this.open_session(existing_key, window, cx);
                            });
                        }
                    });
                });
            } else {
                self.set_catalog_notice(
                    Some("Host is offline. Reconnect to open historical sessions.".to_owned()),
                    cx,
                );
            }
            return;
        }

        if !self.has_active_session_capacity() {
            self.set_catalog_notice(Some(Self::active_session_cap_notice()), cx);
            return;
        }

        let (key, project_title) = self.resolve_catalog_session_target(&session_id, workspace_id);
        self.pending_catalog_select = Some(session_id);
        self.catalog_notice = None;
        let window_handle = self.window_handle;
        let weak = cx.weak_entity();
        cx.defer(move |cx| {
            let _ = window_handle.update(cx, |_, window, cx| {
                if let Some(workbench) = weak.upgrade() {
                    workbench.update(cx, |this, cx| {
                        this.finish_catalog_attach_in_window(&key, &project_title, window, cx);
                    });
                }
            });
        });
        self.navigation.update(cx, |_, cx| cx.notify());
        cx.notify();
    }

    fn attached_session_key(&self, session_id: &str) -> Option<SessionKey> {
        self.host.as_ref().and_then(|host| {
            host.sessions
                .borrow()
                .keys()
                .find(|key| key.session_id == session_id)
                .cloned()
        })
    }

    fn evict_active_session_by_id(&mut self, session_id: &str) -> bool {
        self.evicted_cold_sessions.insert(session_id.to_owned());
        let Some(host) = self.host.as_ref() else {
            return self.remove_active_session(session_id);
        };
        let key = host
            .sessions
            .borrow()
            .keys()
            .find(|key| key.session_id == session_id)
            .cloned();
        let removed = key.and_then(|key| {
            self.recent_slash_command_completions
                .borrow_mut()
                .remove(&key);
            host.sessions.borrow_mut().remove(&key)
        });
        self.remove_active_session(session_id);
        if removed.is_some() {
            drop(removed);
            true
        } else {
            false
        }
    }

    fn finish_catalog_attach_in_window(
        &mut self,
        key: &SessionKey,
        project_title: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(existing_key) = self.attached_session_key(&key.session_id) {
            self.touch_active_session(&key.session_id);
            if self.projection.session(&existing_key).is_some() {
                self.pending_catalog_select = None;
                self.open_session(existing_key, window, cx);
            }
            cx.notify();
            return;
        }
        if let Err(reason) = self.admit_active_session_capacity(&key.session_id, window, cx) {
            if self.pending_catalog_select.as_deref() == Some(key.session_id.as_str()) {
                self.pending_catalog_select = None;
            }
            self.set_catalog_notice(Some(reason), cx);
            return;
        }
        let Some(host) = self.host.as_ref() else {
            return;
        };
        let needs_follow = host
            .sessions
            .borrow()
            .get(key)
            .is_none_or(|active| active.bridge.has_terminated());
        if needs_follow {
            let generation = self
                .projection
                .session(key)
                .map_or(0, |session| session.generation);
            host.follow(project_title, key.clone(), generation, 0, None, window, cx);
        }
        self.touch_active_session(&key.session_id);
        self.drain_session(key, window, cx);
        cx.notify();
    }

    fn resolve_catalog_session_target(
        &self,
        session_id: &str,
        workspace_id: Option<String>,
    ) -> (SessionKey, String) {
        if let Some(existing) = self
            .projection
            .sessions
            .iter()
            .find(|session| session.key.session_id == session_id)
        {
            return (existing.key.clone(), existing.project_title.clone());
        }
        let resolved_ws =
            workspace_id.or_else(|| self.session_catalog.workspace_id_for_session(session_id));
        if let Some(ws_id) = resolved_ws.as_deref()
            && let Some((title, path)) = self.session_catalog.workspace_metadata(ws_id)
        {
            let key = SessionKey::new(
                WorktreeKey::new(ProjectKey::new(self.host_id.as_str(), ws_id), path),
                session_id,
            );
            return (key, title.to_owned());
        }
        let (fallback_ws_id, fallback_path, fallback_title) =
            if let Some(project) = self.host.as_ref().and_then(|host| host.local.project()) {
                (
                    resolved_ws.unwrap_or_else(|| project.project_id.clone()),
                    self.session_catalog
                        .session_metadata(session_id)
                        .and_then(|(_, cwd)| cwd.map(str::to_owned))
                        .unwrap_or_else(|| project.path.clone()),
                    project.title.clone(),
                )
            } else {
                let path = self
                    .session_catalog
                    .session_metadata(session_id)
                    .and_then(|(_, cwd)| cwd.map(str::to_owned))
                    .unwrap_or_else(|| "workspace".to_owned());
                (
                    resolved_ws.unwrap_or_else(|| "unassigned".to_owned()),
                    path,
                    "Workspace".to_owned(),
                )
            };
        let key = SessionKey::new(
            WorktreeKey::new(
                ProjectKey::new(self.host_id.as_str(), fallback_ws_id),
                fallback_path,
            ),
            session_id,
        );
        (key, fallback_title)
    }

    #[allow(dead_code)] // Consumed by T5b-2 sidebar workspace actions (navigation.rs).
    pub(super) fn create_workspace_session(
        &mut self,
        workspace_id: String,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.host.as_ref().map(ActiveHost::client) else {
            self.set_catalog_notice(
                Some("Host is offline. Reconnect to create a session.".to_owned()),
                cx,
            );
            return;
        };
        let target_workspace = workspace_id.clone();
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { client.create_session(&workspace_id) })
                .await;
            let _ = this.update(cx, |this, cx| match result {
                Ok(session_id) => {
                    let cwd = this
                        .session_catalog
                        .workspace_metadata(&target_workspace)
                        .map(|(_, path)| path.to_owned());
                    let host_id = this.host_id.clone();
                    this.session_catalog
                        .upsert_local_session(LocalSessionUpsert {
                            session_id: session_id.clone(),
                            workspace_id: Some(target_workspace.clone()),
                            cwd,
                            host_id: Some(host_id),
                            ..LocalSessionUpsert::default()
                        });
                    this.promote_pending_work_draft_for_workspace(&target_workspace, &session_id);
                    this.open_or_attach_catalog_session(session_id, Some(target_workspace), cx);
                    if this.catalog_notice.is_none() {
                        this.set_catalog_notice(Some("Created session.".to_owned()), cx);
                    }
                }
                Err(error) => {
                    this.set_catalog_notice(
                        Some(format_catalog_rpc_error("create session", &error)),
                        cx,
                    );
                }
            });
        })
        .detach();
    }

    #[allow(dead_code)] // Consumed by T5b-2 sidebar session actions (navigation.rs).
    pub(super) fn archive_catalog_session(
        &mut self,
        session_id: String,
        stop_activity: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.host.as_ref().map(ActiveHost::client) else {
            self.set_catalog_notice(
                Some("Host is offline. Reconnect to archive sessions.".to_owned()),
                cx,
            );
            return;
        };
        let target_id = session_id.clone();
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { client.archive_session(&session_id, stop_activity) })
                .await;
            let _ = this.update(cx, |this, cx| match result {
                Ok(()) => {
                    this.session_catalog.set_session_archived(&target_id, true);
                    this.set_catalog_notice(Some("Archived session.".to_owned()), cx);
                }
                Err(error) => {
                    this.set_catalog_notice(
                        Some(format_catalog_rpc_error("archive session", &error)),
                        cx,
                    );
                }
            });
        })
        .detach();
    }

    #[allow(dead_code)] // Consumed by T5b-2 sidebar session actions (navigation.rs).
    pub(super) fn unarchive_catalog_session(&mut self, session_id: String, cx: &mut Context<Self>) {
        let Some(client) = self.host.as_ref().map(ActiveHost::client) else {
            self.set_catalog_notice(
                Some("Host is offline. Reconnect to restore sessions.".to_owned()),
                cx,
            );
            return;
        };
        let target_id = session_id.clone();
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { client.unarchive_session(&session_id) })
                .await;
            let _ = this.update(cx, |this, cx| match result {
                Ok(()) => {
                    this.session_catalog.set_session_archived(&target_id, false);
                    this.set_catalog_notice(Some("Restored session.".to_owned()), cx);
                }
                Err(error) => {
                    this.set_catalog_notice(
                        Some(format_catalog_rpc_error("restore session", &error)),
                        cx,
                    );
                }
            });
        })
        .detach();
    }

    #[allow(dead_code)] // Consumed by T5b-2 sidebar session actions (navigation.rs).
    pub(super) fn toggle_pin_catalog_session(
        &mut self,
        session_id: String,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.host.as_ref().map(ActiveHost::client) else {
            self.set_catalog_notice(
                Some("Host is offline. Reconnect to update pinned sessions.".to_owned()),
                cx,
            );
            return;
        };
        let currently_pinned = self.session_catalog.is_pinned(&session_id);
        let target_id = session_id.clone();
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move {
                    if currently_pinned {
                        client.unpin_session(&session_id)
                    } else {
                        client.pin_session(&session_id)
                    }
                })
                .await;
            let _ = this.update(cx, |this, cx| match result {
                Ok(()) => {
                    let next_pinned = !currently_pinned;
                    this.session_catalog
                        .set_session_pinned(&target_id, next_pinned);
                    let receipt = if next_pinned {
                        "Pinned session."
                    } else {
                        "Unpinned session."
                    };
                    this.set_catalog_notice(Some(receipt.to_owned()), cx);
                }
                Err(error) => {
                    let action = if currently_pinned {
                        "unpin session"
                    } else {
                        "pin session"
                    };
                    this.set_catalog_notice(Some(format_catalog_rpc_error(action, &error)), cx);
                }
            });
        })
        .detach();
    }

    #[allow(dead_code)] // Consumed by T5b-2 sidebar & timeline fork actions.
    pub(super) fn fork_catalog_session(
        &mut self,
        session_id: String,
        at_seq: Option<i64>,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.host.as_ref().map(ActiveHost::client) else {
            self.set_catalog_notice(
                Some("Host is offline. Reconnect to fork sessions.".to_owned()),
                cx,
            );
            return;
        };
        let source_id = session_id.clone();
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { client.fork_session(&session_id, at_seq, None) })
                .await;
            let _ = this.update(cx, |this, cx| match result {
                Ok(SessionForkResult {
                    session_id: forked_id,
                }) => {
                    let workspace_id = this.session_catalog.workspace_id_for_session(&source_id);
                    this.session_catalog.note_forked_session(
                        &source_id,
                        forked_id.clone(),
                        None,
                        None,
                    );
                    this.open_or_attach_catalog_session(forked_id, workspace_id, cx);
                    if this.catalog_notice.is_none() {
                        this.set_catalog_notice(Some("Forked session.".to_owned()), cx);
                    }
                }
                Err(error) => {
                    this.set_catalog_notice(
                        Some(format_catalog_rpc_error("fork session", &error)),
                        cx,
                    );
                }
            });
        })
        .detach();
    }
}

fn block_on_host_rpc<T, F>(call: F) -> Result<T, HostConfigError>
where
    F: AsyncFnOnce() -> Result<T, HostConfigError>,
{
    let executor = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(HostConfigError::Executor)?;
    executor.block_on(call())
}

fn format_permission_catalog_error(error: &HostConfigError) -> String {
    match error {
        HostConfigError::Offline { .. } => {
            "Could not load Host permission presets while offline.".to_owned()
        }
        other => {
            bounded_status(format!("Could not load Host permission presets: {other}")).to_string()
        }
    }
}

pub(super) fn format_attachment_fetch_error(error: &HostConfigError) -> String {
    if let Some(reason) = error.attachment_error_reason() {
        return super::host_bridge::attachment_error_copy(&reason);
    }
    if error.is_offline() {
        return "Could not load this image while the Host is offline. Reconnect and try again."
            .to_owned();
    }
    bounded_status(format!("Could not load this image: {error}")).to_string()
}

fn format_catalog_rpc_error(action: &str, error: &HostConfigError) -> String {
    match error {
        HostConfigError::Offline { .. } => {
            format!("Host is offline. Reconnect to {action}.")
        }
        HostConfigError::ReadOnly { message, .. } => {
            bounded_status(format!("Cannot {action}: {message}")).to_string()
        }
        HostConfigError::Client { source, .. } => match source.as_ref() {
            ClientError::Remote { code, message, .. } => match code.as_str() {
                "workspace/session-active" => {
                    "Session is still active. Stop its activity before archiving.".to_owned()
                }
                "session/migration-required" => {
                    "Session format migration is required before forking.".to_owned()
                }
                "session/not-found" | "session/disposed" => {
                    "Session is no longer available on this Host.".to_owned()
                }
                _ => bounded_status(format!("Could not {action}: {message}")).to_string(),
            },
            other => bounded_status(format!("Could not {action}: {other}")).to_string(),
        },
        other => bounded_status(format!("Could not {action}: {other}")).to_string(),
    }
}

#[cfg(test)]
mod tests {
    use metis::client::{ClientError, PermissionCatalog, PermissionPresetOption};
    use serde_json::Value;

    use super::*;

    fn sample_catalog(default_preset: &str, include_auto: bool) -> PermissionCatalog {
        let mut options = vec![
            PermissionPresetOption {
                value: "read-only".to_owned(),
                name: "Read only".to_owned(),
                description: Some("Inspect files only".to_owned()),
            },
            PermissionPresetOption {
                value: "workspace-write".to_owned(),
                name: "Workspace write".to_owned(),
                description: Some("Edit workspace files".to_owned()),
            },
        ];
        if include_auto {
            options.push(PermissionPresetOption {
                value: "auto".to_owned(),
                name: "Auto".to_owned(),
                description: Some("AI-reviewed approvals".to_owned()),
            });
        }
        PermissionCatalog {
            default_options: options[..2].to_vec(),
            options,
            default_preset: default_preset.to_owned(),
        }
    }

    #[test]
    fn permission_catalog_tracker_handles_loading_ready_unsupported_failed_and_stale_generations() {
        let mut tracker = PermissionCatalogTracker::new(0);
        assert_eq!(tracker.state(), PermissionCatalogState::Loading);

        // 1. Initial fetch loads catalog into `Ready`.
        let (gen_1, state_changed_1) = tracker.begin_fetch(0);
        assert_eq!(gen_1, 1);
        assert!(!state_changed_1);
        let first = sample_catalog("workspace-write", false);
        assert!(tracker.finish_fetch(gen_1, Ok(first.clone())));
        assert_eq!(
            tracker.state(),
            PermissionCatalogState::Ready(Rc::new(first.clone()))
        );
        assert!(!tracker.should_refresh_on_online(0));

        // 2. Same-revision invalidation (`permission-presets/catalog-changed`) keeps current
        // `Ready` catalog visible without flickering to `Loading`, and discards stale replies.
        let (gen_2, state_changed_2) = tracker.begin_fetch(0);
        assert_eq!(gen_2, 2);
        assert!(!state_changed_2);
        assert_eq!(
            tracker.state(),
            PermissionCatalogState::Ready(Rc::new(first))
        );
        assert!(!tracker.finish_fetch(
            gen_1,
            Err(HostConfigError::Offline {
                operation: "permissionPresets/catalog",
                reason: "stale failure".to_owned(),
            }),
        ));
        let refreshed = sample_catalog("read-only", true);
        assert!(tracker.finish_fetch(gen_2, Ok(refreshed.clone())));
        assert_eq!(
            tracker.state(),
            PermissionCatalogState::Ready(Rc::new(refreshed))
        );

        // 3. `is_endpoint_unsupported` transitions silently to `Unsupported`.
        let (gen_3, _) = tracker.begin_fetch(0);
        let unsupported = HostConfigError::Client {
            operation: "permissionPresets/catalog",
            source: Box::new(ClientError::Remote {
                code: "gateway/method-unavailable".to_owned(),
                message: "method not found".to_owned(),
                details: Value::Null,
            }),
        };
        assert!(unsupported.is_endpoint_unsupported());
        assert!(tracker.finish_fetch(gen_3, Err(unsupported)));
        assert_eq!(tracker.state(), PermissionCatalogState::Unsupported);

        // 4. Host endpoint revision bump (rediscovery) resets to `Loading` to re-probe.
        assert!(tracker.should_refresh_on_online(1));
        let (gen_4, state_changed_4) = tracker.begin_fetch(1);
        assert!(state_changed_4);
        assert_eq!(tracker.state(), PermissionCatalogState::Loading);

        // 5. Non-unsupported failures record bounded `Failed(String)` and retry on online.
        assert!(tracker.finish_fetch(
            gen_4,
            Err(HostConfigError::Offline {
                operation: "permissionPresets/catalog",
                reason: "connection refused".to_owned(),
            }),
        ));
        assert!(matches!(
            tracker.state(),
            PermissionCatalogState::Failed(ref msg) if msg.contains("offline")
        ));
        assert!(tracker.should_refresh_on_online(1));

        // 6. Reconnect marks refresh needed even when `Ready`.
        let (gen_5, state_changed_5) = tracker.begin_fetch(1);
        assert!(state_changed_5);
        assert!(tracker.finish_fetch(gen_5, Ok(sample_catalog("workspace-write", false))));
        assert!(!tracker.should_refresh_on_online(1));
        tracker.note_reconnect_pending();
        assert!(tracker.should_refresh_on_online(1));
    }
}
