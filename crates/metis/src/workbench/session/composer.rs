use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    ops::Range,
    path::{Path, PathBuf},
    rc::Rc,
    sync::Arc,
};

use gpui_kit::{
    App, AppContext as _, ClipboardEntry, ClipboardItem, Context, Entity, ExternalPaths,
    FocusHandle, Focusable as _, ImageFormat, ObjectFit, PathPromptOptions, Render, RenderOnce,
    ScrollHandle, SharedString, Subscription, Task, WeakEntity, Window,
    assets::IconName as AssetIconName,
    base::{Button as BaseButton, Disableable as _, TestSupportExt as _},
    component::{
        Icon, IconName, Sizable as _,
        button::{Button, ButtonVariants as _},
        input::{
            Enter as InputEnter, Escape as InputEscape, Indent as InputIndent, InputEvent,
            MoveDown as InputMoveDown, MoveUp as InputMoveUp, Textarea, TextareaState,
        },
        label::Label,
        menu::{DropdownMenu as _, PopupMenu},
        spinner::Spinner,
    },
    div, img,
    prelude::*,
    px,
};

use metis::{
    client::{
        AttachmentErrorReason, CatalogModel, CatalogProviderFailure, ClientError,
        CommandDescriptor, CommandSubmitAttachment, FileReferenceCandidate, FileReferenceKind,
        ImageLimitsProjection, ModelRoute, ModelSelection, PERMISSION_PRESET_AUTO,
        PERMISSION_PRESET_CUSTOM, PERMISSION_PRESET_DANGER_FULL_ACCESS, PromptMode, PromptPart,
        QueuePlacement, SessionQueuedItem, UploadedAttachment, UserQuestionOutcome,
    },
    session_transport::HostConfigError,
};

use super::{
    ApprovalDecision, ApprovalDockItem, ApprovalState, CommandCatalogState, CommandCompletion,
    CommandOutcome, ConnectionState, EffectHandler, EffectResult, ExecutionState, FocusAnchor,
    HostQueueSnapshot, MainView, PermissionCatalogState, Region, RequestNonceGenerator,
    SessionCommandState, SessionIntent, SessionKey, SessionPermissionState, SessionProjection,
    StandaloneApprovalProjection, StatsInput, TimelineItem, ToolCallKey, ToolCallProjection,
    Workbench, approval_dock, attachment_image_format,
    host_bridge::{PromptReceipt, QueueUpdateError, attachment_error_copy},
    host_projection::{UserQuestionLifecycle, UserQuestionProjection},
    logical_id,
    question_dock::{self, QuestionDraftState},
    session_id,
};
use crate::workbench::{
    stats::{ContextSegmentKind, StatsProjection},
    theme::ResolvedTokens,
};

/// Upper bound for the independent Queue scroll region (ADR 0017) so long
/// Host queues scroll on their own while the Composer input card stays pinned.
const QUEUE_LIST_MAX_HEIGHT: f32 = 168.;
/// Minimum Queue scroll height when viewports or docks tighten the Composer budget.
const QUEUE_LIST_MIN_HEIGHT: f32 = 72.;
/// Reserved vertical budget for the pinned Composer input card + feedback row.
const COMPOSER_CARD_RESERVE_HEIGHT: f32 = 136.;
/// Cap tracked acknowledged submits per Session so long sessions stay bounded.
const ACKNOWLEDGED_SUBMIT_LIMIT: usize = 16;
/// Bounded vertical height for the Composer inline completion popover so the
/// timeline keeps `MIN_TIMELINE_HEIGHT` even at 1120×760 / 150% text scale.
const COMMAND_POPOVER_MAX_HEIGHT: f32 = 200.;
/// Minimum scroll viewport for the inline completion popover in compact windows.
const COMMAND_POPOVER_MIN_HEIGHT: f32 = 88.;
/// Minimum hit target height for clickable completion rows (A11Y-03 floor >= 24px).
const COMMAND_ROW_MIN_HEIGHT: f32 = 28.;
/// Minimum hit target height for compact inline command actions (Cancel / Retry).
const COMMAND_ACTION_MIN_HEIGHT: f32 = 24.;
/// Upper vertical bound for the draft attachment strip inside the Composer card (ADR 0017).
const ATTACHMENT_STRIP_MAX_HEIGHT: f32 = 104.;
/// Minimum vertical bound for the draft attachment strip when docks tighten the Composer budget.
const ATTACHMENT_STRIP_MIN_HEIGHT: f32 = 56.;
/// Compact vertical bound for the draft attachment strip when `ApprovalDock` + scaled text tighten
/// the Composer budget so `MIN_TIMELINE_HEIGHT` and `Stats` stay preserved.
const ATTACHMENT_STRIP_COMPACT_HEIGHT: f32 = 40.;
/// Compact max height for the Composer editor when `ApprovalDock` + attachments share a tight viewport.
const COMPOSER_EDITOR_COMPACT_HEIGHT: f32 = 38.;
/// Minimum hit target dimension for attachment actions (A11Y-03 floor >= 24px).
const ATTACHMENT_ACTION_MIN_HEIGHT: f32 = 24.;
/// Compact square thumbnail size for ready image chips in the draft strip.
const ATTACHMENT_THUMB_SIZE: f32 = 20.;
const MAX_ATTACHMENT_NAME_DISPLAY_BYTES: usize = 32;
const MAX_ATTACHMENT_ERROR_BYTES: usize = 160;
const MAX_COMMAND_NAME_BYTES: usize = 36;
const MAX_COMMAND_HINT_BYTES: usize = 32;
const MAX_COMMAND_DESC_BYTES: usize = 96;
const MAX_COMMAND_LINE_BYTES: usize = 96;
const MAX_COMMAND_ERROR_BYTES: usize = 160;
const MAX_FILE_REF_PATH_DISPLAY_BYTES: usize = 80;
const MAX_FILE_REF_ERROR_BYTES: usize = 160;
const SLASH_POPOVER_CONTEXT: &str = "ComposerSlashPopover";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CompletionTriggerKind {
    SlashCommand,
    FileReference { quoted: bool },
}

/// Active inline completion trigger parsed from the Composer draft, shared by
/// `/` slash commands and `@` / `@"` workspace file-reference mentions.
#[derive(Clone, Debug, Eq, PartialEq)]
struct CompletionTrigger {
    kind: CompletionTriggerKind,
    query: String,
    replace_range: Range<usize>,
}

/// Active `@` / `@"` workspace file-reference trigger parsed from the current
/// Composer line at the cursor byte offset.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct FileReferenceTrigger {
    pub(super) start_byte: usize,
    pub(super) end_byte: usize,
    pub(super) query: String,
    pub(super) quoted: bool,
}

/// Per-Session async state for `@` workspace file-reference completion.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(super) enum FileReferenceState {
    #[default]
    Idle,
    Loading {
        query: String,
        cached: Vec<FileReferenceCandidate>,
    },
    Ready {
        query: String,
        candidates: Vec<FileReferenceCandidate>,
    },
    Unsupported,
    Failed {
        query: String,
        message: String,
        cached: Vec<FileReferenceCandidate>,
    },
}

impl FileReferenceState {
    fn cached_candidates(&self) -> Vec<FileReferenceCandidate> {
        match self {
            Self::Idle | Self::Unsupported => Vec::new(),
            Self::Loading { cached, .. } | Self::Failed { cached, .. } => cached.clone(),
            Self::Ready { candidates, .. } => candidates.clone(),
        }
    }

    fn visible_candidates(&self) -> &[FileReferenceCandidate] {
        match self {
            Self::Ready { candidates, .. } => candidates.as_slice(),
            Self::Loading { cached, .. } | Self::Failed { cached, .. } => cached.as_slice(),
            Self::Idle | Self::Unsupported => &[],
        }
    }

    fn matches_query(&self, query: &str) -> bool {
        match self {
            Self::Loading { query: current, .. }
            | Self::Ready { query: current, .. }
            | Self::Failed { query: current, .. } => current == query,
            Self::Idle | Self::Unsupported => false,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum DraftAttachmentSource {
    Path(PathBuf),
    Bytes {
        bytes: Vec<u8>,
        media_type: Option<String>,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum DraftAttachmentStatus {
    Uploading,
    Ready(UploadedAttachment),
    Failed { message: String },
}

pub(super) struct DraftAttachment {
    pub(super) id: u64,
    pub(super) name: String,
    pub(super) source: DraftAttachmentSource,
    /// Safe raster image MIME (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) for images;
    /// `None` for raw files so Host stages them via the verbatim file upload path.
    pub(super) media_type: Option<String>,
    pub(super) source_bytes: u64,
    preview_image: Option<Arc<gpui_kit::Image>>,
    pub(super) status: DraftAttachmentStatus,
    upload_attempt: u64,
    upload_task: Option<Task<()>>,
}

impl DraftAttachment {
    fn is_image(&self) -> bool {
        matches!(
            self.status,
            DraftAttachmentStatus::Ready(UploadedAttachment::Image(_))
        ) || self.media_type.is_some()
    }

    fn display_bytes(&self) -> u64 {
        match &self.status {
            DraftAttachmentStatus::Ready(UploadedAttachment::Image(receipt)) => receipt.image.bytes,
            DraftAttachmentStatus::Ready(UploadedAttachment::File(receipt)) => receipt.file.bytes,
            DraftAttachmentStatus::Uploading | DraftAttachmentStatus::Failed { .. } => {
                self.source_bytes
            }
        }
    }

    fn image_media_type(&self) -> Option<&str> {
        match &self.status {
            DraftAttachmentStatus::Ready(UploadedAttachment::Image(receipt)) => {
                Some(receipt.image.media_type.as_str())
            }
            DraftAttachmentStatus::Ready(UploadedAttachment::File(_))
            | DraftAttachmentStatus::Uploading
            | DraftAttachmentStatus::Failed { .. } => self.media_type.as_deref(),
        }
    }

    fn receipt_id(&self) -> Option<&str> {
        match &self.status {
            DraftAttachmentStatus::Ready(uploaded) => Some(uploaded.receipt_id()),
            DraftAttachmentStatus::Uploading | DraftAttachmentStatus::Failed { .. } => None,
        }
    }

    fn is_active_for_limits(&self) -> bool {
        matches!(
            self.status,
            DraftAttachmentStatus::Uploading | DraftAttachmentStatus::Ready(_)
        )
    }
}

#[cfg(test)]
pub(super) type TestAttachmentUploader = Rc<
    dyn Fn(
        SessionKey,
        String,
        DraftAttachmentSource,
        Option<String>,
        &mut Context<Composer>,
    ) -> Task<Result<UploadedAttachment, HostConfigError>>,
>;

#[cfg(test)]
pub(super) type TestFileReferenceProvider = Rc<
    dyn Fn(
        SessionKey,
        String,
        &mut Context<Composer>,
    ) -> Task<Result<Vec<FileReferenceCandidate>, HostConfigError>>,
>;

struct ReadySubmitAttachment {
    id: u64,
    receipt_id: String,
    is_image: bool,
    media_type: Option<String>,
    bytes: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct SubmittedSlashDraft {
    raw_draft: String,
    trimmed_line: String,
    attachment_ids: Vec<u64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum SlashCommandFeedback {
    Error(String),
    Info(String),
}

impl SlashCommandFeedback {
    fn text(&self) -> &str {
        match self {
            Self::Error(text) | Self::Info(text) => text.as_str(),
        }
    }

    const fn is_error(&self) -> bool {
        matches!(self, Self::Error(_))
    }
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum StatsDomain {
    Activity,
    Usage,
    Context,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct PendingSubmit {
    request_id: String,
    text: String,
    attachment_ids: Vec<u64>,
    mode: PromptMode,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct AcknowledgedSubmit {
    request_id: String,
    text: String,
    mode: PromptMode,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct LostSubmitNotice {
    text: String,
    mode: PromptMode,
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum PendingQueueRemovalFocus {
    /// Focus the first surviving row in preference order (adjacent next, then
    /// previous), falling back to the Composer main input when the queue empties.
    PreferItems(Vec<String>),
    /// Focus the Composer main input once cleared items leave the queue.
    ComposerInput,
}

struct HostQueueRowState {
    id: String,
    placement: QueuePlacement,
    rpc_id: Option<String>,
    host_text: String,
    has_attachments: bool,
    attachment_count: usize,
    /// Baseline captured when local editing diverges from Host text (ADR 0023 Guardrail 2).
    edit_baseline: Option<String>,
    /// Set when `session/observeState` changes `host_text` while local edits are unsaved.
    remote_conflict: bool,
    /// Pending `session/updateQueue(Edit)` text awaiting Host confirmation or failure recovery.
    pending_edit_text: Option<String>,
    /// Set after an explicit local `Remove` / `Clear queue` so Host dropping the row
    /// does not falsely restore intentionally deleted text into the draft.
    removing: bool,
    input: Entity<TextareaState>,
    _input_subscription: Subscription,
}

impl HostQueueRowState {
    fn is_dirty(&self, cx: &App) -> bool {
        !self.has_attachments
            && self.edit_baseline.is_some()
            && self.input.read(cx).value().as_ref() != self.host_text.as_str()
    }
}

struct ComposerSession {
    input: Entity<TextareaState>,
    queue: Vec<HostQueueRowState>,
    queue_observed: bool,
    queue_paused: bool,
    queue_scroll: ScrollHandle,
    queue_focus: FocusHandle,
    menu_focus: FocusHandle,
    permission_focus: FocusHandle,
    stats_focus: BTreeMap<StatsDomain, FocusHandle>,
    approval_focus: FocusHandle,
    question_focus: FocusHandle,
    question_draft: Option<QuestionDraftState>,
    /// Authoritative Session model selection from Host projection; updated optimistically
    /// only after a `SelectModel` intent succeeds until the next projection confirms it.
    session_selection: Option<ModelSelection>,
    /// Last `modelSelection` value received from the Host projection so unrelated streaming
    /// updates do not flicker-overwrite a newly selected model before `model/selection` lands.
    last_host_selection: Option<ModelSelection>,
    /// Unacknowledged in-flight submit; reused on transport retry only when no
    /// `PromptAccepted` receipt arrived (ADR 0023 Guardrail 4).
    pending_submit: Option<PendingSubmit>,
    /// Unconfirmed failed submit eligible for transport retry with the same `request_id`
    /// while the user has not edited the draft text.
    retryable_submit: Option<PendingSubmit>,
    /// Submits that received `PromptAccepted` on a prior connection generation and have
    /// not yet been confirmed in the transcript; used to detect graceful-shutdown loss
    /// on reconnect and offer a resend that mints a brand-new `request_id`.
    acknowledged_submits: Vec<AcknowledgedSubmit>,
    /// Recovered prompt whose acknowledged Host queue entry vanished across reconnect
    /// without reaching the transcript; resending MUST allocate a new `request_id`.
    lost_submit: Option<LostSubmitNotice>,
    /// Queue item ids whose unsaved edits were already recovered into the draft when
    /// `observeState` dropped them, so a subsequent `session/queue-item-not-found` error
    /// preserves the draft-restored feedback notice.
    recently_recovered_queue_ids: BTreeSet<String>,
    last_generation: u64,
    /// Set on reconnect (`generation` advanced) until the first `observeState` snapshot
    /// arrives so Guardrail 4 can audit acknowledged submits even when `observeState`
    /// lands after the initial `$events` snapshot.
    pending_reconnect_audit: bool,
    /// Intended focus destination recorded on explicit local queue removal/clear;
    /// applied only when a row marked `removing == true` disappears in `observeState`.
    pending_removal_focus: Option<PendingQueueRemovalFocus>,
    /// Most recent settled slash-command completion delivered to this Session.
    last_slash_command_completion: Option<CommandCompletion>,
    /// Highlighted row index inside the active inline completion popover.
    slash_selected_index: usize,
    /// Exact draft string for which the completion popover was dismissed via `Escape`
    /// or submit, preventing re-opening until the user edits the draft.
    slash_popover_dismissed_for: Option<String>,
    /// Independent scroll state for the inline completion popover list.
    slash_popover_scroll: ScrollHandle,
    /// Most recently submitted slash-command draft awaiting Host settlement so
    /// `MatchedSuccess` clears only an unmodified draft.
    pending_slash_draft: Option<SubmittedSlashDraft>,
    /// Per-Session inline feedback for slash-command failures, cancellation, or offline blocks.
    slash_feedback: Option<SlashCommandFeedback>,
    /// Per-Session async query state for `@` workspace file-reference completion.
    file_ref_state: FileReferenceState,
    /// Monotonic sequence number used to discard stale async `fileReferences/list` responses.
    file_ref_request_seq: u64,
    /// Highlighted row index inside the active `@` file-reference popover.
    file_ref_selected_index: usize,
    /// Trigger anchor `(start_byte, query)` dismissed via `Escape`, staying hidden until edited.
    file_ref_dismissed_anchor: Option<(usize, String)>,
    /// Independent scroll state for the `@` file-reference popover list.
    file_ref_scroll: ScrollHandle,
    /// In-flight async task querying `fileReferences/list` for this Session.
    file_ref_task: Option<Task<()>>,
    /// Per-Session staged and in-flight draft attachments, preserved across Session switches.
    attachments: Vec<DraftAttachment>,
    /// Independent scroll state for the bounded draft attachment strip inside the Composer card.
    attachment_scroll: ScrollHandle,
    /// Per-Session inline feedback for attachment pre-flight limits or ingress rejections.
    attachment_feedback: Option<String>,
    open_stats: BTreeSet<StatsDomain>,
    _input_subscription: Subscription,
    _queue_focus_subscription: Subscription,
    _approval_focus_subscription: Subscription,
    _question_focus_subscription: Subscription,
}

impl ComposerSession {
    fn reset_slash_selection(&mut self) {
        self.slash_selected_index = 0;
        self.slash_popover_scroll
            .set_offset(gpui_kit::Point::default());
        self.slash_feedback = None;
    }

    fn reset_file_reference_transient(&mut self) {
        self.file_ref_selected_index = 0;
        self.file_ref_dismissed_anchor = None;
        self.file_ref_scroll.set_offset(gpui_kit::Point::default());
        if self.file_ref_task.take().is_some()
            || !matches!(
                self.file_ref_state,
                FileReferenceState::Idle | FileReferenceState::Unsupported
            )
        {
            self.file_ref_request_seq = self.file_ref_request_seq.wrapping_add(1);
        }
        if !matches!(self.file_ref_state, FileReferenceState::Unsupported) {
            self.file_ref_state = FileReferenceState::Idle;
        }
    }

    fn reset_file_reference_on_reconnect(&mut self) {
        if matches!(
            self.file_ref_state,
            FileReferenceState::Unsupported | FileReferenceState::Loading { .. }
        ) {
            self.file_ref_request_seq = self.file_ref_request_seq.wrapping_add(1);
            self.file_ref_task = None;
            self.file_ref_state = FileReferenceState::Idle;
        }
    }
}

type OpenChangeHandler = Rc<dyn Fn(&bool, &mut Window, &mut App)>;

pub(super) struct Composer {
    session: SessionKey,
    connection: ConnectionState,
    generation: u64,
    execution: ExecutionState,
    approval: Option<ToolCallProjection>,
    standalone_approval: Option<StandaloneApprovalProjection>,
    user_question: Option<UserQuestionProjection>,
    permission: SessionPermissionState,
    commands: SessionCommandState,
    image_limits: Option<ImageLimitsProjection>,
    models: Rc<Vec<CatalogModel>>,
    catalog_failures: Rc<Vec<CatalogProviderFailure>>,
    initial_selection: Option<ModelSelection>,
    loading_models: bool,
    prompt_pending: bool,
    stats: StatsInput,
    device_id: String,
    request_nonce: RequestNonceGenerator,
    next_attachment_id: u64,
    states: BTreeMap<SessionKey, ComposerSession>,
    feedback: Option<SharedString>,
    parent: WeakEntity<Workbench>,
    effects: EffectHandler,
    #[cfg(test)]
    attachment_uploader_override: Option<TestAttachmentUploader>,
    #[cfg(test)]
    file_reference_provider_override: Option<TestFileReferenceProvider>,
}

impl Composer {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        projection: &SessionProjection,
        user_question: Option<UserQuestionProjection>,
        host_queue: &HostQueueSnapshot,
        initial_draft: Option<&str>,
        device_id: String,
        request_nonce: RequestNonceGenerator,
        parent: WeakEntity<Workbench>,
        effects: EffectHandler,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        cx.bind_keys([gpui_kit::KeyBinding::new(
            "tab",
            AcceptSlashCompletion,
            Some(SLASH_POPOVER_CONTEXT),
        )]);
        let (approval, standalone_approval) = split_decision_surface(projection.decision_surface());
        let mut this = Self {
            session: projection.key.clone(),
            connection: projection.connection,
            generation: projection.generation,
            execution: projection.execution,
            approval,
            standalone_approval,
            user_question,
            permission: projection.permission.clone(),
            commands: projection.commands.clone(),
            image_limits: projection.image_limits.clone(),
            models: Rc::clone(&projection.models),
            catalog_failures: Rc::default(),
            initial_selection: projection.initial_selection.clone(),
            loading_models: projection.loading_models,
            prompt_pending: projection.prompt_pending,
            stats: projection.stats.clone(),
            device_id,
            request_nonce,
            next_attachment_id: 1,
            states: BTreeMap::new(),
            feedback: None,
            parent,
            effects,
            #[cfg(test)]
            attachment_uploader_override: None,
            #[cfg(test)]
            file_reference_provider_override: None,
        };
        this.ensure_state(projection, host_queue, initial_draft, window, cx);
        this.sync_question_draft(window, cx);
        this
    }

    pub(super) fn set_session(
        &mut self,
        projection: &SessionProjection,
        user_question: Option<UserQuestionProjection>,
        host_queue: &HostQueueSnapshot,
        initial_draft: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let switched = self.session != projection.key;
        if switched && let Some(previous) = self.states.get_mut(&self.session) {
            if previous.file_ref_task.take().is_some() {
                previous.file_ref_request_seq = previous.file_ref_request_seq.wrapping_add(1);
            }
            if matches!(previous.file_ref_state, FileReferenceState::Loading { .. }) {
                previous.file_ref_state = FileReferenceState::Idle;
            }
        }
        self.session = projection.key.clone();
        self.connection = projection.connection;
        self.generation = projection.generation;
        self.execution = projection.execution;
        let (approval, standalone_approval) = split_decision_surface(projection.decision_surface());
        self.approval = approval;
        self.standalone_approval = standalone_approval;
        self.user_question = user_question;
        self.permission = projection.permission.clone();
        self.commands = projection.commands.clone();
        self.image_limits.clone_from(&projection.image_limits);
        self.models.clone_from(&projection.models);
        self.initial_selection
            .clone_from(&projection.initial_selection);
        self.loading_models = projection.loading_models;
        self.prompt_pending = projection.prompt_pending;
        self.stats = projection.stats.clone();
        if switched {
            self.feedback = None;
        }
        let existed = self.states.contains_key(&projection.key);
        self.ensure_state(projection, host_queue, initial_draft, window, cx);
        if existed {
            self.sync_authoritative_state(projection, host_queue, window, cx);
        }
        self.sync_question_draft(window, cx);
        cx.notify();
    }

    pub(super) fn set_permission_state(
        &mut self,
        session: &SessionKey,
        permission: SessionPermissionState,
        cx: &mut Context<Self>,
    ) {
        if &self.session != session || self.permission == permission {
            return;
        }
        self.permission = permission;
        cx.notify();
    }

    pub(super) fn set_command_state(
        &mut self,
        session: &SessionKey,
        commands: SessionCommandState,
        cx: &mut Context<Self>,
    ) {
        if &self.session != session || self.commands == commands {
            return;
        }
        self.commands = commands;
        cx.notify();
    }

    /// Clear the Session's Composer draft when a confirmed slash command (such as
    /// a high-risk `/permission <preset>` dialog confirmation) completes and the
    /// user has not edited the draft in the meantime (`STA-06`).
    pub(super) fn clear_slash_draft_if_unmodified(
        &mut self,
        session: &SessionKey,
        submitted_line: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(session) else {
            return;
        };
        let expected_raw = state
            .pending_slash_draft
            .as_ref()
            .filter(|pending| pending.trimmed_line == submitted_line.trim())
            .map(|pending| pending.raw_draft.clone());
        if expected_raw.is_some() {
            state.pending_slash_draft = None;
        }
        let current_draft = state.input.read(cx).value().to_string();
        let unchanged = expected_raw
            .as_deref()
            .is_some_and(|raw| current_draft == raw)
            || current_draft == submitted_line;
        if unchanged {
            state
                .input
                .update(cx, |input, cx| input.set_value("", window, cx));
            state.slash_popover_dismissed_for = None;
            state.slash_selected_index = 0;
            state
                .slash_popover_scroll
                .set_offset(gpui_kit::Point::default());
            state.reset_file_reference_transient();
        }
        state.slash_feedback = None;
        if &self.session == session {
            cx.notify();
        }
    }

    /// Clear any tracked pending slash-command draft without modifying the input
    /// (e.g. when a high-risk `/permission <preset>` confirmation Dialog is cancelled).
    pub(super) fn clear_pending_slash_draft(&mut self, session: &SessionKey, submitted_line: &str) {
        if let Some(state) = self.states.get_mut(session)
            && state
                .pending_slash_draft
                .as_ref()
                .is_some_and(|pending| pending.trimmed_line == submitted_line.trim())
        {
            state.pending_slash_draft = None;
        }
    }

    /// Receive a settled slash-command completion for `session` from the live
    /// bridge or deterministic test harness without stealing focus (`STA-06`).
    pub(super) fn settle_slash_command(
        &mut self,
        session: &SessionKey,
        completion: &CommandCompletion,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(state) = self.states.get_mut(session) {
            state.last_slash_command_completion = Some(completion.clone());
            let matched_pending = state
                .pending_slash_draft
                .as_ref()
                .filter(|pending| pending.trimmed_line == completion.line.trim())
                .cloned();
            if matched_pending.is_some() {
                state.pending_slash_draft = None;
            }
            match &completion.outcome {
                CommandOutcome::MatchedSuccess { .. } => {
                    let current_draft = state.input.read(cx).value().to_string();
                    let unchanged = matched_pending
                        .as_ref()
                        .is_some_and(|pending| current_draft == pending.raw_draft)
                        || current_draft == completion.line;
                    if unchanged {
                        state
                            .input
                            .update(cx, |input, cx| input.set_value("", window, cx));
                        state.slash_popover_dismissed_for = None;
                        state.slash_selected_index = 0;
                        state.reset_file_reference_transient();
                        if let Some(pending) = matched_pending.as_ref()
                            && !pending.attachment_ids.is_empty()
                        {
                            state
                                .attachments
                                .retain(|att| !pending.attachment_ids.contains(&att.id));
                            if state.attachments.is_empty() {
                                state.attachment_feedback = None;
                            }
                        }
                    }
                    state.slash_feedback = None;
                }
                CommandOutcome::MatchedError { text, .. } => {
                    let bounded = sanitize_single_line(text, MAX_COMMAND_ERROR_BYTES);
                    let message = if bounded.is_empty() {
                        "Command failed on the Host. Edit the draft and try again.".to_owned()
                    } else {
                        bounded
                    };
                    state.slash_feedback = Some(SlashCommandFeedback::Error(message));
                }
                CommandOutcome::NotMatched => {
                    state.slash_feedback = Some(SlashCommandFeedback::Error(
                        "Unknown command. Type / to see available commands.".to_owned(),
                    ));
                }
                CommandOutcome::Cancelled => {
                    state.slash_feedback =
                        Some(SlashCommandFeedback::Info("Command cancelled.".to_owned()));
                }
                CommandOutcome::TransportError(error) => {
                    let bounded = sanitize_single_line(error, MAX_COMMAND_ERROR_BYTES);
                    let message = if bounded.is_empty() {
                        "Could not run command because the Host connection failed.".to_owned()
                    } else {
                        format!("Could not run command: {bounded}")
                    };
                    state.slash_feedback = Some(SlashCommandFeedback::Error(message));
                }
            }
        }
        if &self.session == session {
            cx.notify();
        }
    }

    #[cfg(test)]
    pub(super) fn last_slash_command_completion(
        &self,
        session: &SessionKey,
    ) -> Option<&CommandCompletion> {
        self.states
            .get(session)
            .and_then(|state| state.last_slash_command_completion.as_ref())
    }

    #[cfg(test)]
    pub(super) fn command_state(&self) -> &SessionCommandState {
        &self.commands
    }

    #[cfg(test)]
    pub(super) fn slash_feedback(&self) -> Option<&str> {
        self.states
            .get(&self.session)
            .and_then(|state| state.slash_feedback.as_ref())
            .map(SlashCommandFeedback::text)
    }

    #[cfg(test)]
    pub(super) fn slash_popover_scroll(&self) -> Option<&ScrollHandle> {
        self.states
            .get(&self.session)
            .map(|state| &state.slash_popover_scroll)
    }

    #[cfg(test)]
    pub(super) fn slash_selected_command_name(&self, cx: &App) -> Option<String> {
        let draft = self.current_draft(cx)?;
        let trigger = self.active_slash_trigger(&draft)?;
        self.highlighted_slash_command(&trigger.query)
            .map(|cmd| cmd.name)
    }

    #[cfg(test)]
    pub(super) fn set_file_reference_provider_for_test(
        &mut self,
        provider: TestFileReferenceProvider,
    ) {
        self.file_reference_provider_override = Some(provider);
    }

    #[cfg(test)]
    pub(super) fn set_file_reference_state_for_test(
        &mut self,
        file_ref_state: FileReferenceState,
        cx: &mut Context<Self>,
    ) {
        if let Some(state) = self.states.get_mut(&self.session) {
            state.file_ref_request_seq = state.file_ref_request_seq.wrapping_add(1);
            state.file_ref_task = None;
            state.file_ref_selected_index = 0;
            state.file_ref_dismissed_anchor = None;
            state.file_ref_scroll.set_offset(gpui_kit::Point::default());
            state.file_ref_state = file_ref_state;
        }
        cx.notify();
    }

    #[cfg(test)]
    pub(super) fn file_ref_state(&self) -> Option<&FileReferenceState> {
        self.states
            .get(&self.session)
            .map(|state| &state.file_ref_state)
    }

    #[cfg(test)]
    pub(super) fn file_ref_popover_scroll(&self) -> Option<&ScrollHandle> {
        self.states
            .get(&self.session)
            .map(|state| &state.file_ref_scroll)
    }

    #[cfg(test)]
    pub(super) fn file_ref_selected_candidate_path(&self, cx: &App) -> Option<String> {
        let (draft, cursor) = self.current_draft_and_cursor(cx)?;
        let _trigger = self.active_file_reference_trigger(&draft, cursor)?;
        self.highlighted_file_reference()
            .map(|candidate| candidate.path)
    }

    /// Synchronize authoritative Session `modelSelection`, Host queue rows,
    /// concurrent edit conflict detection (Guardrail 2), and reconnect loss
    /// detection (Guardrail 4) without stealing focus (`STA-06`).
    fn sync_authoritative_state(
        &mut self,
        projection: &SessionProjection,
        host_queue: &HostQueueSnapshot,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mut recovered_drafts: Vec<String> = Vec::new();
        let mut feedback_notice: Option<SharedString> = None;

        if let Some(state) = self.states.get_mut(&projection.key) {
            let reconnected = projection.connection == ConnectionState::Online
                && projection.generation > state.last_generation;
            if projection.connection == ConnectionState::Online {
                state.last_generation = projection.generation;
            }
            if reconnected {
                state.pending_reconnect_audit = true;
                state.reset_file_reference_on_reconnect();
                for attachment in &mut state.attachments {
                    if matches!(attachment.status, DraftAttachmentStatus::Uploading) {
                        attachment.upload_attempt = attachment.upload_attempt.saturating_add(1);
                        attachment.upload_task = None;
                        attachment.status = DraftAttachmentStatus::Failed {
                            message: "Connection reset during upload. Retry upload.".to_owned(),
                        };
                    }
                }
            }

            // Authoritative Session modelSelection sync (Guardrail 1): adopt any change
            // pushed by Host (including remote switches or fresh reconnect snapshots)
            // without reverting an in-flight local selection on unrelated stream chunks.
            if projection.initial_selection != state.last_host_selection
                || (reconnected && projection.initial_selection.is_some())
            {
                state
                    .last_host_selection
                    .clone_from(&projection.initial_selection);
                if projection.initial_selection.is_some() || self.models.is_empty() {
                    state
                        .session_selection
                        .clone_from(&projection.initial_selection);
                }
            } else if self.models.is_empty() {
                state.session_selection = None;
            }

            state.queue_observed = host_queue.observed;
            state.queue_paused = host_queue.paused;

            // Prune acknowledged submits that have landed in the transcript or are still in the Host queue.
            let queue_rpc_ids: BTreeSet<&str> = host_queue
                .items
                .iter()
                .filter_map(|item| item.rpc_id.as_deref())
                .collect();
            let transcript_user_texts: Vec<&str> = projection
                .items
                .iter()
                .filter_map(|item| match item {
                    TimelineItem::User { text, .. } => Some(text.as_ref()),
                    _ => None,
                })
                .collect();
            state
                .acknowledged_submits
                .retain(|acked| !transcript_user_texts.contains(&acked.text.as_str()));

            // Guardrail 4: on reconnect with an observed Host queue snapshot, any
            // acknowledged submit missing from BOTH the Host queue and the transcript
            // was dropped (e.g. graceful Host shutdown). Offer a resend that allocates
            // a brand-new `request_id` (never reusing the canceled `rpcId`).
            if state.pending_reconnect_audit && host_queue.observed {
                state.pending_reconnect_audit = false;
                if let Some(pos) = state.acknowledged_submits.iter().position(|acked| {
                    !queue_rpc_ids.contains(acked.request_id.as_str())
                        && !transcript_user_texts.contains(&acked.text.as_str())
                }) {
                    let lost = state.acknowledged_submits.remove(pos);
                    state.lost_submit = Some(LostSubmitNotice {
                        text: lost.text,
                        mode: lost.mode,
                    });
                    feedback_notice = Some(SharedString::new_static(
                        "A previously queued message was canceled while disconnected. Resend it with a new request.",
                    ));
                }
            }

            let is_current_session = self.session == projection.key;
            let (conflict_detected, removed_drafts) = Self::reconcile_queue_rows(
                &projection.key,
                is_current_session,
                state,
                &host_queue.items,
                &self.parent,
                window,
                cx,
            );
            recovered_drafts.extend(removed_drafts);
            if conflict_detected {
                feedback_notice = Some(SharedString::new_static(
                    "A queued message changed on another client while you were editing it. Keep your edit or discard it.",
                ));
            }
        }

        if !recovered_drafts.is_empty() {
            for text in &recovered_drafts {
                self.recover_text_into_draft(&projection.key, text, window, cx);
            }
            feedback_notice = Some(SharedString::new_static(
                "That queued message was claimed or removed before your edit saved. Your text was restored to the draft.",
            ));
        }

        if let Some(notice) = feedback_notice {
            self.feedback = Some(notice);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn reconcile_queue_rows(
        session: &SessionKey,
        is_current_session: bool,
        state: &mut ComposerSession,
        items: &[SessionQueuedItem],
        parent: &WeakEntity<Workbench>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (bool, Vec<String>) {
        let mut previous_by_id: HashMap<String, HostQueueRowState> = state
            .queue
            .drain(..)
            .map(|row| (row.id.clone(), row))
            .collect();

        let mut next_rows = Vec::with_capacity(items.len());
        let mut conflict_detected = false;
        for item in items {
            let remote_text = item.text();
            let has_attachments = item.has_non_text_parts();
            let attachment_count = item.non_text_part_count();
            if let Some(mut existing) = previous_by_id.remove(&item.id) {
                existing.placement = item.placement;
                existing.rpc_id.clone_from(&item.rpc_id);
                existing.has_attachments = has_attachments;
                existing.attachment_count = attachment_count;
                if has_attachments {
                    existing.edit_baseline = None;
                    existing.remote_conflict = false;
                    existing.pending_edit_text = None;
                }
                if existing.host_text != remote_text {
                    let current_local = existing.input.read(cx).value().to_string();
                    if has_attachments {
                        existing.host_text.clone_from(&remote_text);
                        existing.input.update(cx, |input, cx| {
                            input.set_value(remote_text, window, cx);
                        });
                    } else if existing.pending_edit_text.as_deref() == Some(remote_text.as_str())
                        || current_local == remote_text
                    {
                        existing.host_text = remote_text;
                        existing.edit_baseline = None;
                        existing.remote_conflict = false;
                        existing.pending_edit_text = None;
                    } else if existing.edit_baseline.is_some()
                        && current_local != existing.host_text
                    {
                        // Guardrail 2: Remote edit collided with unsaved local edits;
                        // keep user's text untouched and flag conflict.
                        existing.host_text = remote_text;
                        existing.remote_conflict = true;
                        existing.pending_edit_text = None;
                        conflict_detected = true;
                    } else {
                        existing.host_text.clone_from(&remote_text);
                        existing.edit_baseline = None;
                        existing.remote_conflict = false;
                        existing.pending_edit_text = None;
                        existing.input.update(cx, |input, cx| {
                            input.set_value(remote_text, window, cx);
                        });
                    }
                }
                next_rows.push(existing);
            } else {
                next_rows.push(Self::new_queue_row(
                    session,
                    item,
                    parent.clone(),
                    window,
                    cx,
                ));
            }
        }

        let mut recovered_drafts = Vec::new();
        let mut any_explicitly_removed = false;
        for (removed_id, mut removed) in previous_by_id {
            if removed.removing {
                any_explicitly_removed = true;
                continue;
            }
            let unsaved = removed.pending_edit_text.take().or_else(|| {
                removed
                    .is_dirty(cx)
                    .then(|| removed.input.read(cx).value().to_string())
            });
            if let Some(text) = unsaved
                && !text.trim().is_empty()
            {
                state.recently_recovered_queue_ids.insert(removed_id);
                recovered_drafts.push(text);
            }
        }

        state.queue = next_rows;
        if any_explicitly_removed {
            Self::apply_pending_removal_focus(
                session,
                is_current_session,
                state,
                parent,
                window,
                cx,
            );
        }
        (conflict_detected, recovered_drafts)
    }

    fn apply_pending_removal_focus(
        session: &SessionKey,
        is_current_session: bool,
        state: &mut ComposerSession,
        parent: &WeakEntity<Workbench>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(target) = state.pending_removal_focus.as_ref() else {
            return;
        };
        if !is_current_session {
            state.pending_removal_focus = None;
            return;
        }
        match target {
            PendingQueueRemovalFocus::PreferItems(preferred) => {
                let next_row = preferred
                    .iter()
                    .find_map(|id| {
                        state
                            .queue
                            .iter()
                            .find(|row| row.id == *id && !row.removing && !row.has_attachments)
                    })
                    .or_else(|| {
                        state
                            .queue
                            .iter()
                            .find(|row| !row.removing && !row.has_attachments)
                    });
                if let Some(row) = next_row {
                    let row_id = row.id.clone();
                    let focus = row.input.read(cx).focus_handle(cx);
                    focus.focus(window, cx);
                    state.pending_removal_focus = None;
                    let anchor =
                        FocusAnchor::new(MainView::Session(session.clone()), Region::Queue)
                            .with_item(row_id);
                    Self::defer_note_focus(parent, anchor, cx);
                } else if state.queue.is_empty() {
                    let focus = state.input.read(cx).focus_handle(cx);
                    focus.focus(window, cx);
                    state.pending_removal_focus = None;
                    let anchor =
                        FocusAnchor::new(MainView::Session(session.clone()), Region::Composer);
                    Self::defer_note_focus(parent, anchor, cx);
                }
            }
            PendingQueueRemovalFocus::ComposerInput => {
                if state.queue.is_empty() || state.queue.iter().all(|row| !row.removing) {
                    let focus = state.input.read(cx).focus_handle(cx);
                    focus.focus(window, cx);
                    state.pending_removal_focus = None;
                    let anchor =
                        FocusAnchor::new(MainView::Session(session.clone()), Region::Composer);
                    Self::defer_note_focus(parent, anchor, cx);
                }
            }
        }
    }

    fn defer_note_focus(
        parent: &WeakEntity<Workbench>,
        anchor: FocusAnchor,
        cx: &mut Context<Self>,
    ) {
        let parent = parent.clone();
        cx.defer(move |cx| {
            if let Some(parent) = parent.upgrade() {
                parent.update(cx, |parent, cx| parent.note_focus(anchor, cx));
            }
        });
    }

    pub(super) fn set_user_question(
        &mut self,
        session: &SessionKey,
        user_question: Option<UserQuestionProjection>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if &self.session != session {
            return;
        }
        self.user_question = user_question;
        self.sync_question_draft(window, cx);
        cx.notify();
    }

    fn sync_question_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(projection) = self.user_question.clone() else {
            if let Some(state) = self.states.get_mut(&self.session) {
                state.question_draft = None;
            }
            return;
        };
        let needs_new = self.states.get(&self.session).is_some_and(|state| {
            state
                .question_draft
                .as_ref()
                .is_none_or(|draft| draft.event_id != projection.event_id)
        });
        if needs_new {
            let draft = QuestionDraftState::new(&self.session, &projection, window, cx);
            if let Some(state) = self.states.get_mut(&self.session) {
                state.question_draft = Some(draft);
            }
        }
    }

    fn has_any_approval_dock(&self) -> bool {
        self.approval.is_some() || self.standalone_approval.is_some()
    }

    fn has_blocking_approval(&self) -> bool {
        self.approval.is_some()
            || self
                .standalone_approval
                .as_ref()
                .is_some_and(|item| item.state.is_active_blocking())
    }

    fn has_blocking_question(&self) -> bool {
        self.user_question
            .as_ref()
            .is_some_and(|question| question.lifecycle.blocks_composer())
    }

    fn new_queue_row(
        session: &SessionKey,
        item: &SessionQueuedItem,
        parent: WeakEntity<Workbench>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> HostQueueRowState {
        let text = item.text();
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(1, 4)
                .placeholder("Queued message")
                .default_value(text.clone())
        });
        let changed_session = session.clone();
        let changed_item_id = item.id.clone();
        let focused_session = session.clone();
        let focused_item_id = item.id.clone();
        let subscription = cx.subscribe(&input, move |this, input, event, cx| match event {
            InputEvent::Change => {
                let current_text = input.read(cx).value().to_string();
                if let Some(state) = this.states.get_mut(&changed_session)
                    && let Some(row) = state.queue.iter_mut().find(|row| row.id == changed_item_id)
                {
                    row.removing = false;
                    if current_text == row.host_text {
                        row.edit_baseline = None;
                        row.remote_conflict = false;
                    } else if row.edit_baseline.is_none() {
                        row.edit_baseline = Some(row.host_text.clone());
                    }
                }
                cx.notify();
            }
            InputEvent::Blur => cx.notify(),
            InputEvent::Focus => {
                let anchor =
                    FocusAnchor::new(MainView::Session(focused_session.clone()), Region::Queue)
                        .with_item(focused_item_id.clone());
                let parent = parent.clone();
                cx.defer(move |cx| {
                    if let Some(parent) = parent.upgrade() {
                        parent.update(cx, |parent, cx| parent.note_focus(anchor, cx));
                    }
                });
            }
            InputEvent::PressEnter { .. } => {}
        });
        HostQueueRowState {
            id: item.id.clone(),
            placement: item.placement,
            rpc_id: item.rpc_id.clone(),
            host_text: text,
            has_attachments: item.has_non_text_parts(),
            attachment_count: item.non_text_part_count(),
            edit_baseline: None,
            remote_conflict: false,
            pending_edit_text: None,
            removing: false,
            input,
            _input_subscription: subscription,
        }
    }

    fn queue_focus_scope(
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (FocusHandle, Subscription) {
        let focus = cx.focus_handle();
        let subscription = cx.on_focus_in(&focus, window, |this, window, cx| {
            let Some(state) = this.states.get(&this.session) else {
                return;
            };
            let focus = state.queue_focus.clone();
            if !focus.contains_focused(window, cx) {
                return;
            }
            let item_id = state.queue.iter().find_map(|item| {
                item.input
                    .read(cx)
                    .focus_handle(cx)
                    .contains_focused(window, cx)
                    .then(|| item.id.clone())
            });
            let mut anchor =
                FocusAnchor::new(MainView::Session(this.session.clone()), Region::Queue);
            if let Some(item_id) = item_id {
                anchor = anchor.with_item(item_id);
            }
            let parent = this.parent.clone();
            window.defer(cx, move |window, cx| {
                if !focus.contains_focused(window, cx) {
                    return;
                }
                if let Some(parent) = parent.upgrade() {
                    parent.update(cx, |parent, cx| parent.note_focus(anchor, cx));
                }
            });
        });
        (focus, subscription)
    }

    fn approval_focus_scope(
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (FocusHandle, Subscription) {
        let focus = cx.focus_handle();
        let subscription = cx.on_focus_in(&focus, window, |this, window, cx| {
            let Some(state) = this.states.get(&this.session) else {
                return;
            };
            let focus = state.approval_focus.clone();
            if !focus.contains_focused(window, cx) {
                return;
            }
            let Some(item_id) = this
                .approval
                .as_ref()
                .map(|call| call.key.call_id.clone())
                .or_else(|| {
                    this.standalone_approval
                        .as_ref()
                        .map(|item| ApprovalDockItem::Standalone(item.clone()).focus_item_id())
                })
            else {
                return;
            };
            let anchor =
                FocusAnchor::new(MainView::Session(this.session.clone()), Region::Approval)
                    .with_item(item_id);
            let parent = this.parent.clone();
            window.defer(cx, move |window, cx| {
                if !focus.contains_focused(window, cx) {
                    return;
                }
                if let Some(parent) = parent.upgrade() {
                    parent.update(cx, |parent, cx| parent.note_focus(anchor, cx));
                }
            });
        });
        (focus, subscription)
    }

    fn question_focus_scope(
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (FocusHandle, Subscription) {
        let focus = cx.focus_handle();
        let subscription = cx.on_focus_in(&focus, window, |this, window, cx| {
            let Some(state) = this.states.get(&this.session) else {
                return;
            };
            let focus = state.question_focus.clone();
            if !focus.contains_focused(window, cx) {
                return;
            }
            let Some(question) = this.user_question.as_ref() else {
                return;
            };
            let anchor =
                FocusAnchor::new(MainView::Session(this.session.clone()), Region::Question)
                    .with_item(question.event_id.clone());
            let parent = this.parent.clone();
            window.defer(cx, move |window, cx| {
                if !focus.contains_focused(window, cx) {
                    return;
                }
                if let Some(parent) = parent.upgrade() {
                    parent.update(cx, |parent, cx| parent.note_focus(anchor, cx));
                }
            });
        });
        (focus, subscription)
    }

    fn subscribe_draft_input(
        key: SessionKey,
        input: &Entity<TextareaState>,
        cx: &mut Context<Self>,
    ) -> Subscription {
        cx.subscribe(input, move |this, input, event, cx| match event {
            InputEvent::Change => {
                let (current_text, cursor) = {
                    let input_ref = input.read(cx);
                    (
                        input_ref.value().to_string(),
                        input_ref.selected_range().end,
                    )
                };
                if let Some(state) = this.states.get_mut(&key) {
                    // Modifying the draft invalidates transport-retry reuse so a new
                    // prompt text always receives a fresh `request_id` (Guardrail 4).
                    if state
                        .retryable_submit
                        .as_ref()
                        .is_some_and(|retry| retry.text != current_text)
                    {
                        state.retryable_submit = None;
                    }
                    if state.slash_popover_dismissed_for.as_deref() != Some(current_text.as_str()) {
                        state.slash_popover_dismissed_for = None;
                    }
                    state.reset_slash_selection();
                }
                if this.active_slash_trigger(&current_text).is_none() {
                    this.sync_file_reference_for_draft(&key, &current_text, cursor, cx);
                } else if let Some(state) = this.states.get_mut(&key) {
                    state.reset_file_reference_transient();
                }
                let parent = this.parent.clone();
                let session_id = key.session_id.clone();
                let draft_text = current_text;
                cx.defer(move |cx| {
                    if let Some(parent) = parent.upgrade() {
                        parent.update(cx, |parent, cx| {
                            parent.note_draft_changed(&session_id, &draft_text, cx);
                        });
                    }
                });
                cx.notify();
            }
            InputEvent::Blur => cx.notify(),
            InputEvent::Focus => {
                let anchor = FocusAnchor::new(MainView::Session(key.clone()), Region::Composer);
                let parent = this.parent.clone();
                cx.defer(move |cx| {
                    if let Some(parent) = parent.upgrade() {
                        parent.update(cx, |parent, cx| parent.note_focus(anchor, cx));
                    }
                });
            }
            InputEvent::PressEnter { .. } => {}
        })
    }

    fn ensure_state(
        &mut self,
        projection: &SessionProjection,
        host_queue: &HostQueueSnapshot,
        initial_draft: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.states.contains_key(&projection.key) {
            return;
        }
        let key = projection.key.clone();
        let seed_draft = initial_draft.unwrap_or_default().to_owned();
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 8)
                .placeholder("Message the agent")
                .default_value(seed_draft)
        });

        let input_subscription = Self::subscribe_draft_input(key.clone(), &input, cx);
        let (approval_focus, approval_focus_subscription) = Self::approval_focus_scope(window, cx);
        let (question_focus, question_focus_subscription) = Self::question_focus_scope(window, cx);
        let (queue_focus, queue_focus_subscription) = Self::queue_focus_scope(window, cx);

        let stats_focus = stats_focus_handles(cx);
        let queue = host_queue
            .items
            .iter()
            .map(|item| Self::new_queue_row(&key, item, self.parent.clone(), window, cx))
            .collect();
        self.states.insert(
            key,
            ComposerSession {
                input,
                queue,
                queue_observed: host_queue.observed,
                queue_paused: host_queue.paused,
                queue_scroll: ScrollHandle::new(),
                queue_focus,
                menu_focus: cx.focus_handle(),
                permission_focus: cx.focus_handle(),
                stats_focus,
                approval_focus,
                question_focus,
                question_draft: None,
                session_selection: projection.initial_selection.clone(),
                last_host_selection: projection.initial_selection.clone(),
                pending_submit: None,
                retryable_submit: None,
                acknowledged_submits: Vec::new(),
                lost_submit: None,
                recently_recovered_queue_ids: BTreeSet::new(),
                last_generation: projection.generation,
                pending_reconnect_audit: false,
                pending_removal_focus: None,
                last_slash_command_completion: None,
                slash_selected_index: 0,
                slash_popover_dismissed_for: None,
                slash_popover_scroll: ScrollHandle::new(),
                pending_slash_draft: None,
                slash_feedback: None,
                file_ref_state: FileReferenceState::Idle,
                file_ref_request_seq: 0,
                file_ref_selected_index: 0,
                file_ref_dismissed_anchor: None,
                file_ref_scroll: ScrollHandle::new(),
                file_ref_task: None,
                attachments: Vec::new(),
                attachment_scroll: ScrollHandle::new(),
                attachment_feedback: None,
                open_stats: BTreeSet::new(),
                _input_subscription: input_subscription,
                _queue_focus_subscription: queue_focus_subscription,
                _approval_focus_subscription: approval_focus_subscription,
                _question_focus_subscription: question_focus_subscription,
            },
        );
    }

    #[cfg(test)]
    pub(super) fn input_state(&self, _: &App) -> Entity<TextareaState> {
        self.states
            .get(&self.session)
            .expect("current Composer state")
            .input
            .clone()
    }

    #[cfg(test)]
    pub(super) fn queue_scroll(&self) -> Option<&ScrollHandle> {
        self.states
            .get(&self.session)
            .map(|state| &state.queue_scroll)
    }

    #[cfg(test)]
    pub(super) fn set_device_id_for_test(&mut self, device_id: impl Into<String>) {
        self.device_id = device_id.into();
    }

    pub(super) fn menu_focus(&self, _: &App) -> FocusHandle {
        self.states
            .get(&self.session)
            .expect("current Composer state")
            .menu_focus
            .clone()
    }

    pub(super) fn permission_focus(&self, _: &App) -> FocusHandle {
        self.states
            .get(&self.session)
            .expect("current Composer state")
            .permission_focus
            .clone()
    }

    pub(super) fn input_focus(&self, cx: &App) -> FocusHandle {
        self.states
            .get(&self.session)
            .expect("current Composer state")
            .input
            .read(cx)
            .focus_handle(cx)
    }

    pub(super) fn queue_focus(&self, item_id: Option<&str>, cx: &App) -> FocusHandle {
        let state = self
            .states
            .get(&self.session)
            .expect("current Composer state");
        let item = item_id
            .and_then(|item_id| state.queue.iter().find(|item| item.id == item_id))
            .or_else(|| item_id.and_then(|_| state.queue.first()));
        item.map_or_else(
            || state.queue_focus.clone(),
            |item| item.input.read(cx).focus_handle(cx),
        )
    }

    pub(super) fn approval_focus(&self, _: &App) -> FocusHandle {
        self.states
            .get(&self.session)
            .expect("current Composer state")
            .approval_focus
            .clone()
    }

    pub(super) fn approval_owns_focus(&self, window: &Window, cx: &App) -> bool {
        self.states
            .get(&self.session)
            .is_some_and(|state| state.approval_focus.contains_focused(window, cx))
    }

    pub(super) fn question_focus(&self, _: &App) -> FocusHandle {
        self.states
            .get(&self.session)
            .expect("current Composer state")
            .question_focus
            .clone()
    }

    pub(super) fn question_owns_focus(&self, window: &Window, cx: &App) -> bool {
        self.states
            .get(&self.session)
            .is_some_and(|state| state.question_focus.contains_focused(window, cx))
    }

    #[cfg(test)]
    pub(super) fn question_custom_input(&self, question_id: &str) -> Option<Entity<TextareaState>> {
        self.states
            .get(&self.session)?
            .question_draft
            .as_ref()?
            .answers
            .get(question_id)
            .map(|draft| draft.custom_input.clone())
    }

    #[cfg(test)]
    pub(super) fn question_body_scroll(&self) -> Option<&ScrollHandle> {
        self.states
            .get(&self.session)?
            .question_draft
            .as_ref()
            .map(|draft| &draft.body_scroll)
    }

    /// Whether any Composer-owned control currently owns native focus. Used to
    /// keep `Esc` from pulling focus out of a draft or Queue edit when it closes
    /// a rail that was opened earlier.
    pub(super) fn owns_focus(&self, window: &Window, cx: &App) -> bool {
        let Some(state) = self.states.get(&self.session) else {
            return false;
        };
        state.input.read(cx).focus_handle(cx).is_focused(window)
            || state.menu_focus.is_focused(window)
            || state.permission_focus.is_focused(window)
            || state.approval_focus.contains_focused(window, cx)
            || state.question_focus.contains_focused(window, cx)
            || state.queue_focus.is_focused(window)
            || state
                .stats_focus
                .values()
                .any(|focus| focus.is_focused(window))
            || state
                .queue
                .iter()
                .any(|item| item.input.read(cx).focus_handle(cx).is_focused(window))
    }

    #[cfg(test)]
    pub(super) fn queue_input(&self, item_id: &str, _: &App) -> Option<Entity<TextareaState>> {
        self.states
            .get(&self.session)?
            .queue
            .iter()
            .find_map(|item| (item.id == item_id).then(|| item.input.clone()))
    }

    /// Guardrail 5: classify a Host queue item's `rpcId` into `ThisDevice`,
    /// `OtherDevice`, or `Unknown` (when Host omitted `rpcId`).
    fn origin_for(&self, rpc_id: Option<&str>) -> QueueItemOrigin {
        let Some(rpc_id) = rpc_id else {
            return QueueItemOrigin::Unknown;
        };
        let prefix = self.device_request_prefix();
        if rpc_id.starts_with(&prefix) {
            QueueItemOrigin::ThisDevice
        } else {
            QueueItemOrigin::OtherDevice
        }
    }

    fn device_request_prefix(&self) -> String {
        format!("metis:{}:", self.device_id)
    }

    fn mint_request_id(&mut self) -> String {
        let nonce = (self.request_nonce)();
        format!("metis:{}:{nonce}", self.device_id)
    }

    fn preferred_selection(&self) -> Option<&ModelSelection> {
        self.states
            .get(&self.session)?
            .session_selection
            .as_ref()
            .or(self.initial_selection.as_ref())
    }

    fn current_selection(&self) -> Option<&ModelSelection> {
        self.preferred_selection()
            .filter(|selection| self.models.iter().any(|model| model.supports(selection)))
    }

    fn recover_text_into_draft(
        &mut self,
        session: &SessionKey,
        recovered: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(session) else {
            return;
        };
        let input = state.input.clone();
        let existing = input.read(cx).value().to_string();
        let combined = if existing.trim().is_empty() {
            recovered.to_owned()
        } else if existing.contains(recovered) {
            existing
        } else {
            format!("{existing}\n\n{recovered}")
        };
        state.retryable_submit = None;
        input.update(cx, |input, cx| input.set_value(combined, window, cx));
    }

    /// Populate `draft` into the target session's composer only when the draft is
    /// currently empty, and focus the composer input without overwriting user text.
    pub(super) fn prefill_draft_if_empty(
        &mut self,
        session: &SessionKey,
        draft: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(state) = self.states.get(session) else {
            return false;
        };
        let input = state.input.clone();
        let existing_empty = input.read(cx).value().trim().is_empty();
        input.update(cx, |input, cx| {
            if existing_empty {
                input.set_value(draft.to_owned(), window, cx);
            }
            input.focus(window, cx);
        });
        cx.notify();
        existing_empty
    }

    pub(super) fn settle_prompt(
        &mut self,
        receipt: &PromptReceipt,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(&receipt.session) else {
            return;
        };
        if let Some(pending) = state.pending_submit.take() {
            if pending.request_id == receipt.request_id {
                self.prompt_pending = false;
                if receipt.accepted {
                    state.retryable_submit = None;
                    if state.input.read(cx).value().as_ref() == pending.text {
                        state
                            .input
                            .update(cx, |input, cx| input.set_value("", window, cx));
                        state.reset_file_reference_transient();
                    }
                    if !pending.attachment_ids.is_empty() {
                        state
                            .attachments
                            .retain(|att| !pending.attachment_ids.contains(&att.id));
                        if state.attachments.is_empty() {
                            state.attachment_feedback = None;
                        }
                    }
                    if !pending.text.is_empty() {
                        state.acknowledged_submits.push(AcknowledgedSubmit {
                            request_id: pending.request_id,
                            text: pending.text,
                            mode: pending.mode,
                        });
                        if state.acknowledged_submits.len() > ACKNOWLEDGED_SUBMIT_LIMIT {
                            state.acknowledged_submits.remove(0);
                        }
                    }
                    if self.session == receipt.session {
                        self.feedback = None;
                    }
                } else {
                    // Guardrail 4: unconfirmed transport failure keeps the same `request_id`
                    // eligible for retry until the user edits the text or attachments. If the
                    // text is not in the draft (e.g. a failed resend of a lost prompt), restore
                    // the resend banner so the message cannot be lost.
                    let current_attachment_ids: Vec<u64> =
                        state.attachments.iter().map(|att| att.id).collect();
                    if state.input.read(cx).value().as_ref() == pending.text
                        && current_attachment_ids == pending.attachment_ids
                    {
                        state.retryable_submit = Some(pending);
                    } else if pending.attachment_ids.is_empty() {
                        state.lost_submit = Some(LostSubmitNotice {
                            text: pending.text,
                            mode: pending.mode,
                        });
                    }
                    if self.session == receipt.session {
                        self.feedback = Some(SharedString::new_static(
                            "The message could not be confirmed by the Host. Retry to resend without duplicating.",
                        ));
                    }
                }
            } else {
                // Unrelated receipt: preserve active pending submit.
                state.pending_submit = Some(pending);
            }
        }
        cx.notify();
    }

    /// Guardrail 2: handle structured `session/updateQueue` failures. When the Host
    /// reports `session/queue-item-not-found`, recover the unsaved edited text into
    /// the Composer draft with an actionable notice (`COPY-03`).
    pub(super) fn handle_queue_update_error(
        &mut self,
        error: &QueueUpdateError,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mut recovered: Option<String> = None;
        let mut already_recovered = false;
        if let Some(state) = self.states.get_mut(&error.session) {
            already_recovered = state.recently_recovered_queue_ids.remove(&error.item_id);
            if let Some(row) = state.queue.iter_mut().find(|row| row.id == error.item_id) {
                if error.is_item_not_found() {
                    recovered = row.pending_edit_text.take().or_else(|| {
                        row.is_dirty(cx)
                            .then(|| row.input.read(cx).value().to_string())
                    });
                    row.edit_baseline = None;
                    row.remote_conflict = false;
                } else {
                    row.pending_edit_text = None;
                    row.removing = false;
                }
            }
            if !state.queue.iter().any(|row| row.removing) {
                state.pending_removal_focus = None;
            }
        }
        if error.is_item_not_found() {
            if let Some(text) = recovered.filter(|text| !text.trim().is_empty()) {
                self.recover_text_into_draft(&error.session, &text, window, cx);
                if self.session == error.session {
                    self.feedback = Some(SharedString::new_static(
                        "That queued message was claimed or removed before your edit saved. Your text was restored to the draft.",
                    ));
                }
            } else if !already_recovered && self.session == error.session {
                self.feedback = Some(SharedString::new_static(
                    "That queued message was already claimed or removed on the Host.",
                ));
            }
        } else if self.session == error.session {
            self.feedback = Some(
                format!(
                    "Could not update queued message on the Host: {}. Try again when online.",
                    error.message
                )
                .into(),
            );
        }
        cx.notify();
    }

    fn save_queue_edit(&mut self, item_id: &str, cx: &mut Context<Self>) {
        if self.connection != ConnectionState::Online {
            self.feedback = Some(SharedString::new_static(
                "Offline: queued edits cannot be saved until reconnected.",
            ));
            cx.notify();
            return;
        }
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        let Some(row) = state.queue.iter_mut().find(|row| row.id == item_id) else {
            return;
        };
        if row.has_attachments {
            self.feedback = Some(SharedString::new_static(
                "Queued messages with attachments cannot be edited; cancel and resend instead.",
            ));
            cx.notify();
            return;
        }
        let text = row.input.read(cx).value().to_string();
        if text.trim().is_empty() {
            self.feedback = Some(SharedString::new_static(
                "Queued messages cannot be empty. Remove the item or add text before saving.",
            ));
            cx.notify();
            return;
        }
        let result = (self.effects.borrow_mut())(SessionIntent::EditQueued {
            session: self.session.clone(),
            generation: self.generation,
            item_id: item_id.to_owned(),
            text: text.clone(),
        });
        match result {
            EffectResult::Recorded | EffectResult::PromptSubmitted => {
                row.pending_edit_text = Some(text);
                row.remote_conflict = false;
                self.feedback = None;
            }
            EffectResult::Unavailable => {
                self.feedback = Some(SharedString::new_static(
                    "Could not save queued edit because the Host is unavailable. Your edit is preserved.",
                ));
            }
        }
        cx.notify();
    }

    fn discard_queue_edit(&mut self, item_id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        let Some(row) = state.queue.iter_mut().find(|row| row.id == item_id) else {
            return;
        };
        let latest = row.host_text.clone();
        row.edit_baseline = None;
        row.remote_conflict = false;
        row.pending_edit_text = None;
        row.input
            .update(cx, |input, cx| input.set_value(latest, window, cx));
        self.feedback = None;
        cx.notify();
    }

    pub(super) fn mark_queue_items_removing(&mut self, session: &SessionKey, item_ids: &[String]) {
        let Some(state) = self.states.get_mut(session) else {
            return;
        };
        for row in &mut state.queue {
            if item_ids.iter().any(|id| id == &row.id) {
                row.removing = true;
            }
        }
    }

    fn queue_focus_target_for_remove(
        &self,
        item_id: &str,
        window: &Window,
        cx: &App,
    ) -> Option<PendingQueueRemovalFocus> {
        let state = self.states.get(&self.session)?;
        let index = state.queue.iter().position(|row| row.id == item_id)?;
        let target_row_focused = state.queue[index]
            .input
            .read(cx)
            .focus_handle(cx)
            .contains_focused(window, cx);
        let other_row_focused = state.queue.iter().any(|row| {
            row.id != item_id
                && !row.removing
                && row
                    .input
                    .read(cx)
                    .focus_handle(cx)
                    .contains_focused(window, cx)
        });
        let queue_region_focused = state.queue_focus.contains_focused(window, cx);
        let anchored_in_queue = self.parent.upgrade().is_some_and(|parent| {
            parent
                .read(cx)
                .controller
                .as_ref()
                .is_some_and(|controller| controller.navigation.focus().region == Region::Queue)
        });
        let should_transfer = target_row_focused
            || (queue_region_focused && !other_row_focused)
            || (window.focused(cx).is_none() && anchored_in_queue);
        if !should_transfer {
            return None;
        }
        // Prefer the next surviving row, then previous rows in reverse order;
        // if no surviving rows remain, focus falls back to the Composer input.
        let mut preferred = Vec::with_capacity(state.queue.len().saturating_sub(1));
        for row in state.queue.iter().skip(index + 1) {
            if !row.removing {
                preferred.push(row.id.clone());
            }
        }
        for row in state.queue.iter().take(index).rev() {
            if !row.removing {
                preferred.push(row.id.clone());
            }
        }
        Some(PendingQueueRemovalFocus::PreferItems(preferred))
    }

    fn remove_queue_item(&mut self, item_id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.connection != ConnectionState::Online {
            self.feedback = Some(SharedString::new_static(
                "Offline: queued items cannot be removed until reconnected.",
            ));
            cx.notify();
            return;
        }
        let next_focus = self.queue_focus_target_for_remove(item_id, window, cx);
        let result = (self.effects.borrow_mut())(SessionIntent::RemoveQueued {
            session: self.session.clone(),
            generation: self.generation,
            item_id: item_id.to_owned(),
        });
        if result == EffectResult::Unavailable {
            self.feedback = Some(SharedString::new_static(
                "Could not remove queued message because the Host is unavailable.",
            ));
        } else {
            if let Some(state) = self.states.get_mut(&self.session)
                && let Some(row) = state.queue.iter_mut().find(|row| row.id == item_id)
            {
                row.removing = true;
                if let Some(target) = next_focus {
                    state.pending_removal_focus = Some(target);
                }
            }
            self.feedback = None;
        }
        cx.notify();
    }

    fn steer_queue_item(&mut self, item_id: &str, cx: &mut Context<Self>) {
        if self.connection != ConnectionState::Online || self.execution != ExecutionState::Running {
            return;
        }
        let eligible = self.states.get(&self.session).is_some_and(|state| {
            state
                .queue
                .iter()
                .any(|row| row.id == item_id && row.placement == QueuePlacement::Queued)
        });
        if !eligible {
            return;
        }
        let result = (self.effects.borrow_mut())(SessionIntent::SteerQueued {
            session: self.session.clone(),
            generation: self.generation,
            item_id: item_id.to_owned(),
        });
        if result == EffectResult::Unavailable {
            self.feedback = Some(SharedString::new_static(
                "Could not steer queued message because the Host is unavailable.",
            ));
        } else {
            self.feedback = None;
        }
        cx.notify();
    }

    fn clear_host_queue(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.connection != ConnectionState::Online {
            self.feedback = Some(SharedString::new_static(
                "Offline: queued items cannot be cleared until reconnected.",
            ));
            cx.notify();
            return;
        }
        let queue_owned_focus = self.states.get(&self.session).is_some_and(|state| {
            state.queue_focus.contains_focused(window, cx)
                || (window.focused(cx).is_none()
                    && self.parent.upgrade().is_some_and(|parent| {
                        parent
                            .read(cx)
                            .controller
                            .as_ref()
                            .is_some_and(|controller| {
                                controller.navigation.focus().region == Region::Queue
                            })
                    }))
        });
        let item_ids: Vec<String> = self.states.get(&self.session).map_or_default(|state| {
            // Prioritize residual Steering items first before regular Queued/Context items
            // (ADR 0023 Guardrail 3).
            state
                .queue
                .iter()
                .filter(|row| row.placement == QueuePlacement::Steering)
                .chain(
                    state
                        .queue
                        .iter()
                        .filter(|row| row.placement != QueuePlacement::Steering),
                )
                .map(|row| row.id.clone())
                .collect()
        });
        if item_ids.is_empty() {
            return;
        }
        let mut any_failed = false;
        let mut any_marked = false;
        for item_id in item_ids {
            let result = (self.effects.borrow_mut())(SessionIntent::RemoveQueued {
                session: self.session.clone(),
                generation: self.generation,
                item_id: item_id.clone(),
            });
            if result == EffectResult::Unavailable {
                any_failed = true;
            } else if let Some(state) = self.states.get_mut(&self.session)
                && let Some(row) = state.queue.iter_mut().find(|row| row.id == item_id)
            {
                row.removing = true;
                any_marked = true;
            }
        }
        if queue_owned_focus
            && any_marked
            && let Some(state) = self.states.get_mut(&self.session)
        {
            state.pending_removal_focus = Some(PendingQueueRemovalFocus::ComposerInput);
        }
        self.feedback = if any_failed {
            Some(SharedString::new_static(
                "Some queued messages could not be cleared because the Host is unavailable.",
            ))
        } else {
            None
        };
        cx.notify();
    }

    fn resend_lost_submit(&mut self, cx: &mut Context<Self>) {
        if self.connection != ConnectionState::Online || self.prompt_pending {
            return;
        }
        let Some(lost) = self
            .states
            .get_mut(&self.session)
            .and_then(|state| state.lost_submit.take())
        else {
            return;
        };
        // Guardrail 4: ALWAYS mint a brand-new `request_id` when resending a canceled item.
        let request_id = self.mint_request_id();
        let result = (self.effects.borrow_mut())(SessionIntent::Send {
            session: self.session.clone(),
            generation: self.generation,
            request_id: request_id.clone(),
            text: lost.text.clone(),
            mode: lost.mode,
        });
        match result {
            EffectResult::PromptSubmitted => {
                self.prompt_pending = true;
                if let Some(state) = self.states.get_mut(&self.session) {
                    state.pending_submit = Some(PendingSubmit {
                        request_id,
                        text: lost.text,
                        attachment_ids: Vec::new(),
                        mode: lost.mode,
                    });
                }
                self.feedback = Some(SharedString::new_static("Resending message to the Host…"));
            }
            EffectResult::Recorded => {
                self.feedback = None;
            }
            EffectResult::Unavailable => {
                if let Some(state) = self.states.get_mut(&self.session) {
                    state.lost_submit = Some(lost);
                }
                self.feedback = Some(SharedString::new_static(
                    "Could not resend message because the Host is unavailable.",
                ));
            }
        }
        cx.notify();
    }

    fn dismiss_lost_submit(&mut self, cx: &mut Context<Self>) {
        if let Some(state) = self.states.get_mut(&self.session) {
            state.lost_submit = None;
        }
        self.feedback = None;
        cx.notify();
    }

    pub(super) fn live_drafts(&self, cx: &App) -> Vec<(SessionKey, String)> {
        self.states
            .iter()
            .map(|(key, state)| (key.clone(), state.input.read(cx).value().to_string()))
            .collect()
    }

    pub(super) fn prune(&mut self, live: &BTreeSet<SessionKey>) {
        self.states.retain(|key, _| live.contains(key));
    }

    pub(super) fn show_notices(&mut self, notices: &[String], cx: &mut Context<Self>) {
        // When the Host reports expired/missing staged receipts (`FILE_NOT_STAGED`),
        // preserve all draft attachments and mark previously staged items retryable.
        let file_not_staged_copy = attachment_error_copy(&AttachmentErrorReason::FileNotStaged);
        if notices
            .iter()
            .any(|notice| notice == &file_not_staged_copy || notice.contains("no longer staged"))
            && let Some(state) = self.states.get_mut(&self.session)
        {
            for attachment in &mut state.attachments {
                if matches!(attachment.status, DraftAttachmentStatus::Ready(_)) {
                    attachment.status = DraftAttachmentStatus::Failed {
                        message: "Staged upload expired on the Host. Retry upload to re-stage."
                            .to_owned(),
                    };
                }
            }
            state.retryable_submit = None;
        }
        // A bridge batch is already bounded. Replace rather than append so a
        // repeatedly failing Host cannot grow Composer feedback without limit.
        self.feedback = Some(notices.join("\n").into());
        cx.notify();
    }

    #[cfg(test)]
    pub(super) fn set_catalog_failures(
        &mut self,
        failures: Vec<CatalogProviderFailure>,
        cx: &mut Context<Self>,
    ) {
        self.catalog_failures = Rc::new(failures);
        cx.notify();
    }

    #[cfg(test)]
    pub(super) fn feedback(&self) -> Option<String> {
        self.feedback.as_ref().map(ToString::to_string)
    }

    #[cfg(test)]
    pub(super) fn retained_session_count(&self) -> usize {
        self.states.len()
    }

    fn select_model(&mut self, route: &ModelRoute, cx: &mut Context<Self>) {
        let Some(model) = self.models.iter().find(|model| &model.route == route) else {
            return;
        };
        self.choose(
            ModelSelection {
                route: route.clone(),
                effort: model.default_effort.clone(),
            },
            cx,
        );
    }

    fn select_effort(&mut self, selection: &ModelSelection, cx: &mut Context<Self>) {
        if self
            .preferred_selection()
            .is_some_and(|current| current.route == selection.route)
            && self.models.iter().any(|model| model.supports(selection))
        {
            self.choose(selection.clone(), cx);
        }
    }

    fn choose(&mut self, selection: ModelSelection, cx: &mut Context<Self>) {
        if self.connection != ConnectionState::Online {
            self.feedback = Some(SharedString::new_static(
                "Offline: model selection cannot be changed until reconnected.",
            ));
            cx.notify();
            return;
        }
        let result = (self.effects.borrow_mut())(SessionIntent::SelectModel {
            session: self.session.clone(),
            generation: self.generation,
            selection: selection.clone(),
        });
        let queue_non_empty = self
            .states
            .get(&self.session)
            .is_some_and(|state| !state.queue.is_empty());
        match result {
            EffectResult::Recorded | EffectResult::PromptSubmitted => {
                if let Some(state) = self.states.get_mut(&self.session) {
                    state.session_selection = Some(selection);
                }
                // Guardrail 1: make cross-step / queued shared model impact explicit.
                self.feedback = if self.execution == ExecutionState::Running || queue_non_empty {
                    Some(SharedString::new_static(
                        "Model updated for the session; upcoming steps and queued messages will use it.",
                    ))
                } else {
                    None
                };
            }
            EffectResult::Unavailable => {
                self.feedback = Some(SharedString::new_static(
                    "Could not update the session model because the Host is unavailable.",
                ));
            }
        }
        cx.notify();
    }

    fn toggle_stats(&mut self, domain: StatsDomain, open: bool, cx: &mut Context<Self>) {
        if let Some(state) = self.states.get_mut(&self.session) {
            if open {
                state.open_stats.insert(domain);
            } else {
                state.open_stats.remove(&domain);
            }
            cx.notify();
        }
    }

    /// Forward a dock source request to the owning Workbench, which owns the
    /// timeline lookup and focus restoration.
    pub(super) fn reveal_tool_call(
        &mut self,
        call: &ToolCallKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(parent) = self.parent.upgrade() else {
            return;
        };
        parent.update(cx, |parent, cx| parent.reveal_tool_call(call, window, cx));
    }

    pub(super) fn on_question_custom_changed(
        &mut self,
        session: &SessionKey,
        event_id: &str,
        question_id: &str,
        is_single_select: bool,
        current_value: String,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(session) else {
            return;
        };
        let Some(draft) = state
            .question_draft
            .as_mut()
            .filter(|draft| draft.event_id == event_id)
        else {
            return;
        };
        if let Some(item_draft) = draft.answers.get_mut(question_id) {
            if item_draft.last_custom_text == current_value {
                return;
            }
            item_draft.last_custom_text = current_value;
            let non_empty = !item_draft.last_custom_text.trim().is_empty();
            if non_empty {
                item_draft.custom_active = true;
                item_draft.skipped = false;
                if is_single_select {
                    item_draft.selected.clear();
                }
            } else if !is_single_select {
                item_draft.custom_active = false;
            }
            cx.notify();
        }
    }

    pub(super) fn toggle_question_option(
        &mut self,
        question_id: &str,
        label: &str,
        multi_select: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        let Some(draft) = state.question_draft.as_mut() else {
            return;
        };
        let Some(item_draft) = draft.answers.get_mut(question_id) else {
            return;
        };
        item_draft.skipped = false;
        if multi_select {
            if let Some(pos) = item_draft
                .selected
                .iter()
                .position(|chosen| chosen == label)
            {
                item_draft.selected.remove(pos);
            } else {
                item_draft.selected.push(label.to_owned());
            }
        } else {
            item_draft.selected.clear();
            item_draft.selected.push(label.to_owned());
            item_draft.custom_active = false;
        }
        cx.notify();
    }

    pub(super) fn activate_question_other(
        &mut self,
        question_id: &str,
        multi_select: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        let Some(draft) = state.question_draft.as_mut() else {
            return;
        };
        let Some(item_draft) = draft.answers.get_mut(question_id) else {
            return;
        };
        item_draft.skipped = false;
        if multi_select {
            item_draft.custom_active = !item_draft.custom_active;
        } else {
            item_draft.selected.clear();
            item_draft.custom_active = true;
        }
        if item_draft.custom_active {
            item_draft
                .custom_input
                .read(cx)
                .focus_handle(cx)
                .focus(window, cx);
        }
        cx.notify();
    }

    pub(super) fn step_question(&mut self, delta: isize, cx: &mut Context<Self>) {
        let total = self
            .user_question
            .as_ref()
            .map_or(0, |question| question.questions.len());
        if total <= 1 {
            return;
        }
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        let Some(draft) = state.question_draft.as_mut() else {
            return;
        };
        let next = if delta < 0 {
            draft.current_step.saturating_sub(delta.unsigned_abs())
        } else {
            (draft.current_step + delta.unsigned_abs()).min(total - 1)
        };
        if next != draft.current_step {
            draft.current_step = next;
            draft.body_scroll.set_offset(gpui_kit::Point::default());
            cx.notify();
        }
    }

    pub(super) fn skip_question_step(
        &mut self,
        question_id: &str,
        is_last: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let custom_input = if let Some(state) = self.states.get_mut(&self.session)
            && let Some(draft) = state.question_draft.as_mut()
            && let Some(item_draft) = draft.answers.get_mut(question_id)
        {
            item_draft.selected.clear();
            item_draft.custom_active = false;
            item_draft.skipped = true;
            item_draft.last_custom_text.clear();
            Some(item_draft.custom_input.clone())
        } else {
            None
        };
        if let Some(input) = custom_input {
            input.update(cx, |input, cx| input.set_value("", window, cx));
        }
        if is_last {
            self.submit_user_question(window, cx);
        } else {
            self.step_question(1, cx);
        }
    }

    pub(super) fn ensure_plan_approve_selected(&mut self, question_id: &str, approve: &str) {
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        let Some(draft) = state.question_draft.as_mut() else {
            return;
        };
        let Some(item_draft) = draft.answers.get_mut(question_id) else {
            return;
        };
        item_draft.skipped = false;
        item_draft.custom_active = false;
        item_draft.selected.clear();
        item_draft.selected.push(approve.to_owned());
    }

    pub(super) fn choose_approval_question_option(
        &mut self,
        question_id: &str,
        value: &str,
        is_last: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.ensure_plan_approve_selected(question_id, value);
        if is_last {
            self.submit_user_question(window, cx);
        } else {
            self.step_question(1, cx);
        }
    }

    pub(super) fn submit_user_question(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(projection) = self.user_question.as_ref() else {
            return;
        };
        if self.connection != ConnectionState::Online || !projection.lifecycle.is_answerable() {
            return;
        }
        let Some(state) = self.states.get(&self.session) else {
            return;
        };
        let Some(draft) = state
            .question_draft
            .as_ref()
            .filter(|draft| draft.event_id == projection.event_id)
        else {
            return;
        };
        let answers = draft.build_answers(&projection.questions, cx);
        let event_id = projection.event_id.clone();
        self.dispatch_user_question_outcome(
            event_id,
            UserQuestionOutcome::Answered { answers },
            window,
            cx,
        );
    }

    pub(super) fn cancel_user_question(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(projection) = self.user_question.as_ref() else {
            return;
        };
        if self.connection != ConnectionState::Online || !projection.lifecycle.is_answerable() {
            return;
        }
        let event_id = projection.event_id.clone();
        self.dispatch_user_question_outcome(
            event_id,
            question_dock::cancelled_outcome(),
            window,
            cx,
        );
    }

    pub(super) fn delegate_user_question(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(projection) = self.user_question.as_ref() else {
            return;
        };
        if self.connection != ConnectionState::Online || !projection.lifecycle.is_answerable() {
            return;
        }
        let event_id = projection.event_id.clone();
        self.dispatch_user_question_outcome(event_id, UserQuestionOutcome::Delegate, window, cx);
    }

    fn dispatch_user_question_outcome(
        &mut self,
        event_id: String,
        outcome: UserQuestionOutcome,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(parent) = self.parent.upgrade() else {
            return;
        };
        if let Some(question) = self.user_question.as_mut()
            && question.event_id == event_id
        {
            if !question.lifecycle.is_answerable() {
                return;
            }
            question.lifecycle = UserQuestionLifecycle::Submitting;
        }
        let session = self.session.clone();
        window.defer(cx, move |window, cx| {
            let _ = parent.update(cx, |parent, cx| {
                parent.answer_user_question(&session, &event_id, outcome, window, cx)
            });
        });
        cx.notify();
    }

    pub(super) fn dismiss_user_question(
        &mut self,
        event_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(parent) = self.parent.upgrade() else {
            return;
        };
        let session = self.session.clone();
        let event_id = event_id.to_owned();
        window.defer(cx, move |window, cx| {
            let _ = parent.update(cx, |parent, cx| {
                parent.dismiss_settled_user_question(&session, &event_id, window, cx)
            });
        });
        cx.notify();
    }

    pub(super) fn decide(
        &mut self,
        call: ToolCallKey,
        decision: ApprovalDecision,
        expected_generation: u64,
        cx: &mut Context<Self>,
    ) {
        let is_current_pending = expected_generation == self.generation
            && call.session == self.session
            && self.approval.as_ref().is_some_and(|current| {
                current.key == call && matches!(current.approval, ApprovalState::Pending)
            });
        if self.connection != ConnectionState::Online || !is_current_pending {
            self.feedback = Some("Approval is stale or Offline; no decision was sent.".into());
            cx.notify();
            return;
        }
        let result = (self.effects.borrow_mut())(SessionIntent::Approval {
            call,
            decision,
            generation: self.generation,
        });
        self.feedback = Some(match result {
            EffectResult::Recorded => {
                "Approval intent recorded locally; Host acceptance and execution remain unknown."
                    .into()
            }
            EffectResult::Unavailable | EffectResult::PromptSubmitted => {
                "No Host connection is attached; the approval was not sent.".into()
            }
        });
        cx.notify();
    }

    pub(super) fn decide_standalone(
        &mut self,
        approval_id: String,
        decision: ApprovalDecision,
        expected_generation: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let is_current_pending = expected_generation == self.generation
            && self.standalone_approval.as_ref().is_some_and(|current| {
                current.approval_id == approval_id
                    && current.generation == expected_generation
                    && current.state.is_answerable()
            });
        if self.connection != ConnectionState::Online || !is_current_pending {
            self.feedback = Some("Approval is stale or Offline; no decision was sent.".into());
            cx.notify();
            return;
        }
        let session = self.session.clone();
        let result = (self.effects.borrow_mut())(SessionIntent::StandaloneApproval {
            session: session.clone(),
            approval_id,
            decision,
            generation: expected_generation,
        });
        self.feedback = Some(match result {
            EffectResult::Recorded => {
                "Approval intent recorded locally; Host acceptance and execution remain unknown."
                    .into()
            }
            EffectResult::Unavailable | EffectResult::PromptSubmitted => {
                "Approval could not be sent to the Host.".into()
            }
        });
        if let Some(parent) = self.parent.upgrade() {
            window.defer(cx, move |window, cx| {
                parent.update(cx, |parent, cx| {
                    parent.sync_host_session_if_dirty(&session, window, cx);
                });
            });
        }
        cx.notify();
    }

    pub(super) fn dismiss_standalone(
        &mut self,
        approval_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let is_dismissible = self.standalone_approval.as_ref().is_some_and(|current| {
            current.approval_id == approval_id && current.state.is_dismissible()
        });
        if !is_dismissible {
            return;
        }
        let session = self.session.clone();
        let approval_id = approval_id.to_owned();
        let result = (self.effects.borrow_mut())(SessionIntent::DismissStandaloneApproval {
            session: session.clone(),
            approval_id: approval_id.clone(),
        });
        if result == EffectResult::Recorded
            && let Some(parent) = self.parent.upgrade()
        {
            window.defer(cx, move |window, cx| {
                parent.update(cx, |parent, cx| {
                    parent.after_standalone_approval_dismissed(&session, &approval_id, window, cx);
                });
            });
        }
        cx.notify();
    }

    fn active_slash_trigger(&self, draft: &str) -> Option<CompletionTrigger> {
        if self.connection == ConnectionState::Online
            && matches!(self.commands.catalog, CommandCatalogState::Unsupported)
        {
            return None;
        }
        let trigger = parse_completion_trigger(draft, draft.len())?;
        if trigger.kind != CompletionTriggerKind::SlashCommand {
            return None;
        }
        let state = self.states.get(&self.session)?;
        if state.slash_popover_dismissed_for.as_deref() == Some(draft) {
            return None;
        }
        Some(trigger)
    }

    fn current_draft_and_cursor(&self, cx: &App) -> Option<(String, usize)> {
        self.states.get(&self.session).map(|state| {
            let input = state.input.read(cx);
            (input.value().to_string(), input.selected_range().end)
        })
    }

    fn active_file_reference_trigger(
        &self,
        draft: &str,
        cursor: usize,
    ) -> Option<FileReferenceTrigger> {
        if self.active_slash_trigger(draft).is_some() {
            return None;
        }
        let state = self.states.get(&self.session)?;
        if self.connection == ConnectionState::Online
            && matches!(state.file_ref_state, FileReferenceState::Unsupported)
        {
            return None;
        }
        let trigger = parse_completion_trigger(draft, cursor)?;
        let CompletionTriggerKind::FileReference { quoted } = trigger.kind else {
            return None;
        };
        let file_trigger = FileReferenceTrigger {
            start_byte: trigger.replace_range.start,
            end_byte: trigger.replace_range.end,
            query: trigger.query,
            quoted,
        };
        if state.file_ref_dismissed_anchor.as_ref()
            == Some(&(file_trigger.start_byte, file_trigger.query.clone()))
        {
            return None;
        }
        Some(file_trigger)
    }

    fn sync_file_reference_for_draft(
        &mut self,
        session: &SessionKey,
        draft: &str,
        cursor: usize,
        cx: &mut Context<Self>,
    ) {
        let Some(trigger) = parse_file_reference_trigger(draft, cursor) else {
            if let Some(state) = self.states.get_mut(session) {
                state.reset_file_reference_transient();
            }
            return;
        };
        let dismissed = self.states.get_mut(session).is_some_and(|state| {
            if state.file_ref_dismissed_anchor.as_ref()
                == Some(&(trigger.start_byte, trigger.query.clone()))
            {
                true
            } else {
                state.file_ref_dismissed_anchor = None;
                false
            }
        });
        if dismissed || self.connection != ConnectionState::Online || &self.session != session {
            return;
        }
        self.ensure_file_reference_query(session, trigger.query, false, cx);
    }

    fn ensure_file_reference_query(
        &mut self,
        session: &SessionKey,
        query: String,
        force: bool,
        cx: &mut Context<Self>,
    ) {
        if self.connection != ConnectionState::Online || &self.session != session {
            return;
        }
        let Some(request_seq) = self.states.get_mut(session).and_then(|state| {
            if !force
                && (matches!(state.file_ref_state, FileReferenceState::Unsupported)
                    || state.file_ref_state.matches_query(&query))
            {
                return None;
            }
            let cached = state.file_ref_state.cached_candidates();
            state.file_ref_request_seq = state.file_ref_request_seq.wrapping_add(1);
            state.file_ref_selected_index = 0;
            state.file_ref_scroll.set_offset(gpui_kit::Point::default());
            state.file_ref_state = FileReferenceState::Loading {
                query: query.clone(),
                cached,
            };
            Some(state.file_ref_request_seq)
        }) else {
            return;
        };

        let target_session = session.clone();
        let query_for_rpc = query;
        let task = cx.spawn(async move |this, cx| {
            let rpc_task = this.update(cx, |composer, cx| {
                composer.dispatch_file_reference_request(&target_session, &query_for_rpc, cx)
            });
            let Ok(Some(rpc_task)) = rpc_task else {
                return;
            };
            let outcome = rpc_task.await;
            let _ = this.update(cx, |composer, cx| {
                composer.finish_file_reference_query(
                    &target_session,
                    request_seq,
                    query_for_rpc,
                    outcome,
                    cx,
                );
            });
        });

        if let Some(state) = self.states.get_mut(session)
            && state.file_ref_request_seq == request_seq
        {
            state.file_ref_task = Some(task);
        }
    }

    fn dispatch_file_reference_request(
        &mut self,
        session: &SessionKey,
        query: &str,
        cx: &mut Context<Self>,
    ) -> Option<Task<Result<Vec<FileReferenceCandidate>, HostConfigError>>> {
        if self.connection != ConnectionState::Online || &self.session != session {
            return None;
        }

        #[cfg(test)]
        if let Some(provider) = self.file_reference_provider_override.clone() {
            return Some(provider(session.clone(), query.to_owned(), cx));
        }

        let parent = self.parent.upgrade()?;
        let session_id = session.session_id.clone();
        let query = query.to_owned();
        Some(parent.update(cx, |workbench, cx| {
            workbench.list_session_file_references(session_id, query, cx)
        }))
    }

    fn finish_file_reference_query(
        &mut self,
        session: &SessionKey,
        request_seq: u64,
        query: String,
        result: Result<Vec<FileReferenceCandidate>, HostConfigError>,
        cx: &mut Context<Self>,
    ) {
        if &self.session != session {
            return;
        }
        let Some(state) = self.states.get_mut(session) else {
            return;
        };
        if state.file_ref_request_seq != request_seq {
            return;
        }
        state.file_ref_task = None;
        match result {
            Ok(candidates) => {
                state.file_ref_selected_index = 0;
                state.file_ref_scroll.set_offset(gpui_kit::Point::default());
                state.file_ref_state = FileReferenceState::Ready { query, candidates };
            }
            Err(ref error) if error.is_endpoint_unsupported() => {
                state.file_ref_selected_index = 0;
                state.file_ref_state = FileReferenceState::Unsupported;
            }
            Err(error) => {
                let cached = state.file_ref_state.cached_candidates();
                state.file_ref_state = FileReferenceState::Failed {
                    query,
                    message: file_reference_error_copy(&error),
                    cached,
                };
            }
        }
        cx.notify();
    }

    fn retry_file_reference_query(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(input) = self.states.get(&self.session).map(|s| s.input.clone()) {
            input.update(cx, |input, cx| input.focus(window, cx));
        }
        let Some((draft, cursor)) = self.current_draft_and_cursor(cx) else {
            return;
        };
        let Some(trigger) = self.active_file_reference_trigger(&draft, cursor) else {
            return;
        };
        let session = self.session.clone();
        self.ensure_file_reference_query(&session, trigger.query, true, cx);
        cx.notify();
    }

    fn highlighted_file_reference(&self) -> Option<FileReferenceCandidate> {
        let state = self.states.get(&self.session)?;
        let candidates = state.file_ref_state.visible_candidates();
        if candidates.is_empty() {
            return None;
        }
        let selected_idx = state.file_ref_selected_index.min(candidates.len() - 1);
        Some(candidates[selected_idx].clone())
    }

    fn move_file_ref_selection(&mut self, forward: bool) -> bool {
        let Some(state) = self.states.get_mut(&self.session) else {
            return false;
        };
        let match_count = state.file_ref_state.visible_candidates().len();
        if match_count == 0 {
            return false;
        }
        let current = state.file_ref_selected_index.min(match_count - 1);
        let next = if forward {
            (current + 1) % match_count
        } else if current == 0 {
            match_count - 1
        } else {
            current - 1
        };
        state.file_ref_selected_index = next;
        state.file_ref_scroll.scroll_to_item(next);
        true
    }

    fn step_file_ref_popover(&mut self, forward: bool, cx: &mut Context<Self>) -> bool {
        if self.connection != ConnectionState::Online {
            return false;
        }
        let Some((draft, cursor)) = self.current_draft_and_cursor(cx) else {
            return false;
        };
        if self.active_file_reference_trigger(&draft, cursor).is_none() {
            return false;
        }
        if !self.move_file_ref_selection(forward) {
            return false;
        }
        cx.notify();
        true
    }

    fn dismiss_file_ref_popover(&mut self, cx: &mut Context<Self>) -> bool {
        let Some((draft, cursor)) = self.current_draft_and_cursor(cx) else {
            return false;
        };
        let Some(trigger) = self.active_file_reference_trigger(&draft, cursor) else {
            return false;
        };
        if let Some(state) = self.states.get_mut(&self.session) {
            state.file_ref_dismissed_anchor = Some((trigger.start_byte, trigger.query));
        }
        cx.notify();
        true
    }

    fn accept_file_reference_completion(
        &mut self,
        candidate: &FileReferenceCandidate,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((draft, cursor)) = self.current_draft_and_cursor(cx) else {
            return;
        };
        let Some(trigger) = self.active_file_reference_trigger(&draft, cursor) else {
            return;
        };
        let Some(input) = self
            .states
            .get(&self.session)
            .map(|state| state.input.clone())
        else {
            return;
        };
        if trigger.start_byte > trigger.end_byte || trigger.end_byte > draft.len() {
            return;
        }
        let preserved_cached = self
            .states
            .get(&self.session)
            .map_or_default(|state| state.file_ref_state.cached_candidates());
        let inserted = format_file_reference_insertion(candidate, trigger.quoted);
        let new_draft = format!(
            "{}{}{}",
            &draft[..trigger.start_byte],
            inserted,
            &draft[trigger.end_byte..]
        );
        let new_cursor = trigger.start_byte + inserted.len();
        if let Some(state) = self.states.get_mut(&self.session) {
            state.file_ref_selected_index = 0;
            state.file_ref_dismissed_anchor = None;
            state.file_ref_scroll.set_offset(gpui_kit::Point::default());
        }
        input.update(cx, |input, cx| {
            input.set_value(new_draft, window, cx);
            input.set_selected_range(new_cursor..new_cursor, cx);
            input.focus(window, cx);
        });
        let session = self.session.clone();
        match candidate.kind {
            FileReferenceKind::Directory => {
                let drill_query = ensure_trailing_slash(&candidate.path);
                if let Some(state) = self.states.get_mut(&session)
                    && matches!(state.file_ref_state, FileReferenceState::Idle)
                    && !preserved_cached.is_empty()
                {
                    state.file_ref_state = FileReferenceState::Ready {
                        query: trigger.query,
                        candidates: preserved_cached,
                    };
                }
                self.ensure_file_reference_query(&session, drill_query, false, cx);
            }
            FileReferenceKind::File => {
                if let Some(state) = self.states.get_mut(&session) {
                    state.reset_file_reference_transient();
                }
            }
        }
        cx.notify();
    }

    fn accept_highlighted_file_reference(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.connection != ConnectionState::Online {
            return false;
        }
        let Some((draft, cursor)) = self.current_draft_and_cursor(cx) else {
            return false;
        };
        if self.active_file_reference_trigger(&draft, cursor).is_none() {
            return false;
        }
        let Some(chosen) = self.highlighted_file_reference() else {
            return false;
        };
        self.accept_file_reference_completion(&chosen, window, cx);
        true
    }

    fn dismiss_completion_popover(&mut self, cx: &mut Context<Self>) -> bool {
        self.dismiss_slash_popover(cx) || self.dismiss_file_ref_popover(cx)
    }

    fn step_completion_popover(&mut self, forward: bool, cx: &mut Context<Self>) -> bool {
        self.step_slash_popover(forward, cx) || self.step_file_ref_popover(forward, cx)
    }

    fn accept_highlighted_completion(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        self.accept_highlighted_slash_command(window, cx)
            || self.accept_highlighted_file_reference(window, cx)
    }

    fn handle_completion_enter(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        self.accept_highlighted_file_reference(window, cx) || self.handle_slash_enter(window, cx)
    }

    fn is_slash_command_in_flight(&self, trimmed_line: &str) -> bool {
        self.commands
            .in_flight
            .iter()
            .any(|(_, line)| line.trim() == trimmed_line)
    }

    fn accept_slash_completion(
        &mut self,
        command: &CommandDescriptor,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        let sanitized_name = collapse_whitespace(&command.name);
        if sanitized_name.is_empty() {
            return;
        }
        let expects_args = command.input.is_some();
        let inserted = if expects_args {
            format!("/{sanitized_name} ")
        } else {
            format!("/{sanitized_name}")
        };
        // Adding a trailing space naturally closes the command-name trigger. For
        // argument-free commands, mark this exact string dismissed so the popover
        // closes immediately and the next Enter runs the command directly.
        state.slash_popover_dismissed_for = (!expects_args).then(|| inserted.clone());
        state.slash_selected_index = 0;
        state.slash_feedback = None;
        let input = state.input.clone();
        let end = inserted.len();
        input.update(cx, |input, cx| {
            input.set_value(inserted, window, cx);
            input.set_selected_range(end..end, cx);
            input.focus(window, cx);
        });
        cx.notify();
    }

    fn highlighted_slash_command(&self, query: &str) -> Option<CommandDescriptor> {
        let matches = filter_slash_commands(self.commands.descriptors(), query);
        if matches.is_empty() {
            return None;
        }
        let selected_idx = self
            .states
            .get(&self.session)
            .map_or(0, |state| state.slash_selected_index)
            .min(matches.len() - 1);
        Some(matches[selected_idx].clone())
    }

    fn move_slash_selection(&mut self, forward: bool, query: &str) -> bool {
        let match_count = filter_slash_commands(self.commands.descriptors(), query).len();
        if match_count == 0 {
            return false;
        }
        if let Some(state) = self.states.get_mut(&self.session) {
            let current = state.slash_selected_index.min(match_count - 1);
            let next = if forward {
                (current + 1) % match_count
            } else if current == 0 {
                match_count - 1
            } else {
                current - 1
            };
            state.slash_selected_index = next;
            state.slash_popover_scroll.scroll_to_item(next);
        }
        true
    }

    fn current_draft(&self, cx: &App) -> Option<String> {
        self.states
            .get(&self.session)
            .map(|state| state.input.read(cx).value().to_string())
    }

    fn dismiss_slash_popover(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(draft) = self.current_draft(cx) else {
            return false;
        };
        if self.active_slash_trigger(&draft).is_none() {
            return false;
        }
        if let Some(state) = self.states.get_mut(&self.session) {
            state.slash_popover_dismissed_for = Some(draft);
        }
        cx.notify();
        true
    }

    fn step_slash_popover(&mut self, forward: bool, cx: &mut Context<Self>) -> bool {
        if self.connection != ConnectionState::Online {
            return false;
        }
        let Some(draft) = self.current_draft(cx) else {
            return false;
        };
        let Some(trigger) = self.active_slash_trigger(&draft) else {
            return false;
        };
        if !self.move_slash_selection(forward, &trigger.query) {
            return false;
        }
        cx.notify();
        true
    }

    fn accept_highlighted_slash_command(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.connection != ConnectionState::Online {
            return false;
        }
        let Some(draft) = self.current_draft(cx) else {
            return false;
        };
        let Some(trigger) = self.active_slash_trigger(&draft) else {
            return false;
        };
        let Some(chosen) = self.highlighted_slash_command(&trigger.query) else {
            return false;
        };
        self.accept_slash_completion(&chosen, window, cx);
        true
    }

    fn handle_slash_enter(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(draft) = self.current_draft(cx) else {
            return false;
        };
        if !is_slash_command_draft(&draft) {
            return false;
        }
        if self.connection == ConnectionState::Online
            && let Some(trigger) = self.active_slash_trigger(&draft)
            && let Some(chosen) = self.highlighted_slash_command(&trigger.query)
            && !chosen.name.eq_ignore_ascii_case(&trigger.query)
        {
            self.accept_slash_completion(&chosen, window, cx);
            return true;
        }
        self.submit_slash_command(window, cx);
        true
    }

    fn handle_editor_key_down(
        &mut self,
        event: &gpui_kit::KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let modifiers = event.keystroke.modifiers;
        let no_modifiers = !modifiers.control
            && !modifiers.alt
            && !modifiers.platform
            && !modifiers.function
            && !modifiers.shift;
        let key = event.keystroke.key.as_str();

        if key == "escape" && self.dismiss_completion_popover(cx) {
            cx.stop_propagation();
            return;
        }
        if !no_modifiers {
            return;
        }
        let handled = match key {
            "up" => self.step_completion_popover(false, cx),
            "down" => self.step_completion_popover(true, cx),
            "tab" => self.accept_highlighted_completion(window, cx),
            "enter" => self.handle_completion_enter(window, cx),
            _ => false,
        };
        if handled {
            cx.stop_propagation();
        }
    }

    fn submit_slash_command(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((raw_draft, has_attachments)) = self.states.get(&self.session).map(|state| {
            (
                state.input.read(cx).value().to_string(),
                !state.attachments.is_empty(),
            )
        }) else {
            return;
        };
        let trimmed = raw_draft.trim().to_owned();
        if !trimmed.starts_with('/') {
            return;
        }
        if self.connection != ConnectionState::Online {
            if let Some(state) = self.states.get_mut(&self.session) {
                state.slash_feedback = Some(SlashCommandFeedback::Error(
                    "Host is offline — reconnect to run commands.".to_owned(),
                ));
            }
            cx.notify();
            return;
        }
        if self.is_slash_command_in_flight(&trimmed) {
            if let Some(state) = self.states.get_mut(&self.session) {
                state.slash_feedback = Some(SlashCommandFeedback::Info(
                    "Command is already running.".to_owned(),
                ));
            }
            cx.notify();
            return;
        }

        let (command_attachments, submitted_attachment_ids) = if has_attachments {
            match self.prepare_slash_command_attachments(&trimmed) {
                Ok(prepared) => prepared,
                Err(error_message) => {
                    if let Some(state) = self.states.get_mut(&self.session) {
                        state.slash_feedback = Some(SlashCommandFeedback::Error(error_message));
                    }
                    cx.notify();
                    return;
                }
            }
        } else {
            (Vec::new(), Vec::new())
        };

        let Some(return_focus) = self.states.get_mut(&self.session).map(|state| {
            state.pending_slash_draft = Some(SubmittedSlashDraft {
                raw_draft: raw_draft.clone(),
                trimmed_line: trimmed.clone(),
                attachment_ids: submitted_attachment_ids,
            });
            state.slash_feedback = None;
            state.slash_popover_dismissed_for = Some(raw_draft);
            state.input.read(cx).focus_handle(cx)
        }) else {
            return;
        };
        let session = self.session.clone();
        let parent = self.parent.clone();
        let composer = cx.weak_entity();
        let dispatched_line = trimmed;
        // Defer via `window.defer` so Workbench can sync command/permission state
        // back into Composer without re-entrantly borrowing `Composer`.
        window.defer(cx, move |window, cx| {
            let Some(parent) = parent.upgrade() else {
                return;
            };
            let result = parent.update(cx, |workbench, cx| {
                workbench.dispatch_slash_command_with_attachments(
                    &session,
                    dispatched_line.clone(),
                    command_attachments,
                    Some(return_focus),
                    window,
                    cx,
                )
            });
            if let Some(composer) = composer.upgrade() {
                composer.update(cx, |composer, cx| {
                    composer.on_slash_command_dispatched(&session, &dispatched_line, result, cx);
                });
            }
        });
        cx.notify();
    }

    fn prepare_slash_command_attachments(
        &self,
        trimmed: &str,
    ) -> Result<(Vec<CommandSubmitAttachment>, Vec<u64>), String> {
        let cmd_name = parse_slash_command_name(trimmed).unwrap_or("");
        let descriptor = self
            .commands
            .descriptors()
            .iter()
            .find(|cmd| cmd.name.eq_ignore_ascii_case(cmd_name));
        if !descriptor.is_some_and(CommandDescriptor::accepts_attachments) {
            let display_name = descriptor
                .map(|cmd| cmd.name.as_str())
                .filter(|name| !name.is_empty())
                .or_else(|| (!cmd_name.is_empty()).then_some(cmd_name))
                .unwrap_or("command");
            let safe_name = sanitize_attachment_text(display_name, MAX_COMMAND_NAME_BYTES);
            return Err(format!(
                "/{safe_name} does not accept attachments. Remove attachments to run it."
            ));
        }
        let Some(state) = self.states.get(&self.session) else {
            return Ok((Vec::new(), Vec::new()));
        };
        if state
            .attachments
            .iter()
            .any(|att| matches!(att.status, DraftAttachmentStatus::Uploading))
        {
            return Err("Wait for attachments to finish uploading.".to_owned());
        }
        if state
            .attachments
            .iter()
            .any(|att| matches!(att.status, DraftAttachmentStatus::Failed { .. }))
        {
            return Err("Retry or remove failed attachments before sending.".to_owned());
        }
        let mut command_attachments = Vec::new();
        let mut submitted_attachment_ids = Vec::new();
        for attachment in &state.attachments {
            if let Some(receipt_id) = attachment.receipt_id() {
                command_attachments.push(CommandSubmitAttachment::File {
                    receipt_id: receipt_id.to_owned(),
                });
                submitted_attachment_ids.push(attachment.id);
            }
        }
        Ok((command_attachments, submitted_attachment_ids))
    }

    fn on_slash_command_dispatched(
        &mut self,
        session: &SessionKey,
        line: &str,
        result: EffectResult,
        cx: &mut Context<Self>,
    ) {
        if result != EffectResult::Unavailable {
            return;
        }
        if let Some(state) = self.states.get_mut(session) {
            if state
                .pending_slash_draft
                .as_ref()
                .is_some_and(|pending| pending.trimmed_line == line)
            {
                state.pending_slash_draft = None;
            }
            let message = if self.connection == ConnectionState::Online {
                "Command could not be sent because the Host is unavailable."
            } else {
                "Host is offline — reconnect to run commands."
            };
            state.slash_feedback = Some(SlashCommandFeedback::Error(message.to_owned()));
        }
        if &self.session == session {
            cx.notify();
        }
    }

    fn cancel_slash_command(
        &mut self,
        request_id: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.connection != ConnectionState::Online {
            if let Some(state) = self.states.get_mut(&self.session) {
                state.slash_feedback = Some(SlashCommandFeedback::Error(
                    "Host is offline — reconnect to cancel commands.".to_owned(),
                ));
            }
            cx.notify();
            return;
        }
        let session = self.session.clone();
        let parent = self.parent.clone();
        window.defer(cx, move |_, cx| {
            if let Some(parent) = parent.upgrade() {
                parent.update(cx, |workbench, cx| {
                    let _ = workbench.cancel_slash_command_intent(&session, request_id, cx);
                });
            }
        });
        cx.notify();
    }

    fn refresh_slash_commands(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.connection != ConnectionState::Online {
            if let Some(state) = self.states.get_mut(&self.session) {
                state.slash_feedback = Some(SlashCommandFeedback::Error(
                    "Host is offline — reconnect to load commands.".to_owned(),
                ));
            }
            cx.notify();
            return;
        }
        let session = self.session.clone();
        let parent = self.parent.clone();
        window.defer(cx, move |_, cx| {
            if let Some(parent) = parent.upgrade() {
                parent.update(cx, |workbench, cx| {
                    let _ = workbench.refresh_slash_commands_intent(&session, cx);
                });
            }
        });
        cx.notify();
    }

    fn collect_ready_attachments_for_submit(
        &self,
    ) -> Result<Vec<ReadySubmitAttachment>, &'static str> {
        let Some(state) = self.states.get(&self.session) else {
            return Ok(Vec::new());
        };
        if state
            .attachments
            .iter()
            .any(|att| matches!(att.status, DraftAttachmentStatus::Uploading))
        {
            return Err("Wait for attachments to finish uploading.");
        }
        if state
            .attachments
            .iter()
            .any(|att| matches!(att.status, DraftAttachmentStatus::Failed { .. }))
        {
            return Err("Retry or remove failed attachments before sending.");
        }
        Ok(state
            .attachments
            .iter()
            .filter_map(|att| {
                att.receipt_id().map(|receipt_id| ReadySubmitAttachment {
                    id: att.id,
                    receipt_id: receipt_id.to_owned(),
                    is_image: att.is_image(),
                    media_type: att.image_media_type().map(str::to_owned),
                    bytes: att.display_bytes(),
                })
            })
            .collect())
    }

    fn submit_with_mode(&mut self, mode: PromptMode, window: &mut Window, cx: &mut Context<Self>) {
        let selection_valid = self.current_selection().is_some();
        let Some(state) = self.states.get(&self.session) else {
            return;
        };
        let text = state.input.read(cx).value().to_string();
        if is_slash_command_draft(&text) {
            self.submit_slash_command(window, cx);
            return;
        }
        if state.pending_submit.is_some() || self.prompt_pending {
            return;
        }
        let ready_attachments = match self.collect_ready_attachments_for_submit() {
            Ok(list) => list,
            Err(message) => {
                self.feedback = Some(message.into());
                cx.notify();
                return;
            }
        };
        let has_ready_attachments = !ready_attachments.is_empty();
        let readiness = if has_ready_attachments {
            DraftAttachmentReadiness::Ready
        } else {
            DraftAttachmentReadiness::None
        };
        let decision_pending = self.has_blocking_approval() || self.has_blocking_question();
        let action = primary_action_with_attachments(
            self.connection,
            self.execution,
            decision_pending,
            selection_valid,
            &text,
            readiness,
        );
        if action.is_none() {
            self.feedback = Some(if self.connection == ConnectionState::Offline {
                "Offline: Send and Queue are unavailable; the draft is preserved.".into()
            } else if text.trim().is_empty() && !has_ready_attachments {
                "Write a message before sending.".into()
            } else if self.models.is_empty() {
                "No available models. Configure a model provider and API key before sending.".into()
            } else {
                "Select an available Model and a valid Effort before sending.".into()
            });
            cx.notify();
            return;
        }
        if has_ready_attachments
            && let Err(error) = self.validate_ready_attachments_for_submit(&ready_attachments)
        {
            self.feedback = Some(error.into());
            cx.notify();
            return;
        }
        let attachment_ids: Vec<u64> = ready_attachments.iter().map(|att| att.id).collect();
        // Guardrail 4: reuse `request_id` ONLY when retrying an unconfirmed transport
        // failure with identical text, attachments, and mode; otherwise mint a fresh
        // `metis:<deviceId>:<seq>`.
        let reused_id = self
            .states
            .get(&self.session)
            .and_then(|state| state.retryable_submit.as_ref())
            .filter(|retry| {
                retry.text == text && retry.attachment_ids == attachment_ids && retry.mode == mode
            })
            .map(|retry| retry.request_id.clone());
        let request_id = reused_id.unwrap_or_else(|| self.mint_request_id());
        let result = if has_ready_attachments {
            self.dispatch_prompt_with_attachments(&request_id, &text, ready_attachments, mode, cx)
        } else {
            (self.effects.borrow_mut())(SessionIntent::Send {
                session: self.session.clone(),
                generation: self.generation,
                request_id: request_id.clone(),
                text: text.clone(),
                mode,
            })
        };
        self.finish_prompt_dispatch(
            result,
            request_id,
            text,
            attachment_ids,
            has_ready_attachments,
            mode,
            window,
            cx,
        );
        cx.notify();
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_prompt_dispatch(
        &mut self,
        result: EffectResult,
        request_id: String,
        text: String,
        attachment_ids: Vec<u64>,
        has_ready_attachments: bool,
        mode: PromptMode,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match result {
            EffectResult::PromptSubmitted => {
                self.prompt_pending = true;
                if let Some(state) = self.states.get_mut(&self.session) {
                    state.pending_submit = Some(PendingSubmit {
                        request_id,
                        text,
                        attachment_ids,
                        mode,
                    });
                }
                self.feedback = Some("Submitting to the Host…".into());
            }
            EffectResult::Recorded => {
                if has_ready_attachments && let Some(state) = self.states.get_mut(&self.session) {
                    state
                        .input
                        .update(cx, |input, cx| input.set_value("", window, cx));
                    state.reset_file_reference_transient();
                    state.attachments.clear();
                    state.attachment_feedback = None;
                    state.retryable_submit = None;
                }
                self.feedback = Some(
                    "Intent recorded locally; no Host acceptance or execution is claimed.".into(),
                );
            }
            EffectResult::Unavailable => {
                self.feedback =
                    Some("The prompt was not submitted; the draft is preserved.".into());
            }
        }
    }

    fn validate_ready_attachments_for_submit(
        &self,
        ready_attachments: &[ReadySubmitAttachment],
    ) -> Result<(), String> {
        let Some(limits) = self.image_limits.as_ref() else {
            return Ok(());
        };
        let mut ready_image_count = 0usize;
        let mut ready_image_bytes = 0u64;
        for att in ready_attachments.iter().filter(|att| att.is_image) {
            if !limits.media_types.is_empty()
                && let Some(media_type) = att.media_type.as_deref()
                && !limits
                    .media_types
                    .iter()
                    .any(|allowed| allowed.eq_ignore_ascii_case(media_type))
            {
                return Err(attachment_error_copy(
                    &AttachmentErrorReason::UnsupportedImageType,
                ));
            }
            if att.bytes > limits.max_image_bytes {
                return Err(format!(
                    "Image exceeds the {} limit.",
                    format_human_bytes(limits.max_image_bytes)
                ));
            }
            ready_image_count += 1;
            ready_image_bytes = ready_image_bytes.saturating_add(att.bytes);
        }
        if ready_image_count > limits.max_images_per_message {
            let max = limits.max_images_per_message;
            let noun = if max == 1 { "image" } else { "images" };
            return Err(format!("Up to {max} {noun} per message."));
        }
        if ready_image_bytes > limits.max_message_image_bytes {
            return Err(format!(
                "Total images exceed the {} message limit.",
                format_human_bytes(limits.max_message_image_bytes)
            ));
        }
        Ok(())
    }

    fn dispatch_prompt_with_attachments(
        &self,
        request_id: &str,
        text: &str,
        ready_attachments: Vec<ReadySubmitAttachment>,
        mode: PromptMode,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        let mut parts = Vec::with_capacity(ready_attachments.len() + 1);
        if !text.trim().is_empty() {
            parts.push(PromptPart::Text(text.to_owned()));
        }
        for att in ready_attachments {
            parts.push(PromptPart::File {
                receipt_id: att.receipt_id,
            });
        }
        if let Some(parent) = self.parent.upgrade() {
            let session = self.session.clone();
            let generation = self.generation;
            let request_id_arg = request_id.to_owned();
            parent.update(cx, |workbench, cx| {
                workbench.dispatch_prompt_parts(
                    &session,
                    generation,
                    request_id_arg,
                    parts,
                    mode,
                    cx,
                )
            })
        } else {
            (self.effects.borrow_mut())(SessionIntent::SendParts {
                session: self.session.clone(),
                generation: self.generation,
                request_id: request_id.to_owned(),
                parts,
                mode,
            })
        }
    }

    pub(super) fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.submit_with_mode(PromptMode::Queue, window, cx);
    }

    fn steer_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.execution != ExecutionState::Running {
            return;
        }
        self.submit_with_mode(PromptMode::Steer, window, cx);
    }

    fn alloc_attachment_id(&mut self) -> u64 {
        let id = self.next_attachment_id;
        self.next_attachment_id = self.next_attachment_id.saturating_add(1);
        id
    }

    fn open_file_picker(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        if self.connection != ConnectionState::Online {
            if let Some(state) = self.states.get_mut(&self.session) {
                state.attachment_feedback =
                    Some("Host is offline — reconnect to attach files.".to_owned());
            }
            cx.notify();
            return;
        }
        let target_session = self.session.clone();
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Attach files or images".into()),
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = receiver.await {
                let _ = this.update(cx, |composer, cx| {
                    if composer.session != target_session {
                        return;
                    }
                    composer.attach_paths_for_session(&target_session, &paths, cx);
                });
            }
        })
        .detach();
    }

    pub(super) fn handle_external_paths_drop(
        &mut self,
        paths: &ExternalPaths,
        cx: &mut Context<Self>,
    ) {
        let target_session = self.session.clone();
        self.attach_paths_for_session(&target_session, paths.paths(), cx);
    }

    pub(super) fn handle_clipboard_paste(
        &mut self,
        item: &ClipboardItem,
        cx: &mut Context<Self>,
    ) -> bool {
        let has_attachment_entry = item.entries().iter().any(|entry| {
            matches!(
                entry,
                ClipboardEntry::Image(_) | ClipboardEntry::ExternalPaths(_)
            )
        });
        if !has_attachment_entry {
            return false;
        }
        let target_session = self.session.clone();
        if self.connection != ConnectionState::Online {
            if let Some(state) = self.states.get_mut(&target_session) {
                state.attachment_feedback =
                    Some("Host is offline — reconnect to attach files.".to_owned());
            }
            cx.notify();
            return true;
        }
        for entry in item.entries() {
            match entry {
                ClipboardEntry::Image(image) => {
                    let _ = self.attach_clipboard_image_for_session(&target_session, image, cx);
                }
                ClipboardEntry::ExternalPaths(paths) => {
                    self.attach_paths_for_session(&target_session, paths.paths(), cx);
                }
                ClipboardEntry::String(_) => {}
            }
        }
        true
    }

    fn attach_paths_for_session(
        &mut self,
        session: &SessionKey,
        paths: &[PathBuf],
        cx: &mut Context<Self>,
    ) {
        if paths.is_empty() {
            return;
        }
        if self.connection != ConnectionState::Online {
            if let Some(state) = self.states.get_mut(session) {
                state.attachment_feedback =
                    Some("Host is offline — reconnect to attach files.".to_owned());
            }
            cx.notify();
            return;
        }
        let mut first_error: Option<String> = None;
        for path in paths {
            if let Err(err) = self.attach_single_path_for_session(session, path.clone(), cx)
                && first_error.is_none()
            {
                first_error = Some(err);
            }
        }
        if let Some(err) = first_error
            && let Some(state) = self.states.get_mut(session)
        {
            state.attachment_feedback = Some(err);
        }
        cx.notify();
    }

    #[cfg(test)]
    pub(super) fn attach_file_path(
        &mut self,
        path: PathBuf,
        cx: &mut Context<Self>,
    ) -> Option<u64> {
        let session = self.session.clone();
        match self.attach_single_path_for_session(&session, path, cx) {
            Ok(id) => {
                cx.notify();
                Some(id)
            }
            Err(err) => {
                if let Some(state) = self.states.get_mut(&session) {
                    state.attachment_feedback = Some(err);
                }
                cx.notify();
                None
            }
        }
    }

    fn attach_single_path_for_session(
        &mut self,
        session: &SessionKey,
        path: PathBuf,
        cx: &mut Context<Self>,
    ) -> Result<u64, String> {
        if self.connection != ConnectionState::Online {
            return Err("Host is offline — reconnect to attach files.".to_owned());
        }
        if !self.states.contains_key(session) {
            return Err("Session is no longer active.".to_owned());
        }
        let raw_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("attachment");
        let name = sanitize_attachment_name(raw_name);
        let metadata = std::fs::metadata(&path).map_err(|err| {
            format!(
                "Could not read {name}: {}",
                sanitize_attachment_text(&err.to_string(), MAX_ATTACHMENT_ERROR_BYTES)
            )
        })?;
        if metadata.is_dir() {
            return Err("Folders cannot be attached. Choose individual files instead.".to_owned());
        }
        let source_bytes = metadata.len();
        // Safe raster extensions (PNG/JPEG/WebP/GIF) upload with image mediaType and pre-flight
        // imageLimits validation; non-raster files (including SVG) upload as verbatim raw files.
        let media_type = detect_image_media_type_from_path(&path).map(str::to_owned);
        if let Some(mt) = media_type.as_deref() {
            if source_bytes == 0 {
                return Err(attachment_error_copy(&AttachmentErrorReason::InvalidImage));
            }
            self.validate_image_against_limits(session, mt, source_bytes, None)?;
        }
        let id = self.alloc_attachment_id();
        let draft = DraftAttachment {
            id,
            name,
            source: DraftAttachmentSource::Path(path),
            media_type,
            source_bytes,
            preview_image: None,
            status: DraftAttachmentStatus::Uploading,
            upload_attempt: 0,
            upload_task: None,
        };
        if let Some(state) = self.states.get_mut(session) {
            state.attachment_feedback = None;
            state.retryable_submit = None;
            state.attachments.push(draft);
        }
        self.start_attachment_upload(session, id, cx);
        Ok(id)
    }

    #[cfg(test)]
    pub(super) fn attach_bytes(
        &mut self,
        name: &str,
        bytes: Vec<u8>,
        media_type: Option<String>,
        cx: &mut Context<Self>,
    ) -> Option<u64> {
        let session = self.session.clone();
        match self.attach_bytes_for_session(&session, name, bytes, media_type, cx) {
            Ok(id) => {
                cx.notify();
                Some(id)
            }
            Err(err) => {
                if let Some(state) = self.states.get_mut(&session) {
                    state.attachment_feedback = Some(err);
                }
                cx.notify();
                None
            }
        }
    }

    fn attach_bytes_for_session(
        &mut self,
        session: &SessionKey,
        name: &str,
        bytes: Vec<u8>,
        media_type: Option<String>,
        cx: &mut Context<Self>,
    ) -> Result<u64, String> {
        if self.connection != ConnectionState::Online {
            return Err("Host is offline — reconnect to attach files.".to_owned());
        }
        if !self.states.contains_key(session) {
            return Err("Session is no longer active.".to_owned());
        }
        let sanitized_name = sanitize_attachment_name(name);
        let source_bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        let normalized_media_type = media_type
            .map(|mt| mt.trim().to_ascii_lowercase())
            .filter(|mt| !mt.is_empty());
        let mut preview_image = None;
        if let Some(mt) = normalized_media_type.as_deref()
            && mt.starts_with("image/")
        {
            let Some(format) = attachment_image_format(mt) else {
                return Err(attachment_error_copy(
                    &AttachmentErrorReason::UnsupportedImageType,
                ));
            };
            if source_bytes == 0 {
                return Err(attachment_error_copy(&AttachmentErrorReason::InvalidImage));
            }
            self.validate_image_against_limits(session, mt, source_bytes, None)?;
            preview_image = Some(Arc::new(gpui_kit::Image::from_bytes(format, bytes.clone())));
        }
        let id = self.alloc_attachment_id();
        let draft = DraftAttachment {
            id,
            name: sanitized_name,
            source: DraftAttachmentSource::Bytes {
                bytes,
                media_type: normalized_media_type.clone(),
            },
            media_type: normalized_media_type,
            source_bytes,
            preview_image,
            status: DraftAttachmentStatus::Uploading,
            upload_attempt: 0,
            upload_task: None,
        };
        if let Some(state) = self.states.get_mut(session) {
            state.attachment_feedback = None;
            state.retryable_submit = None;
            state.attachments.push(draft);
        }
        self.start_attachment_upload(session, id, cx);
        Ok(id)
    }

    #[cfg(test)]
    pub(super) fn attach_clipboard_image(
        &mut self,
        image: &gpui_kit::Image,
        cx: &mut Context<Self>,
    ) -> Option<u64> {
        let session = self.session.clone();
        self.attach_clipboard_image_for_session(&session, image, cx)
    }

    fn attach_clipboard_image_for_session(
        &mut self,
        session: &SessionKey,
        image: &gpui_kit::Image,
        cx: &mut Context<Self>,
    ) -> Option<u64> {
        let Some((media_type, ext)) = clipboard_image_media_type_and_ext(image.format()) else {
            if let Some(state) = self.states.get_mut(session) {
                state.attachment_feedback = Some(attachment_error_copy(
                    &AttachmentErrorReason::UnsupportedImageType,
                ));
            }
            cx.notify();
            return None;
        };
        let label_seq = self.next_attachment_id;
        let name = format!("pasted-image-{label_seq}.{ext}");
        match self.attach_bytes_for_session(
            session,
            &name,
            image.bytes().to_vec(),
            Some(media_type.to_owned()),
            cx,
        ) {
            Ok(id) => {
                cx.notify();
                Some(id)
            }
            Err(err) => {
                if let Some(state) = self.states.get_mut(session) {
                    state.attachment_feedback = Some(err);
                }
                cx.notify();
                None
            }
        }
    }

    fn validate_image_against_limits(
        &self,
        session: &SessionKey,
        media_type: &str,
        source_bytes: u64,
        exclude_attachment_id: Option<u64>,
    ) -> Result<(), String> {
        let Some(limits) = self.image_limits.as_ref() else {
            return Ok(());
        };
        if !limits.media_types.is_empty()
            && !limits
                .media_types
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(media_type))
        {
            return Err(attachment_error_copy(
                &AttachmentErrorReason::UnsupportedImageType,
            ));
        }
        if source_bytes > limits.max_image_bytes {
            return Err(format!(
                "Image exceeds the {} limit.",
                format_human_bytes(limits.max_image_bytes)
            ));
        }
        let (existing_count, existing_bytes) =
            self.states.get(session).map_or((0usize, 0u64), |state| {
                let mut count = 0usize;
                let mut bytes = 0u64;
                for att in &state.attachments {
                    if Some(att.id) == exclude_attachment_id {
                        continue;
                    }
                    if att.is_image() && att.is_active_for_limits() {
                        count += 1;
                        bytes = bytes.saturating_add(att.display_bytes());
                    }
                }
                (count, bytes)
            });
        if existing_count + 1 > limits.max_images_per_message {
            let max = limits.max_images_per_message;
            let noun = if max == 1 { "image" } else { "images" };
            return Err(format!("Up to {max} {noun} per message."));
        }
        if existing_bytes.saturating_add(source_bytes) > limits.max_message_image_bytes {
            return Err(format!(
                "Total images exceed the {} message limit.",
                format_human_bytes(limits.max_message_image_bytes)
            ));
        }
        Ok(())
    }

    fn start_attachment_upload(
        &mut self,
        session: &SessionKey,
        attachment_id: u64,
        cx: &mut Context<Self>,
    ) {
        let Some((attempt, name, source, media_type)) =
            self.states.get_mut(session).and_then(|state| {
                let att = state
                    .attachments
                    .iter_mut()
                    .find(|att| att.id == attachment_id)?;
                att.upload_attempt = att.upload_attempt.saturating_add(1);
                att.status = DraftAttachmentStatus::Uploading;
                att.upload_task = None;
                Some((
                    att.upload_attempt,
                    att.name.clone(),
                    att.source.clone(),
                    att.media_type.clone(),
                ))
            })
        else {
            return;
        };

        if self.connection != ConnectionState::Online {
            self.finish_attachment_upload(
                session,
                attachment_id,
                attempt,
                Err(HostConfigError::Offline {
                    operation: "session/uploadFileBinary",
                    reason: "Host is offline.".to_owned(),
                }),
                cx,
            );
            return;
        }

        #[cfg(test)]
        let test_task = self.attachment_uploader_override.clone().map(|uploader| {
            uploader(
                session.clone(),
                name.clone(),
                source.clone(),
                media_type.clone(),
                cx,
            )
        });

        #[cfg(not(test))]
        let test_task: Option<Task<Result<UploadedAttachment, HostConfigError>>> = None;

        let upload_task = if let Some(task) = test_task {
            task
        } else if let Some(parent) = self.parent.upgrade() {
            let session_id = session.session_id.clone();
            parent.update(cx, |workbench, cx| match source {
                DraftAttachmentSource::Path(path) => {
                    workbench.upload_session_file_path(session_id, path, Some(name), media_type, cx)
                }
                DraftAttachmentSource::Bytes { bytes, media_type } => workbench
                    .upload_session_file_bytes(session_id, Some(name), media_type, bytes, cx),
            })
        } else {
            self.finish_attachment_upload(
                session,
                attachment_id,
                attempt,
                Err(HostConfigError::Offline {
                    operation: "session/uploadFileBinary",
                    reason: "Workbench is closed.".to_owned(),
                }),
                cx,
            );
            return;
        };

        let target_session = session.clone();
        let task = cx.spawn(async move |this, cx| {
            let outcome = upload_task.await;
            let _ = this.update(cx, |composer, cx| {
                composer.finish_attachment_upload(
                    &target_session,
                    attachment_id,
                    attempt,
                    outcome,
                    cx,
                );
            });
        });

        if let Some(state) = self.states.get_mut(session)
            && let Some(att) = state
                .attachments
                .iter_mut()
                .find(|att| att.id == attachment_id && att.upload_attempt == attempt)
        {
            att.upload_task = Some(task);
        }
        cx.notify();
    }

    fn finish_attachment_upload(
        &mut self,
        session: &SessionKey,
        attachment_id: u64,
        attempt: u64,
        outcome: Result<UploadedAttachment, HostConfigError>,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(session) else {
            return;
        };
        let Some(att) = state
            .attachments
            .iter_mut()
            .find(|att| att.id == attachment_id && att.upload_attempt == attempt)
        else {
            return;
        };
        att.upload_task = None;
        match outcome {
            Ok(uploaded) => {
                att.status = DraftAttachmentStatus::Ready(uploaded);
            }
            Err(error) => {
                att.status = DraftAttachmentStatus::Failed {
                    message: format_attachment_upload_error(&error),
                };
            }
        }
        if &self.session == session {
            cx.notify();
        }
    }

    pub(super) fn retry_attachment_upload(&mut self, attachment_id: u64, cx: &mut Context<Self>) {
        let session = self.session.clone();
        if self.connection != ConnectionState::Online {
            if let Some(state) = self.states.get_mut(&session) {
                state.attachment_feedback =
                    Some("Host is offline — reconnect to retry upload.".to_owned());
            }
            cx.notify();
            return;
        }
        let check = self.states.get(&session).and_then(|state| {
            let att = state
                .attachments
                .iter()
                .find(|att| att.id == attachment_id)?;
            att.media_type
                .as_ref()
                .map(|mt| (mt.clone(), att.source_bytes))
        });
        if let Some((mt, source_bytes)) = check
            && let Err(err) =
                self.validate_image_against_limits(&session, &mt, source_bytes, Some(attachment_id))
        {
            if let Some(state) = self.states.get_mut(&session) {
                state.attachment_feedback = Some(err);
            }
            cx.notify();
            return;
        }
        if let Some(state) = self.states.get_mut(&session) {
            state.attachment_feedback = None;
            state.retryable_submit = None;
        }
        self.start_attachment_upload(&session, attachment_id, cx);
    }

    pub(super) fn remove_draft_attachment(&mut self, attachment_id: u64, cx: &mut Context<Self>) {
        let session = self.session.clone();
        if let Some(state) = self.states.get_mut(&session) {
            state.attachments.retain(|att| att.id != attachment_id);
            state.retryable_submit = None;
            if state.attachments.is_empty() {
                state.attachment_feedback = None;
            }
        }
        cx.notify();
    }

    fn dismiss_attachment_feedback(&mut self, cx: &mut Context<Self>) {
        if let Some(state) = self.states.get_mut(&self.session) {
            state.attachment_feedback = None;
        }
        cx.notify();
    }

    #[cfg(test)]
    pub(super) fn set_attachment_uploader_for_test(&mut self, uploader: TestAttachmentUploader) {
        self.attachment_uploader_override = Some(uploader);
    }

    #[cfg(test)]
    pub(super) fn set_draft_attachment_for_test(
        &mut self,
        name: impl Into<String>,
        media_type: Option<String>,
        source_bytes: u64,
        status: DraftAttachmentStatus,
        cx: &mut Context<Self>,
    ) -> u64 {
        let id = self.alloc_attachment_id();
        let name = sanitize_attachment_name(&name.into());
        let draft = DraftAttachment {
            id,
            name,
            source: DraftAttachmentSource::Bytes {
                bytes: vec![0u8; usize::try_from(source_bytes.min(64)).unwrap_or(0)],
                media_type: media_type.clone(),
            },
            media_type,
            source_bytes,
            preview_image: None,
            status,
            upload_attempt: 1,
            upload_task: None,
        };
        if let Some(state) = self.states.get_mut(&self.session) {
            state.attachments.push(draft);
        }
        cx.notify();
        id
    }

    #[cfg(test)]
    pub(super) fn draft_attachments(&self) -> Vec<(u64, String, DraftAttachmentStatus)> {
        self.states.get(&self.session).map_or_default(|state| {
            state
                .attachments
                .iter()
                .map(|att| (att.id, att.name.clone(), att.status.clone()))
                .collect()
        })
    }

    #[cfg(test)]
    pub(super) fn attachment_feedback(&self) -> Option<&str> {
        self.states
            .get(&self.session)
            .and_then(|state| state.attachment_feedback.as_deref())
    }
}

pub(super) fn is_slash_command_draft(draft: &str) -> bool {
    draft.trim().starts_with('/')
}

fn is_preceded_by_start_or_whitespace(text: &str, byte_offset: usize) -> bool {
    byte_offset == 0
        || text[..byte_offset]
            .chars()
            .next_back()
            .is_some_and(char::is_whitespace)
}

fn clamp_to_char_boundary(text: &str, offset: usize) -> usize {
    let mut clamped = offset.min(text.len());
    while clamped > 0 && !text.is_char_boundary(clamped) {
        clamped -= 1;
    }
    clamped
}

/// Detect an active `@<query>` or `@"<query>` workspace file-reference trigger
/// ending at `cursor_byte_offset` within the current line.
pub(super) fn parse_file_reference_trigger(
    text: &str,
    cursor_byte_offset: usize,
) -> Option<FileReferenceTrigger> {
    let cursor = clamp_to_char_boundary(text, cursor_byte_offset);
    let line_start = text[..cursor].rfind('\n').map_or(0, |idx| idx + 1);
    let line = &text[line_start..cursor];
    let bytes = line.as_bytes();

    // Track whether the cursor is currently inside an unclosed `@"` quoted
    // reference on this line; a closing `"` terminates that quoted trigger.
    let mut open_quoted_start: Option<usize> = None;
    let mut index = 0;
    while index < bytes.len() {
        if open_quoted_start.is_some() {
            if bytes[index] == b'"' {
                open_quoted_start = None;
            }
            index += 1;
        } else if bytes[index] == b'@'
            && index + 1 < bytes.len()
            && bytes[index + 1] == b'"'
            && is_preceded_by_start_or_whitespace(text, line_start + index)
        {
            open_quoted_start = Some(index);
            index += 2;
        } else {
            index += 1;
        }
    }

    if let Some(rel_start) = open_quoted_start {
        let start_byte = line_start + rel_start;
        let query = &line[rel_start + 2..];
        return Some(FileReferenceTrigger {
            start_byte,
            end_byte: cursor,
            query: query.to_owned(),
            quoted: true,
        });
    }

    // Unquoted `@<query>`: scan backward from cursor to the nearest whitespace
    // or `"` delimiter so emails (`foo@bar.com`) and mid-word `@` never trigger.
    let mut token_rel_start = line.len();
    for (byte_idx, ch) in line.char_indices().rev() {
        if ch.is_whitespace() || ch == '"' {
            break;
        }
        token_rel_start = byte_idx;
    }
    let token = &line[token_rel_start..];
    let query = token.strip_prefix('@')?;
    let start_byte = line_start + token_rel_start;
    if !is_preceded_by_start_or_whitespace(text, start_byte) {
        return None;
    }
    Some(FileReferenceTrigger {
        start_byte,
        end_byte: cursor,
        query: query.to_owned(),
        quoted: false,
    })
}

fn ensure_trailing_slash(path: &str) -> String {
    if path.ends_with('/') {
        path.to_owned()
    } else {
        format!("{path}/")
    }
}

/// Format the Composer insertion text for a selected `@` workspace file or
/// directory candidate. Directories keep no trailing space (and leave quotes
/// open when quoted or spaced) to enable layer-by-layer drill-down.
pub(super) fn format_file_reference_insertion(
    candidate: &FileReferenceCandidate,
    quoted: bool,
) -> String {
    match candidate.kind {
        FileReferenceKind::Directory => {
            let dir = ensure_trailing_slash(&candidate.path);
            if quoted || dir.chars().any(char::is_whitespace) {
                format!("@\"{dir}")
            } else {
                format!("@{dir}")
            }
        }
        FileReferenceKind::File => {
            let path = candidate.path.as_str();
            if path.chars().any(char::is_whitespace) {
                format!("@\"{path}\" ")
            } else {
                format!("@{path} ")
            }
        }
    }
}

fn parse_completion_trigger(draft: &str, cursor_byte_offset: usize) -> Option<CompletionTrigger> {
    if let Some(query) = draft.strip_prefix('/')
        && !query.chars().any(char::is_whitespace)
    {
        return Some(CompletionTrigger {
            kind: CompletionTriggerKind::SlashCommand,
            query: query.to_owned(),
            replace_range: 0..draft.len(),
        });
    }
    let file_ref = parse_file_reference_trigger(draft, cursor_byte_offset)?;
    Some(CompletionTrigger {
        kind: CompletionTriggerKind::FileReference {
            quoted: file_ref.quoted,
        },
        query: file_ref.query,
        replace_range: file_ref.start_byte..file_ref.end_byte,
    })
}

fn sanitize_file_reference_display_path(path: &str, kind: FileReferenceKind) -> String {
    let mut clean: String = path
        .chars()
        .map(|ch| {
            if matches!(ch, '\n' | '\r' | '\t') {
                ' '
            } else {
                ch
            }
        })
        .filter(|ch| !ch.is_control() && !is_bidi_or_format_control(*ch))
        .collect();
    if kind == FileReferenceKind::Directory && !clean.ends_with('/') {
        clean.push('/');
    }
    truncate_utf8(&clean, MAX_FILE_REF_PATH_DISPLAY_BYTES)
}

fn file_reference_error_copy(error: &HostConfigError) -> String {
    match error {
        HostConfigError::Offline { .. } => {
            "Could not search workspace files while the Host is offline.".to_owned()
        }
        HostConfigError::Client { source, .. } => match source.as_ref() {
            ClientError::Timeout { .. } => {
                "Searching workspace files timed out. Try again.".to_owned()
            }
            ClientError::ConnectionClosed | ClientError::Transport { .. } => {
                "Connection to the Host was interrupted while searching workspace files.".to_owned()
            }
            ClientError::Remote { message, .. } => {
                let bounded = sanitize_single_line(message, MAX_FILE_REF_ERROR_BYTES);
                if bounded.is_empty() {
                    "Could not search workspace files on the Host.".to_owned()
                } else {
                    format!("Could not search workspace files: {bounded}")
                }
            }
            _ => "Could not search workspace files on the Host.".to_owned(),
        },
        HostConfigError::ReadOnly { .. }
        | HostConfigError::RevisionConflict(_)
        | HostConfigError::Executor(_) => {
            "Could not search workspace files on the Host.".to_owned()
        }
    }
}

fn filter_slash_commands<'a>(
    descriptors: &'a [CommandDescriptor],
    query: &str,
) -> Vec<&'a CommandDescriptor> {
    let query_lower = query.to_lowercase();
    if query_lower.is_empty() {
        return descriptors.iter().collect();
    }
    let mut prefix_name = Vec::new();
    let mut substring_name = Vec::new();
    let mut substring_desc = Vec::new();
    for descriptor in descriptors {
        let name_lower = descriptor.name.to_lowercase();
        if name_lower.starts_with(&query_lower) {
            prefix_name.push(descriptor);
        } else if name_lower.contains(&query_lower) {
            substring_name.push(descriptor);
        } else if descriptor.description.to_lowercase().contains(&query_lower) {
            substring_desc.push(descriptor);
        }
    }
    prefix_name.extend(substring_name);
    prefix_name.extend(substring_desc);
    prefix_name
}

type CompletionRowHandler = Rc<dyn Fn(&mut Composer, &mut Window, &mut Context<Composer>)>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CompletionRowIcon {
    Directory,
    File,
}

struct CompletionPopoverRow {
    id: SharedString,
    leading_icon: Option<CompletionRowIcon>,
    primary: SharedString,
    hint: Option<SharedString>,
    description: SharedString,
    accessibility_label: SharedString,
    selected: bool,
    disabled: bool,
    on_select: CompletionRowHandler,
}

enum CompletionPopoverContent {
    Loading {
        label: &'static str,
    },
    Empty {
        label: &'static str,
    },
    Offline {
        notice: &'static str,
        rows: Vec<CompletionPopoverRow>,
    },
    Failed {
        message: SharedString,
        retry_label: &'static str,
        rows: Vec<CompletionPopoverRow>,
        on_retry: CompletionRowHandler,
    },
    Rows(Vec<CompletionPopoverRow>),
}

struct CompletionPopoverProps {
    id_prefix: &'static str,
    content: CompletionPopoverContent,
    max_height: f32,
    scroll: ScrollHandle,
    tokens: ResolvedTokens,
}

fn build_slash_command_rows(
    matches: &[&CommandDescriptor],
    selected_index: usize,
    online: bool,
) -> Vec<CompletionPopoverRow> {
    let mut name_counts: HashMap<&str, usize> = HashMap::new();
    for cmd in matches {
        *name_counts.entry(cmd.name.as_str()).or_insert(0) += 1;
    }
    let clamped_selected = if matches.is_empty() {
        0
    } else {
        selected_index.min(matches.len() - 1)
    };
    matches
        .iter()
        .enumerate()
        .map(|(index, cmd)| {
            let clean_name = sanitize_single_line(&cmd.name, MAX_COMMAND_NAME_BYTES);
            let display_name = if clean_name.is_empty() {
                "/".to_owned()
            } else {
                format!("/{clean_name}")
            };
            let hint = cmd
                .input
                .as_ref()
                .map(|input| sanitize_single_line(&input.hint, MAX_COMMAND_HINT_BYTES))
                .filter(|hint| !hint.is_empty());
            let description = sanitize_single_line(&cmd.description, MAX_COMMAND_DESC_BYTES);
            let a11y_label = match (&hint, description.is_empty()) {
                (Some(hint), false) => format!("{display_name} {hint} — {description}"),
                (Some(hint), true) => format!("{display_name} {hint}"),
                (None, false) => format!("{display_name} — {description}"),
                (None, true) => display_name.clone(),
            };
            let id_key = if name_counts.get(cmd.name.as_str()).copied().unwrap_or(0) > 1 {
                format!("composer-command-item:{}:{index}", cmd.name)
            } else {
                format!("composer-command-item:{}", cmd.name)
            };
            let descriptor = (*cmd).clone();
            CompletionPopoverRow {
                id: id_key.into(),
                leading_icon: None,
                primary: display_name.into(),
                hint: hint.map(Into::into),
                description: description.into(),
                accessibility_label: a11y_label.into(),
                selected: online && index == clamped_selected,
                disabled: !online,
                on_select: Rc::new(move |composer, window, cx| {
                    composer.accept_slash_completion(&descriptor, window, cx);
                }),
            }
        })
        .collect()
}

fn build_slash_command_popover(
    commands: &SessionCommandState,
    query: &str,
    selected_index: usize,
    online: bool,
    max_height: f32,
    scroll: ScrollHandle,
    tokens: ResolvedTokens,
) -> Option<CompletionPopoverProps> {
    let matches = filter_slash_commands(commands.descriptors(), query);
    let content = if online {
        match &commands.catalog {
            CommandCatalogState::Cold | CommandCatalogState::Loading { cached: None } => {
                CompletionPopoverContent::Loading {
                    label: "Loading commands…",
                }
            }
            CommandCatalogState::Unsupported => return None,
            CommandCatalogState::Failed { message, cached } => {
                let bounded = sanitize_single_line(message, MAX_COMMAND_ERROR_BYTES);
                let text = if bounded.is_empty() {
                    "Failed to load commands from the Host.".to_owned()
                } else {
                    format!("Failed to load commands: {bounded}")
                };
                let rows = cached
                    .as_ref()
                    .map_or_default(|_| build_slash_command_rows(&matches, selected_index, true));
                CompletionPopoverContent::Failed {
                    message: text.into(),
                    retry_label: "Retry loading commands",
                    rows,
                    on_retry: Rc::new(|composer, window, cx| {
                        composer.refresh_slash_commands(window, cx);
                    }),
                }
            }
            CommandCatalogState::Ready(_) | CommandCatalogState::Loading { cached: Some(_) } => {
                if matches.is_empty() {
                    CompletionPopoverContent::Empty {
                        label: "No matching commands",
                    }
                } else {
                    CompletionPopoverContent::Rows(build_slash_command_rows(
                        &matches,
                        selected_index,
                        true,
                    ))
                }
            }
        }
    } else {
        CompletionPopoverContent::Offline {
            notice: "Host is offline — reconnect to run commands.",
            rows: build_slash_command_rows(&matches, selected_index, false),
        }
    };
    Some(CompletionPopoverProps {
        id_prefix: "composer-command",
        content,
        max_height,
        scroll,
        tokens,
    })
}

fn build_file_reference_rows(
    candidates: &[FileReferenceCandidate],
    selected_index: usize,
    online: bool,
) -> Vec<CompletionPopoverRow> {
    let mut path_counts: HashMap<&str, usize> = HashMap::new();
    for candidate in candidates {
        *path_counts.entry(candidate.path.as_str()).or_insert(0) += 1;
    }
    let clamped_selected = if candidates.is_empty() {
        0
    } else {
        selected_index.min(candidates.len() - 1)
    };
    candidates
        .iter()
        .enumerate()
        .map(|(index, candidate)| {
            let display_path =
                sanitize_file_reference_display_path(&candidate.path, candidate.kind);
            let (leading_icon, hint, kind_label) = match candidate.kind {
                FileReferenceKind::Directory => {
                    (Some(CompletionRowIcon::Directory), Some("Folder"), "Folder")
                }
                FileReferenceKind::File => (Some(CompletionRowIcon::File), None, "File"),
            };
            let a11y_label = format!("{display_path} — {kind_label}");
            let id_key = if path_counts
                .get(candidate.path.as_str())
                .copied()
                .unwrap_or(0)
                > 1
            {
                format!("composer-file-ref-item:{}:{index}", candidate.path)
            } else {
                format!("composer-file-ref-item:{}", candidate.path)
            };
            let selected_candidate = candidate.clone();
            CompletionPopoverRow {
                id: id_key.into(),
                leading_icon,
                primary: display_path.into(),
                hint: hint.map(Into::into),
                description: SharedString::default(),
                accessibility_label: a11y_label.into(),
                selected: online && index == clamped_selected,
                disabled: !online,
                on_select: Rc::new(move |composer, window, cx| {
                    composer.accept_file_reference_completion(&selected_candidate, window, cx);
                }),
            }
        })
        .collect()
}

fn build_file_reference_popover(
    file_ref_state: &FileReferenceState,
    selected_index: usize,
    online: bool,
    max_height: f32,
    scroll: ScrollHandle,
    tokens: ResolvedTokens,
) -> Option<CompletionPopoverProps> {
    let content = if online {
        match file_ref_state {
            FileReferenceState::Idle => CompletionPopoverContent::Loading {
                label: "Searching workspace files…",
            },
            FileReferenceState::Loading { cached, .. } => {
                if cached.is_empty() {
                    CompletionPopoverContent::Loading {
                        label: "Searching workspace files…",
                    }
                } else {
                    CompletionPopoverContent::Rows(build_file_reference_rows(
                        cached,
                        selected_index,
                        true,
                    ))
                }
            }
            FileReferenceState::Unsupported => return None,
            FileReferenceState::Failed {
                message, cached, ..
            } => {
                let bounded = sanitize_single_line(message, MAX_FILE_REF_ERROR_BYTES);
                let text = if bounded.is_empty() {
                    "Could not search workspace files on the Host.".to_owned()
                } else {
                    bounded
                };
                let rows = if cached.is_empty() {
                    Vec::new()
                } else {
                    build_file_reference_rows(cached, selected_index, true)
                };
                CompletionPopoverContent::Failed {
                    message: text.into(),
                    retry_label: "Retry",
                    rows,
                    on_retry: Rc::new(|composer, window, cx| {
                        composer.retry_file_reference_query(window, cx);
                    }),
                }
            }
            FileReferenceState::Ready { candidates, .. } => {
                if candidates.is_empty() {
                    CompletionPopoverContent::Empty {
                        label: "No matching files",
                    }
                } else {
                    CompletionPopoverContent::Rows(build_file_reference_rows(
                        candidates,
                        selected_index,
                        true,
                    ))
                }
            }
        }
    } else {
        let cached = file_ref_state.visible_candidates();
        CompletionPopoverContent::Offline {
            notice: "Host is offline — reconnect to search files.",
            rows: build_file_reference_rows(cached, selected_index, false),
        }
    };
    Some(CompletionPopoverProps {
        id_prefix: "composer-file-ref",
        content,
        max_height,
        scroll,
        tokens,
    })
}

fn render_completion_row_icon(
    icon: CompletionRowIcon,
    disabled: bool,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let icon_element = match icon {
        CompletionRowIcon::Directory => Icon::new(AssetIconName::Folder).xsmall(),
        CompletionRowIcon::File => Icon::new(AssetIconName::File).xsmall(),
    };
    div()
        .flex_none()
        .text_color(if disabled {
            tokens.projected.muted_foreground
        } else {
            tokens.metis.foreground_secondary
        })
        .child(icon_element)
        .into_any_element()
}

fn render_completion_row(
    row: CompletionPopoverRow,
    tokens: &ResolvedTokens,
    cx: &mut Context<Composer>,
) -> gpui_kit::AnyElement {
    let selected = row.selected;
    let disabled = row.disabled;
    let selection = tokens.projected.selection;
    let on_select = row.on_select;
    let leading_icon = row
        .leading_icon
        .map(|icon| render_completion_row_icon(icon, disabled, tokens));
    let has_description = !row.description.is_empty();
    let primary_label = div()
        .when(!has_description, |el| {
            el.flex_1().min_w_0().overflow_hidden()
        })
        .text_size(tokens.projected.mono_font_size)
        .text_color(if disabled {
            tokens.projected.muted_foreground
        } else {
            tokens.projected.foreground
        })
        .child(Label::new(row.primary));
    let hint_element = row.hint.map(|hint| {
        div()
            .flex_shrink_0()
            .text_size(tokens.metis.metadata_font_size)
            .text_color(tokens.projected.muted_foreground)
            .child(Label::new(hint))
    });
    let mut button = BaseButton::new(row.id)
        .accessibility_label(row.accessibility_label)
        .selected(selected)
        .disabled(disabled)
        .when(!disabled, Styled::cursor_pointer)
        .w_full()
        .min_w_0()
        .min_h(px(COMMAND_ROW_MIN_HEIGHT))
        .px_2()
        .py_1()
        .rounded(tokens.projected.radius)
        .flex()
        .items_center()
        .justify_between()
        .gap_2()
        .when(selected, |item| item.bg(selection))
        .when(!disabled, |item| {
            item.hover(move |style| style.bg(selection))
        });
    if has_description {
        button = button
            .child(
                div()
                    .flex()
                    .flex_shrink_0()
                    .items_center()
                    .gap_1p5()
                    .children(leading_icon)
                    .child(primary_label)
                    .children(hint_element),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .overflow_hidden()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(if disabled {
                        tokens.projected.muted_foreground
                    } else {
                        tokens.metis.foreground_secondary
                    })
                    .child(Label::new(row.description)),
            );
    } else {
        button = button
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap_1p5()
                    .children(leading_icon)
                    .child(primary_label),
            )
            .children(hint_element);
    }
    if !disabled {
        button = button.on_click(cx.listener(move |this, _, window, cx| {
            on_select(this, window, cx);
        }));
    }
    button.into_any_element()
}

fn render_completion_rows_list(
    id_prefix: &'static str,
    rows: Vec<CompletionPopoverRow>,
    max_height: f32,
    scroll: &ScrollHandle,
    tokens: &ResolvedTokens,
    cx: &mut Context<Composer>,
) -> gpui_kit::AnyElement {
    div()
        .id(format!("{id_prefix}-popover-list"))
        .test_support()
        .w_full()
        .min_w_0()
        .max_h(px(max_height))
        .overflow_y_scroll()
        .track_scroll(scroll)
        .flex()
        .flex_col()
        .gap_0p5()
        .children(
            rows.into_iter()
                .map(|row| render_completion_row(row, tokens, cx)),
        )
        .into_any_element()
}

fn render_popover_status_row(
    id: String,
    label: &'static str,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    div()
        .id(id)
        .test_support()
        .px_2()
        .py_1()
        .min_w_0()
        .text_color(tokens.metis.foreground_secondary)
        .child(Label::new(label))
        .into_any_element()
}

fn render_popover_error_footer(
    id_prefix: &'static str,
    message: SharedString,
    retry_label: &'static str,
    on_retry: CompletionRowHandler,
    tokens: &ResolvedTokens,
    cx: &mut Context<Composer>,
) -> gpui_kit::AnyElement {
    div()
        .id(format!("{id_prefix}-popover-error"))
        .test_support()
        .flex()
        .items_center()
        .justify_between()
        .gap_2()
        .px_2()
        .py_1()
        .min_w_0()
        .child(
            div()
                .flex()
                .flex_1()
                .min_w_0()
                .items_center()
                .gap_1p5()
                .text_color(tokens.metis.status_info)
                .child(Icon::new(IconName::TriangleAlert).xsmall())
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .overflow_hidden()
                        .text_color(tokens.metis.foreground_secondary)
                        .child(Label::new(message)),
                ),
        )
        .child(
            Button::new(format!("{id_prefix}-popover-retry"))
                .ghost()
                .small()
                .min_h(px(COMMAND_ACTION_MIN_HEIGHT))
                .label(retry_label)
                .on_click(cx.listener(move |this, _, window, cx| {
                    on_retry(this, window, cx);
                })),
        )
        .into_any_element()
}

/// Anchored inline completion popover above the Composer card. Owns a single
/// vertical scroll region (`LAY-01`) with zero nested cards (`LAY-04`) and is
/// shared by `/` slash commands and `@` workspace file-reference completion.
fn render_completion_popover(
    props: CompletionPopoverProps,
    cx: &mut Context<Composer>,
) -> gpui_kit::AnyElement {
    let CompletionPopoverProps {
        id_prefix,
        content,
        max_height,
        scroll,
        tokens,
    } = props;

    let mut container = div()
        .id(format!("{id_prefix}-popover"))
        .test_support()
        .w_full()
        .min_w_0()
        .flex()
        .flex_col()
        .gap_1()
        .p_1p5()
        .rounded_md()
        .border_1()
        .border_color(tokens.projected.border)
        .bg(tokens.projected.popover);

    match content {
        CompletionPopoverContent::Loading { label } => {
            container = container.child(render_popover_status_row(
                format!("{id_prefix}-popover-loading"),
                label,
                &tokens,
            ));
        }
        CompletionPopoverContent::Empty { label } => {
            container = container.child(render_popover_status_row(
                format!("{id_prefix}-popover-empty"),
                label,
                &tokens,
            ));
        }
        CompletionPopoverContent::Offline { notice, rows } => {
            container = container.child(
                div()
                    .id(format!("{id_prefix}-popover-offline"))
                    .test_support()
                    .flex()
                    .items_center()
                    .gap_1p5()
                    .px_2()
                    .py_1()
                    .min_w_0()
                    .text_color(tokens.metis.status_info)
                    .child(Icon::new(IconName::CircleAlert).xsmall())
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .overflow_hidden()
                            .text_color(tokens.metis.foreground_secondary)
                            .child(Label::new(notice)),
                    ),
            );
            if !rows.is_empty() {
                container = container.child(render_completion_rows_list(
                    id_prefix, rows, max_height, &scroll, &tokens, cx,
                ));
            }
        }
        CompletionPopoverContent::Failed {
            message,
            retry_label,
            rows,
            on_retry,
        } => {
            if !rows.is_empty() {
                container = container.child(render_completion_rows_list(
                    id_prefix, rows, max_height, &scroll, &tokens, cx,
                ));
            }
            container = container.child(render_popover_error_footer(
                id_prefix,
                message,
                retry_label,
                on_retry,
                &tokens,
                cx,
            ));
        }
        CompletionPopoverContent::Rows(rows) => {
            container = container.child(render_completion_rows_list(
                id_prefix, rows, max_height, &scroll, &tokens, cx,
            ));
        }
    }

    container.into_any_element()
}

fn render_in_flight_commands(
    in_flight: &[(u64, String)],
    online: bool,
    tokens: &ResolvedTokens,
    cx: &mut Context<Composer>,
) -> Option<gpui_kit::AnyElement> {
    if in_flight.is_empty() {
        return None;
    }
    Some(
        div()
            .id("composer-command-in-flight")
            .test_support()
            .flex()
            .flex_col()
            .gap_1()
            .children(in_flight.iter().map(|(request_id, line)| {
                let request_id = *request_id;
                let bounded_line = sanitize_single_line(line, MAX_COMMAND_LINE_BYTES);
                div()
                    .id(format!("composer-command-running:{request_id}"))
                    .test_support()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .px_2()
                    .py_1()
                    .rounded_md()
                    .border_1()
                    .border_color(tokens.metis.border_subtle)
                    .bg(tokens.metis.code_surface)
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .overflow_hidden()
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.metis.foreground_secondary)
                            .child(Label::new(format!("Running {bounded_line}…"))),
                    )
                    .child(
                        Button::new(format!("composer-command-cancel:{request_id}"))
                            .ghost()
                            .small()
                            .min_h(px(COMMAND_ACTION_MIN_HEIGHT))
                            .label("Cancel command")
                            .disabled(!online)
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.cancel_slash_command(request_id, window, cx);
                            })),
                    )
            }))
            .into_any_element(),
    )
}

fn render_slash_feedback(
    feedback: &SlashCommandFeedback,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let icon = if feedback.is_error() {
        IconName::TriangleAlert
    } else {
        IconName::CircleAlert
    };
    div()
        .id("composer-slash-feedback")
        .test_support()
        .flex()
        .items_center()
        .gap_1p5()
        .px_2()
        .py_1()
        .rounded_md()
        .border_1()
        .border_color(tokens.metis.border_subtle)
        .bg(tokens.metis.code_surface)
        .text_color(tokens.metis.status_info)
        .child(Icon::new(icon).xsmall())
        .child(
            div()
                .flex_1()
                .min_w_0()
                .overflow_hidden()
                .text_color(tokens.metis.foreground_secondary)
                .child(Label::new(feedback.text().to_owned())),
        )
        .into_any_element()
}

fn split_decision_surface(
    item: Option<ApprovalDockItem>,
) -> (
    Option<ToolCallProjection>,
    Option<StandaloneApprovalProjection>,
) {
    match item {
        Some(ApprovalDockItem::ToolCall(call)) => (Some(call), None),
        Some(ApprovalDockItem::Standalone(approval)) => (None, Some(approval)),
        None => (None, None),
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum QueueItemOrigin {
    ThisDevice,
    OtherDevice,
    Unknown,
}

impl QueueItemOrigin {
    const fn label(self) -> Option<&'static str> {
        match self {
            Self::ThisDevice => Some("This device"),
            Self::OtherDevice => Some("Other device"),
            Self::Unknown => None,
        }
    }
}

struct QueueRowView {
    id: String,
    placement: QueuePlacement,
    origin: QueueItemOrigin,
    host_text: String,
    attachment_count: Option<usize>,
    dirty: bool,
    remote_conflict: bool,
    saving: bool,
    input: Entity<TextareaState>,
}

struct QueueRegionProps {
    rows: Vec<QueueRowView>,
    paused: bool,
    online: bool,
    running: bool,
    max_height: f32,
    scroll: ScrollHandle,
    focus: FocusHandle,
    tokens: ResolvedTokens,
}

/// Independent Queue scroll region (ADR 0017 / LAY-01: single `overflow_y_scroll`
/// owner in its own helper function, separate from the pinned Composer input card).
fn render_queue_region(
    props: QueueRegionProps,
    cx: &mut Context<Composer>,
) -> gpui_kit::AnyElement {
    let QueueRegionProps {
        rows,
        paused,
        online,
        running,
        max_height,
        scroll,
        focus,
        tokens,
    } = props;
    let queue_len = rows.len();

    div()
        .id("session-queue")
        .test_support()
        .flex()
        .flex_col()
        .gap_2()
        .track_focus(&focus)
        .child(
            div()
                .id("session-queue-header")
                .test_support()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(Label::new(format!("Queue · {queue_len}")))
                        .children(paused.then(|| {
                            div()
                                .id("queue-paused-status")
                                .test_support()
                                .px_1p5()
                                .py_0p5()
                                .rounded_sm()
                                .border_1()
                                .border_color(tokens.metis.border_subtle)
                                .bg(tokens.metis.code_surface)
                                .text_color(tokens.metis.status_info)
                                .child(Label::new("Queue paused"))
                        })),
                )
                .children(paused.then(|| {
                    Button::new("queue-clear-all")
                        .label("Clear queue")
                        .disabled(!online)
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.clear_host_queue(window, cx);
                        }))
                })),
        )
        .children(paused.then(|| {
            div()
                .id("queue-paused-notice")
                .test_support()
                .text_color(tokens.metis.foreground_secondary)
                .child(Label::new(
                    "Queue is paused after stopping. Send a new message to continue, or clear queued items.",
                ))
        }))
        .child(
            div()
                .id("session-queue-list")
                .test_support()
                .max_h(px(max_height))
                .overflow_y_scroll()
                .track_scroll(&scroll)
                .flex()
                .flex_col()
                .gap_2()
                .children(
                    rows.iter()
                        .map(|row| render_queue_row(row, online, running, &tokens, cx)),
                ),
        )
        .into_any_element()
}

fn render_queue_row_badges(
    row: &QueueRowView,
    tokens: &ResolvedTokens,
) -> Option<gpui_kit::AnyElement> {
    let placement_tag = match row.placement {
        QueuePlacement::Steering => Some("Steering"),
        QueuePlacement::Context => Some("Context"),
        QueuePlacement::Queued => None,
    };
    let origin_tag = row.origin.label();
    if placement_tag.is_none()
        && origin_tag.is_none()
        && !row.remote_conflict
        && row.attachment_count.is_none()
    {
        return None;
    }
    let row_id = &row.id;
    let attachment_badge = row.attachment_count.map(|count| {
        let count = count.max(1);
        if count == 1 {
            "1 attachment".to_owned()
        } else {
            format!("{count} attachments")
        }
    });
    Some(
        div()
            .flex()
            .items_center()
            .gap_2()
            .text_color(tokens.metis.foreground_secondary)
            .children(placement_tag.map(|tag| {
                div()
                    .id(format!("queue-placement:{row_id}"))
                    .test_support()
                    .text_color(tokens.metis.status_info)
                    .child(Label::new(tag))
            }))
            .children(origin_tag.map(|tag| {
                div()
                    .id(format!("queue-origin:{row_id}"))
                    .test_support()
                    .child(Label::new(tag))
            }))
            .children(attachment_badge.map(|badge| {
                div()
                    .id(format!("queue-attachments:{row_id}"))
                    .test_support()
                    .flex()
                    .items_center()
                    .gap_1()
                    .text_color(tokens.metis.status_info)
                    .child(Icon::new(AssetIconName::Paperclip).xsmall())
                    .child(Label::new(badge))
            }))
            .children(row.remote_conflict.then(|| {
                div()
                    .id(format!("queue-conflict:{row_id}"))
                    .test_support()
                    .text_color(tokens.metis.status_info)
                    .child(Label::new("Changed remotely"))
            }))
            .into_any_element(),
    )
}

fn render_queue_row_content(
    row: &QueueRowView,
    online: bool,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let row_id = &row.id;
    if row.attachment_count.is_some() {
        let preview_text = if row.host_text.trim().is_empty() {
            "Attachment-only message".to_owned()
        } else {
            row.host_text.clone()
        };
        let preview_color = if row.host_text.trim().is_empty() {
            tokens.metis.foreground_secondary
        } else {
            tokens.projected.foreground
        };
        return div()
            .id(format!("queue-readonly:{row_id}"))
            .test_support()
            .flex_1()
            .min_w_0()
            .overflow_hidden()
            .px_1p5()
            .py_1()
            .text_color(preview_color)
            .child(Label::new(preview_text))
            .into_any_element();
    }
    div()
        .id(format!("queue-editor:{row_id}"))
        .test_support()
        .flex_1()
        .min_w_0()
        .child(
            Textarea::new(&row.input)
                .w_full()
                .bordered(false)
                .disabled(!online || row.saving),
        )
        .into_any_element()
}

fn render_queue_row(
    row: &QueueRowView,
    online: bool,
    running: bool,
    tokens: &ResolvedTokens,
    cx: &mut Context<Composer>,
) -> gpui_kit::AnyElement {
    let row_id = row.id.clone();
    let save_id = row.id.clone();
    let discard_id = row.id.clone();
    let steer_id = row.id.clone();
    let remove_id = row.id.clone();
    let has_attachments = row.attachment_count.is_some();
    let show_steer = running && row.placement == QueuePlacement::Queued;
    div()
        .id(format!("queue-item:{row_id}"))
        .test_support()
        .flex()
        .flex_col()
        .gap_1()
        .p_1p5()
        .rounded_md()
        .border_1()
        .border_color(tokens.projected.border)
        .bg(tokens.metis.code_surface)
        .children(render_queue_row_badges(row, tokens))
        .child(
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(render_queue_row_content(row, online, tokens))
                .children(has_attachments.then(|| {
                    Button::new(format!("queue-edit-disabled:{row_id}"))
                        .ghost()
                        .small()
                        .label("Edit")
                        .accessibility_label("Edit unavailable for queued messages with attachments")
                        .tooltip(
                            "Queued messages with attachments cannot be edited; cancel and resend instead.",
                        )
                        .min_h(px(ATTACHMENT_ACTION_MIN_HEIGHT))
                        .min_w(px(ATTACHMENT_ACTION_MIN_HEIGHT))
                        .disabled(true)
                }))
                .children(row.saving.then(|| Label::new("Saving…")))
                .children((!has_attachments && (row.dirty || row.remote_conflict)).then(|| {
                    Button::new(format!("queue-save:{row_id}"))
                        .label(if row.remote_conflict {
                            "Overwrite edit"
                        } else {
                            "Save edit"
                        })
                        .disabled(!online || row.saving)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.save_queue_edit(&save_id, cx);
                        }))
                }))
                .children((!has_attachments && (row.dirty || row.remote_conflict)).then(|| {
                    Button::new(format!("queue-discard:{row_id}"))
                        .label("Discard edit")
                        .disabled(row.saving)
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.discard_queue_edit(&discard_id, window, cx);
                        }))
                }))
                .children(show_steer.then(|| {
                    Button::new(format!("queue-steer:{row_id}"))
                        .label("Steer now")
                        .disabled(!online || row.saving)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.steer_queue_item(&steer_id, cx);
                        }))
                }))
                .child(
                    Button::new(format!("queue-remove:{row_id}"))
                        .label("Remove")
                        .disabled(!online || row.saving)
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.remove_queue_item(&remove_id, window, cx);
                        })),
                ),
        )
        .into_any_element()
}

struct DraftAttachmentChipView {
    id: u64,
    name: String,
    is_image: bool,
    display_bytes: u64,
    preview_image: Option<Arc<gpui_kit::Image>>,
    status: DraftAttachmentStatus,
}

fn render_attachment_feedback(
    message: &str,
    tokens: &ResolvedTokens,
    cx: &mut Context<Composer>,
) -> gpui_kit::AnyElement {
    let bounded = sanitize_attachment_text(message, MAX_ATTACHMENT_ERROR_BYTES);
    div()
        .id("composer-attachment-feedback")
        .test_support()
        .flex()
        .items_center()
        .justify_between()
        .gap_1p5()
        .px_2()
        .py_1()
        .rounded_sm()
        .bg(tokens.metis.code_surface)
        .child(
            div()
                .flex()
                .flex_1()
                .min_w_0()
                .items_center()
                .gap_1p5()
                .text_color(tokens.metis.status_info)
                .child(Icon::new(IconName::TriangleAlert).xsmall())
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .overflow_hidden()
                        .text_color(tokens.metis.foreground_secondary)
                        .child(Label::new(bounded)),
                ),
        )
        .child(
            Button::new("composer-attachment-feedback-dismiss")
                .ghost()
                .small()
                .label("Dismiss")
                .accessibility_label("Dismiss attachment notice")
                .min_h(px(ATTACHMENT_ACTION_MIN_HEIGHT))
                .min_w(px(ATTACHMENT_ACTION_MIN_HEIGHT))
                .on_click(cx.listener(|this, _, _, cx| {
                    this.dismiss_attachment_feedback(cx);
                })),
        )
        .into_any_element()
}

fn render_draft_attachment_leading(
    chip: &DraftAttachmentChipView,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let type_icon = if chip.is_image {
        AssetIconName::Image
    } else {
        AssetIconName::File
    };
    match &chip.status {
        DraftAttachmentStatus::Uploading => div()
            .flex()
            .flex_none()
            .items_center()
            .gap_1()
            .text_color(tokens.metis.status_info)
            .child(Spinner::new().xsmall())
            .child(Icon::new(type_icon).xsmall())
            .into_any_element(),
        DraftAttachmentStatus::Ready(_) => {
            if let Some(preview) = chip.preview_image.as_ref() {
                div()
                    .flex_none()
                    .w(px(ATTACHMENT_THUMB_SIZE))
                    .h(px(ATTACHMENT_THUMB_SIZE))
                    .rounded_sm()
                    .overflow_hidden()
                    .child(
                        img(Arc::clone(preview))
                            .w(px(ATTACHMENT_THUMB_SIZE))
                            .h(px(ATTACHMENT_THUMB_SIZE))
                            .object_fit(ObjectFit::Cover),
                    )
                    .into_any_element()
            } else {
                div()
                    .flex_none()
                    .text_color(tokens.metis.foreground_secondary)
                    .child(Icon::new(type_icon).xsmall())
                    .into_any_element()
            }
        }
        DraftAttachmentStatus::Failed { .. } => div()
            .flex_none()
            .text_color(tokens.metis.status_info)
            .child(Icon::new(IconName::TriangleAlert).xsmall())
            .into_any_element(),
    }
}

fn render_draft_attachment_chip(
    chip: &DraftAttachmentChipView,
    online: bool,
    tokens: &ResolvedTokens,
    cx: &mut Context<Composer>,
) -> gpui_kit::AnyElement {
    let chip_id = chip.id;
    let display_name = sanitize_attachment_text(&chip.name, MAX_ATTACHMENT_NAME_DISPLAY_BYTES);
    let size_text = (chip.display_bytes > 0).then(|| format_human_bytes(chip.display_bytes));
    let summary_label = match &chip.status {
        DraftAttachmentStatus::Uploading => format!("{display_name} · Uploading…"),
        DraftAttachmentStatus::Ready(_) => match size_text {
            Some(size) => format!("{display_name} · {size}"),
            None => display_name.clone(),
        },
        DraftAttachmentStatus::Failed { .. } => format!("{display_name} · Failed"),
    };
    let failed_message = match &chip.status {
        DraftAttachmentStatus::Failed { message } => Some(sanitize_attachment_text(
            message,
            MAX_ATTACHMENT_ERROR_BYTES,
        )),
        DraftAttachmentStatus::Uploading | DraftAttachmentStatus::Ready(_) => None,
    };
    let retry_name = display_name.clone();
    let remove_name = display_name;
    div()
        .id(format!("composer-attachment:{chip_id}"))
        .test_support()
        .flex()
        .flex_col()
        .gap_0p5()
        .px_2()
        .py_1()
        .rounded_sm()
        .bg(tokens.metis.code_surface)
        .max_w_full()
        .min_w_0()
        .child(
            div()
                .flex()
                .items_center()
                .gap_1p5()
                .min_w_0()
                .child(render_draft_attachment_leading(chip, tokens))
                .child(
                    div()
                        .min_w_0()
                        .overflow_hidden()
                        .text_color(tokens.projected.foreground)
                        .child(Label::new(summary_label)),
                )
                .children(failed_message.is_some().then(|| {
                    Button::new(format!("composer-attachment-retry:{chip_id}"))
                        .ghost()
                        .small()
                        .label("Retry upload")
                        .accessibility_label(format!("Retry upload for {retry_name}"))
                        .min_h(px(ATTACHMENT_ACTION_MIN_HEIGHT))
                        .min_w(px(ATTACHMENT_ACTION_MIN_HEIGHT))
                        .disabled(!online)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.retry_attachment_upload(chip_id, cx);
                        }))
                }))
                .child(
                    Button::new(format!("composer-attachment-remove:{chip_id}"))
                        .ghost()
                        .small()
                        .icon(Icon::new(AssetIconName::X).xsmall())
                        .label("Remove")
                        .accessibility_label(format!("Remove attachment {remove_name}"))
                        .tooltip(format!("Remove {remove_name}"))
                        .min_h(px(ATTACHMENT_ACTION_MIN_HEIGHT))
                        .min_w(px(ATTACHMENT_ACTION_MIN_HEIGHT))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.remove_draft_attachment(chip_id, cx);
                        })),
                ),
        )
        .children(failed_message.map(|message| {
            div()
                .id(format!("composer-attachment-error:{chip_id}"))
                .test_support()
                .min_w_0()
                .max_w_full()
                .overflow_hidden()
                .text_color(tokens.metis.foreground_secondary)
                .child(Label::new(message))
        }))
        .into_any_element()
}

/// Bounded draft attachment strip inside the Composer card (ADR 0017 / LAY-01:
/// single `overflow_y_scroll` owner in its own helper, zero nested bordered cards).
fn render_draft_attachment_strip(
    chips: &[DraftAttachmentChipView],
    online: bool,
    max_height: f32,
    scroll: &ScrollHandle,
    tokens: &ResolvedTokens,
    cx: &mut Context<Composer>,
) -> Option<gpui_kit::AnyElement> {
    if chips.is_empty() {
        return None;
    }
    Some(
        div()
            .id("composer-attachments")
            .test_support()
            .max_h(px(max_height))
            .overflow_y_scroll()
            .track_scroll(scroll)
            .flex()
            .flex_wrap()
            .items_start()
            .gap_1p5()
            .w_full()
            .children(
                chips
                    .iter()
                    .map(|chip| render_draft_attachment_chip(chip, online, tokens, cx)),
            )
            .into_any_element(),
    )
}

impl Render for Composer {
    #[allow(clippy::too_many_lines)] // The single native Composer surface stays together.
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = self
            .parent
            .upgrade()
            .expect("composer owner is alive")
            .read(cx)
            .theme
            .resolved()
            .clone();
        let Some((draft, cursor)) = self.current_draft_and_cursor(cx) else {
            return div().into_any_element();
        };
        let active_slash_trigger = self.active_slash_trigger(&draft);
        if active_slash_trigger.is_none() {
            let session = self.session.clone();
            self.sync_file_reference_for_draft(&session, &draft, cursor, cx);
        } else if let Some(state) = self.states.get_mut(&self.session) {
            state.reset_file_reference_transient();
        }
        let active_file_ref_trigger = if active_slash_trigger.is_none() {
            self.active_file_reference_trigger(&draft, cursor)
        } else {
            None
        };
        let Some(state) = self.states.get(&self.session) else {
            return div().into_any_element();
        };
        let input = state.input.clone();
        let queue_scroll = state.queue_scroll.clone();
        let attachment_scroll = state.attachment_scroll.clone();
        let attachment_feedback = state.attachment_feedback.clone();
        let draft_attachment_chips: Vec<DraftAttachmentChipView> = state
            .attachments
            .iter()
            .map(|att| DraftAttachmentChipView {
                id: att.id,
                name: att.name.clone(),
                is_image: att.is_image(),
                display_bytes: att.display_bytes(),
                preview_image: att.preview_image.clone(),
                status: att.status.clone(),
            })
            .collect();
        let has_uploading_attachments = state
            .attachments
            .iter()
            .any(|att| matches!(att.status, DraftAttachmentStatus::Uploading));
        let has_failed_attachments = state
            .attachments
            .iter()
            .any(|att| matches!(att.status, DraftAttachmentStatus::Failed { .. }));
        let has_ready_attachments = state
            .attachments
            .iter()
            .any(|att| matches!(att.status, DraftAttachmentStatus::Ready(_)));
        let slash_popover_scroll = state.slash_popover_scroll.clone();
        let slash_selected_index = state.slash_selected_index;
        let slash_feedback = state.slash_feedback.clone();
        let file_ref_scroll = state.file_ref_scroll.clone();
        let file_ref_selected_index = state.file_ref_selected_index;
        let file_ref_state = state.file_ref_state.clone();
        let is_slash_draft = is_slash_command_draft(&draft);
        let slash_in_flight_duplicate =
            is_slash_draft && self.is_slash_command_in_flight(draft.trim());
        let selection = self.current_selection();
        let decision_pending = self.has_blocking_approval() || self.has_blocking_question();
        let action_kind = action_kind(self.execution, decision_pending);
        let attachment_readiness = if has_uploading_attachments || has_failed_attachments {
            DraftAttachmentReadiness::Blocking
        } else if has_ready_attachments {
            DraftAttachmentReadiness::Ready
        } else {
            DraftAttachmentReadiness::None
        };
        let action = primary_action_with_attachments(
            self.connection,
            self.execution,
            decision_pending,
            selection.is_some(),
            &draft,
            attachment_readiness,
        );
        let online = self.connection == ConnectionState::Online;
        let submit_disabled = if is_slash_draft {
            !online || slash_in_flight_duplicate
        } else {
            action.is_none() || state.pending_submit.is_some() || self.prompt_pending
        };
        let can_steer_draft = !is_slash_draft
            && self.execution == ExecutionState::Running
            && online
            && selection.is_some()
            && (!draft.trim().is_empty() || has_ready_attachments)
            && !has_uploading_attachments
            && !has_failed_attachments
            && state.pending_submit.is_none()
            && !self.prompt_pending;
        let preferred = self.preferred_selection().cloned();
        let menu_focus = state.menu_focus.clone();
        let permission_focus = state.permission_focus.clone();
        let queue_focus = state.queue_focus.clone();
        let stats_focus = state.stats_focus.clone();
        let open_stats = state.open_stats.clone();
        let queue_paused = state.queue_paused;
        let lost_submit = state.lost_submit.clone();
        let running = self.execution == ExecutionState::Running;
        let parent = self.parent.upgrade().expect("composer owner is alive");
        let (host_catalog_ready, catalog_failures) = match parent.read(cx).host.as_ref() {
            Some(host) => host
                .sessions
                .try_borrow()
                .ok()
                .and_then(|sessions| {
                    sessions.get(&self.session).map(|active| {
                        (
                            active.bridge.catalog_ready(),
                            active.bridge.catalog_failures(),
                        )
                    })
                })
                .unwrap_or_else(|| (false, Rc::clone(&self.catalog_failures))),
            None => (true, Rc::clone(&self.catalog_failures)),
        };
        let catalog_available = online && !self.loading_models && host_catalog_ready;
        let has_approval_dock = self.has_any_approval_dock();
        let coexist_docks = has_approval_dock && self.user_question.is_some();
        let (body_cap, question_body_cap) = parent.read(cx).composer_layout_caps(
            window.viewport_size().height.into(),
            has_approval_dock,
            self.user_question.is_some(),
        );
        let queue_max_height = (body_cap - COMPOSER_CARD_RESERVE_HEIGHT)
            .clamp(QUEUE_LIST_MIN_HEIGHT, QUEUE_LIST_MAX_HEIGHT);
        let has_draft_attachments = !draft_attachment_chips.is_empty();
        let tight_attachment_budget = has_draft_attachments
            && has_approval_dock
            && (body_cap - COMPOSER_CARD_RESERVE_HEIGHT) < ATTACHMENT_STRIP_MAX_HEIGHT;
        let attachment_strip_max_height = if tight_attachment_budget {
            ATTACHMENT_STRIP_COMPACT_HEIGHT
        } else {
            (body_cap - COMPOSER_CARD_RESERVE_HEIGHT)
                .clamp(ATTACHMENT_STRIP_MIN_HEIGHT, ATTACHMENT_STRIP_MAX_HEIGHT)
        };
        let command_popover_max_height = (body_cap - COMPOSER_CARD_RESERVE_HEIGHT)
            .clamp(COMMAND_POPOVER_MIN_HEIGHT, COMMAND_POPOVER_MAX_HEIGHT);
        let completion_tab_completable = online
            && (active_slash_trigger.as_ref().is_some_and(|trigger| {
                !filter_slash_commands(self.commands.descriptors(), &trigger.query).is_empty()
            }) || (active_file_ref_trigger.is_some()
                && !file_ref_state.visible_candidates().is_empty()));
        let completion_popover = if let Some(trigger) = active_slash_trigger {
            build_slash_command_popover(
                &self.commands,
                &trigger.query,
                slash_selected_index,
                online,
                command_popover_max_height,
                slash_popover_scroll,
                tokens.clone(),
            )
            .map(|props| render_completion_popover(props, cx))
        } else if active_file_ref_trigger.is_some() {
            build_file_reference_popover(
                &file_ref_state,
                file_ref_selected_index,
                online,
                command_popover_max_height,
                file_ref_scroll,
                tokens.clone(),
            )
            .map(|props| render_completion_popover(props, cx))
        } else {
            None
        };
        let in_flight_commands =
            render_in_flight_commands(&self.commands.in_flight, online, &tokens, cx);
        let menu_listener = window.listener_for(&parent, |this, open: &bool, window, cx| {
            this.model_menu_changed(*open, window, cx);
        });
        let permission_menu_listener =
            window.listener_for(&parent, |this, open: &bool, window, cx| {
                this.permission_menu_changed(*open, window, cx);
            });
        let permission_error = self
            .permission
            .is_visible()
            .then(|| self.permission.error_message().map(str::to_owned))
            .flatten();
        let permission_catalog_failed =
            matches!(self.permission.catalog, PermissionCatalogState::Failed(_));
        let stats_projection = StatsProjection::project(self.stats.clone());
        let stats_dock = render_stats(
            &stats_projection,
            &self.session,
            &stats_focus,
            &open_stats,
            &cx.weak_entity(),
        );
        let queue_rows: Vec<QueueRowView> = state
            .queue
            .iter()
            .map(|row| QueueRowView {
                id: row.id.clone(),
                placement: row.placement,
                origin: self.origin_for(row.rpc_id.as_deref()),
                host_text: row.host_text.clone(),
                attachment_count: row.has_attachments.then_some(row.attachment_count),
                dirty: row.is_dirty(cx),
                remote_conflict: row.remote_conflict,
                saving: row.pending_edit_text.is_some(),
                input: row.input.clone(),
            })
            .collect();
        let queue_region = (!queue_rows.is_empty()).then(|| {
            render_queue_region(
                QueueRegionProps {
                    rows: queue_rows,
                    paused: queue_paused,
                    online,
                    running,
                    max_height: queue_max_height,
                    scroll: queue_scroll,
                    focus: queue_focus,
                    tokens: tokens.clone(),
                },
                cx,
            )
        });
        let feedback = self.feedback.clone();
        let approval_dock = if let Some(call) = self.approval.clone() {
            let can_approve = online
                && call.key.session == self.session
                && matches!(call.approval, ApprovalState::Pending);
            Some(approval_dock::DockContext {
                heading: approval_dock::heading(call.approval),
                notice: approval_dock::unavailable_notice(
                    self.connection,
                    call.approval,
                    can_approve,
                ),
                show_source: online
                    && matches!(call.approval, ApprovalState::Pending | ApprovalState::Stale),
                item: ApprovalDockItem::ToolCall(call),
                connection: self.connection,
                generation: self.generation,
                can_approve,
                focus: state.approval_focus.clone(),
                tokens: tokens.clone(),
            })
        } else if let Some(approval) = self.standalone_approval.clone() {
            let can_approve =
                online && approval.generation == self.generation && approval.state.is_answerable();
            Some(approval_dock::DockContext {
                heading: approval_dock::standalone_heading(approval.state),
                notice: approval_dock::standalone_unavailable_notice(
                    self.connection,
                    approval.state,
                    can_approve,
                ),
                show_source: false,
                item: ApprovalDockItem::Standalone(approval),
                connection: self.connection,
                generation: self.generation,
                can_approve,
                focus: state.approval_focus.clone(),
                tokens: tokens.clone(),
            })
        } else {
            None
        };
        let question_dock = self.user_question.clone().and_then(|projection| {
            let draft = state
                .question_draft
                .as_ref()
                .filter(|draft| draft.event_id == projection.event_id)?;
            let step = if projection.questions.is_empty() {
                0
            } else {
                draft.current_step.min(projection.questions.len() - 1)
            };
            let current_item = projection.questions.get(step);
            let item_draft = current_item.and_then(|item| draft.answers.get(&item.id));
            let question_markdown = current_item
                .and_then(|item| {
                    draft
                        .markdown
                        .get(&question_dock::question_markdown_key(&item.id))
                })
                .cloned();
            let detail_markdown = current_item
                .and_then(|item| {
                    draft
                        .markdown
                        .get(&question_dock::detail_markdown_key(&item.id))
                })
                .cloned();
            let has_answer = match (current_item, item_draft) {
                (Some(item), Some(item_draft)) => item_draft.has_answer(item, cx),
                _ => false,
            };
            Some(question_dock::DockContext {
                session: self.session.clone(),
                connection: self.connection,
                projection,
                current_step: step,
                body_scroll: draft.body_scroll.clone(),
                body_max_height: question_body_cap,
                pending_link: std::sync::Arc::clone(&draft.pending_link),
                question_markdown,
                detail_markdown,
                selected: item_draft.map_or_default(|draft| draft.selected.clone()),
                custom_active: item_draft.is_some_and(|draft| draft.custom_active),
                skipped: item_draft.is_some_and(|draft| draft.skipped),
                custom_input: item_draft.map(|draft| draft.custom_input.clone()),
                has_answer,
                focus: state.question_focus.clone(),
                tokens: tokens.clone(),
            })
        });

        let attachment_feedback_banner = attachment_feedback
            .as_deref()
            .map(|msg| render_attachment_feedback(msg, &tokens, cx));
        let attachment_strip = render_draft_attachment_strip(
            &draft_attachment_chips,
            online,
            attachment_strip_max_height,
            &attachment_scroll,
            &tokens,
            cx,
        );
        let composer_paste_owner = cx.weak_entity();
        let drop_ring = tokens.projected.ring;
        let drop_bg = tokens.metis.code_surface;

        div()
            .id("session-composer")
            .test_support()
            .flex()
            .flex_col()
            .w_full()
            .when(tight_attachment_budget, |root| root.gap_1().py_1())
            .when(!tight_attachment_budget, |root| root.gap_2().py_2())
            .text_color(tokens.projected.foreground)
            .text_size(tokens.metis.metadata_font_size)
            .on_drop(cx.listener(|this, paths: &ExternalPaths, _, cx| {
                this.handle_external_paths_drop(paths, cx);
            }))
            .on_action(cx.listener(|this, action: &SelectModel, _, cx| {
                if action.session == this.session && action.generation == this.generation {
                    this.select_model(&action.route, cx);
                }
            }))
            .on_action(cx.listener(|this, action: &SelectEffort, _, cx| {
                if action.session == this.session && action.generation == this.generation {
                    this.select_effort(&action.selection, cx);
                }
            }))
            .on_action(cx.listener(|this, _: &OpenModelsSettings, window, cx| {
                if let Some(parent) = this.parent.upgrade() {
                    let trigger_focus = this.menu_focus(cx);
                    parent.update(cx, |workbench, cx| {
                        workbench.open_models_settings_from_composer(trigger_focus, window, cx);
                    });
                }
            }))
            .on_action(
                cx.listener(|this, action: &SelectPermissionPreset, window, cx| {
                    if action.session != this.session || action.generation != this.generation {
                        return;
                    }
                    let parent = this.parent.clone();
                    let session = action.session.clone();
                    let preset = action.preset.clone();
                    let return_focus = this.permission_focus(cx);
                    // Defer via `window.defer` (no entity borrowed) so Workbench can sync the
                    // updated `SessionPermissionState` back into Composer without re-entrancy.
                    window.defer(cx, move |window, cx| {
                        if let Some(parent) = parent.upgrade() {
                            parent.update(cx, |workbench, cx| {
                                let _ = workbench.request_session_permission_preset(
                                    &session,
                                    preset,
                                    Some(return_focus),
                                    window,
                                    cx,
                                );
                            });
                        }
                    });
                }),
            )
            .on_action(
                cx.listener(|this, action: &RetryPermissionCatalog, window, cx| {
                    if action.session != this.session || action.generation != this.generation {
                        return;
                    }
                    let parent = this.parent.clone();
                    window.defer(cx, move |_, cx| {
                        if let Some(parent) = parent.upgrade() {
                            parent.update(cx, |workbench, cx| {
                                workbench.retry_permission_catalog(cx);
                            });
                        }
                    });
                }),
            )
            .children(approval_dock.map(|dock| approval_dock::render(&dock, cx)))
            .children(question_dock.map(|dock| question_dock::render(&dock, cx)))
            .child(
                div()
                    .id("session-composer-body-region")
                    .test_support()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .when(coexist_docks, |body| {
                        body.max_h(px(body_cap)).overflow_hidden()
                    })
                    .children(queue_region)
                    .children(lost_submit.map(|_| {
                        div()
                            .id("composer-lost-submit-banner")
                            .test_support()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .p_2()
                            .rounded_md()
                            .border_1()
                            .border_color(tokens.metis.border_subtle)
                            .bg(tokens.metis.code_surface)
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .text_color(tokens.metis.foreground_secondary)
                                    .child(Label::new(
                                        "Queued message canceled during disconnect.",
                                    )),
                            )
                            .child(
                                Button::new("composer-resend-lost")
                                    .label("Resend message")
                                    .disabled(!online || self.prompt_pending)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.resend_lost_submit(cx);
                                    })),
                            )
                            .child(
                                Button::new("composer-dismiss-lost")
                                    .label("Dismiss")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.dismiss_lost_submit(cx);
                                    })),
                            )
                    }))
                    .children(permission_error.map(|error| {
                        let bounded =
                            truncate_utf8(&collapse_whitespace(&error), MAX_PERMISSION_ERROR_BYTES);
                        div()
                            .id("permission-preset-error")
                            .test_support()
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .px_2()
                            .py_1()
                            .rounded_md()
                            .border_1()
                            .border_color(tokens.metis.border_subtle)
                            .bg(tokens.metis.code_surface)
                            .child(
                                div()
                                    .flex()
                                    .flex_1()
                                    .min_w_0()
                                    .items_center()
                                    .gap_1p5()
                                    .text_color(tokens.metis.status_info)
                                    .child(Icon::new(IconName::TriangleAlert).xsmall())
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .text_color(tokens.metis.foreground_secondary)
                                            .child(Label::new(bounded)),
                                    ),
                            )
                            .children((permission_catalog_failed && online).then(|| {
                                Button::new("permission-preset-retry")
                                    .ghost()
                                    .small()
                                    .label("Retry loading permissions")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        let parent = this.parent.clone();
                                        window.defer(cx, move |_, cx| {
                                            if let Some(parent) = parent.upgrade() {
                                                parent.update(cx, |workbench, cx| {
                                                    workbench.retry_permission_catalog(cx);
                                                });
                                            }
                                        });
                                    }))
                            }))
                    }))
                    .children(in_flight_commands)
                    .children(
                        slash_feedback
                            .as_ref()
                            .map(|notice| render_slash_feedback(notice, &tokens)),
                    )
                    .children(feedback.map(|feedback| {
                        div()
                            .id("composer-feedback")
                            .test_support()
                            .text_color(tokens.metis.foreground_secondary)
                            .child(Label::new(feedback))
                    }))
                    .children(completion_popover)
                    .child(
                        div()
                            .id("composer-card")
                            .test_support()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .when(tight_attachment_budget, gpui_kit::Styled::p_1p5)
                            .when(!tight_attachment_budget, gpui_kit::Styled::p_2)
                            .rounded_md()
                            .border_1()
                            .border_color(tokens.projected.border)
                            .bg(tokens.projected.popover)
                            .drag_over::<ExternalPaths>(move |style, _, _, _| {
                                if online {
                                    style.border_color(drop_ring).bg(drop_bg)
                                } else {
                                    style
                                }
                            })
                            .children(attachment_feedback_banner)
                            .children(attachment_strip)
                            .child(
                                div()
                                    .id("composer-editor")
                                    .test_support()
                                    .when(tight_attachment_budget, |editor| {
                                        editor
                                            .max_h(px(COMPOSER_EDITOR_COMPACT_HEIGHT))
                                            .overflow_hidden()
                                    })
                                    .when(completion_tab_completable, |editor| {
                                        editor.key_context(SLASH_POPOVER_CONTEXT)
                                    })
                                    .on_action(cx.listener(
                                        |this, _: &AcceptSlashCompletion, window, cx| {
                                            if this.accept_highlighted_completion(window, cx) {
                                                cx.stop_propagation();
                                            }
                                        },
                                    ))
                                    .capture_action(cx.listener(|this, _: &InputEscape, _, cx| {
                                        if this.dismiss_completion_popover(cx) {
                                            cx.stop_propagation();
                                        }
                                    }))
                                    .capture_action(cx.listener(|this, _: &InputMoveUp, _, cx| {
                                        if this.step_completion_popover(false, cx) {
                                            cx.stop_propagation();
                                        }
                                    }))
                                    .capture_action(cx.listener(
                                        |this, _: &InputMoveDown, _, cx| {
                                            if this.step_completion_popover(true, cx) {
                                                cx.stop_propagation();
                                            }
                                        },
                                    ))
                                    .capture_action(cx.listener(
                                        |this, _: &InputIndent, window, cx| {
                                            if this.accept_highlighted_completion(window, cx) {
                                                cx.stop_propagation();
                                            }
                                        },
                                    ))
                                    .capture_action(cx.listener(
                                        |this, action: &InputEnter, window, cx| {
                                            if !action.secondary
                                                && this.handle_completion_enter(window, cx)
                                            {
                                                cx.stop_propagation();
                                            }
                                        },
                                    ))
                                    .capture_key_down(cx.listener(Self::handle_editor_key_down))
                                    .child(
                                        Textarea::new(&input).w_full().bordered(false).on_paste(
                                            move |item, _, cx| {
                                                composer_paste_owner
                                                    .update(cx, |composer, cx| {
                                                        composer.handle_clipboard_paste(item, cx)
                                                    })
                                                    .unwrap_or(false)
                                            },
                                        ),
                                    ),
                            )
                            .child(
                                div()
                                    .id("composer-toolbar")
                                    .test_support()
                                    .flex()
                                    .flex_wrap()
                                    .items_center()
                                    .gap_x_2()
                                    .gap_y_1()
                                    .child(
                                        Button::new("composer-attach")
                                            .ghost()
                                            .small()
                                            .accessibility_label("Attach file…")
                                            .tooltip(if online {
                                                "Attach files or images…"
                                            } else {
                                                "Host is offline — reconnect to attach files."
                                            })
                                            .min_h(px(ATTACHMENT_ACTION_MIN_HEIGHT))
                                            .min_w(px(ATTACHMENT_ACTION_MIN_HEIGHT))
                                            .disabled(!online)
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.open_file_picker(window, cx);
                                            }))
                                            .child(Icon::new(AssetIconName::Paperclip).xsmall()),
                                    )
                                    .children(self.permission.is_visible().then(|| {
                                        PermissionPresetControl {
                                            permission: self.permission.clone(),
                                            connection: self.connection,
                                            session: self.session.clone(),
                                            generation: self.generation,
                                            focus: permission_focus,
                                            tokens: tokens.clone(),
                                            on_open_change: Rc::new(move |open, window, cx| {
                                                permission_menu_listener(open, window, cx);
                                            }),
                                        }
                                    }))
                                    .child(div().flex_1().min_w_0())
                                    .child(ModelEffortControl {
                                        models: Rc::clone(&self.models),
                                        failures: catalog_failures,
                                        preferred,
                                        loading: self.loading_models,
                                        catalog_available,
                                        session: self.session.clone(),
                                        generation: self.generation,
                                        focus: menu_focus,
                                        on_open_change: Rc::new(move |open, window, cx| {
                                            menu_listener(open, window, cx);
                                        }),
                                    })
                                    .children(running.then(|| {
                                        Button::new("composer-steer")
                                            .ghost()
                                            .label("Steer")
                                            .disabled(!can_steer_draft)
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.steer_draft(window, cx);
                                            }))
                                    }))
                                    .child(
                                        Button::new("composer-submit")
                                            .ghost()
                                            .label(if is_slash_draft {
                                                "Run command"
                                            } else {
                                                match action_kind {
                                                    ComposerAction::Send => "Send",
                                                    ComposerAction::Queue => "Queue",
                                                }
                                            })
                                            .loading(!is_slash_draft && has_uploading_attachments)
                                            .disabled(submit_disabled)
                                            .on_click(cx.listener(|this, _, window, cx| {
                                                this.submit(window, cx);
                                            })),
                                    ),
                            ),
                    ),
            )
            .children(stats_dock)
            .into_any_element()
    }
}

#[derive(Clone, Debug, PartialEq, gpui_kit::Action)]
#[action(namespace = metis_workbench, no_json)]
struct SelectModel {
    session: SessionKey,
    generation: u64,
    route: ModelRoute,
}

#[derive(Clone, Debug, PartialEq, gpui_kit::Action)]
#[action(namespace = metis_workbench, no_json)]
struct SelectEffort {
    session: SessionKey,
    generation: u64,
    selection: ModelSelection,
}

#[derive(Clone, Debug, Default, PartialEq, gpui_kit::Action)]
#[action(namespace = metis_workbench, no_json)]
struct AcceptSlashCompletion;

#[derive(Clone, Debug, Default, PartialEq, gpui_kit::Action)]
#[action(namespace = metis_workbench, no_json)]
struct OpenModelsSettings;

#[derive(Clone, Debug, PartialEq, gpui_kit::Action)]
#[action(namespace = metis_workbench, no_json)]
struct SelectPermissionPreset {
    session: SessionKey,
    generation: u64,
    preset: String,
}

#[derive(Clone, Debug, PartialEq, gpui_kit::Action)]
#[action(namespace = metis_workbench, no_json)]
struct RetryPermissionCatalog {
    session: SessionKey,
    generation: u64,
}

const MAX_MENU_FAILURE_ROWS: usize = 4;
const MAX_MENU_FAILURE_PROVIDER_BYTES: usize = 24;
const MAX_MENU_FAILURE_REASON_BYTES: usize = 56;
const MAX_PERMISSION_ERROR_BYTES: usize = 120;
const MAX_PERMISSION_MENU_ERROR_BYTES: usize = 64;
const MAX_PERMISSION_TRIGGER_NAME_BYTES: usize = 24;
const MAX_PERMISSION_NAME_BYTES: usize = 36;
const MAX_PERMISSION_DESC_BYTES: usize = 72;
const PERMISSION_TRIGGER_MAX_WIDTH: f32 = 220.;
const PERMISSION_MENU_MAX_WIDTH: f32 = 340.;

#[derive(gpui_kit::IntoElement)]
struct PermissionPresetControl {
    permission: SessionPermissionState,
    connection: ConnectionState,
    session: SessionKey,
    generation: u64,
    focus: FocusHandle,
    tokens: ResolvedTokens,
    on_open_change: OpenChangeHandler,
}

impl PermissionPresetControl {
    fn is_risky_current(&self) -> bool {
        self.permission
            .current_value()
            .is_some_and(SessionPermissionState::requires_confirmation)
    }

    fn sanitized_display_name(&self) -> String {
        let collapsed = self
            .permission
            .display_name()
            .map(|name| collapse_whitespace(&name))
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "Permissions".to_owned());
        truncate_utf8(&collapsed, MAX_PERMISSION_TRIGGER_NAME_BYTES)
    }

    fn trigger_label(&self) -> String {
        let base = self.sanitized_display_name();
        if self.permission.is_switching() {
            format!("{base} · Switching…")
        } else if matches!(self.permission.catalog, PermissionCatalogState::Loading) {
            format!("{base} · Loading…")
        } else if self.connection != ConnectionState::Online {
            format!("{base} · Offline")
        } else if self.permission.is_custom() {
            format!("{base} (Read-only)")
        } else {
            base
        }
    }

    fn accessibility_name(&self) -> String {
        let current = self.sanitized_display_name();
        if self.permission.is_switching() {
            format!("Permission preset: {current}, switching")
        } else if matches!(self.permission.catalog, PermissionCatalogState::Loading) {
            format!("Permission preset: {current}, loading options")
        } else if self.connection != ConnectionState::Online {
            format!("Permission preset: {current}, offline — reconnect to Host to change")
        } else if self.permission.is_custom() {
            "Permission preset: Custom (read-only derived permissions)".to_owned()
        } else {
            format!("Permission preset: {current}")
        }
    }

    fn tooltip_hint(&self) -> Option<&'static str> {
        if self.connection != ConnectionState::Online {
            Some("Host offline — reconnect to change permission preset.")
        } else if self.permission.is_switching() {
            Some("Applying permission preset change…")
        } else if matches!(self.permission.catalog, PermissionCatalogState::Loading) {
            Some("Loading permission presets from Host…")
        } else if self.permission.is_custom() {
            Some("Custom permissions are active (read-only). Choose a preset to replace them.")
        } else if matches!(self.permission.catalog, PermissionCatalogState::Failed(_)) {
            Some("Permission presets failed to load. Open menu to retry.")
        } else {
            None
        }
    }
}

impl RenderOnce for PermissionPresetControl {
    fn render(self, _: &mut Window, _: &mut App) -> impl IntoElement {
        let label = self.trigger_label();
        let a11y_label = self.accessibility_name();
        let tooltip = self.tooltip_hint();
        let is_risky = self.is_risky_current();
        let is_loading = self.permission.is_switching()
            || matches!(self.permission.catalog, PermissionCatalogState::Loading);
        let online = self.connection == ConnectionState::Online;
        let catalog_failed = matches!(self.permission.catalog, PermissionCatalogState::Failed(_));
        let interactive = online
            && !is_loading
            && (self.permission.can_switch(self.connection) || catalog_failed);
        let disabled = !interactive;

        let status_icon = if is_risky && !is_loading {
            Some(
                Icon::new(IconName::TriangleAlert)
                    .xsmall()
                    .text_color(self.tokens.metis.status_info),
            )
        } else if catalog_failed && !is_loading {
            Some(
                Icon::new(IconName::CircleAlert)
                    .xsmall()
                    .text_color(self.tokens.metis.status_info),
            )
        } else {
            None
        };

        let button = Button::new("permission-preset")
            .ghost()
            .label(label)
            .accessibility_label(a11y_label)
            .dropdown_caret(interactive)
            .loading(is_loading)
            .disabled(disabled)
            .max_w(px(PERMISSION_TRIGGER_MAX_WIDTH))
            .track_focus(&self.focus)
            .when_some(status_icon, Button::icon)
            .when_some(tooltip, Button::tooltip);

        if disabled {
            return button.into_any_element();
        }

        let permission = self.permission;
        let session = self.session;
        let generation = self.generation;
        let action_context = self.focus.clone();
        let on_open_change = self.on_open_change;
        let tokens = self.tokens;

        button
            .dropdown_menu(move |menu, _, _| {
                build_permission_menu(
                    menu.action_context(action_context.clone())
                        .max_w(px(PERMISSION_MENU_MAX_WIDTH)),
                    &permission,
                    &session,
                    generation,
                    &tokens,
                )
            })
            .on_open_change(move |open, window, cx| on_open_change(open, window, cx))
            .into_any_element()
    }
}

fn render_permission_option_row(
    name: String,
    description: Option<String>,
    risk_tag: Option<&'static str>,
    risky: bool,
    tokens: &ResolvedTokens,
) -> impl IntoElement + use<> {
    div()
        .flex()
        .flex_col()
        .flex_1()
        .min_w_0()
        .py_0p5()
        .gap_0p5()
        .child(
            div()
                .flex()
                .items_center()
                .min_w_0()
                .gap_1p5()
                .child(
                    div()
                        .min_w_0()
                        .overflow_hidden()
                        .text_color(tokens.projected.foreground)
                        .child(Label::new(name)),
                )
                .children(risky.then(|| {
                    div()
                        .flex()
                        .flex_shrink_0()
                        .items_center()
                        .gap_1()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.status_info)
                        .child(Icon::new(IconName::TriangleAlert).xsmall())
                        .children(risk_tag.map(Label::new))
                })),
        )
        .children(description.map(|desc| {
            div()
                .min_w_0()
                .overflow_hidden()
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.metis.foreground_secondary)
                .child(Label::new(desc))
        }))
}

fn build_permission_menu(
    mut menu: PopupMenu,
    permission: &SessionPermissionState,
    session: &SessionKey,
    generation: u64,
    tokens: &ResolvedTokens,
) -> PopupMenu {
    let current = permission.current_value();
    if permission.is_custom() {
        menu = menu
            .label("Custom permissions active (read-only). Select a preset to replace.")
            .separator();
    } else if permission.is_unknown_preset()
        && let Some(raw) = current
    {
        let bounded = sanitize_single_line(raw, MAX_PERMISSION_NAME_BYTES);
        menu = menu
            .label(format!("Current preset: {bounded} (not in catalog)"))
            .separator();
    }

    match &permission.catalog {
        PermissionCatalogState::Ready(catalog) => {
            let mut added_any = false;
            for option in &catalog.options {
                if option.value == PERMISSION_PRESET_CUSTOM {
                    continue;
                }
                added_any = true;
                let checked = current == Some(option.value.as_str());
                let risky = SessionPermissionState::requires_confirmation(&option.value);
                let name = {
                    let sanitized = sanitize_single_line(&option.name, MAX_PERMISSION_NAME_BYTES);
                    if sanitized.is_empty() {
                        sanitize_single_line(&option.value, MAX_PERMISSION_NAME_BYTES)
                    } else {
                        sanitized
                    }
                };
                let description = option
                    .description
                    .as_deref()
                    .map(|desc| sanitize_single_line(desc, MAX_PERMISSION_DESC_BYTES))
                    .filter(|desc| !desc.is_empty());
                let risk_tag = match option.value.as_str() {
                    PERMISSION_PRESET_DANGER_FULL_ACCESS => Some("No sandbox · confirm…"),
                    PERMISSION_PRESET_AUTO => Some("Auto-approve · confirm…"),
                    _ => None,
                };
                let tokens = tokens.clone();
                let action = Box::new(SelectPermissionPreset {
                    session: session.clone(),
                    generation,
                    preset: option.value.clone(),
                });
                menu = menu.menu_element_with_check(checked, action, move |_, _| {
                    render_permission_option_row(
                        name.clone(),
                        description.clone(),
                        risk_tag,
                        risky,
                        &tokens,
                    )
                });
            }
            if !added_any {
                menu = menu.label("No permission presets available");
            }
        }
        PermissionCatalogState::Failed(error) => {
            let reason =
                truncate_utf8(&collapse_whitespace(error), MAX_PERMISSION_MENU_ERROR_BYTES);
            menu = menu
                .label(format!("Permissions unavailable: {reason}"))
                .separator()
                .menu(
                    "Retry loading permissions",
                    Box::new(RetryPermissionCatalog {
                        session: session.clone(),
                        generation,
                    }),
                );
        }
        PermissionCatalogState::Loading => {
            menu = menu.label("Loading permission presets…");
        }
        PermissionCatalogState::Unsupported => {}
    }

    if let Some(error) = permission.last_error.as_deref() {
        let reason = truncate_utf8(&collapse_whitespace(error), MAX_PERMISSION_MENU_ERROR_BYTES);
        menu = menu.separator().label(format!("Switch failed: {reason}"));
    }

    menu
}

#[derive(gpui_kit::IntoElement)]
struct ModelEffortControl {
    models: Rc<Vec<CatalogModel>>,
    failures: Rc<Vec<CatalogProviderFailure>>,
    preferred: Option<ModelSelection>,
    loading: bool,
    catalog_available: bool,
    session: SessionKey,
    generation: u64,
    focus: FocusHandle,
    on_open_change: OpenChangeHandler,
}

impl ModelEffortControl {
    fn trigger_label(&self) -> String {
        let current = self.preferred.as_ref().and_then(|selection| {
            self.models
                .iter()
                .find(|model| model.route == selection.route)
        });
        let model_name = current.map_or_else(
            || {
                if self.loading {
                    "Loading models…"
                } else if self.models.is_empty() || self.preferred.is_some() {
                    "Model unavailable"
                } else {
                    "Select model"
                }
                .to_owned()
            },
            |model| trigger_model_label(model, &self.models),
        );
        let selected_effort = self
            .preferred
            .as_ref()
            .and_then(|selection| selection.effort.as_deref());
        let effort_label = current
            .filter(|model| !model.efforts.is_empty())
            .map(
                |model| match selected_effort.or(model.default_effort.as_deref()) {
                    Some(id) => model
                        .efforts
                        .iter()
                        .find(|effort| effort.id == id)
                        .map_or("Select effort", |effort| effort.name.as_str()),
                    None => "Default",
                },
            );
        match effort_label {
            Some(effort) => format!("{model_name} + {effort}"),
            None => model_name,
        }
    }
}

impl RenderOnce for ModelEffortControl {
    fn render(self, _: &mut Window, _: &mut App) -> impl IntoElement {
        let label = self.trigger_label();
        let disabled = self.loading
            || (self.models.is_empty() && self.failures.is_empty() && !self.catalog_available);
        let models = self.models;
        let failures = self.failures;
        let preferred = self.preferred;
        let session = self.session;
        let generation = self.generation;
        let action_context = self.focus.clone();
        let on_open_change = self.on_open_change;
        Button::new("model-effort")
            .ghost()
            .label(label)
            .dropdown_caret(true)
            .disabled(disabled)
            .track_focus(&self.focus)
            .dropdown_menu(move |menu, window, cx| {
                let mut menu = menu.action_context(action_context.clone());
                if models.is_empty() {
                    menu = menu
                        .label("No available models")
                        .menu("Configure models…", Box::new(OpenModelsSettings));
                } else {
                    let model_rows = Rc::clone(&models);
                    let model_session = session.clone();
                    let selected_route =
                        preferred.as_ref().map(|selection| selection.route.clone());
                    let checked_route = selected_route.clone();
                    menu = menu.submenu("Model", window, cx, move |menu, _, _| {
                        build_model_submenu(
                            menu,
                            &model_rows,
                            checked_route.as_ref(),
                            &model_session,
                            generation,
                        )
                    });
                    if let Some(model) = selected_route
                        .and_then(|route| models.iter().find(|model| model.route == route))
                        .filter(|model| !model.efforts.is_empty())
                    {
                        let selected_effort = preferred
                            .as_ref()
                            .and_then(|selection| selection.effort.clone())
                            .or_else(|| model.default_effort.clone());
                        let route = model.route.clone();
                        let efforts = model.efforts.clone();
                        let has_default = model.default_effort.is_some();
                        let effort_session = session.clone();
                        menu = menu.submenu("Effort", window, cx, move |menu, _, _| {
                            build_effort_submenu(
                                menu,
                                &route,
                                &efforts,
                                has_default,
                                selected_effort.as_deref(),
                                &effort_session,
                                generation,
                            )
                        });
                    }
                }
                let menu = append_catalog_failures(menu, &failures);
                if models.is_empty() {
                    menu
                } else {
                    menu.separator()
                        .menu("Manage models…", Box::new(OpenModelsSettings))
                }
            })
            .on_open_change(move |open, window, cx| on_open_change(open, window, cx))
    }
}

fn build_model_submenu(
    mut menu: PopupMenu,
    models: &[CatalogModel],
    checked_route: Option<&ModelRoute>,
    session: &SessionKey,
    generation: u64,
) -> PopupMenu {
    for (group_index, (provider_label, entries)) in
        group_models_by_provider(models).into_iter().enumerate()
    {
        if group_index > 0 {
            menu = menu.separator();
        }
        menu = menu.label(provider_label);
        let mut names = HashMap::new();
        for model in &entries {
            *names.entry(model.name.as_str()).or_insert(0usize) += 1;
        }
        for model in entries {
            menu = menu.menu_with_check(
                grouped_model_label(model, names[model.name.as_str()] > 1),
                checked_route == Some(&model.route),
                Box::new(SelectModel {
                    session: session.clone(),
                    generation,
                    route: model.route.clone(),
                }),
            );
        }
    }
    menu
}

fn build_effort_submenu(
    menu: PopupMenu,
    route: &ModelRoute,
    efforts: &[metis::client::ModelEffort],
    has_default: bool,
    selected_effort: Option<&str>,
    session: &SessionKey,
    generation: u64,
) -> PopupMenu {
    let effort_action = |effort| {
        Box::new(SelectEffort {
            session: session.clone(),
            generation,
            selection: ModelSelection {
                route: route.clone(),
                effort,
            },
        })
    };
    let menu = if has_default {
        menu
    } else {
        menu.menu_with_check("Default", selected_effort.is_none(), effort_action(None))
    };
    efforts.iter().fold(menu, |menu, effort| {
        menu.menu_with_check(
            effort.name.clone(),
            selected_effort == Some(effort.id.as_str()),
            effort_action(Some(effort.id.clone())),
        )
    })
}

fn append_catalog_failures(mut menu: PopupMenu, failures: &[CatalogProviderFailure]) -> PopupMenu {
    if failures.is_empty() {
        return menu;
    }
    menu = menu.separator().label(failure_count_label(failures.len()));
    for failure in failures.iter().take(MAX_MENU_FAILURE_ROWS) {
        menu = menu.label(format_failure_menu_label(failure));
    }
    if failures.len() > MAX_MENU_FAILURE_ROWS {
        menu = menu.label(format!(
            "+{} more failed",
            failures.len() - MAX_MENU_FAILURE_ROWS
        ));
    }
    menu
}

fn group_models_by_provider(models: &[CatalogModel]) -> Vec<(String, Vec<&CatalogModel>)> {
    let mut groups: Vec<(String, String, Vec<&CatalogModel>)> = Vec::new();
    for model in models {
        if let Some((_, _, entries)) = groups
            .iter_mut()
            .find(|(provider_id, _, _)| provider_id == &model.route.provider)
        {
            entries.push(model);
        } else {
            groups.push((
                model.route.provider.clone(),
                model.provider_display_name().to_owned(),
                vec![model],
            ));
        }
    }
    let mut display_counts: HashMap<String, usize> = HashMap::new();
    for (_, display_name, _) in &groups {
        *display_counts.entry(display_name.clone()).or_insert(0) += 1;
    }
    groups
        .into_iter()
        .map(|(provider_id, display_name, entries)| {
            let header = if display_counts[&display_name] > 1 && display_name != provider_id {
                format!("{display_name} ({provider_id})")
            } else {
                display_name
            };
            (header, entries)
        })
        .collect()
}

fn grouped_model_label(model: &CatalogModel, duplicate_in_provider: bool) -> String {
    if duplicate_in_provider {
        format!("{} · {}", model.name, model.route.model)
    } else {
        model.name.clone()
    }
}

fn trigger_model_label(model: &CatalogModel, models: &[CatalogModel]) -> String {
    let duplicate_name = models
        .iter()
        .any(|other| other.route != model.route && other.name == model.name);
    if !duplicate_name {
        return model.name.clone();
    }
    let provider_label = model.provider_display_name();
    let duplicate_provider_label = models.iter().any(|other| {
        other.route != model.route
            && other.name == model.name
            && other.provider_display_name() == provider_label
    });
    if duplicate_provider_label {
        format!(
            "{} · {}/{}",
            model.name, model.route.provider, model.route.model
        )
    } else {
        format!("{} · {provider_label}", model.name)
    }
}

fn failure_count_label(count: usize) -> String {
    if count == 1 {
        "1 provider failed".to_owned()
    } else {
        format!("{count} providers failed")
    }
}

fn format_failure_menu_label(failure: &CatalogProviderFailure) -> String {
    let provider = truncate_utf8(
        &collapse_whitespace(failure.display_name()),
        MAX_MENU_FAILURE_PROVIDER_BYTES,
    );
    let reason = truncate_utf8(
        &collapse_whitespace(&failure.reason),
        MAX_MENU_FAILURE_REASON_BYTES,
    );
    format!("{provider}: {reason}")
}

pub(super) fn sanitize_single_line(text: &str, max_bytes: usize) -> String {
    truncate_utf8(&collapse_whitespace(text), max_bytes)
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut boundary = max_bytes;
    while !text.is_char_boundary(boundary) {
        boundary -= 1;
    }
    let mut truncated = text[..boundary].trim_end().to_owned();
    truncated.push('…');
    truncated
}

fn render_stats(
    stats: &StatsProjection,
    session: &SessionKey,
    focus: &BTreeMap<StatsDomain, FocusHandle>,
    open: &BTreeSet<StatsDomain>,
    owner: &WeakEntity<Composer>,
) -> Option<gpui_kit::AnyElement> {
    if !stats.has_visible_domain() {
        return None;
    }
    let mut dock = div()
        .id("composer-stats")
        .test_support()
        .w_full()
        .flex()
        .flex_wrap()
        .items_start()
        .justify_center()
        .gap_x_3()
        .gap_y_1();
    if let Some(activity) = &stats.activity {
        let summary = format!(
            "Activity · {} turns · {} steps",
            activity.turns, activity.steps
        );
        let details = format!(
            "LLM {} · Tools {} · TTFT {} · {}",
            activity.llm_duration(),
            activity.tool_duration(),
            activity
                .average_ttft_duration()
                .unwrap_or_else(|| "unavailable".to_owned()),
            activity
                .decode_speed()
                .unwrap_or_else(|| "speed unavailable".to_owned())
        );
        dock = dock.child(stats_disclosure(
            StatsDomain::Activity,
            summary,
            details,
            session,
            focus,
            open,
            owner,
        ));
    }
    if let Some(usage) = &stats.usage {
        let summary = format!("Usage · {} tokens", usage.compact_total);
        let details = format!(
            "Billed input {} · Total {}{}",
            usage.billed_input,
            usage.total,
            usage
                .cache_hit_percent
                .as_ref()
                .map_or(String::new(), |percent| format!(" · Cache hit {percent}"))
        );
        dock = dock.child(stats_disclosure(
            StatsDomain::Usage,
            summary,
            details,
            session,
            focus,
            open,
            owner,
        ));
    }
    if let Some(context) = &stats.context {
        let summary = format!("Context · {}%", context.percent);
        let details = context
            .segments
            .iter()
            .map(|segment| {
                let label = match segment.kind {
                    ContextSegmentKind::System => "System",
                    ContextSegmentKind::Tools => "Tools",
                    ContextSegmentKind::Messages => "Messages",
                    ContextSegmentKind::Unclassified => "Unclassified",
                };
                format!("{label} {:.1}%", segment.width_percent)
            })
            .collect::<Vec<_>>()
            .join(" · ");
        dock = dock.child(stats_disclosure(
            StatsDomain::Context,
            summary,
            if details.is_empty() {
                "No estimated context breakdown.".to_owned()
            } else {
                details
            },
            session,
            focus,
            open,
            owner,
        ));
    }
    Some(dock.into_any_element())
}

fn stats_disclosure(
    domain: StatsDomain,
    summary: String,
    details: String,
    session: &SessionKey,
    focus: &BTreeMap<StatsDomain, FocusHandle>,
    open: &BTreeSet<StatsDomain>,
    owner: &WeakEntity<Composer>,
) -> impl IntoElement {
    let id = logical_id(
        match domain {
            StatsDomain::Activity => "activity",
            StatsDomain::Usage => "usage",
            StatsDomain::Context => "context",
        },
        &[&session_id(session)],
    );
    let owner = owner.clone();
    div().max_w_full().min_w_0().child(
        super::super::disclosure::Disclosure::new(
            id,
            open.contains(&domain),
            focus
                .get(&domain)
                .cloned()
                .expect("stats focus is installed"),
        )
        .summary(summary)
        .body(div().max_w_full().child(details))
        .on_toggle(move |open, _, cx| {
            owner
                .update(cx, |composer, cx| composer.toggle_stats(domain, open, cx))
                .expect("composer owner is alive");
        }),
    )
}

pub(super) fn action_kind(execution: ExecutionState, approval_pending: bool) -> ComposerAction {
    if approval_pending || execution == ExecutionState::Running {
        ComposerAction::Queue
    } else {
        ComposerAction::Send
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum DraftAttachmentReadiness {
    None,
    Ready,
    Blocking,
}

#[cfg(test)]
pub(super) fn primary_action(
    connection: ConnectionState,
    execution: ExecutionState,
    approval_pending: bool,
    model_available: bool,
    draft: &str,
) -> Option<ComposerAction> {
    primary_action_with_attachments(
        connection,
        execution,
        approval_pending,
        model_available,
        draft,
        DraftAttachmentReadiness::None,
    )
}

fn primary_action_with_attachments(
    connection: ConnectionState,
    execution: ExecutionState,
    approval_pending: bool,
    model_available: bool,
    draft: &str,
    attachments: DraftAttachmentReadiness,
) -> Option<ComposerAction> {
    if connection == ConnectionState::Offline
        || !model_available
        || attachments == DraftAttachmentReadiness::Blocking
        || (draft.trim().is_empty() && attachments == DraftAttachmentReadiness::None)
    {
        return None;
    }
    let action = action_kind(execution, approval_pending);
    (action == ComposerAction::Queue || execution.is_idle()).then_some(action)
}

fn stats_focus_handles(cx: &mut Context<Composer>) -> BTreeMap<StatsDomain, FocusHandle> {
    [
        StatsDomain::Activity,
        StatsDomain::Usage,
        StatsDomain::Context,
    ]
    .into_iter()
    .map(|domain| (domain, cx.focus_handle()))
    .collect()
}

fn parse_slash_command_name(trimmed: &str) -> Option<&str> {
    let rest = trimmed.strip_prefix('/')?;
    let name = rest.split_whitespace().next()?;
    (!name.is_empty()).then_some(name)
}

fn detect_image_media_type_from_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

fn clipboard_image_media_type_and_ext(format: ImageFormat) -> Option<(&'static str, &'static str)> {
    match format {
        ImageFormat::Png => Some(("image/png", "png")),
        ImageFormat::Jpeg => Some(("image/jpeg", "jpg")),
        ImageFormat::Webp => Some(("image/webp", "webp")),
        ImageFormat::Gif => Some(("image/gif", "gif")),
        _ => None,
    }
}

fn is_bidi_or_format_control(ch: char) -> bool {
    matches!(
        ch,
        '\u{061C}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
            | '\u{FEFF}'
    )
}

fn sanitize_attachment_text(raw: &str, max_bytes: usize) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|ch| !ch.is_control() && !is_bidi_or_format_control(*ch))
        .collect();
    truncate_utf8(&collapse_whitespace(&cleaned), max_bytes)
}

fn sanitize_attachment_name(raw: &str) -> String {
    let cleaned = sanitize_attachment_text(raw, 128);
    if cleaned.is_empty() {
        "attachment".to_owned()
    } else {
        cleaned
    }
}

#[allow(clippy::cast_precision_loss)] // Human-readable KB/MB display does not require exact 53-bit precision.
fn format_human_bytes(bytes: u64) -> String {
    const KIB: u64 = 1024;
    const MIB: u64 = 1024 * 1024;
    if bytes < KIB {
        format!("{bytes} B")
    } else if bytes < MIB {
        if bytes.is_multiple_of(KIB) {
            format!("{} KB", bytes / KIB)
        } else {
            format!("{:.1} KB", bytes as f64 / KIB as f64)
        }
    } else if bytes.is_multiple_of(MIB) {
        format!("{} MB", bytes / MIB)
    } else {
        format!("{:.1} MB", bytes as f64 / MIB as f64)
    }
}

fn format_attachment_upload_error(error: &HostConfigError) -> String {
    if let Some(reason) = error.attachment_error_reason() {
        return attachment_error_copy(&reason);
    }
    if error.is_offline() {
        return "Host is offline — reconnect and retry upload.".to_owned();
    }
    sanitize_attachment_text(
        &format!("Upload failed: {error}"),
        MAX_ATTACHMENT_ERROR_BYTES,
    )
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ComposerAction {
    Send,
    Queue,
}
