//! UI-thread Host Session bridge between the async transport and the bounded
//! projection reducer. No GPUI types appear here: the product entry drains
//! this bridge and hands the resulting projection to the native Workbench.

use std::{
    collections::{BTreeMap, VecDeque},
    rc::Rc,
};

use metis::{
    client::{
        ApprovalOutcome, AttachmentErrorReason, CatalogModel, CatalogProviderFailure, ClientError,
        ClientResult, CommandDescriptor, CommandExecuteOutcome, CommandExecuteResponse,
        CommandSubmitAttachment, HostEvent, ImageLimitsProjection, ModelCatalog, ModelSelection,
        PermissionSelection, PromptMode, PromptPart, QueueUpdateAction, SessionQueuedItem,
        SessionStateSnapshot, TerminalErrorKind, TextBudgetError, TransportErrorDisposition,
        UserQuestionOutcome, validate_permission_preset, validate_prompt_parts,
    },
    session_transport::{ProjectionObserveState, TransportCommand, TransportEvent},
};
use tokio::sync::mpsc;

use super::{
    ConnectionState, EffectResult, QueueItemProjection, SessionCommandState, SessionIntent,
    SessionKey, SessionPermissionState, SessionProjection,
    host_projection::{
        HostCommandEntry, HostCompactionEntry, HostSessionReducer, HostUserAttachment,
        JobOutputProjection, SessionJobsProjection, UserQuestionProjection,
    },
    local_host::PermissionCatalogState,
};
use crate::workbench::history::ApprovalDecision;

/// Notice delivery is best-effort; the oldest entries drop first so a broken
/// Host cannot grow the queue without bound.
const NOTICE_LIMIT: usize = 8;
const NOTICE_TEXT_BYTES: usize = 2 * 1024;
const NOTICE_TOTAL_BYTES: usize = 4 * 1024;
const PERMISSION_ERROR_BYTES: usize = 512;
/// Matches the Session transport slash-command budget (`8` concurrent in-flight + `16` queued).
const MAX_IN_FLIGHT_SLASH_COMMANDS: usize = 24;
const SLASH_COMPLETION_LIMIT: usize = 32;
const SLASH_COMMAND_ID_BYTES: usize = 256;
const SLASH_COMMAND_TEXT_BYTES: usize = 16 * 1024;
const SLASH_ERROR_BYTES: usize = 512;
const SLASH_DISCONNECTED_MESSAGE: &str = "Host disconnected before command finished.";

pub(super) struct GitDiffResult {
    pub(super) request_id: u64,
    pub(super) result: ClientResult<String>,
}

impl GitDiffResult {
    /// User-facing error text for a failed `git/diff` response, mapping structured
    /// Host text-budget errors to actionable copy instead of raw RPC errors.
    #[allow(dead_code)] // Consumed by ReviewRail error surfaces and unit tests.
    pub(super) fn error_message(&self) -> Option<String> {
        let Err(error) = &self.result else {
            return None;
        };
        if let Some(budget) = error.text_budget_error() {
            return Some(text_budget_error_copy(&budget));
        }
        Some(format!("Host git/diff request failed: {error}"))
    }
}

pub(super) struct PromptReceipt {
    pub(super) session: SessionKey,
    pub(super) request_id: String,
    pub(super) accepted: bool,
}

/// Structured failure from `session/updateQueue` so Composer UI can recover
/// edited drafts when the item was claimed or removed (`session/queue-item-not-found`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct QueueUpdateError {
    pub(super) session: SessionKey,
    pub(super) item_id: String,
    pub(super) remote_code: Option<String>,
    pub(super) message: String,
}

impl QueueUpdateError {
    pub(super) fn is_item_not_found(&self) -> bool {
        self.remote_code.as_deref() == Some("session/queue-item-not-found")
    }
}

/// UI-facing upward-history pagination state derived from `HostSessionReducer`
/// and the bridge's in-flight request/error tracking.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(super) struct HistoryPaginationView {
    pub(super) can_load_older: bool,
    pub(super) loading_older: bool,
    pub(super) reached_visible_limit: bool,
    pub(super) older_error: Option<String>,
}

impl HistoryPaginationView {
    pub(super) fn is_visible(&self) -> bool {
        self.can_load_older
            || self.loading_older
            || self.older_error.is_some()
            || self.reached_visible_limit
    }
}

/// UI-facing Session permission preset state combining the authoritative Host
/// `permissions` projection with in-flight `/permission <preset>` switch and
/// bounded error feedback.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(super) struct HostPermissionState {
    pub(super) selection: Option<PermissionSelection>,
    pub(super) pending_preset: Option<String>,
    pub(super) last_error: Option<String>,
}

/// Per-Session slash-command catalog state from `commands/list`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(in crate::workbench) enum HostCommandCatalogState {
    #[default]
    Cold,
    Loading {
        cached: Option<Rc<Vec<CommandDescriptor>>>,
    },
    Ready(Rc<Vec<CommandDescriptor>>),
    /// Host does not expose `commands/list`; UI degrades silently.
    Unsupported,
    /// Bounded error copy when reading `commands/list` failed on a live Host,
    /// preserving any previously cached descriptors so menus do not go blank.
    Failed {
        message: String,
        cached: Option<Rc<Vec<CommandDescriptor>>>,
    },
}

impl HostCommandCatalogState {
    fn cached(&self) -> Option<Rc<Vec<CommandDescriptor>>> {
        match self {
            Self::Ready(commands) => Some(Rc::clone(commands)),
            Self::Loading { cached } | Self::Failed { cached, .. } => cached.clone(),
            Self::Cold | Self::Unsupported => None,
        }
    }
}

/// Outcome of one generic `commands/execute` invocation settled by the bridge.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(in crate::workbench) enum HostCommandOutcome {
    MatchedSuccess {
        command_id: String,
        text: Option<String>,
        source_event_seq: Option<i64>,
    },
    MatchedError {
        command_id: String,
        text: String,
    },
    NotMatched,
    Cancelled,
    TransportError(String),
}

/// Settled completion record for one local slash-command execution.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(in crate::workbench) struct HostCommandCompletion {
    pub(super) request_id: u64,
    pub(super) line: String,
    pub(super) outcome: HostCommandOutcome,
}

/// Correlates an asynchronous `session/page` request with the bridge generation
/// and single-flight slot that started it so stale replies are discarded.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct OlderPageTicket {
    pub(super) generation: u64,
    pub(super) request_id: u64,
    pub(super) through_seq: i64,
    pub(super) before_seq: i64,
}

struct PendingPrompt {
    request_id: String,
}

#[derive(Default)]
enum CatalogState {
    #[default]
    Unavailable,
    Loading,
    Ready {
        models: Rc<Vec<CatalogModel>>,
        default_selection: Option<ModelSelection>,
        /// Set only when the Host's configured `catalog.default` is unavailable and
        /// the client fell back to another catalog model; materialized on first prompt
        /// if the Session still has no Host `modelSelection`.
        fallback_selection: Option<ModelSelection>,
        failures: Rc<Vec<CatalogProviderFailure>>,
    },
}

#[derive(PartialEq, Eq)]
enum LinkState {
    Connecting,
    Online,
    // A rejected frame invalidates stream order for this generation.
    Terminated,
}

struct PendingPermissionRequest {
    request_id: u64,
    preset: String,
    settled_ok: bool,
}

#[derive(Default)]
struct BridgePermissionState {
    request_counter: u64,
    pending: Option<PendingPermissionRequest>,
    projections_observe_active: bool,
    last_error: Option<String>,
    catalog_invalidated: bool,
}

impl BridgePermissionState {
    fn reset_generation(&mut self) {
        self.pending = None;
        self.projections_observe_active = true;
        self.last_error = None;
        self.catalog_invalidated = false;
    }

    fn clear_in_flight(&mut self) {
        self.pending = None;
        self.projections_observe_active = false;
        self.catalog_invalidated = false;
    }
}

struct PendingSlashCommand {
    line: String,
}

#[derive(Default)]
struct BridgeSlashCommandsState {
    catalog: HostCommandCatalogState,
    request_counter: u64,
    in_flight: BTreeMap<u64, PendingSlashCommand>,
    completions: VecDeque<HostCommandCompletion>,
}

impl BridgeSlashCommandsState {
    fn next_request_id(&self) -> u64 {
        let next = self.request_counter.wrapping_add(1);
        if next == 0 { 1 } else { next }
    }

    fn push_completion(&mut self, completion: HostCommandCompletion) {
        while self.completions.len() >= SLASH_COMPLETION_LIMIT {
            self.completions.pop_front();
        }
        self.completions.push_back(completion);
    }

    fn settle_orphaned(&mut self) {
        if self.in_flight.is_empty() {
            return;
        }
        let orphaned = std::mem::take(&mut self.in_flight);
        for (request_id, pending) in orphaned {
            self.push_completion(HostCommandCompletion {
                request_id,
                line: pending.line,
                outcome: HostCommandOutcome::TransportError(SLASH_DISCONNECTED_MESSAGE.to_owned()),
            });
        }
    }

    fn reset_generation(&mut self) {
        self.catalog = HostCommandCatalogState::Cold;
        self.settle_orphaned();
    }

    fn clear_on_disconnect(&mut self) {
        self.catalog = HostCommandCatalogState::Cold;
        self.settle_orphaned();
    }
}

pub(super) struct HostSessionBridge {
    session: SessionKey,
    project_title: String,
    reducer: HostSessionReducer,
    commands: mpsc::Sender<TransportCommand>,
    events: mpsc::Receiver<TransportEvent>,
    link: LinkState,
    close_disposition: Option<TransportErrorDisposition>,
    close_message: Option<String>,
    generation: u64,
    follow_counter: u64,
    pending_prompt: Option<PendingPrompt>,
    prompt_receipt: Option<PromptReceipt>,
    observed_state: Option<SessionStateSnapshot>,
    observed_queue: Vec<SessionQueuedItem>,
    queue_update_error: Option<QueueUpdateError>,
    catalog: CatalogState,
    has_snapshot: bool,

    dirty: bool,
    notices: VecDeque<String>,
    cancel_failed: bool,
    pending_git_diff: Option<u64>,
    git_diff_result: Option<GitDiffResult>,
    older_page_counter: u64,
    pending_older_page: Option<OlderPageTicket>,
    older_page_error: Option<String>,
    permission: BridgePermissionState,
    slash_commands: BridgeSlashCommandsState,
}

impl HostSessionBridge {
    pub(super) fn new(
        session: SessionKey,
        project_title: String,
        previous_generation: u64,
        commands: mpsc::Sender<TransportCommand>,
        events: mpsc::Receiver<TransportEvent>,
    ) -> Self {
        Self {
            reducer: HostSessionReducer::new(session.clone(), previous_generation, ""),
            session,
            project_title,
            commands,
            events,
            link: LinkState::Connecting,
            close_disposition: None,
            close_message: None,
            generation: previous_generation,
            follow_counter: 0,
            pending_prompt: None,
            prompt_receipt: None,
            observed_state: None,
            observed_queue: Vec::new(),
            queue_update_error: None,
            catalog: CatalogState::Unavailable,
            has_snapshot: false,

            dirty: false,
            notices: VecDeque::new(),
            cancel_failed: false,
            pending_git_diff: None,
            git_diff_result: None,
            older_page_counter: 0,
            pending_older_page: None,
            older_page_error: None,
            permission: BridgePermissionState::default(),
            slash_commands: BridgeSlashCommandsState::default(),
        }
    }

    /// Drain every pending transport event. Returns a fresh projection when
    /// visible state changed; notices are taken separately.
    pub(super) fn poll(&mut self) -> Option<SessionProjection> {
        loop {
            match self.events.try_recv() {
                Ok(event) => self.apply(event),
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    if !self.has_terminated() {
                        self.apply(TransportEvent::Closed { reason: None });
                    }
                    break;
                }
            }
        }
        if !self.dirty {
            return None;
        }
        self.dirty = false;
        let mut session = self.reducer.projection();
        if self.has_snapshot
            && let CatalogState::Ready {
                models,
                default_selection,
                ..
            } = &self.catalog
        {
            session.models = Rc::clone(models);
            if session.initial_selection.is_none() {
                session.initial_selection.clone_from(default_selection);
            }
        }
        session.connection = if self.link == LinkState::Online {
            ConnectionState::Online
        } else {
            ConnectionState::Offline
        };
        session.project_title.clone_from(&self.project_title);
        session.loading_models = matches!(self.catalog, CatalogState::Loading);
        session.prompt_pending = self.pending_prompt.is_some();
        session.permission = SessionPermissionState::from_host_state(
            self.permission_state(),
            PermissionCatalogState::Loading,
        );
        session.commands = SessionCommandState {
            catalog: self.command_catalog_state(),
            in_flight: self.in_flight_slash_commands(),
        };
        if self.observed_state.is_some() {
            session.queue = self
                .observed_queue
                .iter()
                .map(|item| QueueItemProjection {
                    id: item.id.clone(),
                    text: queued_item_projection_text(item),
                    has_attachments: item.has_non_text_parts(),
                    attachment_count: item.non_text_part_count(),
                })
                .collect();
        }
        Some(session)
    }

    pub(super) fn take_notices(&mut self) -> Vec<String> {
        self.notices.drain(..).collect()
    }

    pub(super) fn catalog_ready(&self) -> bool {
        matches!(self.catalog, CatalogState::Ready { .. })
    }

    pub(super) fn catalog_failures(&self) -> Rc<Vec<CatalogProviderFailure>> {
        match &self.catalog {
            CatalogState::Ready { failures, .. } => Rc::clone(failures),
            CatalogState::Unavailable | CatalogState::Loading => Rc::default(),
        }
    }

    /// Ask this Session's transport to re-read the Host model catalog on its
    /// existing connection without reconnecting.
    #[allow(dead_code)] // Invoked via ActiveHost broadcast after settings/credential saves.
    pub(super) fn request_model_catalog_refresh(&mut self) -> bool {
        if self.link == LinkState::Terminated {
            return false;
        }
        match self
            .commands
            .try_send(TransportCommand::RefreshModelCatalog)
        {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.push_notice(
                    "Could not refresh the Host model catalog because the session command queue is full."
                        .to_owned(),
                );
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => false,
        }
    }

    pub(super) fn note_reconnect(&mut self) {
        self.push_notice(
            "Reconnecting automatically. Drafts, queued messages, and reading position are preserved."
                .to_owned(),
        );
    }

    pub(super) fn note_terminal_error(&mut self, message: String) {
        self.push_notice(message);
    }

    pub(super) fn close_disposition(&self) -> Option<TransportErrorDisposition> {
        self.close_disposition
    }

    pub(super) fn close_message(&self) -> Option<&str> {
        self.close_message.as_deref()
    }

    pub(super) fn project_title(&self) -> &str {
        &self.project_title
    }

    /// Reports that the last stop request failed, so the UI can re-enable Stop.
    pub(super) fn take_cancel_failed(&mut self) -> bool {
        std::mem::take(&mut self.cancel_failed)
    }

    /// Reports whether the Host emitted `permission-presets/catalog-changed`
    /// since the last poll so the Host owner can refresh `permissionPresets/catalog`.
    pub(super) fn take_permission_catalog_invalidated(&mut self) -> bool {
        std::mem::take(&mut self.permission.catalog_invalidated)
    }

    /// Current Session permission projection plus in-flight switch and error state.
    pub(super) fn permission_state(&self) -> HostPermissionState {
        HostPermissionState {
            selection: self.reducer.permission_selection().cloned(),
            pending_preset: self
                .permission
                .pending
                .as_ref()
                .map(|pending| pending.preset.clone()),
            last_error: self.permission.last_error.clone(),
        }
    }

    /// Switch the Session's active permission preset via `/permission <preset>`.
    ///
    /// Rejects offline/uninitialized bridges and invalid or reserved (`custom`)
    /// preset names before dispatching to the transport.
    pub(super) fn set_permission_preset(&mut self, preset: String) -> EffectResult {
        if self.link != LinkState::Online || !self.has_snapshot {
            return EffectResult::Unavailable;
        }
        if validate_permission_preset(&preset).is_err() {
            return EffectResult::Unavailable;
        }
        let request_id = self.permission.request_counter.wrapping_add(1);
        match self
            .commands
            .try_send(TransportCommand::SetPermissionPreset {
                request_id,
                preset: preset.clone(),
            }) {
            Ok(()) => {
                self.permission.request_counter = request_id;
                self.permission.pending = Some(PendingPermissionRequest {
                    request_id,
                    preset,
                    settled_ok: false,
                });
                self.permission.last_error = None;
                self.dirty = true;
                EffectResult::Recorded
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                let message = permission_error_copy(&preset, &ClientError::CommandQueueFull);
                self.permission.last_error = Some(message);
                self.dirty = true;
                EffectResult::Unavailable
            }
            Err(mpsc::error::TrySendError::Closed(_)) => EffectResult::Unavailable,
        }
    }

    /// Current per-Session slash-command catalog state from `commands/list`.
    pub(super) fn command_catalog_state(&self) -> HostCommandCatalogState {
        self.slash_commands.catalog.clone()
    }

    /// Projected durable slash-command entries ordered by `(anchor_seq, command_id)`.
    pub(super) fn command_entries(&self) -> Vec<HostCommandEntry> {
        self.reducer.command_entries()
    }

    /// Projected durable context-compaction entries ordered by `(anchor_seq, compaction_id)`.
    #[allow(dead_code)] // Consumed by Workbench helpers and timeline compaction cards.
    pub(super) fn compaction_entries(&self) -> Vec<HostCompactionEntry> {
        self.reducer.compaction_entries()
    }

    /// True while any projected compaction entry is still `Running` (before `compaction/end`).
    #[allow(dead_code)] // Consumed by Workbench helpers and composer maintenance gating.
    pub(super) fn has_active_compaction(&self) -> bool {
        self.reducer.has_active_compaction()
    }

    /// Current Host-projected `imageLimits`, or `None` when the Host did not
    /// mount image intake limits (or the payload was malformed).
    #[allow(dead_code)] // Consumed by ActiveHost/Workbench and Composer attachment intake.
    pub(super) fn image_limits(&self) -> Option<ImageLimitsProjection> {
        self.reducer.image_limits().cloned()
    }

    /// Projected durable image and file attachments keyed by `TimelineItem::User` id,
    /// with `image/offload` targets resolved onto image blocks.
    #[allow(dead_code)] // Consumed by ActiveHost/Workbench and timeline user attachment rendering.
    pub(super) fn user_message_attachments(&self) -> BTreeMap<String, Vec<HostUserAttachment>> {
        self.reducer.user_message_attachments()
    }

    /// Request a fresh `commands/list` snapshot on the existing transport connection,
    /// preserving any cached descriptors while loading or on transient failure.
    pub(super) fn refresh_commands(&mut self) {
        let _ = self.request_commands_catalog_refresh(true);
    }

    fn request_commands_catalog_refresh(&mut self, report_full_as_failed: bool) -> EffectResult {
        if self.link != LinkState::Online {
            return EffectResult::Unavailable;
        }
        let cached = self.slash_commands.catalog.cached();
        match self.commands.try_send(TransportCommand::RefreshCommands) {
            Ok(()) => {
                self.slash_commands.catalog = HostCommandCatalogState::Loading { cached };
                self.dirty = true;
                EffectResult::Recorded
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                if report_full_as_failed {
                    self.slash_commands.catalog = HostCommandCatalogState::Failed {
                        message: command_catalog_error_copy(&ClientError::CommandQueueFull),
                        cached,
                    };
                    self.dirty = true;
                }
                EffectResult::Unavailable
            }
            Err(mpsc::error::TrySendError::Closed(_)) => EffectResult::Unavailable,
        }
    }

    /// Dispatch a generic slash command via `commands/execute`, returning a
    /// monotonic `request_id` correlated with [`Self::take_slash_command_completions`].
    pub(super) fn execute_slash_command(
        &mut self,
        line: String,
        attachments: Vec<CommandSubmitAttachment>,
    ) -> Result<u64, EffectResult> {
        if self.link != LinkState::Online
            || !self.has_snapshot
            || line.trim().is_empty()
            || self.slash_commands.in_flight.len() >= MAX_IN_FLIGHT_SLASH_COMMANDS
        {
            return Err(EffectResult::Unavailable);
        }
        let request_id = self.slash_commands.next_request_id();
        match self.commands.try_send(TransportCommand::ExecuteCommand {
            request_id,
            line: line.clone(),
            attachments,
        }) {
            Ok(()) => {
                self.slash_commands.request_counter = request_id;
                self.slash_commands
                    .in_flight
                    .insert(request_id, PendingSlashCommand { line });
                self.dirty = true;
                Ok(request_id)
            }
            Err(mpsc::error::TrySendError::Full(_) | mpsc::error::TrySendError::Closed(_)) => {
                Err(EffectResult::Unavailable)
            }
        }
    }

    /// Request cancellation of an in-flight slash command by `request_id`.
    pub(super) fn cancel_slash_command(&mut self, request_id: u64) -> EffectResult {
        if self.link != LinkState::Online
            || !self.slash_commands.in_flight.contains_key(&request_id)
        {
            return EffectResult::Unavailable;
        }
        match self
            .commands
            .try_send(TransportCommand::CancelCommand { request_id })
        {
            Ok(()) => EffectResult::Recorded,
            Err(mpsc::error::TrySendError::Full(_) | mpsc::error::TrySendError::Closed(_)) => {
                EffectResult::Unavailable
            }
        }
    }

    /// Currently in-flight local slash-command invocations ordered by `request_id`.
    pub(super) fn in_flight_slash_commands(&self) -> Vec<(u64, String)> {
        self.slash_commands
            .in_flight
            .iter()
            .map(|(&request_id, pending)| (request_id, pending.line.clone()))
            .collect()
    }

    /// Drain settled slash-command completions queued since the last poll.
    pub(super) fn take_slash_command_completions(&mut self) -> Vec<HostCommandCompletion> {
        self.slash_commands.completions.drain(..).collect()
    }

    pub(super) fn take_git_diff_result(&mut self) -> Option<GitDiffResult> {
        self.git_diff_result.take()
    }

    pub(super) fn take_prompt_receipt(&mut self) -> Option<PromptReceipt> {
        self.prompt_receipt.take()
    }

    /// Take the latest `session/updateQueue` failure, including `session/queue-item-not-found`
    /// classification for Composer draft recovery.
    pub(super) fn take_queue_update_error(&mut self) -> Option<QueueUpdateError> {
        self.queue_update_error.take()
    }

    /// Latest Host-observed queue items from `session/observeState`.
    pub(super) fn host_queue(&self) -> &[SessionQueuedItem] {
        &self.observed_queue
    }

    /// True when the Host reports an active, non-running Agent with pending inbox
    /// items (e.g. after `session/cancel` with `keepInbox: true` or recovery).
    pub(super) fn host_queue_paused(&self) -> bool {
        self.observed_state
            .as_ref()
            .is_some_and(|state| state.active && !state.running && !self.observed_queue.is_empty())
    }

    /// Latest complete passive Session state snapshot from `session/observeState`.
    pub(super) fn observed_state(&self) -> Option<&SessionStateSnapshot> {
        self.observed_state.as_ref()
    }

    /// Update the Session's shared model selection via `session/selectModel`.
    pub(super) fn select_model(&mut self, selection: ModelSelection) -> EffectResult {
        if self.link != LinkState::Online || !self.has_snapshot {
            return EffectResult::Unavailable;
        }
        let CatalogState::Ready { models, .. } = &self.catalog else {
            return EffectResult::Unavailable;
        };
        if !models.iter().any(|model| model.supports(&selection)) {
            return EffectResult::Unavailable;
        }
        if self
            .commands
            .try_send(TransportCommand::SelectModel { selection })
            .is_err()
        {
            return EffectResult::Unavailable;
        }
        if let CatalogState::Ready {
            fallback_selection, ..
        } = &mut self.catalog
        {
            *fallback_selection = None;
        }
        EffectResult::Recorded
    }

    /// Submit a prompt directly via native `session/prompt` with explicit `mode`
    /// (`Queue` or `Steer`) and caller-owned `request_id`.
    pub(super) fn prompt_with_mode(
        &mut self,
        request_id: String,
        text: String,
        mode: PromptMode,
    ) -> EffectResult {
        if self.link != LinkState::Online
            || !self.has_snapshot
            || self.pending_prompt.is_some()
            || text.trim().is_empty()
            || request_id.trim().is_empty()
        {
            return EffectResult::Unavailable;
        }
        if !self.materialize_fallback_model_before_prompt() {
            return EffectResult::Unavailable;
        }
        if self
            .commands
            .try_send(TransportCommand::Prompt {
                request_id: request_id.clone(),
                text,
                mode,
            })
            .is_err()
        {
            return EffectResult::Unavailable;
        }
        self.pending_prompt = Some(PendingPrompt { request_id });
        self.dirty = true;
        EffectResult::PromptSubmitted
    }

    /// Submit a multi-part prompt (text, staged file receipts, and/or inline images)
    /// via native `session/prompt` with explicit `mode` (`Queue` or `Steer`) and
    /// caller-owned `request_id`.
    #[allow(dead_code)] // Consumed by ActiveHost/Workbench and Composer attachment submission.
    pub(super) fn prompt_parts_with_mode(
        &mut self,
        request_id: String,
        parts: Vec<PromptPart>,
        mode: PromptMode,
    ) -> EffectResult {
        if self.link != LinkState::Online
            || !self.has_snapshot
            || self.pending_prompt.is_some()
            || request_id.trim().is_empty()
            || !has_valid_prompt_parts(&parts)
        {
            return EffectResult::Unavailable;
        }
        if !self.materialize_fallback_model_before_prompt() {
            return EffectResult::Unavailable;
        }
        if self
            .commands
            .try_send(TransportCommand::PromptParts {
                request_id: request_id.clone(),
                parts,
                mode,
            })
            .is_err()
        {
            return EffectResult::Unavailable;
        }
        self.pending_prompt = Some(PendingPrompt { request_id });
        self.dirty = true;
        EffectResult::PromptSubmitted
    }

    fn materialize_fallback_model_before_prompt(&mut self) -> bool {
        // If the Session has no authoritative Host modelSelection and the Host's
        // configured default is unavailable, materialize the displayed fallback
        // model on the Host right before submitting the prompt.
        let fallback_to_apply = if self.reducer.projection().initial_selection.is_none()
            && let CatalogState::Ready {
                fallback_selection: Some(fallback),
                ..
            } = &self.catalog
        {
            Some(fallback.clone())
        } else {
            None
        };
        if let Some(selection) = fallback_to_apply {
            if self
                .commands
                .try_send(TransportCommand::SelectModel { selection })
                .is_err()
            {
                return false;
            }
            if let CatalogState::Ready {
                fallback_selection, ..
            } = &mut self.catalog
            {
                *fallback_selection = None;
            }
        }
        true
    }

    /// Mutate a pending Host queue item (`Edit`, `Remove`, or `Steer`) via `session/updateQueue`.
    pub(super) fn update_queue(
        &mut self,
        item_id: String,
        action: QueueUpdateAction,
    ) -> EffectResult {
        if self.link != LinkState::Online || !self.has_snapshot || item_id.trim().is_empty() {
            return EffectResult::Unavailable;
        }
        if let QueueUpdateAction::Edit { text } = &action
            && text.trim().is_empty()
        {
            return EffectResult::Unavailable;
        }
        self.commands
            .try_send(TransportCommand::UpdateQueue { item_id, action })
            .map_or(EffectResult::Unavailable, |()| EffectResult::Recorded)
    }

    pub(super) fn has_snapshot(&self) -> bool {
        self.has_snapshot
    }

    pub(super) fn has_terminated(&self) -> bool {
        self.link == LinkState::Terminated
    }

    /// Snapshot of upward-history pagination state for Timeline UI rendering.
    pub(super) fn history_pagination(&self) -> HistoryPaginationView {
        let state = self.reducer.pagination_state();
        let online_ready = self.link == LinkState::Online && self.has_snapshot;
        let loading_older = self.pending_older_page.is_some();
        let reached_visible_limit =
            self.has_snapshot && state.reached_visible_limit && state.has_more;
        let can_load_older =
            online_ready && !loading_older && self.reducer.next_page_request().is_some();
        HistoryPaginationView {
            can_load_older,
            loading_older,
            reached_visible_limit,
            older_error: self.older_page_error.clone(),
        }
    }

    /// Reserve the single in-flight older-page slot (`STA-03`) and return the
    /// `(through_seq, before_seq)` request parameters when eligible.
    pub(super) fn begin_older_page_request(&mut self) -> Option<OlderPageTicket> {
        if self.link != LinkState::Online || !self.has_snapshot || self.pending_older_page.is_some()
        {
            return None;
        }
        let (through_seq, before_seq) = self.reducer.next_page_request()?;
        self.older_page_counter = self.older_page_counter.wrapping_add(1);
        let ticket = OlderPageTicket {
            generation: self.generation,
            request_id: self.older_page_counter,
            through_seq,
            before_seq,
        };
        self.pending_older_page = Some(ticket);
        self.older_page_error = None;
        self.dirty = true;
        Some(ticket)
    }

    /// Apply or discard one completed `session/page` reply. Returns `true` when
    /// the reply matched the active generation/ticket and updated bridge state.
    pub(super) fn finish_older_page_request(
        &mut self,
        ticket: OlderPageTicket,
        result: ClientResult<serde_json::Value>,
    ) -> bool {
        if self.link != LinkState::Online
            || !self.has_snapshot
            || self.generation != ticket.generation
            || self.pending_older_page != Some(ticket)
        {
            return false;
        }
        self.pending_older_page = None;
        match result {
            Ok(page) => match self.reducer.apply_older_page(&page) {
                Ok(_) => {
                    self.older_page_error = None;
                }
                Err(error) => {
                    self.older_page_error = Some(older_page_error_copy(&error));
                }
            },
            Err(error) => {
                self.older_page_error = Some(older_page_error_copy(&error));
            }
        }
        self.dirty = true;
        true
    }

    /// Return the current visible user question (live blocking or undismissed terminal card).
    pub(super) fn active_user_question(&self) -> Option<UserQuestionProjection> {
        self.reducer.active_user_question()
    }

    /// True when a live blocking user question should hold Composer send as Queue.
    #[cfg(test)]
    pub(super) fn has_pending_user_question(&self) -> bool {
        self.reducer.has_pending_user_question()
    }

    /// Validate `generation` and `client_id` fail-closed, mark the question `Submitting`,
    /// and dispatch `TransportCommand::AnswerUserQuestion`.
    pub(super) fn answer_user_question(
        &mut self,
        event_id: &str,
        outcome: UserQuestionOutcome,
    ) -> EffectResult {
        if self.link != LinkState::Online {
            return EffectResult::Unavailable;
        }
        let Some(request) = self
            .reducer
            .begin_user_question_submit(event_id, self.generation)
        else {
            return EffectResult::Unavailable;
        };
        match self
            .commands
            .try_send(TransportCommand::AnswerUserQuestion { request, outcome })
        {
            Ok(()) => {
                self.dirty = true;
                EffectResult::Recorded
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.reducer
                    .fail_user_question(event_id, ClientError::CommandQueueFull.to_string());
                self.dirty = true;
                EffectResult::Unavailable
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                self.reducer
                    .fail_user_question(event_id, ClientError::ConnectionClosed.to_string());
                self.dirty = true;
                EffectResult::Unavailable
            }
        }
    }

    /// Dismiss a terminal `Cancelled`, `Stale`, or `Offline` user-question card.
    pub(super) fn dismiss_settled_user_question(&mut self, event_id: &str) -> bool {
        let dismissed = self.reducer.dismiss_settled_user_question(event_id);
        self.dirty |= dismissed;
        dismissed
    }

    /// Validate `generation` and `client_id` fail-closed, mark the standalone
    /// approval `Submitting`, and dispatch `TransportCommand::Answer`.
    pub(super) fn answer_standalone_approval(
        &mut self,
        approval_id: &str,
        decision: ApprovalDecision,
        generation: u64,
    ) -> EffectResult {
        if self.link != LinkState::Online {
            return EffectResult::Unavailable;
        }
        let Some(request) =
            self.reducer
                .begin_standalone_approval_submit(approval_id, decision, generation)
        else {
            return EffectResult::Unavailable;
        };
        let outcome = match decision {
            ApprovalDecision::AllowOnce => ApprovalOutcome::AllowedOnce,
            ApprovalDecision::Reject => ApprovalOutcome::Rejected,
        };
        match self
            .commands
            .try_send(TransportCommand::Answer { request, outcome })
        {
            Ok(()) => {
                self.dirty = true;
                EffectResult::Recorded
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.reducer
                    .fail_standalone_approval(approval_id, &ClientError::CommandQueueFull);
                self.dirty = true;
                EffectResult::Unavailable
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                self.reducer
                    .fail_standalone_approval(approval_id, &ClientError::ConnectionClosed);
                self.dirty = true;
                EffectResult::Unavailable
            }
        }
    }

    /// Dismiss one unanswerable standalone approval (terminal tracked or durable-only).
    pub(super) fn dismiss_standalone_approval(&mut self, approval_id: &str) -> bool {
        let dismissed = self.reducer.dismiss_standalone_approval(approval_id);
        self.dirty |= dismissed;
        dismissed
    }

    /// Carry undismissed standalone approvals and dismissed audit IDs from a
    /// replaced bridge so reconnect keeps live entries `Offline` until
    /// `TransportEvent::Connected` transitions them to `Stale`.
    pub(super) fn carry_standalone_approvals_from(&mut self, previous: &mut Self) {
        let carried = previous.reducer.take_carried_standalone_approvals();
        if !carried.is_empty() {
            self.reducer.carry_standalone_approvals(carried);
        }
    }

    /// Carry undismissed user questions from a replaced bridge so reconnect keeps
    /// them `Offline` until `TransportEvent::Connected` transitions them to `Stale`.
    pub(super) fn carry_user_questions_from(&mut self, previous: &mut Self) {
        let carried = previous.reducer.take_carried_user_questions();
        if !carried.is_empty() {
            self.reducer.carry_user_questions(carried);
        }
    }

    /// Carry retained job output buffers from a replaced bridge so re-following
    /// a job after reconnect resumes from its prior `next_offset`.
    pub(super) fn carry_job_outputs_from(&mut self, previous: &mut Self) {
        self.follow_counter = self.follow_counter.max(previous.follow_counter);
        let carried = previous.reducer.take_carried_job_outputs();
        if !carried.is_empty() {
            self.reducer.carry_job_outputs(carried);
        }
    }

    /// Return the unified durable + live background-job projection for this Session.
    #[allow(dead_code)] // Consumed by the Jobs Rail and ToolCall cards.
    pub(super) fn jobs_projection(&self) -> SessionJobsProjection {
        self.reducer.jobs_projection()
    }

    /// Return the bounded (`128 KiB`) output tail buffer for a followed job, if any.
    #[allow(dead_code)] // Consumed by the Jobs Rail output inspector.
    pub(super) fn job_output(&self, job_id: &str) -> Option<JobOutputProjection> {
        self.reducer.job_output(job_id)
    }

    /// Start or resume on-demand `job/follow` output streaming for `job_id`.
    #[allow(dead_code)] // Consumed by the Jobs Rail and ToolCall inspect action.
    pub(super) fn follow_job_output(&mut self, job_id: &str) -> EffectResult {
        if self.link != LinkState::Online {
            return EffectResult::Unavailable;
        }
        self.follow_counter = self.follow_counter.wrapping_add(1);
        let follow_id = self.follow_counter;
        let from = self.reducer.begin_job_follow(job_id, follow_id);
        match self.commands.try_send(TransportCommand::FollowJobOutput {
            job_id: job_id.to_owned(),
            follow_id,
            from,
        }) {
            Ok(()) => {
                self.dirty = true;
                EffectResult::Recorded
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.reducer.apply_job_follow_ended(
                    job_id,
                    follow_id,
                    Some(ClientError::CommandQueueFull.to_string()),
                );
                self.dirty = true;
                EffectResult::Unavailable
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                self.reducer.apply_job_follow_ended(
                    job_id,
                    follow_id,
                    Some(ClientError::ConnectionClosed.to_string()),
                );
                self.dirty = true;
                EffectResult::Unavailable
            }
        }
    }

    /// Cancel any active `job/follow` stream for `job_id` and drop its client tail buffer.
    #[allow(dead_code)] // Consumed on collapse, rail close, and session switch.
    pub(super) fn unfollow_job_output(&mut self, job_id: &str) -> bool {
        let follow_id = self.reducer.active_job_follow_id(job_id);
        let cleared = self.reducer.unfollow_job_output(job_id);
        if self.link == LinkState::Online {
            match self.commands.try_send(TransportCommand::UnfollowJobOutput {
                job_id: job_id.to_owned(),
                follow_id,
            }) {
                Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => {}
                Err(mpsc::error::TrySendError::Full(_)) => {
                    self.push_notice(format!(
                        "Could not cancel job output stream for {job_id} because the session command queue is full."
                    ));
                    self.dirty = true;
                }
            }
        }
        self.dirty |= cleared;
        cleared
    }

    /// Request human cancellation of a running job via `job/kill`, reflecting
    /// `Stopping` honestly until Host confirms a terminal status or rejects.
    #[allow(dead_code)] // Consumed by the Jobs Rail and ToolCall stop action.
    pub(super) fn kill_job(&mut self, job_id: &str) -> EffectResult {
        if self.link != LinkState::Online {
            return EffectResult::Unavailable;
        }
        if !self.reducer.begin_job_kill(job_id) {
            return EffectResult::Unavailable;
        }
        match self.commands.try_send(TransportCommand::KillJob {
            job_id: job_id.to_owned(),
        }) {
            Ok(()) => {
                self.dirty = true;
                EffectResult::Recorded
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.reducer.fail_job_kill(job_id);
                self.push_notice(format!(
                    "Could not stop job {job_id} because the session command queue is full."
                ));
                self.dirty = true;
                EffectResult::Unavailable
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                self.reducer.fail_job_kill(job_id);
                self.dirty = true;
                EffectResult::Unavailable
            }
        }
    }

    #[cfg(all(test, unix))]
    pub(super) fn cursor(&self) -> Option<i64> {
        self.reducer.cursor()
    }

    fn apply_connected(&mut self, client_id: String) {
        self.pending_git_diff = None;
        self.git_diff_result = None;
        self.pending_older_page = None;
        self.older_page_error = None;
        self.permission.reset_generation();
        self.slash_commands.reset_generation();
        self.observed_state = None;
        self.observed_queue.clear();
        self.queue_update_error = None;
        self.finish_unacknowledged_prompt();
        self.catalog = CatalogState::Loading;
        self.has_snapshot = false;
        self.close_disposition = None;
        self.close_message = None;
        self.generation += 1;
        self.reducer.replace_generation(self.generation, client_id);
        self.link = LinkState::Online;
        self.dirty = true;
        let _ = self.request_commands_catalog_refresh(false);
    }

    fn apply(&mut self, event: TransportEvent) {
        match event {
            TransportEvent::Connected { client_id } => self.apply_connected(client_id),
            TransportEvent::FollowFrame(frame) => self.apply_follow_frame(&frame),
            TransportEvent::Host(event) => self.apply_host_event(event),

            TransportEvent::ModelCatalog(result) => {
                if self.link != LinkState::Online {
                    return;
                }
                self.apply_model_catalog(result);
            }
            TransportEvent::JobList { .. }
            | TransportEvent::JobListStatus { .. }
            | TransportEvent::JobFollowFrame { .. }
            | TransportEvent::JobFollowEnded { .. }
            | TransportEvent::JobKillResult { .. } => self.apply_job_event(event),
            TransportEvent::StateObserved(snapshot) => {
                if self.link != LinkState::Online {
                    return;
                }
                self.observed_queue = snapshot.queue.clone().unwrap_or_default();
                self.observed_state = Some(snapshot);
                self.dirty = true;
            }
            TransportEvent::StateObserveStatus { error } => {
                if self.link != LinkState::Online {
                    return;
                }
                if let Some(error) = error {
                    self.push_notice(format!("Host Session state observation stopped: {error}"));
                }
                self.dirty = true;
            }
            TransportEvent::ProjectionsSnapshot(_)
            | TransportEvent::ProjectionUpdated(_)
            | TransportEvent::ProjectionObserveStatus(_) => self.apply_projection_event(event),
            TransportEvent::ModelSelected(_) => {
                // Authoritative modelSelection arrives via `session/follow` projection updates.
                self.dirty = true;
            }
            TransportEvent::PermissionPresetResult {
                request_id,
                preset,
                result,
            } => {
                if self.link != LinkState::Online {
                    return;
                }
                self.apply_permission_preset_result(request_id, &preset, &result);
            }
            TransportEvent::CommandsCatalog(_) | TransportEvent::CommandExecuted { .. } => {
                self.apply_slash_command_event(event);
            }
            TransportEvent::PromptAccepted { request_id } => {
                if self
                    .pending_prompt
                    .as_ref()
                    .is_some_and(|prompt| prompt.request_id == request_id)
                {
                    self.pending_prompt = None;
                    self.prompt_receipt = Some(PromptReceipt {
                        session: self.session.clone(),
                        request_id,
                        accepted: true,
                    });
                    self.dirty = true;
                }
            }
            TransportEvent::QueueUpdated { .. } => {
                self.dirty = true;
            }
            TransportEvent::QueueUpdateFailed { item_id, error } => {
                self.apply_queue_update_failed(item_id, &error);
            }
            TransportEvent::ApprovalAnswered { event_id } => {
                if self.reducer.complete_standalone_approval(&event_id) {
                    self.dirty = true;
                }
            }
            TransportEvent::UserQuestionAnswered { event_id } => {
                if self.reducer.complete_user_question(&event_id) {
                    self.dirty = true;
                }
            }
            TransportEvent::CommandFailed {
                operation,
                error,
                request_id,
            } => self.apply_command_failed(operation, &error, request_id),
            TransportEvent::GitDiff { request_id, result } => {
                self.apply_git_diff(request_id, result);
            }
            event @ TransportEvent::Closed { .. } => {
                self.apply_closed(&event);
            }
        }
    }

    fn apply_git_diff(&mut self, request_id: u64, result: ClientResult<String>) {
        if self.pending_git_diff != Some(request_id) {
            return;
        }
        self.pending_git_diff = None;
        let result = match result {
            Ok(patch) => Ok(patch),
            Err(error) => {
                if let Some(budget) = error.text_budget_error() {
                    let copy = text_budget_error_copy(&budget);
                    self.push_notice(copy.clone());
                    self.dirty = true;
                    match error {
                        ClientError::Remote { code, details, .. } => Err(ClientError::Remote {
                            code,
                            message: copy,
                            details,
                        }),
                        other => Err(other),
                    }
                } else {
                    Err(error)
                }
            }
        };
        self.git_diff_result = Some(GitDiffResult { request_id, result });
    }

    fn apply_closed(&mut self, event: &TransportEvent) {
        let disposition = event.closed_disposition();
        let user_message = event.closed_user_message();
        self.pending_git_diff = None;
        self.pending_older_page = None;
        self.older_page_error = None;
        self.permission.clear_in_flight();
        self.slash_commands.clear_on_disconnect();
        self.finish_unacknowledged_prompt();
        self.reducer.mark_standalone_approvals_offline();
        self.reducer.mark_user_questions_offline();
        self.reducer.mark_jobs_offline();
        if matches!(self.catalog, CatalogState::Loading) {
            self.catalog = CatalogState::Unavailable;
        }
        self.link = LinkState::Terminated;
        self.close_disposition = disposition;
        self.close_message.clone_from(&user_message);
        self.dirty = true;
        if let Some(message) = user_message {
            self.push_notice(message);
        }
    }

    fn apply_queue_update_failed(&mut self, item_id: String, error: &ClientError) {
        let remote_code = match error {
            ClientError::Remote { code, .. } => Some(code.clone()),
            _ => None,
        };
        let is_not_found = remote_code.as_deref() == Some("session/queue-item-not-found");
        let attachment_copy = error
            .attachment_error_reason()
            .map(|reason| attachment_error_copy(&reason));
        let message = attachment_copy.clone().unwrap_or_else(|| error.to_string());
        self.queue_update_error = Some(QueueUpdateError {
            session: self.session.clone(),
            item_id,
            remote_code,
            message,
        });
        if !is_not_found {
            let notice = attachment_copy
                .unwrap_or_else(|| format!("Could not update queued message on the Host: {error}"));
            self.push_notice(notice);
        }
        self.dirty = true;
    }

    fn apply_projection_event(&mut self, event: TransportEvent) {
        if self.link != LinkState::Online {
            return;
        }
        match event {
            TransportEvent::ProjectionsSnapshot(snapshot) => {
                let seq_before = self.reducer.projections_as_of_seq();
                let selection_before = self.reducer.permission_selection().cloned();
                let accepted = match &snapshot {
                    metis::client::SessionProjections::Sequenced(baseline) => {
                        baseline.as_of_seq >= -1
                            && seq_before.is_none_or(|current| baseline.as_of_seq >= current)
                    }
                    metis::client::SessionProjections::MigrationRequired { .. } => {
                        seq_before.is_none()
                    }
                };
                if self.reducer.apply_projections_snapshot(&snapshot) {
                    self.dirty = true;
                }
                if accepted {
                    let permissions_changed =
                        self.reducer.permission_selection() != selection_before.as_ref();
                    self.reconcile_pending_permission_preset(permissions_changed, false);
                }
            }
            TransportEvent::ProjectionUpdated(update) => {
                let has_permissions_key = update
                    .changes
                    .iter()
                    .any(|change| change.key == "permissions");
                let seq_before = self.reducer.projections_as_of_seq();
                let selection_before = self.reducer.permission_selection().cloned();
                if self.reducer.apply_projection_update(&update) {
                    self.dirty = true;
                }
                if self.reducer.projections_as_of_seq() != seq_before && has_permissions_key {
                    let permissions_changed =
                        self.reducer.permission_selection() != selection_before.as_ref();
                    self.reconcile_pending_permission_preset(permissions_changed, true);
                }
            }
            TransportEvent::ProjectionObserveStatus(status) => {
                self.permission.projections_observe_active = false;
                if self
                    .permission
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.settled_ok)
                {
                    self.permission.pending = None;
                    self.dirty = true;
                }
                if let ProjectionObserveState::Failed(error) = status {
                    self.push_notice(format!(
                        "Host Session projection observation stopped: {error}"
                    ));
                    self.dirty = true;
                }
            }
            _ => unreachable!("only projection transport events route to apply_projection_event"),
        }
    }

    fn apply_job_event(&mut self, event: TransportEvent) {
        if self.link != LinkState::Online {
            return;
        }
        match event {
            TransportEvent::JobList { jobs } => {
                self.reducer.apply_job_list(jobs);
                self.dirty = true;
            }
            TransportEvent::JobListStatus { error } => {
                self.reducer
                    .apply_job_list_status(error.map(|err| err.to_string()));
                self.dirty = true;
            }
            TransportEvent::JobFollowFrame {
                job_id,
                follow_id,
                frame,
            } => {
                if self
                    .reducer
                    .apply_job_follow_frame(&job_id, follow_id, &frame)
                {
                    self.dirty = true;
                }
            }
            TransportEvent::JobFollowEnded {
                job_id,
                follow_id,
                error,
            } => {
                if self.reducer.apply_job_follow_ended(
                    &job_id,
                    follow_id,
                    error.map(|err| err.to_string()),
                ) {
                    self.dirty = true;
                }
            }
            TransportEvent::JobKillResult { job_id, outcome } => {
                if self.reducer.apply_job_kill_result(&job_id, outcome) {
                    self.dirty = true;
                }
            }
            _ => unreachable!("only job transport events route to apply_job_event"),
        }
    }

    fn apply_command_failed(
        &mut self,
        operation: &'static str,
        error: &ClientError,
        request_id: Option<String>,
    ) {
        if operation == "session/cancel" {
            self.cancel_failed = true;
        }
        if operation == "$events/result"
            && let Some(event_id) = request_id.as_deref()
        {
            if self.reducer.fail_user_question(event_id, error.to_string()) {
                self.dirty = true;
            }
            if self.reducer.fail_standalone_approval(event_id, error) {
                self.dirty = true;
            }
        }
        if operation == "job/kill"
            && let Some(job_id) = request_id.as_deref()
            && self.reducer.fail_job_kill(job_id)
        {
            self.dirty = true;
        }
        if self
            .pending_prompt
            .as_ref()
            .is_some_and(|prompt| request_id.as_ref() == Some(&prompt.request_id))
        {
            self.finish_unacknowledged_prompt();
            self.dirty = true;
        }
        if matches!(operation, "session/prompt" | "session/updateQueue")
            && let Some(reason) = error.attachment_error_reason()
        {
            self.push_notice(attachment_error_copy(&reason));
            return;
        }
        let request = request_id.map_or_else(String::new, |id| format!(" (request {id})"));
        self.push_notice(format!(
            "{operation} was not completed by the Host{request}: {error}"
        ));
    }

    fn apply_follow_frame(&mut self, frame: &serde_json::Value) {
        if self.link != LinkState::Online {
            return;
        }
        self.dirty = true;
        let selection_before = self.reducer.permission_selection().cloned();
        match self.reducer.apply(frame) {
            Ok(()) => {
                if frame["type"] == "snapshot" {
                    self.has_snapshot = true;
                    // A fresh snapshot resets the journal pagination anchor.
                    self.pending_older_page = None;
                    self.older_page_error = None;
                    let permissions_changed =
                        self.reducer.permission_selection() != selection_before.as_ref();
                    self.reconcile_pending_permission_preset(permissions_changed, false);
                    if matches!(self.slash_commands.catalog, HostCommandCatalogState::Cold) {
                        self.refresh_commands();
                    }
                }
            }
            Err(error) => {
                self.link = LinkState::Terminated;
                self.close_disposition = Some(TransportErrorDisposition::Terminal(
                    TerminalErrorKind::ProtocolError,
                ));
                self.close_message = Some(
                    "The Host sent an invalid Session history frame; automatic reconnect was stopped."
                        .to_owned(),
                );
                self.pending_git_diff = None;
                self.pending_older_page = None;
                self.older_page_error = None;
                self.permission.clear_in_flight();
                self.slash_commands.clear_on_disconnect();
                self.finish_unacknowledged_prompt();
                self.reducer.mark_standalone_approvals_offline();
                self.reducer.mark_user_questions_offline();
                self.reducer.mark_jobs_offline();
                if matches!(self.catalog, CatalogState::Loading) {
                    self.catalog = CatalogState::Unavailable;
                }
                self.push_notice(format!(
                    "Host Session history was rejected; the projection is frozen: {error}"
                ));
            }
        }
    }

    fn apply_host_event(&mut self, event: HostEvent) {
        if self.link != LinkState::Online {
            return;
        }
        if matches!(event, HostEvent::PermissionPresetsCatalogChanged) {
            self.permission.catalog_invalidated = true;
            return;
        }
        if matches!(event, HostEvent::CommandsChanged) {
            self.refresh_commands();
            return;
        }
        let is_user_question = matches!(event, HostEvent::UserQuestion(_));
        match self.reducer.apply_host_event(event) {
            Ok(changed) => self.dirty |= changed,
            Err(error) => {
                // The reducer already failed closed on answerability.
                self.dirty = true;
                let notice = if is_user_question {
                    format!("Host user-question tracking was disabled: {error}")
                } else {
                    format!("Host approval tracking was disabled: {error}")
                };
                self.push_notice(notice);
            }
        }
    }

    fn apply_permission_preset_result(
        &mut self,
        request_id: u64,
        preset: &str,
        result: &ClientResult<()>,
    ) {
        // Ignore stale or superseded replies that do not match the active request id.
        let Some(active) = self.permission.pending.as_mut() else {
            return;
        };
        if active.request_id != request_id {
            return;
        }
        match result {
            Ok(()) => {
                if self.permission.last_error.take().is_some() {
                    self.dirty = true;
                }
                let already_reflected = self
                    .reducer
                    .permission_selection()
                    .is_some_and(|selection| selection.current_value == active.preset);
                if !self.permission.projections_observe_active || already_reflected {
                    self.permission.pending = None;
                    self.dirty = true;
                } else {
                    active.settled_ok = true;
                }
            }
            Err(error) => {
                self.permission.pending = None;
                let message = permission_error_copy(preset, error);
                self.permission.last_error = Some(message);
                self.dirty = true;
            }
        }
    }

    fn reconcile_pending_permission_preset(
        &mut self,
        permissions_changed: bool,
        allow_unchanged_match: bool,
    ) {
        let Some(active) = self.permission.pending.as_ref() else {
            return;
        };
        let matches_pending = self
            .reducer
            .permission_selection()
            .is_some_and(|selection| selection.current_value == active.preset);
        let should_clear = if active.settled_ok {
            true
        } else {
            matches_pending && (permissions_changed || allow_unchanged_match)
        };
        if should_clear {
            self.permission.pending = None;
            self.permission.last_error = None;
            self.dirty = true;
        }
    }

    fn apply_slash_command_event(&mut self, event: TransportEvent) {
        if self.link != LinkState::Online {
            return;
        }
        match event {
            TransportEvent::CommandsCatalog(result) => self.apply_commands_catalog(result),
            TransportEvent::CommandExecuted {
                request_id,
                line: _,
                result,
            } => self.apply_command_executed(request_id, result),
            _ => {}
        }
    }

    fn apply_commands_catalog(&mut self, result: ClientResult<Vec<CommandDescriptor>>) {
        self.slash_commands.catalog = match result {
            Ok(commands) => HostCommandCatalogState::Ready(Rc::new(commands)),
            Err(error) if error.is_endpoint_unsupported() => HostCommandCatalogState::Unsupported,
            Err(error) => {
                let cached = self.slash_commands.catalog.cached();
                HostCommandCatalogState::Failed {
                    message: command_catalog_error_copy(&error),
                    cached,
                }
            }
        };
        self.dirty = true;
    }

    fn apply_command_executed(
        &mut self,
        request_id: u64,
        result: ClientResult<CommandExecuteResponse>,
    ) {
        let Some(pending) = self.slash_commands.in_flight.remove(&request_id) else {
            return;
        };
        let outcome = match result {
            Ok(CommandExecuteResponse::Matched {
                command_id,
                result:
                    CommandExecuteOutcome::Success {
                        text,
                        source_event_seq,
                    },
            }) => HostCommandOutcome::MatchedSuccess {
                command_id: sanitize_plain_text(&command_id, SLASH_COMMAND_ID_BYTES),
                text: text
                    .map(|raw| sanitize_multiline_text(&raw, SLASH_COMMAND_TEXT_BYTES))
                    .filter(|sanitized| !sanitized.is_empty()),
                source_event_seq: source_event_seq.filter(|seq| *seq >= 0),
            },
            Ok(CommandExecuteResponse::Matched {
                command_id,
                result: CommandExecuteOutcome::Error { text },
            }) => HostCommandOutcome::MatchedError {
                command_id: sanitize_plain_text(&command_id, SLASH_COMMAND_ID_BYTES),
                text: sanitize_multiline_text(&text, SLASH_COMMAND_TEXT_BYTES),
            },
            Ok(CommandExecuteResponse::NotMatched) => HostCommandOutcome::NotMatched,
            Err(error) if error.is_cancelled() => HostCommandOutcome::Cancelled,
            Err(error) => HostCommandOutcome::TransportError(slash_command_error_copy(&error)),
        };
        self.slash_commands.push_completion(HostCommandCompletion {
            request_id,
            line: pending.line,
            outcome,
        });
        self.dirty = true;
    }

    fn apply_model_catalog(&mut self, result: ClientResult<ModelCatalog>) {
        self.dirty = true;
        match result {
            Ok(catalog) => {
                if !catalog.failures.is_empty() {
                    self.push_notice(format_catalog_failures_notice(&catalog.failures));
                }
                if catalog.models.is_empty() {
                    self.push_notice(
                        "The Host has no available models. Configure a model provider and API key."
                            .to_owned(),
                    );
                }
                let (default_selection, used_fallback) = resolve_catalog_default(&catalog);
                let fallback_selection = used_fallback.then(|| default_selection.clone()).flatten();
                self.catalog = CatalogState::Ready {
                    models: Rc::new(catalog.models),
                    default_selection,
                    fallback_selection,
                    failures: Rc::new(catalog.failures),
                };
            }
            Err(error) => {
                self.catalog = CatalogState::Unavailable;
                self.push_notice(format!("Could not load the Host model catalog: {error}"));
            }
        }
    }

    fn finish_unacknowledged_prompt(&mut self) {
        if let Some(prompt) = self.pending_prompt.take() {
            self.prompt_receipt = Some(PromptReceipt {
                session: self.session.clone(),
                request_id: prompt.request_id,
                accepted: false,
            });
        }
    }

    fn record_cancel(&mut self, item_ids: Vec<String>) -> EffectResult {
        let item_ids: Vec<String> = item_ids
            .into_iter()
            .filter(|item_id| !item_id.trim().is_empty())
            .collect();
        let command = if item_ids.is_empty() {
            TransportCommand::Cancel
        } else {
            TransportCommand::CancelAndClearQueue { item_ids }
        };
        let is_clear_queue = matches!(command, TransportCommand::CancelAndClearQueue { .. });
        match self.commands.try_send(command) {
            Ok(()) => EffectResult::Recorded,
            Err(mpsc::error::TrySendError::Full(_)) => {
                if is_clear_queue {
                    self.push_notice(
                        "Could not stop the active turn and clear queued messages because the Host command queue is busy. Try again."
                            .to_owned(),
                    );
                }
                EffectResult::Unavailable
            }
            Err(mpsc::error::TrySendError::Closed(_)) => EffectResult::Unavailable,
        }
    }

    pub(super) fn record(&mut self, intent: SessionIntent) -> EffectResult {
        if let SessionIntent::DismissStandaloneApproval {
            session,
            approval_id,
        } = intent
        {
            if session == self.session && self.dismiss_standalone_approval(&approval_id) {
                return EffectResult::Recorded;
            }
            return EffectResult::Unavailable;
        }
        if self.link != LinkState::Online {
            return EffectResult::Unavailable;
        }
        self.record_online(intent)
    }

    fn has_ready_model_catalog(&self) -> bool {
        matches!(self.catalog, CatalogState::Ready { ref models, .. } if !models.is_empty())
    }

    fn record_online(&mut self, intent: SessionIntent) -> EffectResult {
        match intent {
            SessionIntent::SelectModel {
                session,
                generation,
                selection,
            } if session == self.session && generation == self.generation => {
                self.select_model(selection)
            }
            SessionIntent::SelectPermissionPreset {
                session,
                generation,
                preset,
            } if session == self.session && generation == self.generation => {
                self.set_permission_preset(preset)
            }
            SessionIntent::ExecuteSlashCommand {
                session,
                line,
                attachments,
            } if session == self.session => self
                .execute_slash_command(line, attachments)
                .map_or_else(|error| error, |_| EffectResult::Recorded),
            SessionIntent::CancelSlashCommand {
                session,
                request_id,
            } if session == self.session => self.cancel_slash_command(request_id),
            SessionIntent::RefreshSlashCommands { session } if session == self.session => {
                self.request_commands_catalog_refresh(true)
            }
            SessionIntent::StandaloneApproval {
                session,
                approval_id,
                decision,
                generation,
            } if session == self.session => {
                self.answer_standalone_approval(&approval_id, decision, generation)
            }
            SessionIntent::GitDiff { request_id, origin } if origin == self.session => {
                self.dispatch_git_diff(request_id)
            }
            SessionIntent::Approval {
                call,
                decision,
                generation,
            } => {
                let Some(command) = self.approval_command(&call, decision, generation) else {
                    return EffectResult::Unavailable;
                };
                self.commands
                    .try_send(command)
                    .map_or(EffectResult::Unavailable, |()| EffectResult::Recorded)
            }
            other => self.record_prompt_or_queue_intent(other),
        }
    }

    fn record_prompt_or_queue_intent(&mut self, intent: SessionIntent) -> EffectResult {
        match intent {
            SessionIntent::Send {
                session,
                generation,
                request_id,
                text,
                mode,
            } if session == self.session && generation == self.generation => {
                if self.has_ready_model_catalog() {
                    self.prompt_with_mode(request_id, text, mode)
                } else {
                    EffectResult::Unavailable
                }
            }
            SessionIntent::SendParts {
                session,
                generation,
                request_id,
                parts,
                mode,
            } if session == self.session && generation == self.generation => {
                if self.has_ready_model_catalog() {
                    self.prompt_parts_with_mode(request_id, parts, mode)
                } else {
                    EffectResult::Unavailable
                }
            }
            SessionIntent::EditQueued {
                session,
                generation,
                item_id,
                text,
            } if session == self.session && generation == self.generation => {
                self.update_queue(item_id, QueueUpdateAction::Edit { text })
            }
            SessionIntent::RemoveQueued {
                session,
                generation,
                item_id,
            } if session == self.session && generation == self.generation => {
                self.update_queue(item_id, QueueUpdateAction::Remove)
            }
            SessionIntent::SteerQueued {
                session,
                generation,
                item_id,
            } if session == self.session && generation == self.generation => {
                self.update_queue(item_id, QueueUpdateAction::Steer)
            }
            SessionIntent::Cancel {
                session,
                generation,
            } if session == self.session && generation == self.generation => {
                self.record_cancel(Vec::new())
            }
            SessionIntent::CancelAndClearQueue {
                session,
                generation,
                item_ids,
            } if session == self.session && generation == self.generation => {
                self.record_cancel(item_ids)
            }
            _ => EffectResult::Unavailable,
        }
    }

    fn dispatch_git_diff(&mut self, request_id: u64) -> EffectResult {
        let command = TransportCommand::GitDiff {
            request_id,
            project_id: self.session.worktree.project.project_id.clone(),
        };
        if self.commands.try_send(command).is_err() {
            return EffectResult::Unavailable;
        }
        self.pending_git_diff = Some(request_id);
        self.git_diff_result = None;
        EffectResult::Recorded
    }

    fn approval_command(
        &self,
        call: &crate::workbench::identity::ToolCallKey,
        decision: ApprovalDecision,
        generation: u64,
    ) -> Option<TransportCommand> {
        let request = self.reducer.approval_request(call, generation)?.clone();
        Some(TransportCommand::Answer {
            request,
            outcome: match decision {
                ApprovalDecision::AllowOnce => ApprovalOutcome::AllowedOnce,
                ApprovalDecision::Reject => ApprovalOutcome::Rejected,
            },
        })
    }

    fn push_notice(&mut self, notice: String) {
        let notice = truncate_utf8(notice, NOTICE_TEXT_BYTES);
        while self.notices.len() >= NOTICE_LIMIT
            || self.notices.iter().map(String::len).sum::<usize>() + notice.len()
                > NOTICE_TOTAL_BYTES
        {
            self.notices.pop_front();
        }
        self.notices.push_back(notice);
    }
}

fn truncate_utf8(mut text: String, max_bytes: usize) -> String {
    if text.len() > max_bytes {
        let mut boundary = max_bytes;
        while !text.is_char_boundary(boundary) {
            boundary -= 1;
        }
        text.truncate(boundary);
        text.push('…');
    }
    text
}

fn has_valid_prompt_parts(parts: &[PromptPart]) -> bool {
    validate_prompt_parts(parts).is_ok()
}

fn queued_item_projection_text(item: &SessionQueuedItem) -> String {
    let text = item.text();
    if !text.trim().is_empty() || !item.has_non_text_parts() {
        return text;
    }
    let count = item.non_text_part_count();
    if count == 1 {
        "[1 attachment]".to_owned()
    } else {
        format!("[{count} attachments]")
    }
}

/// Concise, user-actionable English copy for Host `git/budget-exceeded` and
/// `project/budget-exceeded` responses.
pub(super) fn text_budget_error_copy(budget: &TextBudgetError) -> String {
    let limit = format_byte_budget(budget.limit_bytes);
    let actual_suffix = budget
        .actual_bytes
        .map_or_default(|actual| format!(" ({})", format_byte_budget(actual)));
    if let Some(path) = budget
        .path
        .as_deref()
        .map(|raw| sanitize_plain_text(raw, 160))
        .filter(|path| !path.is_empty())
    {
        if budget.operation.as_deref() == Some("diff") {
            return format!(
                "Diff for {path}{actual_suffix} exceeds the {limit} Host text limit. Open a bounded preview instead."
            );
        }
        return format!(
            "File {path}{actual_suffix} exceeds the {limit} Host text limit. Open a bounded preview instead."
        );
    }
    if budget.operation.as_deref() == Some("status") {
        return format!(
            "Workspace Git status{actual_suffix} exceeds the {limit} Host text limit. Reduce modified or untracked files and refresh."
        );
    }
    format!(
        "Workspace diff{actual_suffix} exceeds the {limit} Host text limit. Inspect changed files individually."
    )
}

fn format_byte_budget(bytes: u64) -> String {
    const KIB: u64 = 1024;
    const MIB: u64 = 1024 * 1024;
    if bytes >= MIB && bytes.is_multiple_of(MIB) {
        format!("{} MiB", bytes / MIB)
    } else if bytes >= MIB {
        let tenths = bytes.saturating_mul(10) / MIB;
        format!("{}.{} MiB", tenths / 10, tenths % 10)
    } else if bytes >= KIB && bytes.is_multiple_of(KIB) {
        format!("{} KiB", bytes / KIB)
    } else if bytes >= KIB {
        let tenths = bytes.saturating_mul(10) / KIB;
        format!("{}.{} KiB", tenths / 10, tenths % 10)
    } else {
        format!("{bytes} B")
    }
}

/// Concise, user-actionable English copy for every typed Host attachment rejection reason.
pub(super) fn attachment_error_copy(reason: &AttachmentErrorReason) -> String {
    match reason {
        AttachmentErrorReason::TooManyImages => {
            "Too many images attached to this message. Remove some images and try again.".to_owned()
        }
        AttachmentErrorReason::ImagesTooLarge => {
            "The combined size of the attached images exceeds the message limit. Remove or compress images and try again."
                .to_owned()
        }
        AttachmentErrorReason::UnsupportedImageType => {
            "Unsupported image format. Attach a PNG, JPEG, WebP, or GIF image.".to_owned()
        }
        AttachmentErrorReason::InvalidImageBase64 => {
            "Could not read the attached image data. Re-attach the image and try again.".to_owned()
        }
        AttachmentErrorReason::InvalidImage => {
            "The attached file is not a valid image. Choose a different image and try again."
                .to_owned()
        }
        AttachmentErrorReason::ImageTypeMismatch => {
            "The image content does not match its declared media type. Re-export or choose another image."
                .to_owned()
        }
        AttachmentErrorReason::ImageTooLarge => {
            "This image exceeds the maximum file size allowed by the Host. Use a smaller image."
                .to_owned()
        }
        AttachmentErrorReason::ImageTooManyPixels => {
            "This image has too many pixels for the Host limit. Resize the image and try again."
                .to_owned()
        }
        AttachmentErrorReason::ImageDimensionTooLarge => {
            "This image exceeds the maximum width or height allowed by the Host. Resize the image and try again."
                .to_owned()
        }
        AttachmentErrorReason::ModelDoesNotSupportImages => {
            "The selected model does not support image attachments. Switch to a vision-capable model or remove the images."
                .to_owned()
        }
        AttachmentErrorReason::SubagentFileUnsupported => {
            "File attachments are not supported in subagent Sessions. Remove the file or send it in a primary Session."
                .to_owned()
        }
        AttachmentErrorReason::FileNotStaged => {
            "One or more attached files are no longer staged on the Host. Re-attach the file and try again."
                .to_owned()
        }
        AttachmentErrorReason::InvalidFileBase64 => {
            "Could not decode the attached file payload. Re-attach the file and try again."
                .to_owned()
        }
        AttachmentErrorReason::InvalidAttachmentRef => {
            "The attachment reference is invalid. Re-attach the item and try again.".to_owned()
        }
        AttachmentErrorReason::AttachmentCorrupt => {
            "The stored attachment is corrupted and cannot be read.".to_owned()
        }
        AttachmentErrorReason::AttachmentWriteFailed => {
            "The Host could not save the attachment. Check disk space and try again.".to_owned()
        }
        AttachmentErrorReason::AttachmentNotFound => {
            "The requested attachment could not be found on the Host.".to_owned()
        }
        AttachmentErrorReason::AttachmentReadFailed => {
            "The Host could not read the attachment. Try again.".to_owned()
        }
        AttachmentErrorReason::AttachmentFilesUnsupported => {
            "This Host does not support file attachments for this Session.".to_owned()
        }
        AttachmentErrorReason::QueueEditNonText => {
            "Queued messages with attachments cannot be edited in place. Remove the queued message and send a new one."
                .to_owned()
        }
        AttachmentErrorReason::Other(code) => {
            let sanitized = sanitize_plain_text(code, 128);
            if sanitized.is_empty() {
                "The Host rejected the attachment. Remove or re-attach the item and try again."
                    .to_owned()
            } else {
                format!(
                    "The Host rejected the attachment ({sanitized}). Remove or re-attach the item and try again."
                )
            }
        }
    }
}

fn permission_error_copy(preset: &str, error: &ClientError) -> String {
    let raw = match error {
        ClientError::CommandQueueFull => {
            "Session is busy with other requests. Retry switching permissions.".to_owned()
        }
        ClientError::Timeout { .. } => {
            format!("Switching permission preset to {preset} timed out. Try again.")
        }
        ClientError::ConnectionClosed | ClientError::Transport { .. } => {
            "Connection to the Host was interrupted while switching permissions. Reconnect and try again."
                .to_owned()
        }
        ClientError::Remote { message, .. } if !message.trim().is_empty() => {
            format!(
                "Could not switch permission preset to {preset}: {}",
                message.trim()
            )
        }
        ClientError::Remote { .. }
        | ClientError::Protocol(_)
        | ClientError::LocalIo { .. }
        | ClientError::ResponseTooLarge { .. }
        | ClientError::HttpStatus { .. }
        | ClientError::Authentication { .. }
        | ClientError::InvalidAuthUrl
        | ClientError::MissingCookie
        | ClientError::StreamOverflow => {
            format!("Could not switch permission preset to {preset}. Try again or choose another preset.")
        }
    };
    truncate_utf8(raw, PERMISSION_ERROR_BYTES)
}

fn sanitize_plain_text(text: &str, max_bytes: usize) -> String {
    let mut normalized = String::new();
    let mut truncated = false;
    for part in text.split(|ch: char| ch.is_whitespace() || ch.is_control()) {
        if part.is_empty() {
            continue;
        }
        if !normalized.is_empty() {
            if normalized.len() + 1 > max_bytes {
                truncated = true;
                break;
            }
            normalized.push(' ');
        }
        for ch in part.chars() {
            if normalized.len() + ch.len_utf8() > max_bytes {
                truncated = true;
                break;
            }
            normalized.push(ch);
        }
        if truncated {
            break;
        }
    }
    if truncated {
        normalized.push('…');
    }
    normalized
}

fn sanitize_multiline_text(text: &str, max_bytes: usize) -> String {
    let mut sanitized = String::new();
    let mut chars = text.chars().peekable();
    let mut truncated = false;
    while let Some(ch) = chars.next() {
        let normalized = match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                '\n'
            }
            '\n' | '\t' => ch,
            c if c.is_control() => continue,
            c => c,
        };
        if sanitized.len() + normalized.len_utf8() > max_bytes {
            truncated = true;
            break;
        }
        sanitized.push(normalized);
    }
    if sanitized.trim().is_empty() {
        return String::new();
    }
    if truncated {
        sanitized.push('…');
    }
    sanitized
}

fn command_catalog_error_copy(error: &ClientError) -> String {
    match error {
        ClientError::CommandQueueFull => {
            "Session is busy with other requests. Retry loading slash commands.".to_owned()
        }
        ClientError::Timeout { .. } => {
            "Loading slash commands from the Host timed out. Try again.".to_owned()
        }
        ClientError::ConnectionClosed | ClientError::Transport { .. } => {
            "Connection to the Host was interrupted while loading slash commands.".to_owned()
        }
        ClientError::Remote { message, .. } => {
            const PREFIX: &str = "Could not load slash commands: ";
            let detail =
                sanitize_plain_text(message, SLASH_ERROR_BYTES.saturating_sub(PREFIX.len()));
            if detail.is_empty() {
                "Could not load slash commands from the Host. Try again.".to_owned()
            } else {
                format!("{PREFIX}{detail}")
            }
        }
        ClientError::Protocol(_)
        | ClientError::LocalIo { .. }
        | ClientError::ResponseTooLarge { .. }
        | ClientError::HttpStatus { .. }
        | ClientError::Authentication { .. }
        | ClientError::InvalidAuthUrl
        | ClientError::MissingCookie
        | ClientError::StreamOverflow => {
            "Could not load slash commands from the Host. Try again.".to_owned()
        }
    }
}

fn slash_command_error_copy(error: &ClientError) -> String {
    match error {
        ClientError::CommandQueueFull => {
            "Session is busy with other requests. Retry the slash command.".to_owned()
        }
        ClientError::Timeout { .. } => {
            "Slash command timed out waiting for the Host. Try again.".to_owned()
        }
        ClientError::ConnectionClosed | ClientError::Transport { .. } => {
            "Connection to the Host was interrupted before the command finished.".to_owned()
        }
        ClientError::Remote { message, .. } => {
            const PREFIX: &str = "Could not run slash command: ";
            let detail =
                sanitize_plain_text(message, SLASH_ERROR_BYTES.saturating_sub(PREFIX.len()));
            if detail.is_empty() {
                "Could not run slash command on the Host. Try again.".to_owned()
            } else {
                format!("{PREFIX}{detail}")
            }
        }
        ClientError::Protocol(_)
        | ClientError::LocalIo { .. }
        | ClientError::ResponseTooLarge { .. }
        | ClientError::HttpStatus { .. }
        | ClientError::Authentication { .. }
        | ClientError::InvalidAuthUrl
        | ClientError::MissingCookie
        | ClientError::StreamOverflow => {
            "Could not run slash command on the Host. Try again.".to_owned()
        }
    }
}

fn older_page_error_copy(error: &ClientError) -> String {
    match error {
        ClientError::CommandQueueFull => {
            "Session is busy with other requests. Retry to load older messages.".to_owned()
        }
        ClientError::Timeout { .. } => {
            "Loading older messages timed out. Retry to try again.".to_owned()
        }
        ClientError::ConnectionClosed | ClientError::Transport { .. } => {
            "Connection to the Host was interrupted. Retry once reconnected.".to_owned()
        }
        ClientError::ResponseTooLarge { .. } => {
            "Older history page exceeded the size limit. Retry or inspect the session on the Host."
                .to_owned()
        }
        ClientError::Protocol(_)
        | ClientError::LocalIo { .. }
        | ClientError::Remote { .. }
        | ClientError::HttpStatus { .. }
        | ClientError::Authentication { .. }
        | ClientError::InvalidAuthUrl
        | ClientError::MissingCookie
        | ClientError::StreamOverflow => {
            "Could not load older messages from the Host. Retry to try again.".to_owned()
        }
    }
}

fn resolve_catalog_default(catalog: &ModelCatalog) -> (Option<ModelSelection>, bool) {
    if catalog
        .models
        .iter()
        .any(|model| model.supports(&catalog.default))
    {
        return (Some(catalog.default.clone()), false);
    }
    let fallback = catalog
        .models
        .iter()
        .find(|model| model.route == catalog.default.route)
        .or_else(|| catalog.models.first())
        .map(CatalogModel::default_selection);
    let used_fallback = fallback.is_some();
    (fallback, used_fallback)
}

fn format_catalog_failures_notice(failures: &[CatalogProviderFailure]) -> String {
    const MAX_DETAIL_PROVIDERS: usize = 3;
    let count = failures.len();
    let noun = if count == 1 { "provider" } else { "providers" };
    let details = failures
        .iter()
        .take(MAX_DETAIL_PROVIDERS)
        .map(|failure| format!("{}: {}", failure.display_name(), failure.reason))
        .collect::<Vec<_>>()
        .join("; ");
    if count > MAX_DETAIL_PROVIDERS {
        format!(
            "The Host could not load models for {count} {noun}: {details} (+{} more).",
            count - MAX_DETAIL_PROVIDERS
        )
    } else {
        format!("The Host could not load models for {count} {noun}: {details}.")
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use metis::client::{ApprovalRequest, ClientError, HostEvent, ModelEffort, ModelRoute};
    use serde_json::{Value, json};

    use super::*;
    use crate::workbench::{
        identity::{ProjectKey, WorktreeKey},
        session::{ApprovalState, TimelineItem},
    };

    fn session_key() -> SessionKey {
        SessionKey::new(
            WorktreeKey::new(ProjectKey::new("host", "project"), "worktree"),
            "session-1",
        )
    }

    struct Fixture {
        bridge: Rc<RefCell<HostSessionBridge>>,
        events: mpsc::Sender<TransportEvent>,
        commands: mpsc::Receiver<TransportCommand>,
    }

    fn fixture() -> Fixture {
        let (command_sender, command_receiver) = mpsc::channel(16);
        let (event_sender, event_receiver) = mpsc::channel(16);
        Fixture {
            bridge: Rc::new(RefCell::new(HostSessionBridge::new(
                session_key(),
                "Project".to_owned(),
                0,
                command_sender,
                event_receiver,
            ))),
            events: event_sender,
            commands: command_receiver,
        }
    }

    fn event(seq: i64, kind: &str, data: Value) -> Value {
        let mut event = json!({ "type": kind, "seq": seq, "time": 100 });
        event["data"] = data;
        event
    }

    fn tool_call(seq: i64, call_id: &str) -> Value {
        event(
            seq,
            "tool/call",
            json!({
                "turn": 1,
                "step": 1,
                "callId": call_id,
                "name": "bash",
                "arguments": "{\"command\":\"pwd\"}",
            }),
        )
    }

    fn approval_asked(seq: i64, id: &str, call_id: &str) -> Value {
        event(
            seq,
            "approval/asked",
            json!({
                "id": id,
                "toolName": "bash",
                "callId": call_id,
                "reason": "Verify the working directory",
            }),
        )
    }

    fn snapshot(events: &[Value], cursor: i64) -> Value {
        json!({
            "type": "snapshot",
            "header": {
                "version": 4,
                "id": "session-1",
                "createdAt": 0,
                "cwd": "/workspace",
                "isSeeded": false,
            },
            "cursor": cursor,
            "hasMore": false,
            "records": events.iter().map(|event| json!({ "type": "event", "event": event })).collect::<Vec<_>>(),
            "projections": {
                "asOfSeq": cursor,
                "values": {
                    "title": "Host session",
                    "sessionListMetadata": { "blank": false, "lastPromptAt": null },
                },
            },
            "assistantStream": { "revision": 0 },
        })
    }

    fn live_approval(client_id: &str, event_id: &str, call_id: &str) -> HostEvent {
        HostEvent::Approval(ApprovalRequest {
            client_id: client_id.to_owned(),
            event_id: event_id.to_owned(),
            agent_id: "session-1".to_owned(),
            request: json!({
                "toolName": "bash",
                "callId": call_id,
                "reason": "Verify the working directory",
            }),
        })
    }

    fn send(fixture: &Fixture, event: TransportEvent) {
        fixture
            .events
            .try_send(event)
            .expect("queue transport event");
    }

    fn connect(fixture: &Fixture) {
        send(
            fixture,
            TransportEvent::Connected {
                client_id: "client-a".to_owned(),
            },
        );
    }

    fn drain_refresh_commands(commands: &mut mpsc::Receiver<TransportCommand>) {
        assert!(matches!(
            commands.try_recv(),
            Ok(TransportCommand::RefreshCommands)
        ));
    }

    fn selection(effort: Option<&str>) -> ModelSelection {
        ModelSelection {
            route: ModelRoute {
                provider: "provider".to_owned(),
                model: "model".to_owned(),
            },
            effort: effort.map(str::to_owned),
        }
    }

    fn send_prompt(fixture: &Fixture, generation: u64, text: &str) -> EffectResult {
        send_prompt_with_id(
            fixture,
            generation,
            "metis:dev-1:1",
            text,
            PromptMode::Queue,
        )
    }

    fn send_prompt_with_id(
        fixture: &Fixture,
        generation: u64,
        request_id: &str,
        text: &str,
        mode: PromptMode,
    ) -> EffectResult {
        send_intent(
            fixture,
            SessionIntent::Send {
                session: session_key(),
                generation,
                request_id: request_id.to_owned(),
                text: text.to_owned(),
                mode,
            },
        )
    }

    fn offer_models(fixture: &Fixture) {
        send(
            fixture,
            TransportEvent::ModelCatalog(Ok(ModelCatalog {
                default: selection(None),
                models: vec![CatalogModel {
                    route: selection(None).route,
                    name: "Model".to_owned(),
                    provider_name: "Provider".to_owned(),
                    efforts: vec![ModelEffort {
                        id: "high".to_owned(),
                        name: "High".to_owned(),
                    }],
                    default_effort: None,
                }],
                failures: Vec::new(),
            })),
        );
    }

    fn send_intent(fixture: &Fixture, intent: SessionIntent) -> EffectResult {
        fixture.bridge.borrow_mut().record(intent)
    }

    #[test]
    fn notices_have_utf8_safe_entry_and_total_byte_budgets() {
        let fixture = fixture();
        fixture
            .bridge
            .borrow_mut()
            .push_notice("界".repeat(NOTICE_TEXT_BYTES));
        let notice = fixture.bridge.borrow_mut().take_notices().remove(0);
        assert!(notice.len() <= NOTICE_TEXT_BYTES + '…'.len_utf8());
        assert!(notice.ends_with('…'));

        for _ in 0..NOTICE_LIMIT * 2 {
            fixture
                .bridge
                .borrow_mut()
                .push_notice("x".repeat(NOTICE_TEXT_BYTES));
        }
        let notices = fixture.bridge.borrow_mut().take_notices();
        assert!(notices.len() <= NOTICE_LIMIT);
        assert!(notices.iter().map(String::len).sum::<usize>() <= NOTICE_TOTAL_BYTES);
    }

    #[test]
    fn connected_snapshots_build_an_online_projection() {
        let fixture = fixture();
        assert!(fixture.bridge.borrow_mut().poll().is_none());
        assert_eq!(
            send_prompt(&fixture, 1, "offline"),
            EffectResult::Unavailable
        );

        connect(&fixture);
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        let projection = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("connected projection");
        assert_eq!(projection.connection, ConnectionState::Online);
        assert_eq!(projection.title, "Host session");
        assert_eq!(projection.project_title, "Project");
        assert_eq!(projection.generation, 1);
        assert!(fixture.bridge.borrow_mut().poll().is_none());
    }

    #[test]
    fn stop_matches_the_session_generation_and_reports_command_failure() {
        let mut fixture = fixture();
        connect(&fixture);
        fixture.bridge.borrow_mut().poll();
        drain_refresh_commands(&mut fixture.commands);

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::Cancel {
                    session: SessionKey::new(session_key().worktree, "other-session"),
                    generation: 1,
                }
            ),
            EffectResult::Unavailable
        );
        assert!(fixture.commands.try_recv().is_err());

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::Cancel {
                    session: session_key(),
                    generation: 2,
                }
            ),
            EffectResult::Unavailable
        );
        assert!(fixture.commands.try_recv().is_err());

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::Cancel {
                    session: session_key(),
                    generation: 1,
                }
            ),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::Cancel)
        ));

        send(
            &fixture,
            TransportEvent::CommandFailed {
                operation: "session/cancel",
                error: ClientError::ConnectionClosed,
                request_id: None,
            },
        );
        fixture.bridge.borrow_mut().poll();
        assert!(fixture.bridge.borrow_mut().take_cancel_failed());
        assert!(!fixture.bridge.borrow_mut().take_cancel_failed());
        assert!(
            fixture
                .bridge
                .borrow_mut()
                .take_notices()
                .iter()
                .any(|notice| notice.contains("session/cancel"))
        );
    }

    #[test]
    fn git_diff_is_worktree_scoped_and_ignores_stale_results() {
        let mut fixture = fixture();
        connect(&fixture);
        fixture.bridge.borrow_mut().poll();
        drain_refresh_commands(&mut fixture.commands);

        let other_session = SessionKey::new(session_key().worktree, "other-session");
        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::GitDiff {
                    request_id: 7,
                    origin: other_session,
                }
            ),
            EffectResult::Unavailable
        );
        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::GitDiff {
                    request_id: 7,
                    origin: session_key(),
                }
            ),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::GitDiff { request_id: 7, project_id })
                if project_id == "project"
        ));

        send(
            &fixture,
            TransportEvent::GitDiff {
                request_id: 6,
                result: Ok("stale patch".to_owned()),
            },
        );
        fixture.bridge.borrow_mut().poll();
        assert!(fixture.bridge.borrow_mut().take_git_diff_result().is_none());

        send(
            &fixture,
            TransportEvent::GitDiff {
                request_id: 7,
                result: Ok("current patch".to_owned()),
            },
        );
        fixture.bridge.borrow_mut().poll();
        let result = fixture
            .bridge
            .borrow_mut()
            .take_git_diff_result()
            .expect("matching Git Diff result");
        assert_eq!(result.request_id, 7);
        assert_eq!(result.result.expect("successful patch"), "current patch");
    }

    fn assert_queue_update_command(
        fixture: &mut Fixture,
        expected_id: &str,
        expected_action: &QueueUpdateAction,
    ) {
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::UpdateQueue { ref item_id, ref action })
                if item_id == expected_id && action == expected_action
        ));
    }

    #[test]
    fn queue_mutation_and_model_intents_dispatch_to_host_transport() {
        let mut fixture = fixture();
        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::SelectModel {
                    session: session_key(),
                    generation: 1,
                    selection: selection(None),
                }
            ),
            EffectResult::Unavailable
        );

        connect(&fixture);
        offer_models(&fixture);
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        fixture.bridge.borrow_mut().poll();
        drain_refresh_commands(&mut fixture.commands);

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::SelectModel {
                    session: session_key(),
                    generation: 1,
                    selection: selection(Some("high")),
                }
            ),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::SelectModel { selection: chosen }) if chosen == selection(Some("high"))
        ));

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::EditQueued {
                    session: session_key(),
                    generation: 1,
                    item_id: "q-1".to_owned(),
                    text: "edited text".to_owned(),
                }
            ),
            EffectResult::Recorded
        );
        assert_queue_update_command(
            &mut fixture,
            "q-1",
            &QueueUpdateAction::Edit {
                text: "edited text".to_owned(),
            },
        );

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::SteerQueued {
                    session: session_key(),
                    generation: 1,
                    item_id: "q-1".to_owned(),
                }
            ),
            EffectResult::Recorded
        );
        assert_queue_update_command(&mut fixture, "q-1", &QueueUpdateAction::Steer);

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::RemoveQueued {
                    session: session_key(),
                    generation: 1,
                    item_id: "q-1".to_owned(),
                }
            ),
            EffectResult::Recorded
        );
        assert_queue_update_command(&mut fixture, "q-1", &QueueUpdateAction::Remove);

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::CancelAndClearQueue {
                    session: session_key(),
                    generation: 1,
                    item_ids: vec!["q-2".to_owned(), "q-3".to_owned()],
                }
            ),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::CancelAndClearQueue { ref item_ids })
                if item_ids == &["q-2".to_owned(), "q-3".to_owned()]
        ));
        assert!(fixture.commands.try_recv().is_err());
    }

    #[test]
    fn cancel_and_clear_queue_records_notice_when_command_queue_fills() {
        let (commands, mut command_rx) = mpsc::channel(1);
        let (event_tx, events) = mpsc::channel(4);
        let mut bridge =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 0, commands, events);
        event_tx
            .try_send(TransportEvent::Connected {
                client_id: "client-1".to_owned(),
            })
            .expect("queue connected");
        event_tx
            .try_send(TransportEvent::FollowFrame(snapshot(&[], -1)))
            .expect("queue snapshot");
        let _ = bridge.poll();
        drain_refresh_commands(&mut command_rx);

        let item_ids: Vec<String> = (1..=20).map(|idx| format!("q-{idx}")).collect();
        assert_eq!(
            bridge.record(SessionIntent::CancelAndClearQueue {
                session: session_key(),
                generation: 1,
                item_ids: item_ids.clone(),
            }),
            EffectResult::Recorded
        );
        // Second call while the single-slot command channel is full records an actionable notice.
        assert_eq!(
            bridge.record(SessionIntent::CancelAndClearQueue {
                session: session_key(),
                generation: 1,
                item_ids: vec!["q-overflow".to_owned()],
            }),
            EffectResult::Unavailable
        );
        assert!(matches!(
            command_rx.try_recv(),
            Ok(TransportCommand::CancelAndClearQueue { item_ids: sent }) if sent == item_ids
        ));
        assert!(command_rx.try_recv().is_err());
        let notices = bridge.take_notices();
        assert_eq!(notices.len(), 1);
        assert!(notices[0].contains("command queue is busy"));
    }

    #[test]
    fn queue_and_send_reject_a_foreign_session() {
        let mut fixture = fixture();
        connect(&fixture);
        offer_models(&fixture);
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        fixture.bridge.borrow_mut().poll();
        drain_refresh_commands(&mut fixture.commands);

        let foreign = SessionKey::new(
            WorktreeKey::new(ProjectKey::new("host", "project"), "worktree"),
            "other-session",
        );
        for intent in [
            SessionIntent::SelectModel {
                session: foreign.clone(),
                generation: 1,
                selection: selection(None),
            },
            SessionIntent::Send {
                session: foreign.clone(),
                generation: 1,
                request_id: "metis:dev-1:1".to_owned(),
                text: "send text".to_owned(),
                mode: PromptMode::Queue,
            },
            SessionIntent::EditQueued {
                session: foreign.clone(),
                generation: 1,
                item_id: "q-1".to_owned(),
                text: "edited".to_owned(),
            },
            SessionIntent::RemoveQueued {
                session: foreign.clone(),
                generation: 1,
                item_id: "q-1".to_owned(),
            },
            SessionIntent::SteerQueued {
                session: foreign,
                generation: 1,
                item_id: "q-1".to_owned(),
            },
        ] {
            assert_eq!(send_intent(&fixture, intent), EffectResult::Unavailable);
        }
        assert!(fixture.commands.try_recv().is_err());
    }

    #[test]
    fn send_requires_snapshot_and_catalog_and_allows_running_host_queue_or_steer() {
        let mut fixture = fixture();
        connect(&fixture);
        offer_models(&fixture);
        fixture.bridge.borrow_mut().poll();
        drain_refresh_commands(&mut fixture.commands);
        assert_eq!(
            send_prompt(&fixture, 1, "before snapshot"),
            EffectResult::Unavailable
        );
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        let online = fixture.bridge.borrow_mut().poll().unwrap();
        assert_eq!(online.initial_selection, Some(selection(None)));
        assert!(!online.loading_models);
        assert_eq!(
            send_prompt(&fixture, 0, "stale generation"),
            EffectResult::Unavailable
        );
        assert_eq!(
            send_prompt_with_id(
                &fixture,
                1,
                "metis:dev-1:1",
                "first text",
                PromptMode::Queue
            ),
            EffectResult::PromptSubmitted
        );
        // Send no longer bundles SelectModel; model selection goes through SessionIntent::SelectModel.
        let request_id = match fixture.commands.try_recv().unwrap() {
            TransportCommand::Prompt {
                request_id,
                text,
                mode,
            } => {
                assert_eq!(text, "first text");
                assert_eq!(mode, PromptMode::Queue);
                assert_eq!(request_id, "metis:dev-1:1");
                request_id
            }
            other => panic!("expected prompt command without bundled select_model, got {other:?}"),
        };
        assert_eq!(
            send_prompt(&fixture, 1, "during submission"),
            EffectResult::Unavailable
        );
        send(&fixture, TransportEvent::PromptAccepted { request_id });
        assert!(!fixture.bridge.borrow_mut().poll().unwrap().prompt_pending);
        assert!(
            fixture
                .bridge
                .borrow_mut()
                .take_prompt_receipt()
                .unwrap()
                .accepted
        );

        // Native d-sh allows queuing and steering directly while a turn is running.
        send(
            &fixture,
            TransportEvent::FollowFrame(
                json!({ "type": "event", "event": event(0, "turn/start", json!({ "turn": 1 })) }),
            ),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            send_prompt_with_id(
                &fixture,
                1,
                "metis:dev-1:2",
                "while turn is running",
                PromptMode::Steer
            ),
            EffectResult::PromptSubmitted
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::Prompt {
                ref request_id,
                ref text,
                mode: PromptMode::Steer,
            }) if request_id == "metis:dev-1:2" && text == "while turn is running"
        ));
    }

    #[test]
    fn approval_effects_require_a_live_request_in_the_current_generation() {
        let mut fixture = fixture();
        connect(&fixture);
        send(
            &fixture,
            TransportEvent::FollowFrame(snapshot(
                &[
                    tool_call(0, "call-1"),
                    approval_asked(1, "approval-1", "call-1"),
                ],
                1,
            )),
        );
        send(
            &fixture,
            TransportEvent::Host(live_approval("client-a", "event-1", "call-1")),
        );
        let projection = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("pending approval");
        drain_refresh_commands(&mut fixture.commands);
        let call = projection
            .items
            .iter()
            .find_map(|item| match item {
                TimelineItem::Tool(call) => Some(call),
                _ => None,
            })
            .expect("tool card");
        assert_eq!(call.approval, ApprovalState::Pending);

        let stale = send_intent(
            &fixture,
            SessionIntent::Approval {
                call: call.key.clone(),
                decision: ApprovalDecision::AllowOnce,
                generation: 99,
            },
        );
        assert_eq!(stale, EffectResult::Unavailable);
        assert!(fixture.commands.try_recv().is_err());

        let recorded = send_intent(
            &fixture,
            SessionIntent::Approval {
                call: call.key.clone(),
                decision: ApprovalDecision::AllowOnce,
                generation: projection.generation,
            },
        );
        assert_eq!(recorded, EffectResult::Recorded);
        match fixture.commands.try_recv() {
            Ok(TransportCommand::Answer { request, outcome }) => {
                assert_eq!(request.event_id, "event-1");
                assert_eq!(request.client_id, "client-a");
                assert_eq!(outcome, ApprovalOutcome::AllowedOnce);
            }
            other => panic!("expected answer command, got {other:?}"),
        }
    }

    #[test]
    fn failures_and_closure_are_honest_and_bounded() {
        let fixture = fixture();
        connect(&fixture);
        fixture.bridge.borrow_mut().poll();

        send(
            &fixture,
            TransportEvent::CommandFailed {
                operation: "session/prompt",
                error: ClientError::ConnectionClosed,
                request_id: Some("metis-prompt-client-a-1".to_owned()),
            },
        );
        send(&fixture, TransportEvent::Closed { reason: None });
        let projection = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("offline projection");
        assert_eq!(projection.connection, ConnectionState::Offline);
        let notices = fixture.bridge.borrow_mut().take_notices();
        assert_eq!(notices.len(), 1);
        assert!(notices[0].contains("session/prompt"));
        assert!(notices[0].contains("metis-prompt-client-a-1"));
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            Vec::<String>::new()
        );
        assert_eq!(
            send_prompt(&fixture, 1, "offline"),
            EffectResult::Unavailable
        );

        for index in 0..20 {
            fixture
                .bridge
                .borrow_mut()
                .push_notice(format!("notice {index}"));
        }
        let notices = fixture.bridge.borrow_mut().take_notices();
        assert_eq!(notices.len(), NOTICE_LIMIT);
        assert_eq!(notices.last().map(String::as_str), Some("notice 19"));
    }

    #[test]
    fn rejected_frames_freeze_the_projection_until_a_new_generation() {
        let fixture = fixture();
        connect(&fixture);
        send(
            &fixture,
            TransportEvent::FollowFrame(json!({ "type": "unknown" })),
        );
        let projection = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("failed projection");
        assert_eq!(projection.connection, ConnectionState::Offline);
        assert_eq!(fixture.bridge.borrow_mut().take_notices().len(), 1);

        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        assert!(fixture.bridge.borrow_mut().poll().is_none());
        assert_eq!(
            send_prompt(&fixture, 1, "frozen"),
            EffectResult::Unavailable
        );

        connect(&fixture);
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        let projection = fixture.bridge.borrow_mut().poll().expect("new generation");
        assert_eq!(projection.connection, ConnectionState::Online);
        assert_eq!(projection.generation, 2);
        assert_eq!(projection.title, "Host session");
    }

    #[test]
    fn unavailable_host_default_falls_back_to_first_available_model_and_allows_send() {
        let mut fixture = fixture();
        connect(&fixture);
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        let fallback_route = ModelRoute {
            provider: "0p3n41-official".to_owned(),
            model: "gpt-4.1".to_owned(),
        };
        send(
            &fixture,
            TransportEvent::ModelCatalog(Ok(ModelCatalog {
                default: ModelSelection {
                    route: ModelRoute {
                        provider: "deepseek-official".to_owned(),
                        model: "deepseek-flash".to_owned(),
                    },
                    effort: None,
                },
                models: vec![CatalogModel {
                    route: fallback_route.clone(),
                    name: "GPT 4.1".to_owned(),
                    provider_name: "0p3n41".to_owned(),
                    efforts: vec![
                        ModelEffort {
                            id: "medium".to_owned(),
                            name: "Medium".to_owned(),
                        },
                        ModelEffort {
                            id: "high".to_owned(),
                            name: "High".to_owned(),
                        },
                    ],
                    default_effort: None,
                }],
                failures: vec![CatalogProviderFailure {
                    provider: "deepseek-official".to_owned(),
                    provider_name: Some("DeepSeek".to_owned()),
                    reason: "missing API key".to_owned(),
                }],
            })),
        );

        let projection = fixture.bridge.borrow_mut().poll().expect("ready catalog");
        drain_refresh_commands(&mut fixture.commands);
        let expected = ModelSelection {
            route: fallback_route,
            effort: Some("medium".to_owned()),
        };
        assert_eq!(projection.initial_selection, Some(expected.clone()));
        assert_eq!(fixture.bridge.borrow().catalog_failures().len(), 1);
        let notices = fixture.bridge.borrow_mut().take_notices();
        assert_eq!(notices.len(), 1);
        assert!(notices[0].contains("1 provider"));
        assert!(notices[0].contains("DeepSeek: missing API key"));

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::SelectModel {
                    session: session_key(),
                    generation: 1,
                    selection: expected.clone(),
                }
            ),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::SelectModel { selection: chosen }) if chosen == expected
        ));
        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::Send {
                    session: session_key(),
                    generation: 1,
                    request_id: "metis:dev-1:1".to_owned(),
                    text: "hello fallback".to_owned(),
                    mode: PromptMode::Queue,
                }
            ),
            EffectResult::PromptSubmitted
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::Prompt {
                mode: PromptMode::Queue,
                ..
            })
        ));
    }

    #[test]
    fn explicit_unavailable_session_selection_is_preserved_not_overwritten() {
        let fixture = fixture();
        connect(&fixture);
        let explicit = ModelSelection {
            route: ModelRoute {
                provider: "retired-provider".to_owned(),
                model: "retired-model".to_owned(),
            },
            effort: None,
        };
        let mut frame = snapshot(&[], -1);
        frame["projections"]["values"]["modelSelection"] = json!({
            "lastUsed": null,
            "next": {
                "provider": "retired-provider",
                "model": "retired-model",
            }
        });
        send(&fixture, TransportEvent::FollowFrame(frame));
        offer_models(&fixture);

        let projection = fixture.bridge.borrow_mut().poll().expect("session ready");
        assert_eq!(projection.initial_selection, Some(explicit.clone()));
        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::SelectModel {
                    session: session_key(),
                    generation: 1,
                    selection: explicit,
                }
            ),
            EffectResult::Unavailable
        );
    }

    #[test]
    fn empty_catalog_with_provider_failures_surfaces_both_failure_details_and_configure_prompt() {
        let fixture = fixture();
        connect(&fixture);
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        send(
            &fixture,
            TransportEvent::ModelCatalog(Ok(ModelCatalog {
                default: ModelSelection {
                    route: ModelRoute {
                        provider: "deepseek-official".to_owned(),
                        model: "deepseek-flash".to_owned(),
                    },
                    effort: None,
                },
                models: Vec::new(),
                failures: vec![
                    CatalogProviderFailure {
                        provider: "deepseek-official".to_owned(),
                        provider_name: Some("DeepSeek".to_owned()),
                        reason: "missing API key".to_owned(),
                    },
                    CatalogProviderFailure {
                        provider: "4nthr0p1c-official".to_owned(),
                        provider_name: Some("4nthr0p1c".to_owned()),
                        reason: "HTTP 401 unauthorized".to_owned(),
                    },
                ],
            })),
        );

        let projection = fixture.bridge.borrow_mut().poll().expect("empty catalog");
        assert!(projection.models.is_empty());
        assert_eq!(projection.initial_selection, None);
        assert!(fixture.bridge.borrow().catalog_ready());
        assert_eq!(fixture.bridge.borrow().catalog_failures().len(), 2);

        let notices = fixture.bridge.borrow_mut().take_notices();
        assert_eq!(notices.len(), 2);
        assert!(notices[0].contains("2 providers"));
        assert!(notices[0].contains("DeepSeek: missing API key"));
        assert!(notices[0].contains("4nthr0p1c: HTTP 401 unauthorized"));
        assert!(notices[1].contains("no available models"));
        assert!(notices[1].contains("Configure a model provider"));
        assert!(notices[1].contains("API key"));
        assert!(!notices[1].contains("reopen"));
    }

    fn shared_name_catalog(alpha_route: &ModelRoute, beta_route: &ModelRoute) -> ModelCatalog {
        ModelCatalog {
            default: ModelSelection {
                route: beta_route.clone(),
                effort: None,
            },
            models: vec![
                CatalogModel {
                    route: alpha_route.clone(),
                    name: "Shared Model".to_owned(),
                    provider_name: "Provider Alpha".to_owned(),
                    efforts: vec![ModelEffort {
                        id: "low".to_owned(),
                        name: "Low".to_owned(),
                    }],
                    default_effort: Some("low".to_owned()),
                },
                CatalogModel {
                    route: beta_route.clone(),
                    name: "Shared Model".to_owned(),
                    provider_name: "Provider Beta".to_owned(),
                    efforts: Vec::new(),
                    default_effort: None,
                },
            ],
            failures: Vec::new(),
        }
    }

    #[test]
    fn same_name_models_across_providers_disambiguate_by_route_and_empty_catalog_has_api_key_copy()
    {
        let mut fixture = fixture();
        connect(&fixture);
        assert!(!fixture.bridge.borrow().catalog_ready());
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        let route = |provider: &str| ModelRoute {
            provider: provider.to_owned(),
            model: "shared-id".to_owned(),
        };
        let alpha_route = route("provider-alpha");
        let beta_route = route("provider-beta");
        send(
            &fixture,
            TransportEvent::ModelCatalog(Ok(shared_name_catalog(&alpha_route, &beta_route))),
        );

        let projection = fixture.bridge.borrow_mut().poll().expect("catalog ready");
        drain_refresh_commands(&mut fixture.commands);
        let select_model = |selection: ModelSelection| {
            send_intent(
                &fixture,
                SessionIntent::SelectModel {
                    session: session_key(),
                    generation: 1,
                    selection,
                },
            )
        };
        assert!(fixture.bridge.borrow().catalog_ready());
        assert!(fixture.bridge.borrow().catalog_failures().is_empty());
        assert_eq!(
            projection.initial_selection,
            Some(ModelSelection {
                route: beta_route.clone(),
                effort: None,
            })
        );
        // Provider Beta has no efforts, so a route-specific effort check rejects it
        // even though Provider Alpha advertises the same model name and id.
        let invalid_beta = ModelSelection {
            route: beta_route,
            effort: Some("low".to_owned()),
        };
        assert_eq!(select_model(invalid_beta), EffectResult::Unavailable);
        let alpha_selection = ModelSelection {
            route: alpha_route,
            effort: Some("low".to_owned()),
        };
        assert_eq!(
            select_model(alpha_selection.clone()),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::SelectModel { selection: chosen })
                if chosen == alpha_selection
        ));
        assert_eq!(
            send_prompt_with_id(
                &fixture,
                1,
                "metis:dev-1:1",
                "alpha route",
                PromptMode::Queue
            ),
            EffectResult::PromptSubmitted
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::Prompt {
                mode: PromptMode::Queue,
                ..
            })
        ));

        send(
            &fixture,
            TransportEvent::ModelCatalog(Ok(ModelCatalog {
                default: selection(None),
                models: Vec::new(),
                failures: Vec::new(),
            })),
        );
        let empty = fixture.bridge.borrow_mut().poll().expect("empty catalog");
        assert!(empty.models.is_empty());
        assert!(fixture.bridge.borrow().catalog_ready());
        assert!(fixture.bridge.borrow().catalog_failures().is_empty());
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            vec!["The Host has no available models. Configure a model provider and API key."]
        );

        send(
            &fixture,
            TransportEvent::ModelCatalog(Err(ClientError::ConnectionClosed)),
        );
        fixture.bridge.borrow_mut().poll();
        assert!(!fixture.bridge.borrow().catalog_ready());
        assert!(fixture.bridge.borrow().catalog_failures().is_empty());
    }

    fn assert_refreshed_catalog_accepts_model_and_prompt(
        fixture: &mut Fixture,
        refreshed_selection: &ModelSelection,
    ) {
        assert_eq!(
            send_intent(
                fixture,
                SessionIntent::SelectModel {
                    session: session_key(),
                    generation: 1,
                    selection: refreshed_selection.clone(),
                },
            ),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::SelectModel { selection: chosen }) if &chosen == refreshed_selection
        ));
        assert_eq!(
            send_intent(
                fixture,
                SessionIntent::Send {
                    session: session_key(),
                    generation: 1,
                    request_id: "metis:dev-1:1".to_owned(),
                    text: "hello refreshed model".to_owned(),
                    mode: PromptMode::Queue,
                },
            ),
            EffectResult::PromptSubmitted
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::Prompt {
                mode: PromptMode::Queue,
                ..
            })
        ));
    }

    #[test]
    fn provider_bridge_refresh_model_catalog_updates_models_without_reconnecting_or_bumping_generation()
     {
        let mut fixture = fixture();
        connect(&fixture);
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        send(
            &fixture,
            TransportEvent::ModelCatalog(Ok(ModelCatalog {
                default: ModelSelection {
                    route: ModelRoute {
                        provider: "acme-gateway".to_owned(),
                        model: "acme-coder".to_owned(),
                    },
                    effort: None,
                },
                models: Vec::new(),
                failures: vec![CatalogProviderFailure {
                    provider: "acme-gateway".to_owned(),
                    provider_name: Some("Acme Gateway".to_owned()),
                    reason: "missing API key".to_owned(),
                }],
            })),
        );

        let before = fixture.bridge.borrow_mut().poll().expect("initial catalog");
        drain_refresh_commands(&mut fixture.commands);
        assert_eq!(before.generation, 1);
        assert_eq!(before.connection, ConnectionState::Online);
        assert!(before.models.is_empty());
        assert_eq!(before.initial_selection, None);
        assert_eq!(fixture.bridge.borrow().catalog_failures().len(), 1);
        let _ = fixture.bridge.borrow_mut().take_notices();

        assert!(
            fixture.bridge.borrow_mut().request_model_catalog_refresh(),
            "online bridge should queue RefreshModelCatalog"
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::RefreshModelCatalog)
        ));

        let refreshed_route = ModelRoute {
            provider: "acme-gateway".to_owned(),
            model: "acme-coder".to_owned(),
        };
        let refreshed_selection = ModelSelection {
            route: refreshed_route.clone(),
            effort: None,
        };
        send(
            &fixture,
            TransportEvent::ModelCatalog(Ok(ModelCatalog {
                default: refreshed_selection.clone(),
                models: vec![CatalogModel {
                    route: refreshed_route,
                    name: "Acme Coder".to_owned(),
                    provider_name: "Acme Gateway".to_owned(),
                    efforts: Vec::new(),
                    default_effort: None,
                }],
                failures: Vec::new(),
            })),
        );

        let after = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("refreshed catalog projection");
        assert_eq!(
            after.generation, 1,
            "hot refresh must not reconnect or bump generation"
        );
        assert_eq!(after.connection, ConnectionState::Online);
        assert_eq!(after.models.len(), 1);
        assert_eq!(after.models[0].route, refreshed_selection.route);
        assert_eq!(after.initial_selection, Some(refreshed_selection.clone()));
        assert_eq!(fixture.bridge.borrow().catalog_failures().len(), 0);
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            Vec::<String>::new()
        );
        assert_refreshed_catalog_accepts_model_and_prompt(&mut fixture, &refreshed_selection);
    }

    #[test]
    fn provider_bridge_refresh_model_catalog_ignores_terminated_and_notices_full_queue() {
        let (commands, mut command_rx) = mpsc::channel(1);
        let (event_tx, events) = mpsc::channel(4);
        let mut bridge =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 0, commands, events);
        event_tx
            .try_send(TransportEvent::Connected {
                client_id: "client-1".to_owned(),
            })
            .expect("queue connected");
        let _ = bridge.poll();
        drain_refresh_commands(&mut command_rx);

        assert!(bridge.request_model_catalog_refresh());
        assert!(
            !bridge.request_model_catalog_refresh(),
            "full command queue should report false instead of blocking"
        );
        let notices = bridge.take_notices();
        assert_eq!(notices.len(), 1);
        assert!(notices[0].contains("command queue is full"));

        event_tx
            .try_send(TransportEvent::Closed { reason: None })
            .expect("queue closed");
        let _ = bridge.poll();
        assert!(bridge.has_terminated());
        assert!(!bridge.request_model_catalog_refresh());
        assert_eq!(bridge.take_notices(), Vec::<String>::new());
    }

    fn live_user_question(client_id: &str, event_id: &str) -> HostEvent {
        use metis::client::{UserQuestionItem, UserQuestionRequest};
        HostEvent::UserQuestion(UserQuestionRequest {
            client_id: client_id.to_owned(),
            event_id: event_id.to_owned(),
            agent_id: "session-1".to_owned(),
            questions: vec![UserQuestionItem {
                id: "q-1".to_owned(),
                question: "Pick a target".to_owned(),
                header: Some("Target".to_owned()),
                detail: None,
                options: Vec::new(),
                multi_select: false,
                intent: None,
            }],
            wait: None,
        })
    }

    #[test]
    fn user_question_bridge_submits_retries_on_failure_and_settles_on_ack() {
        use super::super::host_projection::UserQuestionLifecycle;
        use metis::client::{UserQuestionAnswer, UserQuestionErrorCode};

        let mut fixture = fixture();
        connect(&fixture);
        offer_models(&fixture);
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        let _ = fixture.bridge.borrow_mut().poll();
        drain_refresh_commands(&mut fixture.commands);

        send(
            &fixture,
            TransportEvent::Host(live_user_question("client-a", "uq-1")),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert!(fixture.bridge.borrow().has_pending_user_question());

        let answer = UserQuestionOutcome::Answered {
            answers: vec![UserQuestionAnswer {
                id: "q-1".to_owned(),
                selected: Vec::new(),
                custom: Some("Staging".to_owned()),
            }],
        };
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .answer_user_question("uq-1", answer.clone()),
            EffectResult::Recorded
        );
        assert_eq!(
            fixture
                .bridge
                .borrow()
                .active_user_question()
                .unwrap()
                .lifecycle,
            UserQuestionLifecycle::Submitting
        );
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .answer_user_question("uq-1", answer.clone()),
            EffectResult::Unavailable,
            "duplicate submission while in flight must fail closed"
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::AnswerUserQuestion { ref request, .. }) if request.event_id == "uq-1"
        ));

        send(
            &fixture,
            TransportEvent::CommandFailed {
                operation: "$events/result",
                error: ClientError::ConnectionClosed,
                request_id: Some("uq-1".to_owned()),
            },
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert!(matches!(
            fixture
                .bridge
                .borrow()
                .active_user_question()
                .unwrap()
                .lifecycle,
            UserQuestionLifecycle::Failed { .. }
        ));

        let cancel_outcome = UserQuestionOutcome::Rejected {
            code: UserQuestionErrorCode::AskCancelled,
            message: "the user cancelled ask_user_question".to_owned(),
        };
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .answer_user_question("uq-1", cancel_outcome),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::AnswerUserQuestion {
                ref request,
                outcome: UserQuestionOutcome::Rejected {
                    code: UserQuestionErrorCode::AskCancelled,
                    ..
                },
            }) if request.event_id == "uq-1"
        ));

        send(
            &fixture,
            TransportEvent::UserQuestionAnswered {
                event_id: "uq-1".to_owned(),
            },
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert!(!fixture.bridge.borrow().has_pending_user_question());
        assert!(fixture.bridge.borrow().active_user_question().is_none());
    }

    #[test]
    fn user_question_bridge_handles_queue_full_offline_stale_and_dismiss() {
        use super::super::host_projection::UserQuestionLifecycle;

        let (commands, mut command_rx) = mpsc::channel(1);
        let (event_tx, events) = mpsc::channel(8);
        let mut bridge =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 0, commands, events);
        event_tx
            .try_send(TransportEvent::Connected {
                client_id: "client-1".to_owned(),
            })
            .unwrap();
        event_tx
            .try_send(TransportEvent::Host(live_user_question("client-1", "uq-1")))
            .unwrap();
        let _ = bridge.poll();
        drain_refresh_commands(&mut command_rx);

        assert!(bridge.request_model_catalog_refresh());
        assert_eq!(
            bridge.answer_user_question("uq-1", UserQuestionOutcome::Delegate),
            EffectResult::Unavailable,
            "full command queue transitions to Failed instead of dropping silently"
        );
        assert!(matches!(
            bridge.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Failed { .. }
        ));
        let _ = command_rx.try_recv();

        event_tx
            .try_send(TransportEvent::Closed { reason: None })
            .unwrap();
        let _ = bridge.poll();
        assert_eq!(
            bridge.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Offline
        );
        assert_eq!(
            bridge.answer_user_question("uq-1", UserQuestionOutcome::Delegate),
            EffectResult::Unavailable
        );

        event_tx
            .try_send(TransportEvent::Connected {
                client_id: "client-2".to_owned(),
            })
            .unwrap();
        let _ = bridge.poll();
        assert_eq!(
            bridge.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Stale
        );
        assert_eq!(
            bridge.answer_user_question("uq-1", UserQuestionOutcome::Delegate),
            EffectResult::Unavailable,
            "stale question from previous generation cannot be answered"
        );
        assert!(bridge.dismiss_settled_user_question("uq-1"));
        assert!(bridge.active_user_question().is_none());
    }

    #[test]
    fn user_question_bridge_replacement_carries_offline_question_to_stale_on_reconnect() {
        use super::super::host_projection::UserQuestionLifecycle;

        let (commands_1, _command_rx_1) = mpsc::channel(4);
        let (event_tx_1, events_1) = mpsc::channel(8);
        let mut bridge_1 =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 0, commands_1, events_1);
        event_tx_1
            .try_send(TransportEvent::Connected {
                client_id: "client-1".to_owned(),
            })
            .unwrap();
        event_tx_1
            .try_send(TransportEvent::Host(live_user_question("client-1", "uq-1")))
            .unwrap();
        let _ = bridge_1.poll();
        assert_eq!(
            bridge_1.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Pending
        );

        event_tx_1
            .try_send(TransportEvent::Closed { reason: None })
            .unwrap();
        let _ = bridge_1.poll();
        assert!(bridge_1.has_terminated());
        assert_eq!(
            bridge_1.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Offline
        );

        let (commands_2, _command_rx_2) = mpsc::channel(4);
        let (event_tx_2, events_2) = mpsc::channel(8);
        let mut bridge_2 =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 1, commands_2, events_2);
        bridge_2.carry_user_questions_from(&mut bridge_1);
        assert_eq!(
            bridge_2.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Offline
        );
        assert_eq!(
            bridge_2.answer_user_question("uq-1", UserQuestionOutcome::Delegate),
            EffectResult::Unavailable
        );

        event_tx_2
            .try_send(TransportEvent::Connected {
                client_id: "client-2".to_owned(),
            })
            .unwrap();
        let _ = bridge_2.poll();
        assert_eq!(
            bridge_2.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Stale
        );
        assert_eq!(
            bridge_2.answer_user_question("uq-1", UserQuestionOutcome::Delegate),
            EffectResult::Unavailable
        );
        assert!(bridge_2.dismiss_settled_user_question("uq-1"));
        assert!(bridge_2.active_user_question().is_none());
    }

    fn running_job_view(id: &str) -> metis::client::JobView {
        metis::client::JobView {
            id: id.to_owned(),
            kind: "bash".to_owned(),
            label: "cargo check".to_owned(),
            owner: Some("session-1".to_owned()),
            output_limit_bytes: None,
            status: metis::client::JobStatus::Running,
            progress: Some("1/3".to_owned()),
            detail: None,
            started_at: 100,
            finished_at: None,
            output: metis::client::JobOutputMeta {
                total: 5,
                earliest: 0,
                spill_paths: Vec::new(),
            },
        }
    }

    #[test]
    fn job_bridge_follow_and_unfollow_output() {
        use crate::workbench::session::host_projection::JobProjectionStatus;
        use metis::client::{JobChunk, JobChunkChannel, JobFollowFrame};

        let mut fx = fixture();
        connect(&fx);
        let _ = fx.bridge.borrow_mut().poll();
        drain_refresh_commands(&mut fx.commands);

        let running_job = running_job_view("bash-7");
        send(
            &fx,
            TransportEvent::JobList {
                jobs: vec![running_job.clone()],
            },
        );
        assert!(fx.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fx.bridge
                .borrow()
                .jobs_projection()
                .job("bash-7")
                .unwrap()
                .status,
            JobProjectionStatus::Running
        );

        assert_eq!(
            fx.bridge.borrow_mut().follow_job_output("bash-7"),
            EffectResult::Recorded
        );
        let follow_id = match fx.commands.try_recv() {
            Ok(TransportCommand::FollowJobOutput {
                job_id,
                follow_id,
                from: None,
            }) => {
                assert_eq!(job_id, "bash-7");
                follow_id
            }
            other => panic!("expected FollowJobOutput, got {other:?}"),
        };
        send(
            &fx,
            TransportEvent::JobFollowFrame {
                job_id: "bash-7".to_owned(),
                follow_id,
                frame: JobFollowFrame::Opened {
                    job: running_job,
                    from: 0,
                },
            },
        );
        send(
            &fx,
            TransportEvent::JobFollowFrame {
                job_id: "bash-7".to_owned(),
                follow_id,
                frame: JobFollowFrame::Output {
                    chunks: vec![JobChunk {
                        at: 0,
                        text: "hello\n".to_owned(),
                        channel: Some(JobChunkChannel::Stdout),
                        gap_before: false,
                    }],
                    next: 6,
                    lossy: false,
                },
            },
        );
        assert!(fx.bridge.borrow_mut().poll().is_some());
        let out = fx
            .bridge
            .borrow()
            .job_output("bash-7")
            .expect("job output present");
        assert_eq!(out.text(), "hello\n");
        assert_eq!(out.next_offset, 6);
        assert!(out.following);

        assert!(fx.bridge.borrow_mut().unfollow_job_output("bash-7"));
        assert!(fx.bridge.borrow().job_output("bash-7").is_none());
        assert!(matches!(
            fx.commands.try_recv(),
            Ok(TransportCommand::UnfollowJobOutput {
                ref job_id,
                follow_id: Some(id),
            }) if job_id == "bash-7" && id == follow_id
        ));
    }

    fn job_status(
        fx: &Fixture,
        job_id: &str,
    ) -> crate::workbench::session::host_projection::JobProjectionStatus {
        fx.bridge
            .borrow()
            .jobs_projection()
            .job(job_id)
            .expect("job present")
            .status
    }

    #[test]
    fn job_bridge_kill_optimism_failure_and_settlement() {
        use crate::workbench::session::host_projection::JobProjectionStatus;
        use metis::client::{JobFollowFrame, JobKillOutcome, JobStatus};

        let mut fx = fixture();
        connect(&fx);
        let _ = fx.bridge.borrow_mut().poll();
        drain_refresh_commands(&mut fx.commands);

        let running_job = running_job_view("bash-7");
        send(
            &fx,
            TransportEvent::JobList {
                jobs: vec![running_job.clone()],
            },
        );
        assert!(fx.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fx.bridge.borrow_mut().follow_job_output("bash-7"),
            EffectResult::Recorded
        );
        let follow_id = match fx.commands.try_recv() {
            Ok(TransportCommand::FollowJobOutput { follow_id, .. }) => follow_id,
            other => panic!("expected FollowJobOutput, got {other:?}"),
        };

        // Kill job -> optimistic Stopping, then failed RPC reverts to Running.
        assert_eq!(
            fx.bridge.borrow_mut().kill_job("bash-7"),
            EffectResult::Recorded
        );
        assert!(matches!(
            fx.commands.try_recv(),
            Ok(TransportCommand::KillJob { ref job_id }) if job_id == "bash-7"
        ));
        assert_eq!(job_status(&fx, "bash-7"), JobProjectionStatus::Stopping);
        send(
            &fx,
            TransportEvent::CommandFailed {
                operation: "job/kill",
                error: ClientError::Protocol("temporary failure"),
                request_id: Some("bash-7".to_owned()),
            },
        );
        assert!(fx.bridge.borrow_mut().poll().is_some());
        assert_eq!(job_status(&fx, "bash-7"), JobProjectionStatus::Running);

        // Retry kill -> Requested keeps Stopping until terminal Killed arrives.
        assert_eq!(
            fx.bridge.borrow_mut().kill_job("bash-7"),
            EffectResult::Recorded
        );
        let _ = fx.commands.try_recv();
        send(
            &fx,
            TransportEvent::JobKillResult {
                job_id: "bash-7".to_owned(),
                outcome: JobKillOutcome::Requested,
            },
        );
        assert!(fx.bridge.borrow_mut().poll().is_some());
        assert_eq!(job_status(&fx, "bash-7"), JobProjectionStatus::Stopping);
        let mut killed = running_job;
        killed.status = JobStatus::Killed;
        killed.finished_at = Some(250);
        send(
            &fx,
            TransportEvent::JobFollowFrame {
                job_id: "bash-7".to_owned(),
                follow_id,
                frame: JobFollowFrame::Status { job: killed },
            },
        );
        send(
            &fx,
            TransportEvent::JobFollowEnded {
                job_id: "bash-7".to_owned(),
                follow_id,
                error: None,
            },
        );
        assert!(fx.bridge.borrow_mut().poll().is_some());
        assert_eq!(job_status(&fx, "bash-7"), JobProjectionStatus::Killed);
        assert!(!fx.bridge.borrow().job_output("bash-7").unwrap().following);
    }

    fn recv_follow_command(
        commands: &mut mpsc::Receiver<TransportCommand>,
        expected_job_id: &str,
        expected_from: Option<u64>,
    ) -> u64 {
        match commands.try_recv() {
            Ok(TransportCommand::FollowJobOutput {
                job_id,
                follow_id,
                from,
            }) => {
                assert_eq!(job_id, expected_job_id);
                assert_eq!(from, expected_from);
                follow_id
            }
            other => panic!("expected FollowJobOutput({expected_job_id}), got {other:?}"),
        }
    }

    #[test]
    fn job_bridge_rapid_refollow_ignores_stale_ended_and_notices_full_unfollow_queue() {
        use metis::client::JobFollowFrame;

        let (commands, mut command_rx) = mpsc::channel(2);
        let (event_tx, events) = mpsc::channel(16);
        let mut bridge =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 0, commands, events);
        event_tx
            .try_send(TransportEvent::Connected {
                client_id: "client-1".to_owned(),
            })
            .unwrap();
        let _ = bridge.poll();
        drain_refresh_commands(&mut command_rx);

        // Rapid A -> B -> A follow sequence assigns monotonic follow_ids.
        assert_eq!(bridge.follow_job_output("job-a"), EffectResult::Recorded);
        let first_a = recv_follow_command(&mut command_rx, "job-a", None);
        assert_eq!(bridge.follow_job_output("job-b"), EffectResult::Recorded);
        let follow_b = recv_follow_command(&mut command_rx, "job-b", None);
        assert_eq!(bridge.follow_job_output("job-a"), EffectResult::Recorded);
        let second_a = recv_follow_command(&mut command_rx, "job-a", None);
        assert!(first_a < follow_b && follow_b < second_a);

        // Stale JobFollowEnded(job-a, first_a) must NOT clobber active (job-a, second_a).
        event_tx
            .try_send(TransportEvent::JobFollowEnded {
                job_id: "job-a".to_owned(),
                follow_id: first_a,
                error: Some(ClientError::Protocol("stale end")),
            })
            .unwrap();
        event_tx
            .try_send(TransportEvent::JobFollowFrame {
                job_id: "job-a".to_owned(),
                follow_id: second_a,
                frame: JobFollowFrame::Opened {
                    job: running_job_view("job-a"),
                    from: 0,
                },
            })
            .unwrap();
        let _ = bridge.poll();
        let output = bridge.job_output("job-a").expect("active output buffer");
        assert!(output.following);
        assert!(output.error.is_none());

        // Saturate the bounded command queue (capacity 2) and verify unfollow reports a notice.
        assert!(bridge.request_model_catalog_refresh(), "fill queue slot 1");
        assert!(bridge.request_model_catalog_refresh(), "fill queue slot 2");
        assert!(bridge.unfollow_job_output("job-a"));
        assert!(bridge.job_output("job-a").is_none());
        let notices = bridge.take_notices();
        assert!(
            notices
                .iter()
                .any(|notice| notice.contains("job-a") && notice.contains("queue is full")),
            "expected command-queue-full notice on unfollow, got {notices:?}"
        );
    }

    fn send_opened_and_output(
        event_tx: &mpsc::Sender<TransportEvent>,
        job_view: metis::client::JobView,
        follow_id: u64,
        from: u64,
        text: &str,
        next: u64,
    ) {
        use metis::client::{JobChunk, JobChunkChannel, JobFollowFrame};

        let job_id = job_view.id.clone();
        event_tx
            .try_send(TransportEvent::JobFollowFrame {
                job_id: job_id.clone(),
                follow_id,
                frame: JobFollowFrame::Opened {
                    job: job_view,
                    from,
                },
            })
            .unwrap();
        event_tx
            .try_send(TransportEvent::JobFollowFrame {
                job_id,
                follow_id,
                frame: JobFollowFrame::Output {
                    chunks: vec![JobChunk {
                        at: from,
                        text: text.to_owned(),
                        channel: Some(JobChunkChannel::Stdout),
                        gap_before: false,
                    }],
                    next,
                    lossy: false,
                },
            })
            .unwrap();
    }

    #[test]
    fn job_bridge_replacement_carries_output_buffer_next_offset_for_resume() {
        use super::super::local_host::follow_bridge_from_previous;

        let (commands_1, mut command_rx_1) = mpsc::channel(4);
        let (event_tx_1, events_1) = mpsc::channel(8);
        let mut bridge_1 =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 0, commands_1, events_1);
        event_tx_1
            .try_send(TransportEvent::Connected {
                client_id: "client-1".to_owned(),
            })
            .unwrap();
        let _ = bridge_1.poll();
        drain_refresh_commands(&mut command_rx_1);

        assert_eq!(bridge_1.follow_job_output("bash-7"), EffectResult::Recorded);
        let follow_1 = recv_follow_command(&mut command_rx_1, "bash-7", None);
        let job_view = running_job_view("bash-7");
        send_opened_and_output(&event_tx_1, job_view.clone(), follow_1, 0, "before\n", 7);
        let _ = bridge_1.poll();

        // Transport closes and reconnect replaces the bridge via follow_bridge_from_previous.
        event_tx_1
            .try_send(TransportEvent::Closed { reason: None })
            .unwrap();
        let _ = bridge_1.poll();
        assert!(bridge_1.has_terminated());

        let (commands_2, mut command_rx_2) = mpsc::channel(4);
        let (event_tx_2, events_2) = mpsc::channel(8);
        let mut bridge_2 = follow_bridge_from_previous(
            Some(&mut bridge_1),
            session_key(),
            "Project".to_owned(),
            1,
            commands_2,
            events_2,
        );
        let carried = bridge_2
            .job_output("bash-7")
            .expect("carried job output preserved across bridge replacement");
        assert_eq!(carried.next_offset, 7);
        assert_eq!(carried.text(), "before\n");
        assert!(!carried.following);

        event_tx_2
            .try_send(TransportEvent::Connected {
                client_id: "client-2".to_owned(),
            })
            .unwrap();
        let _ = bridge_2.poll();
        drain_refresh_commands(&mut command_rx_2);

        // Re-following on the replacement bridge sends from: Some(7) with a newer follow_id.
        assert_eq!(bridge_2.follow_job_output("bash-7"), EffectResult::Recorded);
        let follow_2 = recv_follow_command(&mut command_rx_2, "bash-7", Some(7));
        assert!(follow_2 > follow_1);

        // Seamless resume appends new chunks without duplicating prior text.
        send_opened_and_output(&event_tx_2, job_view, follow_2, 7, "after\n", 13);
        let _ = bridge_2.poll();
        let resumed = bridge_2.job_output("bash-7").expect("resumed output");
        assert!(resumed.following);
        assert_eq!(resumed.text(), "before\nafter\n");
        assert_eq!(resumed.next_offset, 13);
    }

    #[test]
    fn closed_transport_tracks_disposition_and_user_message() {
        // Orderly close -> RetryTransient with no spurious user message.
        let clean = fixture();
        connect(&clean);
        clean.bridge.borrow_mut().poll();
        send(&clean, TransportEvent::Closed { reason: None });
        let _ = clean.bridge.borrow_mut().poll();
        assert!(clean.bridge.borrow().has_terminated());
        assert_eq!(
            clean.bridge.borrow().close_disposition(),
            Some(TransportErrorDisposition::RetryTransient)
        );
        assert_eq!(clean.bridge.borrow().close_message(), None);

        // Auth rejection -> RediscoverHost with user-readable attribution.
        let rediscover = fixture();
        connect(&rediscover);
        rediscover.bridge.borrow_mut().poll();
        send(
            &rediscover,
            TransportEvent::Closed {
                reason: Some(ClientError::Transport {
                    operation: "authentication",
                }),
            },
        );
        let _ = rediscover.bridge.borrow_mut().poll();
        assert_eq!(
            rediscover.bridge.borrow().close_disposition(),
            Some(TransportErrorDisposition::RediscoverHost)
        );
        assert!(
            rediscover
                .bridge
                .borrow()
                .close_message()
                .is_some_and(|msg| msg.contains("rediscovering"))
        );

        // Terminal session/not-found -> Terminal(SessionNotFound), cleared on Connected.
        let terminal = fixture();
        connect(&terminal);
        terminal.bridge.borrow_mut().poll();
        send(
            &terminal,
            TransportEvent::Closed {
                reason: Some(ClientError::Remote {
                    code: "session/not-found".to_owned(),
                    message: "disposed".to_owned(),
                    details: json!({}),
                }),
            },
        );
        let _ = terminal.bridge.borrow_mut().poll();
        assert_eq!(
            terminal.bridge.borrow().close_disposition(),
            Some(TransportErrorDisposition::Terminal(
                TerminalErrorKind::SessionNotFound
            ))
        );
        assert!(
            terminal
                .bridge
                .borrow()
                .close_message()
                .is_some_and(|msg| msg.contains("no longer available"))
        );
        connect(&terminal);
        let _ = terminal.bridge.borrow_mut().poll();
        assert_eq!(terminal.bridge.borrow().close_disposition(), None);
        assert_eq!(terminal.bridge.borrow().close_message(), None);
    }

    #[test]
    fn rejected_follow_frame_records_terminal_protocol_disposition() {
        let fixture = fixture();
        connect(&fixture);
        send(
            &fixture,
            TransportEvent::FollowFrame(json!({ "type": "unknown" })),
        );
        let _ = fixture.bridge.borrow_mut().poll();
        assert!(fixture.bridge.borrow().has_terminated());
        assert_eq!(
            fixture.bridge.borrow().close_disposition(),
            Some(TransportErrorDisposition::Terminal(
                TerminalErrorKind::ProtocolError
            ))
        );
        assert!(
            fixture
                .bridge
                .borrow()
                .close_message()
                .is_some_and(|msg| msg.contains("automatic reconnect was stopped"))
        );
    }

    fn user_message(seq: i64, id: &str, text: &str) -> Value {
        let mut event = event(
            seq,
            "user/message",
            json!({
                "id": id,
                "role": "user",
                "content": [{ "type": "text", "text": text }],
                "source": { "kind": "user" },
            }),
        );
        event["surfaceOp"] = json!("append");
        event
    }

    fn snapshot_with_has_more(events: &[Value], seq_cursor: i64, has_more: bool) -> Value {
        json!({
            "type": "snapshot",
            "header": {
                "version": 4,
                "id": "session-1",
                "createdAt": 0,
                "cwd": "/workspace",
                "isSeeded": false,
            },
            "cursor": seq_cursor,
            "hasMore": has_more,
            "records": events
                .iter()
                .map(|event| json!({ "type": "event", "event": event }))
                .collect::<Vec<_>>(),
            "projections": {
                "asOfSeq": seq_cursor,
                "values": {
                    "title": "Host session",
                    "sessionListMetadata": { "blank": false, "lastPromptAt": null },
                },
            },
            "assistantStream": { "revision": 0 },
        })
    }

    fn history_page(events: &[Value], seq_cursor: i64, has_more: bool) -> Value {
        json!({
            "cursor": seq_cursor,
            "hasMore": has_more,
            "records": events
                .iter()
                .map(|event| json!({ "type": "event", "event": event }))
                .collect::<Vec<_>>(),
        })
    }

    fn assert_older_page_timeout_and_retry(fixture: &Fixture, ticket: OlderPageTicket) {
        assert!(fixture.bridge.borrow_mut().finish_older_page_request(
            ticket,
            Err(ClientError::Timeout {
                operation: "session/page",
                timeout: std::time::Duration::from_secs(5),
            }),
        ));
        let errored = fixture.bridge.borrow().history_pagination();
        assert!(errored.can_load_older);
        assert!(!errored.loading_older);
        assert!(
            errored
                .older_error
                .as_deref()
                .is_some_and(|msg| msg.contains("timed out") && msg.contains("Retry"))
        );
    }

    fn assert_older_page_prepend_sequence(fixture: &Fixture, retry_ticket: OlderPageTicket) {
        assert!(fixture.bridge.borrow_mut().finish_older_page_request(
            retry_ticket,
            Ok(history_page(
                &[
                    user_message(2, "u-2", "second"),
                    user_message(3, "u-3", "third"),
                ],
                5,
                true,
            )),
        ));
        assert_eq!(
            poll_stable_item_ids(fixture, "page 1 projection"),
            ["user:u-2", "user:u-3", "user:u-4", "user:u-5"]
        );
        assert!(fixture.bridge.borrow().history_pagination().can_load_older);

        let final_ticket = fixture
            .bridge
            .borrow_mut()
            .begin_older_page_request()
            .expect("final page ticket");
        assert_eq!((final_ticket.through_seq, final_ticket.before_seq), (5, 2));
        assert!(fixture.bridge.borrow_mut().finish_older_page_request(
            final_ticket,
            Ok(history_page(
                &[
                    user_message(0, "u-0", "zero"),
                    user_message(1, "u-1", "first"),
                ],
                5,
                false,
            )),
        ));
        assert_eq!(
            poll_stable_item_ids(fixture, "page 2 projection"),
            [
                "user:u-0", "user:u-1", "user:u-2", "user:u-3", "user:u-4", "user:u-5"
            ]
        );
        assert_eq!(
            fixture.bridge.borrow().history_pagination(),
            HistoryPaginationView::default()
        );
    }

    fn poll_stable_item_ids(fixture: &Fixture, label: &str) -> Vec<String> {
        fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect(label)
            .items
            .iter()
            .map(TimelineItem::stable_id)
            .collect()
    }

    #[test]
    fn history_pagination_view_tracks_can_load_loading_error_retry_and_exhaustion() {
        let fixture = fixture();
        connect(&fixture);
        send(
            &fixture,
            TransportEvent::FollowFrame(snapshot_with_has_more(
                &[
                    user_message(4, "u-4", "fourth"),
                    user_message(5, "u-5", "fifth"),
                ],
                5,
                true,
            )),
        );
        let initial = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("initial snapshot");
        assert_eq!(initial.items.len(), 2);
        assert_eq!(
            fixture.bridge.borrow().history_pagination(),
            HistoryPaginationView {
                can_load_older: true,
                loading_older: false,
                reached_visible_limit: false,
                older_error: None,
            }
        );

        let ticket = fixture
            .bridge
            .borrow_mut()
            .begin_older_page_request()
            .expect("first page ticket");
        assert_eq!((ticket.through_seq, ticket.before_seq), (5, 4));
        assert_eq!(
            fixture.bridge.borrow().history_pagination(),
            HistoryPaginationView {
                can_load_older: false,
                loading_older: true,
                reached_visible_limit: false,
                older_error: None,
            }
        );
        // STA-03: duplicate concurrent request is rejected while in flight.
        assert_eq!(fixture.bridge.borrow_mut().begin_older_page_request(), None);
        assert_older_page_timeout_and_retry(&fixture, ticket);
        let retry_ticket = fixture
            .bridge
            .borrow_mut()
            .begin_older_page_request()
            .expect("retry page ticket");
        assert_ne!(retry_ticket.request_id, ticket.request_id);
        assert_eq!(
            fixture.bridge.borrow().history_pagination().older_error,
            None
        );
        // Late reply for the previous ticket is discarded.
        assert!(!fixture.bridge.borrow_mut().finish_older_page_request(
            ticket,
            Ok(history_page(&[user_message(3, "u-3", "third")], 5, true)),
        ));

        // Page 1 prepends seq 2..=3, then final page exhausts older history.
        assert_older_page_prepend_sequence(&fixture, retry_ticket);
    }

    #[test]
    fn history_pagination_discards_stale_reply_after_reconnect_or_close_and_clears_error() {
        let fixture = fixture();
        connect(&fixture);
        send(
            &fixture,
            TransportEvent::FollowFrame(snapshot_with_has_more(
                &[user_message(5, "u-5", "fifth")],
                5,
                true,
            )),
        );
        let _ = fixture.bridge.borrow_mut().poll();

        let old_ticket = fixture
            .bridge
            .borrow_mut()
            .begin_older_page_request()
            .expect("gen 1 ticket");
        assert!(fixture.bridge.borrow().history_pagination().loading_older);

        // Reconnect bumps generation and clears in-flight pagination state.
        connect(&fixture);
        send(
            &fixture,
            TransportEvent::FollowFrame(snapshot_with_has_more(
                &[user_message(6, "u-6", "sixth")],
                6,
                true,
            )),
        );
        let _ = fixture.bridge.borrow_mut().poll();
        let after_reconnect = fixture.bridge.borrow().history_pagination();
        assert!(after_reconnect.can_load_older);
        assert!(!after_reconnect.loading_older);
        assert_eq!(after_reconnect.older_error, None);

        // Stale reply from generation 1 must be ignored.
        assert!(!fixture.bridge.borrow_mut().finish_older_page_request(
            old_ticket,
            Ok(history_page(&[user_message(4, "u-4", "fourth")], 5, false)),
        ));

        // Error state is cleared on Closed and late replies are ignored offline.
        let gen2_ticket = fixture
            .bridge
            .borrow_mut()
            .begin_older_page_request()
            .expect("gen 2 ticket");
        assert!(
            fixture
                .bridge
                .borrow_mut()
                .finish_older_page_request(gen2_ticket, Err(ClientError::CommandQueueFull))
        );
        assert!(
            fixture
                .bridge
                .borrow()
                .history_pagination()
                .older_error
                .is_some()
        );

        send(&fixture, TransportEvent::Closed { reason: None });
        let _ = fixture.bridge.borrow_mut().poll();
        assert_eq!(
            fixture.bridge.borrow().history_pagination(),
            HistoryPaginationView::default()
        );
        assert_eq!(fixture.bridge.borrow_mut().begin_older_page_request(), None);
        assert!(!fixture.bridge.borrow_mut().finish_older_page_request(
            gen2_ticket,
            Ok(history_page(&[user_message(5, "u-5", "fifth")], 6, false)),
        ));
    }

    #[test]
    fn history_pagination_reports_reached_visible_limit_at_cap() {
        let fixture = fixture();
        connect(&fixture);
        let mut cursor_end = 10_i64;
        let initial_events = (0..200_i64)
            .map(|offset| {
                let seq = 1801 + offset;
                cursor_end = seq;
                user_message(seq, &format!("u-{seq}"), "msg")
            })
            .collect::<Vec<_>>();
        send(
            &fixture,
            TransportEvent::FollowFrame(snapshot_with_has_more(&initial_events, cursor_end, true)),
        );
        let _ = fixture.bridge.borrow_mut().poll();

        // Prepend 1800 older messages in chunks to hit MAX_VISIBLE_ITEM_LIMIT (2000)
        // while `hasMore` stays true.
        for chunk in (0..9).rev() {
            let start = chunk * 200 + 1;
            let end = start + 200;
            let events = (start..end)
                .map(|seq| user_message(seq, &format!("u-{seq}"), "older"))
                .collect::<Vec<_>>();
            let ticket = fixture
                .bridge
                .borrow_mut()
                .begin_older_page_request()
                .expect("chunk ticket");
            assert!(fixture.bridge.borrow_mut().finish_older_page_request(
                ticket,
                Ok(history_page(&events, cursor_end, true)),
            ));
        }

        let projection = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("capped projection");
        assert_eq!(projection.items.len(), 2_000);
        assert_eq!(
            fixture.bridge.borrow().history_pagination(),
            HistoryPaginationView {
                can_load_older: false,
                loading_older: false,
                reached_visible_limit: true,
                older_error: None,
            }
        );
        assert_eq!(fixture.bridge.borrow_mut().begin_older_page_request(), None);
    }

    fn assert_bridge_direct_queue_and_model_commands(fixture: &mut Fixture) {
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .select_model(selection(Some("high"))),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::SelectModel { selection: chosen })
                if chosen == selection(Some("high"))
        ));

        assert_eq!(
            fixture.bridge.borrow_mut().prompt_with_mode(
                "metis:dev-1:req-2".to_owned(),
                "steer me".to_owned(),
                PromptMode::Steer,
            ),
            EffectResult::PromptSubmitted
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::Prompt {
                ref request_id,
                ref text,
                mode: PromptMode::Steer,
            }) if request_id == "metis:dev-1:req-2" && text == "steer me"
        ));

        assert_eq!(
            fixture.bridge.borrow_mut().update_queue(
                "q-1".to_owned(),
                QueueUpdateAction::Edit {
                    text: "revised".to_owned(),
                },
            ),
            EffectResult::Recorded
        );
        assert_queue_update_command(
            fixture,
            "q-1",
            &QueueUpdateAction::Edit {
                text: "revised".to_owned(),
            },
        );
    }

    #[test]
    fn host_queue_state_paused_detection_and_queue_update_error_hook() {
        let mut fixture = fixture();
        connect(&fixture);
        offer_models(&fixture);
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        let _ = fixture.bridge.borrow_mut().poll();
        drain_refresh_commands(&mut fixture.commands);

        assert_eq!(fixture.bridge.borrow().host_queue(), []);
        assert!(!fixture.bridge.borrow().host_queue_paused());

        let queued_item = SessionQueuedItem {
            id: "q-1".to_owned(),
            placement: metis::client::QueuePlacement::Queued,
            rpc_id: Some("metis:dev-1:req-1".to_owned()),
            content: vec![json!({ "type": "text", "text": "follow-up prompt" })],
        };
        send(
            &fixture,
            TransportEvent::StateObserved(SessionStateSnapshot {
                cursor: 5,
                active: true,
                running: false,
                queue: Some(vec![queued_item.clone()]),
                pending_input: Vec::new(),
            }),
        );
        let projection = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("state observed projection");
        assert_eq!(fixture.bridge.borrow().host_queue(), &[queued_item]);
        assert!(fixture.bridge.borrow().host_queue_paused());
        assert_eq!(
            projection.queue,
            vec![QueueItemProjection {
                id: "q-1".to_owned(),
                text: "follow-up prompt".to_owned(),
                has_attachments: false,
                attachment_count: 0,
            }]
        );
        assert_bridge_direct_queue_and_model_commands(&mut fixture);

        send(
            &fixture,
            TransportEvent::QueueUpdateFailed {
                item_id: "q-1".to_owned(),
                error: ClientError::Remote {
                    code: "session/queue-item-not-found".to_owned(),
                    message: "queued item is no longer pending".to_owned(),
                    details: json!({ "itemId": "q-1" }),
                },
            },
        );
        let _ = fixture.bridge.borrow_mut().poll();
        let error = fixture
            .bridge
            .borrow_mut()
            .take_queue_update_error()
            .expect("queue update error");
        assert_eq!(error.item_id, "q-1");
        assert!(error.is_item_not_found());
        assert!(
            fixture
                .bridge
                .borrow_mut()
                .take_queue_update_error()
                .is_none()
        );
    }

    fn stats_snapshot_frame(cursor: i64, has_more: bool) -> Value {
        let mut snap =
            snapshot_with_has_more(&[user_message(cursor, "u-5", "tail")], cursor, has_more);
        snap["projections"]["values"]["sessionStats"] = json!({
            "turns": 3,
            "steps": 6,
            "llmMs": 4500,
            "toolMs": 800,
            "ttftMs": 900,
            "ttftSteps": 3,
            "decodeMs": 2000,
            "decodeTokens": 80,
        });
        snap["projections"]["values"]["tokenUsage"] = json!({
            "uncachedInputTokens": 500,
            "outputTokens": 200,
            "cacheReadTokens": 300,
            "cacheWriteTokens": 0,
        });
        snap
    }

    fn stats_baseline(as_of_seq: i64) -> metis::client::SessionProjections {
        use std::collections::HashMap;

        use metis::client::{SessionProjectionBaseline, SessionProjections};

        SessionProjections::Sequenced(SessionProjectionBaseline {
            as_of_seq,
            values: HashMap::from([
                (
                    "sessionStats".to_owned(),
                    json!({
                        "turns": 4,
                        "steps": 7,
                        "llmMs": 5500,
                        "toolMs": 800,
                        "ttftMs": 1200,
                        "ttftSteps": 4,
                        "decodeMs": 2500,
                        "decodeTokens": 100,
                    }),
                ),
                (
                    "tokenUsage".to_owned(),
                    json!({
                        "uncachedInputTokens": 800,
                        "outputTokens": 300,
                        "cacheReadTokens": 400,
                        "cacheWriteTokens": 0,
                    }),
                ),
                (
                    "contextPressure".to_owned(),
                    json!({
                        "contextWindow": 200_000,
                        "pressureTokens": 45_000,
                        "projectedTokens": 50_000,
                    }),
                ),
                (
                    "contextBreakdown".to_owned(),
                    json!({
                        "systemTokens": 5000,
                        "toolsTokens": 10_000,
                        "messageTokens": 35_000,
                    }),
                ),
            ]),
        })
    }

    fn token_usage_update(
        seq: i64,
        uncached: i64,
        output: i64,
        cache_read: i64,
    ) -> metis::client::SessionProjectionUpdate {
        metis::client::SessionProjectionUpdate {
            seq,
            changes: vec![metis::client::SessionProjectionChange {
                key: "tokenUsage".to_owned(),
                val: json!({
                    "uncachedInputTokens": uncached,
                    "outputTokens": output,
                    "cacheReadTokens": cache_read,
                    "cacheWriteTokens": 0,
                }),
            }],
        }
    }

    #[test]
    fn projections_snapshot_and_updates_flow_through_bridge_with_dedup_and_pagination_safety() {
        use crate::workbench::stats::{StatsInput, StatsProjection};

        let fixture = fixture();
        connect(&fixture);
        send(
            &fixture,
            TransportEvent::FollowFrame(stats_snapshot_frame(5, true)),
        );
        let initial = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("follow snapshot projection");
        let initial_stats = StatsProjection::project(initial.stats);
        assert_eq!(
            initial_stats.activity.as_ref().map(|a| (a.turns, a.steps)),
            Some((3, 6))
        );
        assert_eq!(initial_stats.usage.as_ref().map(|u| u.total), Some(1000));
        assert_eq!(initial_stats.context, None);

        // Sequenced baseline at seq 6 updates stats and adds Context.
        send(
            &fixture,
            TransportEvent::ProjectionsSnapshot(stats_baseline(6)),
        );
        let after_baseline = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("baseline projection");
        let projected_baseline = StatsProjection::project(after_baseline.stats);
        assert_eq!(
            projected_baseline.activity.as_ref().map(|a| a.turns),
            Some(4)
        );
        assert_eq!(
            projected_baseline.usage.as_ref().map(|u| u.total),
            Some(1500)
        );
        assert_eq!(
            projected_baseline.context.as_ref().map(|c| c.percent),
            Some(25)
        );

        // Stale update (seq <= 6) is ignored; newer update (seq 7) advances usage.
        send(
            &fixture,
            TransportEvent::ProjectionUpdated(token_usage_update(6, 1, 1, 0)),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_none());

        send(
            &fixture,
            TransportEvent::ProjectionUpdated(token_usage_update(7, 1000, 500, 500)),
        );
        let after_update = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("updated projection");
        assert_eq!(
            StatsProjection::project(after_update.stats.clone())
                .usage
                .map(|u| u.total),
            Some(2000)
        );

        // Upward history pagination preserves Host-projected stats.
        let ticket = fixture
            .bridge
            .borrow_mut()
            .begin_older_page_request()
            .expect("older page ticket");
        assert!(fixture.bridge.borrow_mut().finish_older_page_request(
            ticket,
            Ok(history_page(&[user_message(4, "u-4", "older")], 5, false)),
        ));
        let after_page = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("paged projection");
        assert_eq!(after_page.stats, after_update.stats);

        // Reconnect clears old stats cleanly so stale stats never leak into the new generation.
        connect(&fixture);
        let after_reconnect = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("reconnect projection");
        assert_eq!(after_reconnect.stats, StatsInput::default());
    }

    #[test]
    fn projection_observe_status_and_older_host_degrade_gracefully_without_breaking_session() {
        use std::collections::HashMap;

        use metis::client::{SessionProjectionBaseline, SessionProjections};

        use crate::workbench::stats::StatsInput;

        let fixture = fixture();
        connect(&fixture);
        // Older/heterogeneous Host snapshot without stats keys + Unsupported status.
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        send(
            &fixture,
            TransportEvent::ProjectionObserveStatus(ProjectionObserveState::Unsupported),
        );
        let projection = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("online projection");
        assert_eq!(projection.connection, ConnectionState::Online);
        assert_eq!(projection.stats, StatsInput::default());
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            Vec::<String>::new()
        );

        // Clean Ended status is silent; Failed status notices without dropping Online state
        // or wiping previously synced stats.
        send(
            &fixture,
            TransportEvent::ProjectionsSnapshot(SessionProjections::Sequenced(
                SessionProjectionBaseline {
                    as_of_seq: 1,
                    values: HashMap::from([(
                        "tokenUsage".to_owned(),
                        json!({
                            "uncachedInputTokens": 42,
                            "outputTokens": 8,
                            "cacheReadTokens": 0,
                            "cacheWriteTokens": 0,
                        }),
                    )]),
                },
            )),
        );
        let synced = fixture.bridge.borrow_mut().poll().expect("synced stats");
        assert_eq!(synced.stats.usage.as_ref().map(|u| u.output), Some(8));

        send(
            &fixture,
            TransportEvent::ProjectionObserveStatus(ProjectionObserveState::Ended),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_none());
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            Vec::<String>::new()
        );

        send(
            &fixture,
            TransportEvent::ProjectionObserveStatus(ProjectionObserveState::Failed(
                ClientError::Protocol("projection stream hiccup"),
            )),
        );
        let degraded = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("degraded projection");
        assert_eq!(degraded.connection, ConnectionState::Online);
        assert_eq!(degraded.stats, synced.stats);
        let notices = fixture.bridge.borrow_mut().take_notices();
        assert_eq!(notices.len(), 1);
        assert!(notices[0].contains("projection observation stopped"));
    }

    fn permission_update(seq: i64, preset: &str) -> metis::client::SessionProjectionUpdate {
        metis::client::SessionProjectionUpdate {
            seq,
            changes: vec![metis::client::SessionProjectionChange {
                key: "permissions".to_owned(),
                val: json!({ "currentValue": preset }),
            }],
        }
    }

    fn connected_permission_fixture(initial_preset: &str) -> Fixture {
        let mut fixture = fixture();
        connect(&fixture);
        let mut initial = snapshot(&[], -1);
        initial["projections"]["values"]["permissions"] = json!({ "currentValue": initial_preset });
        send(&fixture, TransportEvent::FollowFrame(initial));
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        drain_refresh_commands(&mut fixture.commands);
        fixture
    }

    fn request_permission_preset(fixture: &mut Fixture, preset: &str) -> u64 {
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .set_permission_preset(preset.to_owned()),
            EffectResult::Recorded
        );
        match fixture.commands.try_recv() {
            Ok(TransportCommand::SetPermissionPreset {
                request_id,
                preset: sent,
            }) => {
                assert_eq!(sent, preset);
                request_id
            }
            other => panic!("expected SetPermissionPreset({preset}), got {other:?}"),
        }
    }

    #[test]
    fn permission_preset_switch_tracks_pending_and_projection_confirmation() {
        let mut fixture = fixture();

        // Offline / pre-snapshot switches are rejected cleanly without queueing commands.
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .set_permission_preset("read-only".to_owned()),
            EffectResult::Unavailable
        );
        connect(&fixture);
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .set_permission_preset("read-only".to_owned()),
            EffectResult::Unavailable
        );

        let mut initial = snapshot(&[], -1);
        initial["projections"]["values"]["permissions"] =
            json!({ "currentValue": "workspace-write" });
        send(&fixture, TransportEvent::FollowFrame(initial));
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        drain_refresh_commands(&mut fixture.commands);

        // Reserved `custom` and malformed presets are rejected before transport dispatch.
        for invalid in ["", "custom", "read-only\n/compact", "/permission read-only"] {
            assert_eq!(
                fixture
                    .bridge
                    .borrow_mut()
                    .set_permission_preset(invalid.to_owned()),
                EffectResult::Unavailable,
                "invalid preset {invalid:?} must be rejected"
            );
        }
        assert!(fixture.commands.try_recv().is_err());

        // Valid switch stays pending across RPC `Ok(())` until matching `permissions` projection lands.
        let first_request_id = request_permission_preset(&mut fixture, "read-only");
        send(
            &fixture,
            TransportEvent::PermissionPresetResult {
                request_id: first_request_id,
                preset: "read-only".to_owned(),
                result: Ok(()),
            },
        );
        let _ = fixture.bridge.borrow_mut().poll();
        assert_eq!(
            fixture
                .bridge
                .borrow()
                .permission_state()
                .pending_preset
                .as_deref(),
            Some("read-only")
        );

        send(
            &fixture,
            TransportEvent::ProjectionUpdated(permission_update(1, "read-only")),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture.bridge.borrow().permission_state(),
            HostPermissionState {
                selection: Some(PermissionSelection {
                    current_value: "read-only".to_owned(),
                }),
                pending_preset: None,
                last_error: None,
            }
        );

        // Idempotent switch to already-active preset clears pending on `PermissionPresetResult(Ok)`.
        let second_request_id = request_permission_preset(&mut fixture, "read-only");
        assert!(second_request_id > first_request_id);
        send(
            &fixture,
            TransportEvent::PermissionPresetResult {
                request_id: second_request_id,
                preset: "read-only".to_owned(),
                result: Ok(()),
            },
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture.bridge.borrow().permission_state().pending_preset,
            None
        );
    }

    #[test]
    fn permission_preset_switch_handles_rejection_stale_reply_and_reconnect() {
        let mut fixture = connected_permission_fixture("read-only");

        // Rejected switch clears pending and captures bounded UTF-8-safe error + notice.
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .set_permission_preset("unknown-preset".to_owned()),
            EffectResult::Recorded
        );
        let first_request_id = match fixture.commands.try_recv() {
            Ok(TransportCommand::SetPermissionPreset { request_id, .. }) => request_id,
            other => panic!("expected SetPermissionPreset command, got {other:?}"),
        };
        send(
            &fixture,
            TransportEvent::PermissionPresetResult {
                request_id: first_request_id,
                preset: "unknown-preset".to_owned(),
                result: Err(ClientError::Remote {
                    code: "permission/rejected".to_owned(),
                    message: "拒绝".repeat(400),
                    details: Value::Null,
                }),
            },
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        let failed = fixture.bridge.borrow().permission_state();
        assert_eq!(failed.pending_preset, None);
        let err = failed
            .last_error
            .expect("bounded permission error recorded");
        assert!(err.contains("unknown-preset"));
        assert!(err.ends_with('…'));
        assert!(err.len() <= PERMISSION_ERROR_BYTES + '…'.len_utf8());
        // Switch errors surface via `last_error` (`#permission-preset-error`) without duplicating into `#composer-feedback`.
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            Vec::<String>::new()
        );

        // Starting a newer switch clears stale error; stale reply for older request is ignored.
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .set_permission_preset("danger-full-access".to_owned()),
            EffectResult::Recorded
        );
        let _second_request_id = match fixture.commands.try_recv() {
            Ok(TransportCommand::SetPermissionPreset { request_id, .. }) => {
                assert!(request_id > first_request_id);
                request_id
            }
            other => panic!("expected second SetPermissionPreset command, got {other:?}"),
        };
        assert_eq!(fixture.bridge.borrow().permission_state().last_error, None);
        send(
            &fixture,
            TransportEvent::PermissionPresetResult {
                request_id: first_request_id,
                preset: "unknown-preset".to_owned(),
                result: Err(ClientError::Protocol("stale failure")),
            },
        );
        let _ = fixture.bridge.borrow_mut().poll();
        assert_eq!(
            fixture
                .bridge
                .borrow()
                .permission_state()
                .pending_preset
                .as_deref(),
            Some("danger-full-access")
        );
        assert_eq!(fixture.bridge.borrow().permission_state().last_error, None);

        // Reconnect clears pending preset, error, and old projection cleanly.
        connect(&fixture);
        let _ = fixture.bridge.borrow_mut().poll();
        assert_eq!(
            fixture.bridge.borrow().permission_state(),
            HostPermissionState::default()
        );
    }

    #[test]
    fn permission_preset_switch_ignores_unrelated_updates_and_stale_errors() {
        let mut fixture = connected_permission_fixture("workspace-write");

        // Rapid A -> B switch back to currently active preset (`workspace-write`).
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .set_permission_preset("read-only".to_owned()),
            EffectResult::Recorded
        );
        let req_a = match fixture.commands.try_recv() {
            Ok(TransportCommand::SetPermissionPreset { request_id, preset }) => {
                assert_eq!(preset, "read-only");
                request_id
            }
            other => panic!("expected SetPermissionPreset A, got {other:?}"),
        };
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .set_permission_preset("workspace-write".to_owned()),
            EffectResult::Recorded
        );
        let req_b = match fixture.commands.try_recv() {
            Ok(TransportCommand::SetPermissionPreset { request_id, preset }) => {
                assert_eq!(preset, "workspace-write");
                assert!(request_id > req_a);
                request_id
            }
            other => panic!("expected SetPermissionPreset B, got {other:?}"),
        };

        // An unrelated `tokenUsage` projection update must NOT prematurely clear pending B
        // even though the reducer's current selection is already `workspace-write`.
        send(
            &fixture,
            TransportEvent::ProjectionUpdated(token_usage_update(1, 10, 5, 0)),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture
                .bridge
                .borrow()
                .permission_state()
                .pending_preset
                .as_deref(),
            Some("workspace-write")
        );

        // Late error from superseded request A must NOT overwrite B or pollute `last_error`.
        send(
            &fixture,
            TransportEvent::PermissionPresetResult {
                request_id: req_a,
                preset: "read-only".to_owned(),
                result: Err(ClientError::Protocol("late failure from A")),
            },
        );
        let _ = fixture.bridge.borrow_mut().poll();
        let state = fixture.bridge.borrow().permission_state();
        assert_eq!(state.pending_preset.as_deref(), Some("workspace-write"));
        assert_eq!(state.last_error, None);
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            Vec::<String>::new()
        );

        // Completing B clears pending cleanly; any duplicate/late error for A while idle is also ignored.
        send(
            &fixture,
            TransportEvent::PermissionPresetResult {
                request_id: req_b,
                preset: "workspace-write".to_owned(),
                result: Ok(()),
            },
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture.bridge.borrow().permission_state().pending_preset,
            None
        );

        send(
            &fixture,
            TransportEvent::PermissionPresetResult {
                request_id: req_a,
                preset: "read-only".to_owned(),
                result: Err(ClientError::Protocol("very late failure from A")),
            },
        );
        let _ = fixture.bridge.borrow_mut().poll();
        assert_eq!(fixture.bridge.borrow().permission_state().last_error, None);
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            Vec::<String>::new()
        );
    }

    #[test]
    fn permission_preset_switch_clears_pending_when_projection_observe_stops_or_peer_wins() {
        // Case 1: Projection observation is Unsupported before switch `Ok(())` arrives.
        let mut unsupported_before = connected_permission_fixture("workspace-write");
        send(
            &unsupported_before,
            TransportEvent::ProjectionObserveStatus(ProjectionObserveState::Unsupported),
        );
        let _ = unsupported_before.bridge.borrow_mut().poll();

        let req_1 = request_permission_preset(&mut unsupported_before, "read-only");
        send(
            &unsupported_before,
            TransportEvent::PermissionPresetResult {
                request_id: req_1,
                preset: "read-only".to_owned(),
                result: Ok(()),
            },
        );
        assert!(unsupported_before.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            unsupported_before
                .bridge
                .borrow()
                .permission_state()
                .pending_preset,
            None
        );

        // Case 2: Switch `Ok(())` arrives first, then projection observation degrades to Unsupported.
        let mut unsupported_after = connected_permission_fixture("workspace-write");
        let req_2 = request_permission_preset(&mut unsupported_after, "read-only");
        send(
            &unsupported_after,
            TransportEvent::PermissionPresetResult {
                request_id: req_2,
                preset: "read-only".to_owned(),
                result: Ok(()),
            },
        );
        let _ = unsupported_after.bridge.borrow_mut().poll();
        assert_eq!(
            unsupported_after
                .bridge
                .borrow()
                .permission_state()
                .pending_preset
                .as_deref(),
            Some("read-only")
        );
        send(
            &unsupported_after,
            TransportEvent::ProjectionObserveStatus(ProjectionObserveState::Unsupported),
        );
        assert!(unsupported_after.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            unsupported_after
                .bridge
                .borrow()
                .permission_state()
                .pending_preset,
            None
        );

        // Case 3: Concurrent switch by another client to `C` after `Ok(())` clears pending cleanly.
        let mut peer_wins = connected_permission_fixture("workspace-write");
        let req_3 = request_permission_preset(&mut peer_wins, "read-only");
        send(
            &peer_wins,
            TransportEvent::PermissionPresetResult {
                request_id: req_3,
                preset: "read-only".to_owned(),
                result: Ok(()),
            },
        );
        let _ = peer_wins.bridge.borrow_mut().poll();
        assert_eq!(
            peer_wins
                .bridge
                .borrow()
                .permission_state()
                .pending_preset
                .as_deref(),
            Some("read-only")
        );

        send(
            &peer_wins,
            TransportEvent::ProjectionUpdated(permission_update(2, "danger-full-access")),
        );
        assert!(peer_wins.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            peer_wins.bridge.borrow().permission_state(),
            HostPermissionState {
                selection: Some(PermissionSelection {
                    current_value: "danger-full-access".to_owned(),
                }),
                pending_preset: None,
                last_error: None,
            }
        );
    }

    #[test]
    fn permission_preset_switch_reports_full_command_queue_and_catalog_changed_flag() {
        let (commands, mut command_rx) = mpsc::channel(1);
        let (events, event_rx) = mpsc::channel(8);
        let mut bridge =
            HostSessionBridge::new(session_key(), "metis".to_owned(), 0, commands, event_rx);

        // `PermissionPresetsCatalogChanged` while connecting/offline is ignored.
        events
            .try_send(TransportEvent::Host(
                HostEvent::PermissionPresetsCatalogChanged,
            ))
            .unwrap();
        let _ = bridge.poll();
        assert!(!bridge.take_permission_catalog_invalidated());

        events
            .try_send(TransportEvent::Connected {
                client_id: "client-1".to_owned(),
            })
            .unwrap();
        events
            .try_send(TransportEvent::FollowFrame(snapshot(&[], -1)))
            .unwrap();
        events
            .try_send(TransportEvent::Host(
                HostEvent::PermissionPresetsCatalogChanged,
            ))
            .unwrap();
        assert!(bridge.poll().is_some());
        drain_refresh_commands(&mut command_rx);
        assert!(bridge.take_permission_catalog_invalidated());
        assert!(!bridge.take_permission_catalog_invalidated());

        // Fill the 1-slot command channel, then verify `set_permission_preset` surfaces bounded error.
        assert_eq!(
            bridge.set_permission_preset("read-only".to_owned()),
            EffectResult::Recorded
        );
        assert_eq!(
            bridge.set_permission_preset("workspace-write".to_owned()),
            EffectResult::Unavailable
        );
        let state = bridge.permission_state();
        assert_eq!(state.pending_preset.as_deref(), Some("read-only"));
        assert!(
            state
                .last_error
                .as_deref()
                .is_some_and(|msg| msg.contains("busy"))
        );
        assert_eq!(bridge.take_notices(), Vec::<String>::new());
        let _ = command_rx.try_recv();

        // Closing transport clears in-flight pending preset and catalog-changed flag.
        events
            .try_send(TransportEvent::Host(
                HostEvent::PermissionPresetsCatalogChanged,
            ))
            .unwrap();
        events
            .try_send(TransportEvent::Closed { reason: None })
            .unwrap();
        assert!(bridge.poll().is_some());
        assert_eq!(bridge.permission_state().pending_preset, None);
        assert!(!bridge.take_permission_catalog_invalidated());
    }

    #[test]
    fn permission_preset_intent_validates_generation_and_populates_session_projection() {
        let mut fixture = connected_permission_fixture("workspace-write");
        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::SelectPermissionPreset {
                    session: SessionKey::new(session_key().worktree, "other-session"),
                    generation: 1,
                    preset: "read-only".to_owned(),
                }
            ),
            EffectResult::Unavailable
        );
        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::SelectPermissionPreset {
                    session: session_key(),
                    generation: 2,
                    preset: "read-only".to_owned(),
                }
            ),
            EffectResult::Unavailable
        );
        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::SelectPermissionPreset {
                    session: session_key(),
                    generation: 1,
                    preset: "read-only".to_owned(),
                }
            ),
            EffectResult::Recorded
        );
        let request_id = match fixture.commands.try_recv() {
            Ok(TransportCommand::SetPermissionPreset { request_id, preset }) => {
                assert_eq!(preset, "read-only");
                request_id
            }
            other => panic!("expected SetPermissionPreset, got {other:?}"),
        };
        let pending_projection = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("pending permission projection");
        assert_eq!(
            pending_projection.permission.current_value(),
            Some("workspace-write")
        );
        assert_eq!(
            pending_projection.permission.pending_preset.as_deref(),
            Some("read-only")
        );

        send(
            &fixture,
            TransportEvent::PermissionPresetResult {
                request_id,
                preset: "read-only".to_owned(),
                result: Ok(()),
            },
        );
        send(
            &fixture,
            TransportEvent::ProjectionUpdated(permission_update(2, "read-only")),
        );
        let settled = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("settled permission projection");
        assert_eq!(settled.permission.current_value(), Some("read-only"));
        assert_eq!(settled.permission.pending_preset, None);
        assert_eq!(settled.permission.last_error, None);
    }

    fn live_standalone_approval_event(
        client_id: &str,
        event_id: &str,
        tool_name: &str,
        reason: &str,
    ) -> HostEvent {
        HostEvent::Approval(ApprovalRequest {
            client_id: client_id.to_owned(),
            event_id: event_id.to_owned(),
            agent_id: "session-1".to_owned(),
            request: json!({
                "toolName": tool_name,
                "reason": reason,
                "displayReason": { "en": reason },
            }),
        })
    }

    fn standalone_asked_event(seq: i64, id: &str, tool_name: &str, reason: &str) -> Value {
        event(
            seq,
            "approval/asked",
            json!({
                "id": id,
                "toolName": tool_name,
                "reason": reason,
            }),
        )
    }

    fn answer_standalone_intent(
        fixture: &Fixture,
        approval_id: &str,
        decision: ApprovalDecision,
        generation: u64,
    ) -> EffectResult {
        send_intent(
            fixture,
            SessionIntent::StandaloneApproval {
                session: session_key(),
                approval_id: approval_id.to_owned(),
                decision,
                generation,
            },
        )
    }

    fn seed_live_standalone_approval(fixture: &mut Fixture) -> u64 {
        connect(fixture);
        send(
            fixture,
            TransportEvent::FollowFrame(snapshot(
                &[standalone_asked_event(0, "ask-1", "mcp_admin", "Run query")],
                0,
            )),
        );
        send(
            fixture,
            TransportEvent::Host(live_standalone_approval_event(
                "client-a",
                "ev-1",
                "mcp_admin",
                "Run query",
            )),
        );
        let pending = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("standalone approval projection");
        drain_refresh_commands(&mut fixture.commands);
        assert!(pending.items.is_empty());
        assert_eq!(pending.standalone_approvals.len(), 1);
        assert_eq!(pending.standalone_approvals[0].approval_id, "ev-1");
        assert_eq!(
            pending.standalone_approvals[0].state,
            super::super::StandaloneApprovalState::Pending
        );
        pending.generation
    }

    #[test]
    fn standalone_approval_bridge_submits_correlates_failure_retries_and_settles_on_ack() {
        use super::super::StandaloneApprovalState;

        let mut fixture = fixture();
        let generation = seed_live_standalone_approval(&mut fixture);

        // Wrong generation fails closed; valid submit transitions to Submitting.
        assert_eq!(
            answer_standalone_intent(&fixture, "ev-1", ApprovalDecision::AllowOnce, 99),
            EffectResult::Unavailable
        );
        assert_eq!(
            answer_standalone_intent(&fixture, "ev-1", ApprovalDecision::AllowOnce, generation),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::Answer { ref request, outcome: ApprovalOutcome::AllowedOnce })
                if request.event_id == "ev-1" && request.client_id == "client-a"
        ));
        let submitting = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("submitting projection");
        assert_eq!(
            submitting.standalone_approvals[0].state,
            StandaloneApprovalState::Submitting {
                decision: ApprovalDecision::AllowOnce,
            }
        );
        assert_eq!(
            answer_standalone_intent(&fixture, "ev-1", ApprovalDecision::AllowOnce, generation),
            EffectResult::Unavailable
        );

        // Correlated `$events/result` timeout error populates `last_error` and allows retry.
        send(
            &fixture,
            TransportEvent::CommandFailed {
                operation: "$events/result",
                error: ClientError::Timeout {
                    operation: "$events/result",
                    timeout: std::time::Duration::from_secs(5),
                },
                request_id: Some("ev-1".to_owned()),
            },
        );
        let failed = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("failed standalone projection");
        assert_eq!(
            failed.standalone_approvals[0].state,
            StandaloneApprovalState::Pending
        );
        assert!(failed.standalone_approvals[0].last_error.is_some());

        // Retry with Reject, then settle on ApprovalAnswered + approval/decided.
        assert_eq!(
            answer_standalone_intent(&fixture, "ev-1", ApprovalDecision::Reject, generation),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::Answer { ref request, outcome: ApprovalOutcome::Rejected })
                if request.event_id == "ev-1"
        ));
        send(
            &fixture,
            TransportEvent::ApprovalAnswered {
                event_id: "ev-1".to_owned(),
            },
        );
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .poll()
                .expect("acked projection")
                .standalone_approvals,
            []
        );
        send(
            &fixture,
            TransportEvent::FollowFrame(json!({
                "type": "event",
                "event": event(
                    1,
                    "approval/decided",
                    json!({ "id": "ask-1", "outcome": "rejected" }),
                ),
            })),
        );
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .poll()
                .expect("decided projection")
                .standalone_approvals,
            []
        );
    }

    #[test]
    fn standalone_approval_bridge_protocol_failure_marks_stale_with_last_error() {
        use super::super::{StandaloneApprovalState, UnanswerableApprovalReason};

        let mut fixture = fixture();
        connect(&fixture);
        send(
            &fixture,
            TransportEvent::Host(live_standalone_approval_event(
                "client-a",
                "ev-proto",
                "mcp_admin",
                "Second ask",
            )),
        );
        let pending = fixture.bridge.borrow_mut().poll().expect("pending");
        assert_eq!(
            answer_standalone_intent(
                &fixture,
                "ev-proto",
                ApprovalDecision::AllowOnce,
                pending.generation
            ),
            EffectResult::Recorded
        );
        let _ = fixture.commands.try_recv();
        send(
            &fixture,
            TransportEvent::CommandFailed {
                operation: "$events/result",
                error: ClientError::Protocol("approval belongs to a different event generation"),
                request_id: Some("ev-proto".to_owned()),
            },
        );
        let stale = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("protocol stale projection");
        assert_eq!(
            stale.standalone_approvals[0].state,
            StandaloneApprovalState::Unanswerable {
                reason: UnanswerableApprovalReason::Stale,
            }
        );
        assert!(stale.standalone_approvals[0].last_error.is_some());
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn standalone_approval_bridge_handles_queue_full_offline_carry_stale_and_dismiss() {
        use super::super::{
            StandaloneApprovalState, UnanswerableApprovalReason,
            local_host::follow_bridge_from_previous,
        };

        let (commands_1, mut command_rx_1) = mpsc::channel(1);
        let (event_tx_1, events_1) = mpsc::channel(8);
        let mut bridge_1 =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 0, commands_1, events_1);
        event_tx_1
            .try_send(TransportEvent::Connected {
                client_id: "client-1".to_owned(),
            })
            .unwrap();
        event_tx_1
            .try_send(TransportEvent::Host(live_standalone_approval_event(
                "client-1",
                "ev-1",
                "bash",
                "Run standalone",
            )))
            .unwrap();
        let proj_1 = bridge_1.poll().expect("initial standalone projection");
        drain_refresh_commands(&mut command_rx_1);
        assert_eq!(
            proj_1.standalone_approvals[0].state,
            StandaloneApprovalState::Pending
        );

        // Full command channel records `last_error` and stays retryable.
        assert!(bridge_1.request_model_catalog_refresh());
        assert_eq!(
            bridge_1.answer_standalone_approval(
                "ev-1",
                ApprovalDecision::AllowOnce,
                proj_1.generation
            ),
            EffectResult::Unavailable
        );
        let full_proj = bridge_1.poll().expect("queue full projection");
        assert_eq!(
            full_proj.standalone_approvals[0].state,
            StandaloneApprovalState::Pending
        );
        assert!(full_proj.standalone_approvals[0].last_error.is_some());
        let _ = command_rx_1.try_recv();

        // Disconnect marks standalone approval Offline and replacement carries it to Stale.
        event_tx_1
            .try_send(TransportEvent::Closed { reason: None })
            .unwrap();
        let offline = bridge_1.poll().expect("offline projection");
        assert_eq!(
            offline.standalone_approvals[0].state,
            StandaloneApprovalState::Unanswerable {
                reason: UnanswerableApprovalReason::Offline,
            }
        );
        let (commands_2, _command_rx_2) = mpsc::channel(4);
        let (event_tx_2, events_2) = mpsc::channel(8);
        let mut bridge_2 = follow_bridge_from_previous(
            Some(&mut bridge_1),
            session_key(),
            "Project".to_owned(),
            1,
            commands_2,
            events_2,
        );
        event_tx_2
            .try_send(TransportEvent::Connected {
                client_id: "client-2".to_owned(),
            })
            .unwrap();
        let reconnected = bridge_2.poll().expect("reconnected projection");
        assert_eq!(
            reconnected.standalone_approvals[0].state,
            StandaloneApprovalState::Unanswerable {
                reason: UnanswerableApprovalReason::Stale,
            }
        );
        assert_eq!(
            bridge_2.answer_standalone_approval(
                "ev-1",
                ApprovalDecision::AllowOnce,
                reconnected.generation
            ),
            EffectResult::Unavailable
        );

        // Dismiss via SessionIntent clears the stale entry even after closing.
        event_tx_2
            .try_send(TransportEvent::Closed { reason: None })
            .unwrap();
        let _ = bridge_2.poll();
        assert_eq!(
            bridge_2.record(SessionIntent::DismissStandaloneApproval {
                session: session_key(),
                approval_id: "ev-1".to_owned(),
            }),
            EffectResult::Recorded
        );
        assert_eq!(
            bridge_2
                .poll()
                .expect("dismissed projection")
                .standalone_approvals,
            []
        );
    }

    #[test]
    fn standalone_approval_reconnect_window_dismiss_carried_and_cached_audit_without_resurrection()
    {
        use super::super::local_host::follow_bridge_from_previous;

        let (commands_1, _command_rx_1) = mpsc::channel(4);
        let (event_tx_1, events_1) = mpsc::channel(8);
        let mut bridge_1 =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 0, commands_1, events_1);
        event_tx_1
            .try_send(TransportEvent::Connected {
                client_id: "client-1".to_owned(),
            })
            .unwrap();
        event_tx_1
            .try_send(TransportEvent::FollowFrame(snapshot(
                &[
                    standalone_asked_event(0, "ask-hist", "bash", "History ask"),
                    standalone_asked_event(1, "ask-live", "mcp_admin", "Live ask"),
                ],
                1,
            )))
            .unwrap();
        event_tx_1
            .try_send(TransportEvent::Host(live_standalone_approval_event(
                "client-1",
                "ev-live",
                "mcp_admin",
                "Live ask",
            )))
            .unwrap();
        let initial = bridge_1.poll().expect("initial projection");
        assert_eq!(initial.standalone_approvals.len(), 2);

        // Disconnect bridge 1 and replace with bridge 2 before any snapshot arrives.
        event_tx_1
            .try_send(TransportEvent::Closed { reason: None })
            .unwrap();
        let _ = bridge_1.poll();

        let (commands_2, _command_rx_2) = mpsc::channel(4);
        let (event_tx_2, events_2) = mpsc::channel(8);
        let mut bridge_2 = follow_bridge_from_previous(
            Some(&mut bridge_1),
            session_key(),
            "Project".to_owned(),
            1,
            commands_2,
            events_2,
        );
        assert!(!bridge_2.has_snapshot());

        // Dismiss both the carried Offline entry and the cached `audit:ask-hist`
        // during the pre-snapshot reconnect window.
        assert_eq!(
            bridge_2.record(SessionIntent::DismissStandaloneApproval {
                session: session_key(),
                approval_id: "ev-live".to_owned(),
            }),
            EffectResult::Recorded
        );
        assert_eq!(
            bridge_2.record(SessionIntent::DismissStandaloneApproval {
                session: session_key(),
                approval_id: "audit:ask-hist".to_owned(),
            }),
            EffectResult::Recorded
        );

        // When reconnect completes and replays the unresolved durable audits,
        // neither dismissed entry resurrects.
        event_tx_2
            .try_send(TransportEvent::Connected {
                client_id: "client-2".to_owned(),
            })
            .unwrap();
        event_tx_2
            .try_send(TransportEvent::FollowFrame(snapshot(
                &[
                    standalone_asked_event(0, "ask-hist", "bash", "History ask"),
                    standalone_asked_event(1, "ask-live", "mcp_admin", "Live ask"),
                ],
                1,
            )))
            .unwrap();
        let reconnected = bridge_2.poll().expect("reconnected snapshot");
        assert!(bridge_2.has_snapshot());
        assert_eq!(reconnected.standalone_approvals, []);
    }

    fn sample_command_descriptors() -> Vec<CommandDescriptor> {
        vec![
            CommandDescriptor {
                definition_id: Some("builtin:permission".to_owned()),
                name: "permission".to_owned(),
                description: "Inspect or switch permission preset".to_owned(),
                input: Some(metis::client::CommandInputDescriptor {
                    hint: "[preset]".to_owned(),
                    attachments: false,
                }),
            },
            CommandDescriptor {
                definition_id: Some("builtin:compact".to_owned()),
                name: "compact".to_owned(),
                description: "Compact session history".to_owned(),
                input: None,
            },
        ]
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn slash_command_catalog_loads_soft_invalidates_resets_and_degrades_unsupported() {
        let mut fixture = fixture();
        assert_eq!(
            fixture.bridge.borrow().command_catalog_state(),
            HostCommandCatalogState::Cold
        );

        // Events before `Connected` are ignored cleanly without queuing RefreshCommands.
        send(&fixture, TransportEvent::Host(HostEvent::CommandsChanged));
        send(
            &fixture,
            TransportEvent::CommandsCatalog(Ok(sample_command_descriptors())),
        );
        let _ = fixture.bridge.borrow_mut().poll();
        assert_eq!(
            fixture.bridge.borrow().command_catalog_state(),
            HostCommandCatalogState::Cold
        );
        assert!(fixture.commands.try_recv().is_err());

        // Becoming online (`Connected`) triggers RefreshCommands and transitions Cold -> Loading.
        connect(&fixture);
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        drain_refresh_commands(&mut fixture.commands);
        assert_eq!(
            fixture.bridge.borrow().command_catalog_state(),
            HostCommandCatalogState::Loading { cached: None }
        );

        // CommandsCatalog(Ok) transitions to Ready(Rc<Vec<CommandDescriptor>>).
        let initial_commands = sample_command_descriptors();
        send(
            &fixture,
            TransportEvent::CommandsCatalog(Ok(initial_commands.clone())),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture.bridge.borrow().command_catalog_state(),
            HostCommandCatalogState::Ready(Rc::new(initial_commands.clone()))
        );

        // HostEvent::CommandsChanged soft-invalidates: preserves cached descriptors while reloading.
        send(&fixture, TransportEvent::Host(HostEvent::CommandsChanged));
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        drain_refresh_commands(&mut fixture.commands);
        assert_eq!(
            fixture.bridge.borrow().command_catalog_state(),
            HostCommandCatalogState::Loading {
                cached: Some(Rc::new(initial_commands.clone())),
            }
        );

        // Transient refresh error records bounded UTF-8-safe message while keeping cached list.
        send(
            &fixture,
            TransportEvent::CommandsCatalog(Err(ClientError::Remote {
                code: "commands/failed".to_owned(),
                message: "失败".repeat(400),
                details: Value::Null,
            })),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        match fixture.bridge.borrow().command_catalog_state() {
            HostCommandCatalogState::Failed { message, cached } => {
                assert!(message.ends_with('…'));
                assert!(message.len() <= SLASH_ERROR_BYTES + '…'.len_utf8());
                assert_eq!(cached, Some(Rc::new(initial_commands.clone())));
            }
            other => panic!("expected Failed with cached commands, got {other:?}"),
        }

        // Explicit refresh_commands() retries while keeping cached descriptors visible.
        fixture.bridge.borrow_mut().refresh_commands();
        drain_refresh_commands(&mut fixture.commands);
        assert_eq!(
            fixture.bridge.borrow().command_catalog_state(),
            HostCommandCatalogState::Loading {
                cached: Some(Rc::new(initial_commands)),
            }
        );

        // Unsupported Host endpoint degrades silently without surfacing notices.
        send(
            &fixture,
            TransportEvent::CommandsCatalog(Err(ClientError::Remote {
                code: "gateway/method-unavailable".to_owned(),
                message: "commands/list unavailable".to_owned(),
                details: Value::Null,
            })),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture.bridge.borrow().command_catalog_state(),
            HostCommandCatalogState::Unsupported
        );
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            Vec::<String>::new()
        );

        // Disconnect hard-resets to Cold; reconnect fetches a fresh catalog without stale cache.
        send(&fixture, TransportEvent::Closed { reason: None });
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture.bridge.borrow().command_catalog_state(),
            HostCommandCatalogState::Cold
        );

        connect(&fixture);
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        drain_refresh_commands(&mut fixture.commands);
        assert_eq!(
            fixture.bridge.borrow().command_catalog_state(),
            HostCommandCatalogState::Loading { cached: None }
        );

        // If the command queue was full during Connected, first snapshot retries while still Cold.
        let (commands, mut command_rx) = mpsc::channel(1);
        let (event_tx, event_rx) = mpsc::channel(8);
        let mut busy_bridge = HostSessionBridge::new(
            session_key(),
            "Project".to_owned(),
            0,
            commands.clone(),
            event_rx,
        );
        commands
            .try_send(TransportCommand::RefreshModelCatalog)
            .expect("occupy single slot before Connected");
        event_tx
            .try_send(TransportEvent::Connected {
                client_id: "client-busy".to_owned(),
            })
            .unwrap();
        let _ = busy_bridge.poll();
        assert_eq!(
            busy_bridge.command_catalog_state(),
            HostCommandCatalogState::Cold
        );
        assert!(matches!(
            command_rx.try_recv(),
            Ok(TransportCommand::RefreshModelCatalog)
        ));

        event_tx
            .try_send(TransportEvent::FollowFrame(snapshot(&[], -1)))
            .unwrap();
        let _ = busy_bridge.poll();
        drain_refresh_commands(&mut command_rx);
        assert_eq!(
            busy_bridge.command_catalog_state(),
            HostCommandCatalogState::Loading { cached: None }
        );
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn slash_command_execute_cancel_not_matched_error_and_disconnect_settlement() {
        use super::super::host_projection::HostCommandStatus;

        let mut fixture = fixture();

        // Reject offline, pre-snapshot, and empty/whitespace lines without queuing commands.
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .execute_slash_command("/permission".to_owned(), Vec::new()),
            Err(EffectResult::Unavailable)
        );
        connect(&fixture);
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        drain_refresh_commands(&mut fixture.commands);
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .execute_slash_command("/permission".to_owned(), Vec::new()),
            Err(EffectResult::Unavailable)
        );

        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        assert!(fixture.bridge.borrow_mut().poll().is_some());

        for blank in ["", "   \t\n  "] {
            assert_eq!(
                fixture
                    .bridge
                    .borrow_mut()
                    .execute_slash_command(blank.to_owned(), Vec::new()),
                Err(EffectResult::Unavailable)
            );
        }
        assert!(fixture.commands.try_recv().is_err());

        // Dispatch concurrent commands with attachments and verify monotonic request_ids.
        let attachments = vec![
            CommandSubmitAttachment::File {
                receipt_id: "rcpt-1".to_owned(),
            },
            CommandSubmitAttachment::Image {
                media_type: "image/png".to_owned(),
                data: "iVBORw0KGgo=".to_owned(),
                name: Some("screen.png".to_owned()),
            },
        ];
        let req_ok = fixture
            .bridge
            .borrow_mut()
            .execute_slash_command("/permission read-only".to_owned(), attachments.clone())
            .expect("req_ok queued");
        let req_err = fixture
            .bridge
            .borrow_mut()
            .execute_slash_command("/permission bad".to_owned(), Vec::new())
            .expect("req_err queued");
        let req_not_matched = fixture
            .bridge
            .borrow_mut()
            .execute_slash_command("/unknown".to_owned(), Vec::new())
            .expect("req_not_matched queued");
        let req_cancel = fixture
            .bridge
            .borrow_mut()
            .execute_slash_command("/compact".to_owned(), Vec::new())
            .expect("req_cancel queued");
        let req_transport_err = fixture
            .bridge
            .borrow_mut()
            .execute_slash_command("/plan".to_owned(), Vec::new())
            .expect("req_transport_err queued");
        assert!(
            req_ok < req_err
                && req_err < req_not_matched
                && req_not_matched < req_cancel
                && req_cancel < req_transport_err
        );
        assert_eq!(fixture.bridge.borrow().in_flight_slash_commands().len(), 5);

        match fixture.commands.try_recv() {
            Ok(TransportCommand::ExecuteCommand {
                request_id,
                line,
                attachments: sent_attachments,
            }) => {
                assert_eq!(request_id, req_ok);
                assert_eq!(line, "/permission read-only");
                assert_eq!(sent_attachments, attachments);
            }
            other => panic!("expected first ExecuteCommand, got {other:?}"),
        }
        for expected_id in [req_err, req_not_matched, req_cancel, req_transport_err] {
            assert!(matches!(
                fixture.commands.try_recv(),
                Ok(TransportCommand::ExecuteCommand { request_id, .. }) if request_id == expected_id
            ));
        }

        // Cancel unknown request_id fails closed; cancelling in-flight sends CancelCommand.
        assert_eq!(
            fixture.bridge.borrow_mut().cancel_slash_command(9_999),
            EffectResult::Unavailable
        );
        assert_eq!(
            fixture.bridge.borrow_mut().cancel_slash_command(req_cancel),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::CancelCommand { request_id }) if request_id == req_cancel
        ));

        // Stale/unknown CommandExecuted replies are ignored; all valid outcomes settle cleanly.
        send(
            &fixture,
            TransportEvent::CommandExecuted {
                request_id: 9_999,
                line: "/stale".to_owned(),
                result: Ok(CommandExecuteResponse::NotMatched),
            },
        );
        send(
            &fixture,
            TransportEvent::CommandExecuted {
                request_id: req_ok,
                line: "/permission read-only".to_owned(),
                result: Ok(CommandExecuteResponse::Matched {
                    command_id: "cmd-1".to_owned(),
                    result: CommandExecuteOutcome::Success {
                        text: Some("Permission preset set to read-only".to_owned()),
                        source_event_seq: Some(2),
                    },
                }),
            },
        );
        send(
            &fixture,
            TransportEvent::CommandExecuted {
                request_id: req_err,
                line: "/permission bad".to_owned(),
                result: Ok(CommandExecuteResponse::Matched {
                    command_id: "cmd-2".to_owned(),
                    result: CommandExecuteOutcome::Error {
                        text: "Unknown preset: bad".to_owned(),
                    },
                }),
            },
        );
        send(
            &fixture,
            TransportEvent::CommandExecuted {
                request_id: req_not_matched,
                line: "/unknown".to_owned(),
                result: Ok(CommandExecuteResponse::NotMatched),
            },
        );
        send(
            &fixture,
            TransportEvent::CommandExecuted {
                request_id: req_cancel,
                line: "/compact".to_owned(),
                result: Err(ClientError::Remote {
                    code: "gateway/cancelled".to_owned(),
                    message: "cancelled".to_owned(),
                    details: Value::Null,
                }),
            },
        );
        send(
            &fixture,
            TransportEvent::CommandExecuted {
                request_id: req_transport_err,
                line: "/plan".to_owned(),
                result: Err(ClientError::Timeout {
                    operation: "commands/execute",
                    timeout: std::time::Duration::from_secs(30),
                }),
            },
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture.bridge.borrow().in_flight_slash_commands(),
            Vec::<(u64, String)>::new()
        );

        let completions = fixture.bridge.borrow_mut().take_slash_command_completions();
        assert_eq!(completions.len(), 5);
        assert_eq!(
            completions[0],
            HostCommandCompletion {
                request_id: req_ok,
                line: "/permission read-only".to_owned(),
                outcome: HostCommandOutcome::MatchedSuccess {
                    command_id: "cmd-1".to_owned(),
                    text: Some("Permission preset set to read-only".to_owned()),
                    source_event_seq: Some(2),
                },
            }
        );
        assert_eq!(
            completions[1],
            HostCommandCompletion {
                request_id: req_err,
                line: "/permission bad".to_owned(),
                outcome: HostCommandOutcome::MatchedError {
                    command_id: "cmd-2".to_owned(),
                    text: "Unknown preset: bad".to_owned(),
                },
            }
        );
        assert_eq!(
            completions[2],
            HostCommandCompletion {
                request_id: req_not_matched,
                line: "/unknown".to_owned(),
                outcome: HostCommandOutcome::NotMatched,
            }
        );
        assert_eq!(
            completions[3],
            HostCommandCompletion {
                request_id: req_cancel,
                line: "/compact".to_owned(),
                outcome: HostCommandOutcome::Cancelled,
            }
        );
        assert_eq!(completions[4].request_id, req_transport_err);
        assert!(matches!(
            &completions[4].outcome,
            HostCommandOutcome::TransportError(msg) if msg.contains("timed out")
        ));
        assert_eq!(
            fixture.bridge.borrow_mut().take_slash_command_completions(),
            Vec::<HostCommandCompletion>::new()
        );

        // Durable command/run + command/done frames are exposed via command_entries().
        let cmd_run_event = event(
            0,
            "command/run",
            json!({
                "commandId": "cmd-1",
                "name": "permission",
                "args": "read-only",
            }),
        );
        let cmd_done_event = event(
            1,
            "command/done",
            json!({
                "commandId": "cmd-1",
                "kind": "success",
                "text": "Permission preset set to read-only",
            }),
        );
        send(
            &fixture,
            TransportEvent::FollowFrame(json!({
                "type": "event",
                "event": cmd_run_event.clone(),
            })),
        );
        send(
            &fixture,
            TransportEvent::FollowFrame(json!({
                "type": "event",
                "event": cmd_done_event.clone(),
            })),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        let entries = fixture.bridge.borrow().command_entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].command_id, "cmd-1");
        assert_eq!(entries[0].name, "permission");
        assert_eq!(entries[0].args.as_deref(), Some("read-only"));
        assert_eq!(
            entries[0].status,
            HostCommandStatus::Success {
                text: Some("Permission preset set to read-only".to_owned()),
                source_event_seq: None,
            }
        );

        // Disconnect settles orphaned in-flight local requests so UI never hangs.
        let req_orphan = fixture
            .bridge
            .borrow_mut()
            .execute_slash_command("/compact".to_owned(), Vec::new())
            .expect("req_orphan queued");
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::ExecuteCommand { request_id, .. }) if request_id == req_orphan
        ));
        send(&fixture, TransportEvent::Closed { reason: None });
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture.bridge.borrow().in_flight_slash_commands(),
            Vec::<(u64, String)>::new()
        );
        assert_eq!(
            fixture.bridge.borrow_mut().take_slash_command_completions(),
            vec![HostCommandCompletion {
                request_id: req_orphan,
                line: "/compact".to_owned(),
                outcome: HostCommandOutcome::TransportError(SLASH_DISCONNECTED_MESSAGE.to_owned(),),
            }]
        );

        // Reconnect / new generation also settles orphaned requests and ignores stale replies.
        connect(&fixture);
        send(
            &fixture,
            TransportEvent::FollowFrame(snapshot(&[cmd_run_event, cmd_done_event], 1)),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        drain_refresh_commands(&mut fixture.commands);
        let req_gen2 = fixture
            .bridge
            .borrow_mut()
            .execute_slash_command("/feedback".to_owned(), Vec::new())
            .expect("req_gen2 queued");
        assert!(req_gen2 > req_orphan);
        let _ = fixture.commands.try_recv();

        connect(&fixture);
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        drain_refresh_commands(&mut fixture.commands);
        assert_eq!(
            fixture.bridge.borrow().in_flight_slash_commands(),
            Vec::<(u64, String)>::new()
        );
        assert_eq!(
            fixture.bridge.borrow_mut().take_slash_command_completions(),
            vec![HostCommandCompletion {
                request_id: req_gen2,
                line: "/feedback".to_owned(),
                outcome: HostCommandOutcome::TransportError(SLASH_DISCONNECTED_MESSAGE.to_owned()),
            }]
        );
        send(
            &fixture,
            TransportEvent::CommandExecuted {
                request_id: req_gen2,
                line: "/feedback".to_owned(),
                result: Ok(CommandExecuteResponse::NotMatched),
            },
        );
        let _ = fixture.bridge.borrow_mut().poll();
        assert_eq!(
            fixture.bridge.borrow_mut().take_slash_command_completions(),
            Vec::<HostCommandCompletion>::new()
        );

        // Queue-full on execute_slash_command returns Unavailable without leaking in-flight state.
        let (commands, mut command_rx) = mpsc::channel(1);
        let (event_tx, event_rx) = mpsc::channel(4);
        let mut tight =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 0, commands, event_rx);
        event_tx
            .try_send(TransportEvent::Connected {
                client_id: "client-tight".to_owned(),
            })
            .unwrap();
        event_tx
            .try_send(TransportEvent::FollowFrame(snapshot(&[], -1)))
            .unwrap();
        let _ = tight.poll();
        drain_refresh_commands(&mut command_rx);
        let first = tight
            .execute_slash_command("/permission".to_owned(), Vec::new())
            .expect("first fills 1-slot command queue");
        assert_eq!(
            tight.execute_slash_command("/plan".to_owned(), Vec::new()),
            Err(EffectResult::Unavailable)
        );
        assert_eq!(
            tight.in_flight_slash_commands(),
            vec![(first, "/permission".to_owned())]
        );
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn slash_command_bridge_aligns_capacity_and_sanitizes_direct_rpc_text() {
        let (commands, mut command_rx) = mpsc::channel(64);
        let (event_tx, event_rx) = mpsc::channel(64);
        let mut bridge =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 0, commands, event_rx);
        event_tx
            .try_send(TransportEvent::Connected {
                client_id: "client-sanitize".to_owned(),
            })
            .unwrap();
        event_tx
            .try_send(TransportEvent::FollowFrame(snapshot(&[], -1)))
            .unwrap();
        let _ = bridge.poll();
        drain_refresh_commands(&mut command_rx);

        // 1. Capacity aligns with transport's 24-slot budget (8 inflight + 16 queued).
        assert_eq!(MAX_IN_FLIGHT_SLASH_COMMANDS, 24);
        let mut ids = Vec::with_capacity(MAX_IN_FLIGHT_SLASH_COMMANDS);
        for idx in 0..MAX_IN_FLIGHT_SLASH_COMMANDS {
            let id = bridge
                .execute_slash_command(format!("/cmd-{idx}"), Vec::new())
                .expect("within 24-slot capacity");
            ids.push(id);
            let _ = command_rx.try_recv();
        }
        assert_eq!(
            bridge.execute_slash_command("/overflow".to_owned(), Vec::new()),
            Err(EffectResult::Unavailable)
        );

        // 2. Direct RPC MatchedSuccess / MatchedError sanitize control chars, normalize CRLF,
        //    preserve newlines, bound UTF-8 length, and drop control-only success text.
        let huge_success = format!("line1\r\n\x00\x1bline2\n{}", "你".repeat(6_000));
        let huge_error = format!("err1\r\n\x07\x1berr2\n{}", "错".repeat(6_000));
        event_tx
            .try_send(TransportEvent::CommandExecuted {
                request_id: ids[0],
                line: "/cmd-0".to_owned(),
                result: Ok(CommandExecuteResponse::Matched {
                    command_id: "  cmd-ok\x07\n1 ".to_owned(),
                    result: CommandExecuteOutcome::Success {
                        text: Some(huge_success),
                        source_event_seq: Some(-5),
                    },
                }),
            })
            .unwrap();
        event_tx
            .try_send(TransportEvent::CommandExecuted {
                request_id: ids[1],
                line: "/cmd-1".to_owned(),
                result: Ok(CommandExecuteResponse::Matched {
                    command_id: "cmd-blank".to_owned(),
                    result: CommandExecuteOutcome::Success {
                        text: Some(" \x00\x1b\r\n\t ".to_owned()),
                        source_event_seq: Some(7),
                    },
                }),
            })
            .unwrap();
        event_tx
            .try_send(TransportEvent::CommandExecuted {
                request_id: ids[2],
                line: "/cmd-2".to_owned(),
                result: Ok(CommandExecuteResponse::Matched {
                    command_id: "cmd-err\x1b".to_owned(),
                    result: CommandExecuteOutcome::Error { text: huge_error },
                }),
            })
            .unwrap();
        event_tx
            .try_send(TransportEvent::CommandExecuted {
                request_id: ids[3],
                line: "/cmd-3".to_owned(),
                result: Err(ClientError::Remote {
                    code: "commands/failed".to_owned(),
                    message: "bad\x00\x1b\r\n\tmsg".to_owned(),
                    details: Value::Null,
                }),
            })
            .unwrap();
        event_tx
            .try_send(TransportEvent::CommandExecuted {
                request_id: ids[4],
                line: "/cmd-4".to_owned(),
                result: Err(ClientError::Remote {
                    code: "commands/failed".to_owned(),
                    message: "\x00\x1b\r\n  ".to_owned(),
                    details: Value::Null,
                }),
            })
            .unwrap();
        event_tx
            .try_send(TransportEvent::CommandsCatalog(Err(ClientError::Remote {
                code: "commands/list-failed".to_owned(),
                message: "cat\x07\x1b\r\nerr".to_owned(),
                details: Value::Null,
            })))
            .unwrap();
        let _ = bridge.poll();

        let completions = bridge.take_slash_command_completions();
        assert_eq!(completions.len(), 5);
        match &completions[0].outcome {
            HostCommandOutcome::MatchedSuccess {
                command_id,
                text: Some(text),
                source_event_seq,
            } => {
                assert_eq!(command_id, "cmd-ok 1");
                assert_eq!(*source_event_seq, None);
                assert!(text.starts_with("line1\nline2\n"));
                assert!(!text.contains('\r') && !text.contains('\0') && !text.contains('\x1b'));
                assert!(text.ends_with('…'));
                assert!(text.len() <= SLASH_COMMAND_TEXT_BYTES + '…'.len_utf8());
            }
            other => panic!("expected sanitized MatchedSuccess, got {other:?}"),
        }
        assert_eq!(
            completions[1].outcome,
            HostCommandOutcome::MatchedSuccess {
                command_id: "cmd-blank".to_owned(),
                text: None,
                source_event_seq: Some(7),
            }
        );
        match &completions[2].outcome {
            HostCommandOutcome::MatchedError { command_id, text } => {
                assert_eq!(command_id, "cmd-err");
                assert!(text.starts_with("err1\nerr2\n"));
                assert!(!text.contains('\r') && !text.contains('\x07') && !text.contains('\x1b'));
                assert!(text.ends_with('…'));
                assert!(text.len() <= SLASH_COMMAND_TEXT_BYTES + '…'.len_utf8());
            }
            other => panic!("expected sanitized MatchedError, got {other:?}"),
        }
        assert_eq!(
            completions[3].outcome,
            HostCommandOutcome::TransportError("Could not run slash command: bad msg".to_owned())
        );
        assert_eq!(
            completions[4].outcome,
            HostCommandOutcome::TransportError(
                "Could not run slash command on the Host. Try again.".to_owned()
            )
        );
        match bridge.command_catalog_state() {
            HostCommandCatalogState::Failed { message, .. } => {
                assert_eq!(message, "Could not load slash commands: cat err");
            }
            other => panic!("expected sanitized Failed catalog state, got {other:?}"),
        }
    }

    #[test]
    fn slash_command_intents_route_independently_of_model_catalog_and_populate_projection() {
        let mut fixture = fixture();
        connect(&fixture);
        // Model catalog stays Loading (unavailable for prompts), while snapshot is ready.
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        let initial = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("initial snapshot");
        let key = initial.key.clone();
        drain_refresh_commands(&mut fixture.commands);
        assert!(initial.models.is_empty());
        assert!(matches!(
            initial.commands.catalog,
            HostCommandCatalogState::Loading { cached: None }
        ));

        // 1. `RefreshSlashCommands` intent dispatches RefreshCommands.
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .record(SessionIntent::RefreshSlashCommands {
                    session: key.clone(),
                }),
            EffectResult::Recorded
        );
        drain_refresh_commands(&mut fixture.commands);

        let descriptors = sample_command_descriptors();
        send(
            &fixture,
            TransportEvent::CommandsCatalog(Ok(descriptors.clone())),
        );
        let after_catalog = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("catalog projection");
        assert_eq!(
            after_catalog.commands.catalog,
            HostCommandCatalogState::Ready(Rc::new(descriptors))
        );
        assert_eq!(after_catalog.commands.in_flight_count(), 0);

        // 2. `ExecuteSlashCommand` succeeds even though model catalog is NOT Ready!
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .record(SessionIntent::ExecuteSlashCommand {
                    session: key.clone(),
                    line: "/compact keep recent".to_owned(),
                    attachments: Vec::new(),
                }),
            EffectResult::Recorded
        );
        let request_id = match fixture.commands.try_recv().unwrap() {
            TransportCommand::ExecuteCommand {
                request_id,
                line,
                attachments,
            } => {
                assert_eq!(line, "/compact keep recent");
                assert_eq!(attachments, Vec::new());
                request_id
            }
            other => panic!("expected ExecuteCommand, got {other:?}"),
        };
        let while_running = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("in-flight command projection");
        assert_eq!(
            while_running.commands.in_flight,
            vec![(request_id, "/compact keep recent".to_owned())]
        );
        assert_eq!(while_running.commands.in_flight_count(), 1);

        // 3. `CancelSlashCommand` routes to TransportCommand::CancelCommand for the active request.
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .record(SessionIntent::CancelSlashCommand {
                    session: key.clone(),
                    request_id,
                }),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv().unwrap(),
            TransportCommand::CancelCommand {
                request_id: cancelled_id,
            } if cancelled_id == request_id
        ));
        // Unknown request_id fails closed.
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .record(SessionIntent::CancelSlashCommand {
                    session: key,
                    request_id: request_id + 99,
                }),
            EffectResult::Unavailable
        );
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn compaction_bridge_exposes_entries_active_flag_and_manual_compact_outcomes() {
        use super::super::host_projection::HostCompactionStatus;

        let mut fixture = fixture();
        connect(&fixture);
        let mut user_ev = event(
            0,
            "user/message",
            json!({
                "id": "u-1",
                "role": "user",
                "content": [{ "type": "text", "text": "first prompt" }],
                "source": { "kind": "user" },
            }),
        );
        user_ev["surfaceOp"] = json!("append");
        let mut assistant_ev = event(
            1,
            "assistant/message",
            json!({
                "turn": 1,
                "step": 1,
                "message": {
                    "id": "a-1",
                    "role": "assistant",
                    "content": [{ "type": "text", "text": "first answer" }],
                    "source": { "kind": "model", "provider": "provider", "model": "model" },
                },
                "stream": [],
            }),
        );
        assistant_ev["surfaceOp"] = json!("append");
        send(
            &fixture,
            TransportEvent::FollowFrame(snapshot(&[user_ev, assistant_ev], 1)),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        drain_refresh_commands(&mut fixture.commands);
        assert_eq!(
            fixture.bridge.borrow().compaction_entries(),
            Vec::<HostCompactionEntry>::new()
        );
        assert!(!fixture.bridge.borrow().has_active_compaction());

        // 1. `/compact` with no compactable history settles cleanly without adding entries.
        let req_noop = fixture
            .bridge
            .borrow_mut()
            .execute_slash_command("/compact".to_owned(), Vec::new())
            .expect("req_noop queued");
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::ExecuteCommand { request_id, line, .. })
                if request_id == req_noop && line == "/compact"
        ));
        send(
            &fixture,
            TransportEvent::CommandExecuted {
                request_id: req_noop,
                line: "/compact".to_owned(),
                result: Ok(CommandExecuteResponse::Matched {
                    command_id: "cmd-noop".to_owned(),
                    result: CommandExecuteOutcome::Success {
                        text: Some("No compactable history yet.".to_owned()),
                        source_event_seq: None,
                    },
                }),
            },
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture.bridge.borrow_mut().take_slash_command_completions(),
            vec![HostCommandCompletion {
                request_id: req_noop,
                line: "/compact".to_owned(),
                outcome: HostCommandOutcome::MatchedSuccess {
                    command_id: "cmd-noop".to_owned(),
                    text: Some("No compactable history yet.".to_owned()),
                    source_event_seq: None,
                },
            }]
        );
        assert_eq!(
            fixture.bridge.borrow().compaction_entries(),
            Vec::<HostCompactionEntry>::new()
        );
        assert!(!fixture.bridge.borrow().has_active_compaction());

        // 2. `/compact` while busy returns Host `MatchedError` cleanly.
        let req_busy = fixture
            .bridge
            .borrow_mut()
            .execute_slash_command("/compact".to_owned(), Vec::new())
            .expect("req_busy queued");
        let _ = fixture.commands.try_recv();
        let busy_text = "Compaction is unavailable because this process has an active compaction, or the agent is not idle.";
        send(
            &fixture,
            TransportEvent::CommandExecuted {
                request_id: req_busy,
                line: "/compact".to_owned(),
                result: Ok(CommandExecuteResponse::Matched {
                    command_id: "cmd-busy".to_owned(),
                    result: CommandExecuteOutcome::Error {
                        text: busy_text.to_owned(),
                    },
                }),
            },
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture.bridge.borrow_mut().take_slash_command_completions(),
            vec![HostCommandCompletion {
                request_id: req_busy,
                line: "/compact".to_owned(),
                outcome: HostCommandOutcome::MatchedError {
                    command_id: "cmd-busy".to_owned(),
                    text: busy_text.to_owned(),
                },
            }]
        );

        // 3. Cancelling an in-flight `/compact` emits `CancelCommand` and settles cleanly.
        let req_cancel = fixture
            .bridge
            .borrow_mut()
            .execute_slash_command("/compact".to_owned(), Vec::new())
            .expect("req_cancel queued");
        let _ = fixture.commands.try_recv();
        assert_eq!(
            fixture.bridge.borrow_mut().cancel_slash_command(req_cancel),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::CancelCommand { request_id }) if request_id == req_cancel
        ));
        send(
            &fixture,
            TransportEvent::CommandExecuted {
                request_id: req_cancel,
                line: "/compact".to_owned(),
                result: Err(ClientError::Remote {
                    code: "gateway/cancelled".to_owned(),
                    message: "cancelled".to_owned(),
                    details: Value::Null,
                }),
            },
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert_eq!(
            fixture.bridge.borrow_mut().take_slash_command_completions(),
            vec![HostCommandCompletion {
                request_id: req_cancel,
                line: "/compact".to_owned(),
                outcome: HostCommandOutcome::Cancelled,
            }]
        );

        // 4. Durable compaction lifecycle toggles `has_active_compaction()` and projects
        //    entries while preserving pre-compaction timeline items and hiding the checkpoint.
        send(
            &fixture,
            TransportEvent::FollowFrame(json!({
                "type": "event",
                "event": event(
                    2,
                    "compaction/start",
                    json!({
                        "compactionId": "cmp-1",
                        "sourceCommandId": "cmd-compact-1",
                        "turn": null,
                    }),
                ),
            })),
        );
        let running_projection = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("compaction start updates projection");
        assert!(fixture.bridge.borrow().has_active_compaction());
        assert!(running_projection.has_active_compaction());
        assert!(matches!(
            running_projection.items.last(),
            Some(TimelineItem::Compaction(compaction))
                if compaction.compaction_id == "cmp-1"
                    && compaction.is_manual
                    && compaction.status == super::super::CompactionStatus::Running
        ));
        let running = fixture.bridge.borrow().compaction_entries();
        assert_eq!(running.len(), 1);
        assert_eq!(running[0].compaction_id, "cmp-1");
        assert_eq!(
            running[0].source_command_id.as_deref(),
            Some("cmd-compact-1")
        );
        assert_eq!(running[0].status, HostCompactionStatus::Running);
        assert_eq!(running[0].start_seq, Some(2));

        let mut checkpoint = event(
            4,
            "user/message",
            json!({
                "id": "u-checkpoint",
                "role": "user",
                "content": [{ "type": "text", "text": "preamble <compacted-summary>summary</compacted-summary>" }],
                "source": {
                    "kind": "compact-checkpoint",
                    "compactionId": "cmp-1",
                    "sourceCommandId": "cmd-compact-1",
                },
            }),
        );
        checkpoint["surfaceOp"] = json!({
            "op": "replace",
            "startSeq": 0,
            "endSeq": 1,
        });
        for frame_event in [
            event(
                3,
                "compaction/summary",
                json!({
                    "compactionId": "cmp-1",
                    "sourceCommandId": "cmd-compact-1",
                    "summary": [{ "type": "text", "text": "Concise compacted summary" }],
                    "shadowedRange": { "start": 0, "end": 1 },
                    "shadowedSeqs": [0, 1],
                    "shadowedTokenCount": 420,
                }),
            ),
            checkpoint,
            event(
                5,
                "compaction/end",
                json!({
                    "compactionId": "cmp-1",
                    "sourceCommandId": "cmd-compact-1",
                    "turn": null,
                }),
            ),
        ] {
            send(
                &fixture,
                TransportEvent::FollowFrame(json!({
                    "type": "event",
                    "event": frame_event,
                })),
            );
        }
        let projection = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("compaction completion updates projection");
        assert!(!fixture.bridge.borrow().has_active_compaction());
        assert!(!projection.has_active_compaction());
        let completed = fixture.bridge.borrow().compaction_entries();
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[0].compaction_id, "cmp-1");
        assert_eq!(
            completed[0].source_command_id.as_deref(),
            Some("cmd-compact-1")
        );
        assert_eq!(completed[0].status, HostCompactionStatus::Completed);
        assert_eq!(
            completed[0].summary.as_deref(),
            Some("Concise compacted summary")
        );
        assert_eq!(completed[0].shadowed_item_count, Some(2));
        assert_eq!(completed[0].shadowed_token_count, Some(420));
        assert_eq!(completed[0].shadowed_range, Some((0, 1)));
        assert_eq!(completed[0].start_seq, Some(2));
        assert_eq!(completed[0].summary_seq, Some(3));
        assert_eq!(completed[0].checkpoint_seq, Some(4));
        assert_eq!(completed[0].end_seq, Some(5));

        // Pre-compaction messages stay visible, compaction marker is interleaved, and checkpoint is not a User item.
        assert_eq!(projection.items.len(), 3);
        assert!(matches!(
            &projection.items[0],
            TimelineItem::User { text, .. } if text.as_ref() == "first prompt"
        ));
        assert!(matches!(
            &projection.items[1],
            TimelineItem::Model { markdown, .. } if markdown.as_ref() == "first answer"
        ));
        assert!(matches!(
            &projection.items[2],
            TimelineItem::Compaction(compaction)
                if compaction.compaction_id == "cmp-1"
                    && compaction.source_command_id.as_deref() == Some("cmd-compact-1")
                    && compaction.is_manual
                    && compaction.status == super::super::CompactionStatus::Completed
                    && compaction.summary.as_deref() == Some("Concise compacted summary")
                    && compaction.shadowed_item_count == Some(2)
                    && compaction.shadowed_token_count == Some(420)
        ));
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn attachment_error_copy_maps_all_dsh_reasons_and_prompt_parts_routes_errors() {
        use metis::client::{
            FileAttachmentRef, QueuePlacement, SessionProjectionBaseline, SessionProjections,
        };

        // 1. Exhaustive check over all 21 AttachmentErrorReason variants.
        let all_reasons = [
            AttachmentErrorReason::TooManyImages,
            AttachmentErrorReason::ImagesTooLarge,
            AttachmentErrorReason::UnsupportedImageType,
            AttachmentErrorReason::InvalidImageBase64,
            AttachmentErrorReason::InvalidImage,
            AttachmentErrorReason::ImageTypeMismatch,
            AttachmentErrorReason::ImageTooLarge,
            AttachmentErrorReason::ImageTooManyPixels,
            AttachmentErrorReason::ImageDimensionTooLarge,
            AttachmentErrorReason::ModelDoesNotSupportImages,
            AttachmentErrorReason::SubagentFileUnsupported,
            AttachmentErrorReason::FileNotStaged,
            AttachmentErrorReason::InvalidFileBase64,
            AttachmentErrorReason::InvalidAttachmentRef,
            AttachmentErrorReason::AttachmentCorrupt,
            AttachmentErrorReason::AttachmentWriteFailed,
            AttachmentErrorReason::AttachmentNotFound,
            AttachmentErrorReason::AttachmentReadFailed,
            AttachmentErrorReason::AttachmentFilesUnsupported,
            AttachmentErrorReason::QueueEditNonText,
            AttachmentErrorReason::Other("CUSTOM_CODE\n\x07".to_owned()),
        ];
        for reason in &all_reasons {
            let copy = attachment_error_copy(reason);
            assert!(!copy.trim().is_empty(), "empty copy for {reason:?}");
            assert!(
                !copy.chars().any(char::is_control),
                "control character leaked in copy for {reason:?}: {copy:?}"
            );
        }
        assert!(
            attachment_error_copy(&AttachmentErrorReason::Other(
                "CUSTOM_CODE\n\x07".to_owned()
            ))
            .contains("CUSTOM_CODE")
        );
        assert!(
            !attachment_error_copy(&AttachmentErrorReason::Other("   ".to_owned())).contains("()")
        );

        let mut fixture = fixture();
        connect(&fixture);
        offer_models(&fixture);

        // 2. Snapshot with an attachment-only user message + `imageLimits` projection.
        let mut attach_user = event(
            1,
            "user/message",
            json!({
                "id": "u-att-1",
                "role": "user",
                "source": { "kind": "user" },
                "content": [
                    {
                        "type": "file",
                        "attachment": {
                            "attachmentId": "sha256:file-1",
                            "name": "report.txt",
                            "bytes": 64
                        }
                    }
                ]
            }),
        );
        attach_user["surfaceOp"] = json!("append");
        send(
            &fixture,
            TransportEvent::FollowFrame(snapshot(&[attach_user], 1)),
        );
        send(
            &fixture,
            TransportEvent::ProjectionsSnapshot(SessionProjections::Sequenced(
                SessionProjectionBaseline {
                    as_of_seq: 1,
                    values: std::collections::HashMap::from([(
                        "imageLimits".to_owned(),
                        json!({
                            "mediaTypes": ["image/png", "image/jpeg"],
                            "maxImageBytes": 5_000_000,
                            "maxImagesPerMessage": 4,
                            "maxMessageImageBytes": 10_000_000,
                            "maxImagePixels": 16_000_000,
                            "maxImageDimension": 4096,
                        }),
                    )]),
                },
            )),
        );
        let projection = fixture.bridge.borrow_mut().poll().expect("projection");
        drain_refresh_commands(&mut fixture.commands);

        let expected_limits = ImageLimitsProjection {
            media_types: vec!["image/png".to_owned(), "image/jpeg".to_owned()],
            max_image_bytes: 5_000_000,
            max_images_per_message: 4,
            max_message_image_bytes: 10_000_000,
            max_image_pixels: 16_000_000,
            max_image_dimension: 4096,
        };
        assert_eq!(
            fixture.bridge.borrow().image_limits(),
            Some(expected_limits.clone())
        );
        assert_eq!(projection.image_limits, Some(expected_limits));
        assert_eq!(
            projection.items.as_ref(),
            &[super::super::TimelineItem::User {
                id: "u-att-1".to_owned(),
                text: std::rc::Rc::from(""),
                attachments: vec![super::super::UserAttachmentProjection::File(
                    FileAttachmentRef {
                        attachment_id: "sha256:file-1".to_owned(),
                        name: "report.txt".to_owned(),
                        bytes: 64,
                    },
                )],
            }]
        );
        assert_eq!(
            fixture.bridge.borrow().user_message_attachments(),
            BTreeMap::from([(
                "u-att-1".to_owned(),
                vec![HostUserAttachment::File(FileAttachmentRef {
                    attachment_id: "sha256:file-1".to_owned(),
                    name: "report.txt".to_owned(),
                    bytes: 64,
                })],
            )])
        );

        // 3. `prompt_parts_with_mode` rejects empty / blank parts and submits attachment-only parts.
        assert_eq!(
            fixture.bridge.borrow_mut().prompt_parts_with_mode(
                "metis:dev-1:empty".to_owned(),
                Vec::new(),
                PromptMode::Queue,
            ),
            EffectResult::Unavailable
        );
        assert_eq!(
            fixture.bridge.borrow_mut().prompt_parts_with_mode(
                "metis:dev-1:blank".to_owned(),
                vec![PromptPart::Text("   ".to_owned())],
                PromptMode::Queue,
            ),
            EffectResult::Unavailable
        );
        // Mixed valid text with an invalid attachment part must also be rejected.
        assert!(!has_valid_prompt_parts(&[
            PromptPart::Text("hello".to_owned()),
            PromptPart::File {
                receipt_id: String::new(),
            },
        ]));
        assert!(!has_valid_prompt_parts(&[
            PromptPart::Text("hello".to_owned()),
            PromptPart::Image {
                media_type: "image/png".to_owned(),
                data: "   ".to_owned(),
                name: None,
            },
        ]));
        assert_eq!(
            fixture.bridge.borrow_mut().prompt_parts_with_mode(
                "metis:dev-1:mixed-invalid".to_owned(),
                vec![
                    PromptPart::Text("hello".to_owned()),
                    PromptPart::File {
                        receipt_id: "   ".to_owned(),
                    },
                ],
                PromptMode::Queue,
            ),
            EffectResult::Unavailable
        );
        assert_eq!(
            fixture.bridge.borrow_mut().prompt_parts_with_mode(
                "metis:dev-1:att-1".to_owned(),
                vec![PromptPart::File {
                    receipt_id: "rcpt-1".to_owned(),
                }],
                PromptMode::Queue,
            ),
            EffectResult::PromptSubmitted
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::PromptParts {
                ref request_id,
                ref parts,
                mode: PromptMode::Queue,
            }) if request_id == "metis:dev-1:att-1"
                && parts == &[PromptPart::File { receipt_id: "rcpt-1".to_owned() }]
        ));

        // 4. `CommandFailed` on `session/prompt` with `MODEL_DOES_NOT_SUPPORT_IMAGES` uses clean copy.
        send(
            &fixture,
            TransportEvent::CommandFailed {
                operation: "session/prompt",
                error: ClientError::Remote {
                    code: "session/attachment-invalid".to_owned(),
                    message: "raw host error".to_owned(),
                    details: json!({ "reason": "MODEL_DOES_NOT_SUPPORT_IMAGES" }),
                },
                request_id: Some("metis:dev-1:att-1".to_owned()),
            },
        );
        let _ = fixture.bridge.borrow_mut().poll();
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            vec![attachment_error_copy(
                &AttachmentErrorReason::ModelDoesNotSupportImages
            )]
        );
        let receipt = fixture
            .bridge
            .borrow_mut()
            .take_prompt_receipt()
            .expect("rejected prompt receipt");
        assert!(!receipt.accepted);
        assert_eq!(receipt.request_id, "metis:dev-1:att-1");

        // 5. `CommandFailed` on `session/prompt` with `FILE_NOT_STAGED` also uses clean copy.
        send(
            &fixture,
            TransportEvent::CommandFailed {
                operation: "session/prompt",
                error: ClientError::Remote {
                    code: "session/attachment-invalid".to_owned(),
                    message: "stale receipt".to_owned(),
                    details: json!({ "reason": "FILE_NOT_STAGED" }),
                },
                request_id: Some("metis:dev-1:att-2".to_owned()),
            },
        );
        let _ = fixture.bridge.borrow_mut().poll();
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            vec![attachment_error_copy(&AttachmentErrorReason::FileNotStaged)]
        );

        // 6. `QueueUpdateFailed` with `QUEUE_EDIT_NON_TEXT` maps both notice and QueueUpdateError.
        send(
            &fixture,
            TransportEvent::QueueUpdateFailed {
                item_id: "q-att-1".to_owned(),
                error: ClientError::Remote {
                    code: "session/attachment-invalid".to_owned(),
                    message: "cannot edit non-text".to_owned(),
                    details: json!({ "reason": "QUEUE_EDIT_NON_TEXT" }),
                },
            },
        );
        let _ = fixture.bridge.borrow_mut().poll();
        let queue_err = fixture
            .bridge
            .borrow_mut()
            .take_queue_update_error()
            .expect("queue update error");
        assert_eq!(
            queue_err.message,
            attachment_error_copy(&AttachmentErrorReason::QueueEditNonText)
        );
        assert_eq!(
            fixture.bridge.borrow_mut().take_notices(),
            vec![attachment_error_copy(
                &AttachmentErrorReason::QueueEditNonText
            )]
        );

        // 7. Queued items with non-text parts never project blank text when text is empty.
        let one_att_item = SessionQueuedItem {
            id: "q-att-1".to_owned(),
            placement: QueuePlacement::Queued,
            rpc_id: Some("metis:dev-1:att-3".to_owned()),
            content: vec![json!({
                "type": "file",
                "attachment": { "attachmentId": "sha256:f1", "name": "a.txt", "bytes": 10 }
            })],
        };
        let two_att_item = SessionQueuedItem {
            id: "q-att-2".to_owned(),
            placement: QueuePlacement::Steering,
            rpc_id: None,
            content: vec![
                json!({
                    "type": "file",
                    "attachment": { "attachmentId": "sha256:f2", "name": "b.txt", "bytes": 12 }
                }),
                json!({
                    "type": "image",
                    "attachment": {
                        "attachmentId": "sha256:i1",
                        "mediaType": "image/png",
                        "bytes": 70,
                        "width": 1,
                        "height": 1
                    }
                }),
            ],
        };
        send(
            &fixture,
            TransportEvent::StateObserved(SessionStateSnapshot {
                cursor: 2,
                active: true,
                running: true,
                queue: Some(vec![one_att_item.clone(), two_att_item.clone()]),
                pending_input: Vec::new(),
            }),
        );
        let queue_proj = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("queue projection");
        assert_eq!(
            queue_proj.queue,
            vec![
                QueueItemProjection {
                    id: "q-att-1".to_owned(),
                    text: "[1 attachment]".to_owned(),
                    has_attachments: true,
                    attachment_count: 1,
                },
                QueueItemProjection {
                    id: "q-att-2".to_owned(),
                    text: "[2 attachments]".to_owned(),
                    has_attachments: true,
                    attachment_count: 2,
                },
            ]
        );
        assert_eq!(
            fixture.bridge.borrow().host_queue(),
            &[one_att_item, two_att_item]
        );
    }

    #[test]
    fn attachment_send_parts_and_slash_command_attachments_route_through_record() {
        let mut fixture = fixture();
        connect(&fixture);
        send(&fixture, TransportEvent::FollowFrame(snapshot(&[], -1)));
        let projection = fixture
            .bridge
            .borrow_mut()
            .poll()
            .expect("snapshot projection");
        let generation = projection.generation;
        drain_refresh_commands(&mut fixture.commands);
        let key = session_key();

        // 1. `SendParts` fails closed while online with snapshot until model catalog is Ready.
        let file_parts = vec![PromptPart::File {
            receipt_id: "rcpt-42".to_owned(),
        }];
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .record(SessionIntent::SendParts {
                    session: key.clone(),
                    generation,
                    request_id: "metis:dev-1:pre-catalog".to_owned(),
                    parts: file_parts.clone(),
                    mode: PromptMode::Queue,
                }),
            EffectResult::Unavailable
        );

        offer_models(&fixture);
        assert!(fixture.bridge.borrow_mut().poll().is_some());

        // 2. Stale generation or foreign session is rejected.
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .record(SessionIntent::SendParts {
                    session: key.clone(),
                    generation: generation + 1,
                    request_id: "metis:dev-1:stale-gen".to_owned(),
                    parts: file_parts.clone(),
                    mode: PromptMode::Queue,
                }),
            EffectResult::Unavailable
        );

        // 3. Valid `SendParts` routes directly to `TransportCommand::PromptParts`.
        let mixed_parts = vec![
            PromptPart::Text("Check this screenshot".to_owned()),
            PromptPart::File {
                receipt_id: "rcpt-42".to_owned(),
            },
        ];
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .record(SessionIntent::SendParts {
                    session: key.clone(),
                    generation,
                    request_id: "metis:dev-1:parts-1".to_owned(),
                    parts: mixed_parts.clone(),
                    mode: PromptMode::Steer,
                }),
            EffectResult::PromptSubmitted
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::PromptParts {
                ref request_id,
                ref parts,
                mode: PromptMode::Steer,
            }) if request_id == "metis:dev-1:parts-1" && parts == &mixed_parts
        ));

        // 4. `ExecuteSlashCommand` with staged attachments forwards them verbatim.
        let cmd_attachments = vec![CommandSubmitAttachment::File {
            receipt_id: "rcpt-cmd-1".to_owned(),
        }];
        assert_eq!(
            fixture
                .bridge
                .borrow_mut()
                .record(SessionIntent::ExecuteSlashCommand {
                    session: key,
                    line: "/review".to_owned(),
                    attachments: cmd_attachments.clone(),
                }),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::ExecuteCommand {
                ref line,
                ref attachments,
                ..
            }) if line == "/review" && attachments == &cmd_attachments
        ));
    }

    #[test]
    fn diff_budget_git_diff_formats_budget_exceeded_error_cleanly() {
        let mut fixture = fixture();
        connect(&fixture);
        fixture.bridge.borrow_mut().poll();
        drain_refresh_commands(&mut fixture.commands);

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::GitDiff {
                    request_id: 21,
                    origin: session_key(),
                }
            ),
            EffectResult::Recorded
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::GitDiff { request_id: 21, .. })
        ));

        send(
            &fixture,
            TransportEvent::GitDiff {
                request_id: 21,
                result: Err(ClientError::Remote {
                    code: "git/budget-exceeded".to_owned(),
                    message: "Workspace diff exceeds the 512 KiB text budget.".to_owned(),
                    details: serde_json::json!({
                        "projectId": "project",
                        "operation": "diff",
                        "limitBytes": 524_288_u64,
                    }),
                }),
            },
        );
        fixture.bridge.borrow_mut().poll();

        let notices = fixture.bridge.borrow_mut().take_notices();
        assert_eq!(
            notices,
            vec![
                "Workspace diff exceeds the 512 KiB Host text limit. Inspect changed files individually."
                    .to_owned()
            ]
        );
        let diff = fixture
            .bridge
            .borrow_mut()
            .take_git_diff_result()
            .expect("budget GitDiffResult");
        assert_eq!(diff.request_id, 21);
        let formatted = diff.error_message().expect("formatted budget error");
        assert_eq!(formatted, notices[0]);
        assert!(!formatted.contains("Host git/diff request failed"));
        let err = diff.result.expect_err("budget error retained");
        assert_eq!(
            err.text_budget_error(),
            Some(TextBudgetError {
                limit_bytes: 524_288,
                actual_bytes: None,
                operation: Some("diff".to_owned()),
                path: None,
            })
        );

        let file_copy = text_budget_error_copy(&TextBudgetError {
            limit_bytes: 524_288,
            actual_bytes: Some(1_048_576),
            operation: None,
            path: Some("logs/output\n.txt".to_owned()),
        });
        assert!(file_copy.contains("logs/output .txt"));
        assert!(file_copy.contains("1 MiB"));
        assert!(file_copy.contains("512 KiB"));
        assert!(!file_copy.chars().any(char::is_control));
    }
}
