use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    ops::Range,
    rc::Rc,
};

use gpui_kit::{
    App, AppContext as _, Context, Entity, FocusHandle, Focusable as _, Render, RenderOnce,
    ScrollHandle, SharedString, Subscription, WeakEntity, Window,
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
    },
    div,
    prelude::*,
    px,
};

use metis::client::{
    CatalogModel, CatalogProviderFailure, CommandDescriptor, ModelRoute, ModelSelection,
    PERMISSION_PRESET_AUTO, PERMISSION_PRESET_CUSTOM, PERMISSION_PRESET_DANGER_FULL_ACCESS,
    PromptMode, QueuePlacement, SessionQueuedItem, UserQuestionOutcome,
};

use super::{
    ApprovalDecision, ApprovalDockItem, ApprovalState, CommandCatalogState, CommandCompletion,
    CommandOutcome, ConnectionState, EffectHandler, EffectResult, ExecutionState, FocusAnchor,
    HostQueueSnapshot, MainView, PermissionCatalogState, Region, RequestNonceGenerator,
    SessionCommandState, SessionIntent, SessionKey, SessionPermissionState, SessionProjection,
    StandaloneApprovalProjection, StatsInput, TimelineItem, ToolCallKey, ToolCallProjection,
    Workbench, approval_dock,
    host_bridge::{PromptReceipt, QueueUpdateError},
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
const MAX_COMMAND_NAME_BYTES: usize = 36;
const MAX_COMMAND_HINT_BYTES: usize = 32;
const MAX_COMMAND_DESC_BYTES: usize = 96;
const MAX_COMMAND_LINE_BYTES: usize = 96;
const MAX_COMMAND_ERROR_BYTES: usize = 160;
const SLASH_POPOVER_CONTEXT: &str = "ComposerSlashPopover";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CompletionTriggerKind {
    SlashCommand,
}

/// Active inline completion trigger parsed from the Composer draft. Shared by
/// `/` slash commands and designed to host future `@` file-reference triggers.
#[derive(Clone, Debug, Eq, PartialEq)]
struct CompletionTrigger {
    kind: CompletionTriggerKind,
    query: String,
    #[allow(dead_code)] // Reserved for in-line range replacement (e.g. future `@` mentions).
    replace_range: Range<usize>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct SubmittedSlashDraft {
    raw_draft: String,
    trimmed_line: String,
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
        self.edit_baseline.is_some()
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
    models: Rc<Vec<CatalogModel>>,
    catalog_failures: Rc<Vec<CatalogProviderFailure>>,
    initial_selection: Option<ModelSelection>,
    loading_models: bool,
    prompt_pending: bool,
    stats: StatsInput,
    device_id: String,
    request_nonce: RequestNonceGenerator,
    states: BTreeMap<SessionKey, ComposerSession>,
    feedback: Option<SharedString>,
    parent: WeakEntity<Workbench>,
    effects: EffectHandler,
}

impl Composer {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        projection: &SessionProjection,
        user_question: Option<UserQuestionProjection>,
        host_queue: &HostQueueSnapshot,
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
            models: Rc::clone(&projection.models),
            catalog_failures: Rc::default(),
            initial_selection: projection.initial_selection.clone(),
            loading_models: projection.loading_models,
            prompt_pending: projection.prompt_pending,
            stats: projection.stats.clone(),
            device_id,
            request_nonce,
            states: BTreeMap::new(),
            feedback: None,
            parent,
            effects,
        };
        this.ensure_state(projection, host_queue, window, cx);
        this.sync_question_draft(window, cx);
        this
    }

    pub(super) fn set_session(
        &mut self,
        projection: &SessionProjection,
        user_question: Option<UserQuestionProjection>,
        host_queue: &HostQueueSnapshot,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let switched = self.session != projection.key;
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
        self.ensure_state(projection, host_queue, window, cx);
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
            let expected_raw = state
                .pending_slash_draft
                .as_ref()
                .filter(|pending| pending.trimmed_line == completion.line.trim())
                .map(|pending| pending.raw_draft.clone());
            if expected_raw.is_some() {
                state.pending_slash_draft = None;
            }
            match &completion.outcome {
                CommandOutcome::MatchedSuccess { .. } => {
                    let current_draft = state.input.read(cx).value().to_string();
                    let unchanged = expected_raw
                        .as_deref()
                        .is_some_and(|raw| current_draft == raw)
                        || current_draft == completion.line;
                    if unchanged {
                        state
                            .input
                            .update(cx, |input, cx| input.set_value("", window, cx));
                        state.slash_popover_dismissed_for = None;
                        state.slash_selected_index = 0;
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
            if let Some(mut existing) = previous_by_id.remove(&item.id) {
                existing.placement = item.placement;
                existing.rpc_id.clone_from(&item.rpc_id);
                if existing.host_text != remote_text {
                    let current_local = existing.input.read(cx).value().to_string();
                    if existing.pending_edit_text.as_deref() == Some(remote_text.as_str())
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
                            .find(|row| row.id == *id && !row.removing)
                    })
                    .or_else(|| state.queue.iter().find(|row| !row.removing));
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

    fn ensure_state(
        &mut self,
        projection: &SessionProjection,
        host_queue: &HostQueueSnapshot,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.states.contains_key(&projection.key) {
            return;
        }
        let key = projection.key.clone();
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 8)
                .placeholder("Message the agent")
                .default_value(String::new())
        });

        let subscription_key = key.clone();
        let input_subscription = cx.subscribe(&input, move |this, input, event, cx| match event {
            InputEvent::Change => {
                let current_text = input.read(cx).value().to_string();
                if let Some(state) = this.states.get_mut(&subscription_key) {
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
                cx.notify();
            }
            InputEvent::Blur => cx.notify(),
            InputEvent::Focus => {
                let anchor = FocusAnchor::new(
                    MainView::Session(subscription_key.clone()),
                    Region::Composer,
                );
                let parent = this.parent.clone();
                cx.defer(move |cx| {
                    if let Some(parent) = parent.upgrade() {
                        parent.update(cx, |parent, cx| parent.note_focus(anchor, cx));
                    }
                });
            }
            InputEvent::PressEnter { .. } => {}
        });
        let (approval_focus, approval_focus_subscription) = Self::approval_focus_scope(window, cx);
        let (question_focus, question_focus_subscription) = Self::question_focus_scope(window, cx);
        let (queue_focus, queue_focus_subscription) = Self::queue_focus_scope(window, cx);

        let stats_focus = [
            StatsDomain::Activity,
            StatsDomain::Usage,
            StatsDomain::Context,
        ]
        .into_iter()
        .map(|domain| (domain, cx.focus_handle()))
        .collect();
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
                    }
                    state.acknowledged_submits.push(AcknowledgedSubmit {
                        request_id: pending.request_id,
                        text: pending.text,
                        mode: pending.mode,
                    });
                    if state.acknowledged_submits.len() > ACKNOWLEDGED_SUBMIT_LIMIT {
                        state.acknowledged_submits.remove(0);
                    }
                    if self.session == receipt.session {
                        self.feedback = None;
                    }
                } else {
                    // Guardrail 4: unconfirmed transport failure keeps the same `request_id`
                    // eligible for retry until the user edits the text. If the text is not
                    // in the draft (e.g. a failed resend of a lost prompt), restore the
                    // resend banner so the message cannot be lost.
                    if state.input.read(cx).value().as_ref() == pending.text {
                        state.retryable_submit = Some(pending);
                    } else {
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

    pub(super) fn prune(&mut self, live: &BTreeSet<SessionKey>) {
        self.states.retain(|key, _| live.contains(key));
    }

    pub(super) fn show_notices(&mut self, notices: &[String], cx: &mut Context<Self>) {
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
        let trigger = parse_completion_trigger(draft)?;
        if trigger.kind != CompletionTriggerKind::SlashCommand {
            return None;
        }
        let state = self.states.get(&self.session)?;
        if state.slash_popover_dismissed_for.as_deref() == Some(draft) {
            return None;
        }
        Some(trigger)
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

        if key == "escape" && self.dismiss_slash_popover(cx) {
            cx.stop_propagation();
            return;
        }
        if !no_modifiers {
            return;
        }
        let handled = match key {
            "up" => self.step_slash_popover(false, cx),
            "down" => self.step_slash_popover(true, cx),
            "tab" => self.accept_highlighted_slash_command(window, cx),
            "enter" => self.handle_slash_enter(window, cx),
            _ => false,
        };
        if handled {
            cx.stop_propagation();
        }
    }

    fn submit_slash_command(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(raw_draft) = self
            .states
            .get(&self.session)
            .map(|state| state.input.read(cx).value().to_string())
        else {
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

        let Some(return_focus) = self.states.get_mut(&self.session).map(|state| {
            state.pending_slash_draft = Some(SubmittedSlashDraft {
                raw_draft: raw_draft.clone(),
                trimmed_line: trimmed.clone(),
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
                workbench.dispatch_slash_command(
                    &session,
                    dispatched_line.clone(),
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
        let decision_pending = self.has_blocking_approval() || self.has_blocking_question();
        let action = primary_action(
            self.connection,
            self.execution,
            decision_pending,
            selection_valid,
            &text,
        );
        if state.pending_submit.is_some() || self.prompt_pending {
            return;
        }
        if action.is_none() {
            self.feedback = Some(if self.connection == ConnectionState::Offline {
                "Offline: Send and Queue are unavailable; the draft is preserved.".into()
            } else if text.trim().is_empty() {
                "Write a message before sending.".into()
            } else if self.models.is_empty() {
                "No available models. Configure a model provider and API key before sending.".into()
            } else {
                "Select an available Model and a valid Effort before sending.".into()
            });
            cx.notify();
            return;
        }
        // Guardrail 4: reuse `request_id` ONLY when retrying an unconfirmed transport
        // failure with identical text and mode; otherwise mint a fresh `metis:<deviceId>:<seq>`.
        let reused_id = self
            .states
            .get(&self.session)
            .and_then(|state| state.retryable_submit.as_ref())
            .filter(|retry| retry.text == text && retry.mode == mode)
            .map(|retry| retry.request_id.clone());
        let request_id = reused_id.unwrap_or_else(|| self.mint_request_id());
        let result = (self.effects.borrow_mut())(SessionIntent::Send {
            session: self.session.clone(),
            generation: self.generation,
            request_id: request_id.clone(),
            text: text.clone(),
            mode,
        });
        match result {
            EffectResult::PromptSubmitted => {
                self.prompt_pending = true;
                if let Some(state) = self.states.get_mut(&self.session) {
                    state.pending_submit = Some(PendingSubmit {
                        request_id,
                        text,
                        mode,
                    });
                }
                self.feedback = Some("Submitting to the Host…".into());
            }
            EffectResult::Recorded => {
                self.feedback = Some(
                    "Intent recorded locally; no Host acceptance or execution is claimed.".into(),
                );
            }
            EffectResult::Unavailable => {
                self.feedback =
                    Some("The prompt was not submitted; the draft is preserved.".into());
            }
        }
        cx.notify();
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.submit_with_mode(PromptMode::Queue, window, cx);
    }

    fn steer_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.execution != ExecutionState::Running {
            return;
        }
        self.submit_with_mode(PromptMode::Steer, window, cx);
    }
}

pub(super) fn is_slash_command_draft(draft: &str) -> bool {
    draft.trim().starts_with('/')
}

fn parse_completion_trigger(draft: &str) -> Option<CompletionTrigger> {
    let query = draft.strip_prefix('/')?;
    if query.chars().any(char::is_whitespace) {
        return None;
    }
    Some(CompletionTrigger {
        kind: CompletionTriggerKind::SlashCommand,
        query: query.to_owned(),
        replace_range: 0..draft.len(),
    })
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

struct CompletionPopoverRow {
    id: SharedString,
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
        content,
        max_height,
        scroll,
        tokens,
    })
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
        })
        .child(
            div()
                .flex()
                .flex_shrink_0()
                .items_center()
                .gap_1p5()
                .child(
                    div()
                        .text_size(tokens.projected.mono_font_size)
                        .text_color(if disabled {
                            tokens.projected.muted_foreground
                        } else {
                            tokens.projected.foreground
                        })
                        .child(Label::new(row.primary)),
                )
                .children(row.hint.map(|hint| {
                    div()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.projected.muted_foreground)
                        .child(Label::new(hint))
                })),
        )
        .children((!row.description.is_empty()).then(|| {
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
                .child(Label::new(row.description))
        }));
    if !disabled {
        button = button.on_click(cx.listener(move |this, _, window, cx| {
            on_select(this, window, cx);
        }));
    }
    button.into_any_element()
}

fn render_completion_rows_list(
    rows: Vec<CompletionPopoverRow>,
    max_height: f32,
    scroll: &ScrollHandle,
    tokens: &ResolvedTokens,
    cx: &mut Context<Composer>,
) -> gpui_kit::AnyElement {
    div()
        .id("composer-command-popover-list")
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
    id: &'static str,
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
    message: SharedString,
    retry_label: &'static str,
    on_retry: CompletionRowHandler,
    tokens: &ResolvedTokens,
    cx: &mut Context<Composer>,
) -> gpui_kit::AnyElement {
    div()
        .id("composer-command-popover-error")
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
            Button::new("composer-command-popover-retry")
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
/// shared by `/` slash commands and future `@` file-reference completion.
fn render_completion_popover(
    props: CompletionPopoverProps,
    cx: &mut Context<Composer>,
) -> gpui_kit::AnyElement {
    let CompletionPopoverProps {
        content,
        max_height,
        scroll,
        tokens,
    } = props;

    let mut container = div()
        .id("composer-command-popover")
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
                "composer-command-popover-loading",
                label,
                &tokens,
            ));
        }
        CompletionPopoverContent::Empty { label } => {
            container = container.child(render_popover_status_row(
                "composer-command-popover-empty",
                label,
                &tokens,
            ));
        }
        CompletionPopoverContent::Offline { notice, rows } => {
            container = container.child(
                div()
                    .id("composer-command-popover-offline")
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
                    rows, max_height, &scroll, &tokens, cx,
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
                    rows, max_height, &scroll, &tokens, cx,
                ));
            }
            container = container.child(render_popover_error_footer(
                message,
                retry_label,
                on_retry,
                &tokens,
                cx,
            ));
        }
        CompletionPopoverContent::Rows(rows) => {
            container = container.child(render_completion_rows_list(
                rows, max_height, &scroll, &tokens, cx,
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
    if placement_tag.is_none() && origin_tag.is_none() && !row.remote_conflict {
        return None;
    }
    let row_id = &row.id;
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
                .child(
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
                        ),
                )
                .children(row.saving.then(|| Label::new("Saving…")))
                .children((row.dirty || row.remote_conflict).then(|| {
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
                .children((row.dirty || row.remote_conflict).then(|| {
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
        let Some(state) = self.states.get(&self.session) else {
            return div().into_any_element();
        };
        let input = state.input.clone();
        let queue_scroll = state.queue_scroll.clone();
        let slash_popover_scroll = state.slash_popover_scroll.clone();
        let slash_selected_index = state.slash_selected_index;
        let slash_feedback = state.slash_feedback.clone();
        let draft = input.read(cx).value().to_string();
        let is_slash_draft = is_slash_command_draft(&draft);
        let slash_in_flight_duplicate =
            is_slash_draft && self.is_slash_command_in_flight(draft.trim());
        let selection = self.current_selection();
        let decision_pending = self.has_blocking_approval() || self.has_blocking_question();
        let action_kind = action_kind(self.execution, decision_pending);
        let action = primary_action(
            self.connection,
            self.execution,
            decision_pending,
            selection.is_some(),
            &draft,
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
            && !draft.trim().is_empty()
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
        let command_popover_max_height = (body_cap - COMPOSER_CARD_RESERVE_HEIGHT)
            .clamp(COMMAND_POPOVER_MIN_HEIGHT, COMMAND_POPOVER_MAX_HEIGHT);
        let active_slash_trigger = self.active_slash_trigger(&draft);
        let slash_tab_completable = online
            && active_slash_trigger.as_ref().is_some_and(|trigger| {
                !filter_slash_commands(self.commands.descriptors(), &trigger.query).is_empty()
            });
        let command_popover = active_slash_trigger.and_then(|trigger| {
            let props = build_slash_command_popover(
                &self.commands,
                &trigger.query,
                slash_selected_index,
                online,
                command_popover_max_height,
                slash_popover_scroll,
                tokens.clone(),
            )?;
            Some(render_completion_popover(props, cx))
        });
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

        div()
            .id("session-composer")
            .test_support()
            .flex()
            .flex_col()
            .w_full()
            .gap_2()
            .py_2()
            .text_color(tokens.projected.foreground)
            .text_size(tokens.metis.metadata_font_size)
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
                    .children(command_popover)
                    .child(
                        div()
                            .id("composer-card")
                            .test_support()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .p_2()
                            .rounded_md()
                            .border_1()
                            .border_color(tokens.projected.border)
                            .bg(tokens.projected.popover)
                            .child(
                                div()
                                    .id("composer-editor")
                                    .test_support()
                                    .when(slash_tab_completable, |editor| {
                                        editor.key_context(SLASH_POPOVER_CONTEXT)
                                    })
                                    .on_action(cx.listener(
                                        |this, _: &AcceptSlashCompletion, window, cx| {
                                            if this.accept_highlighted_slash_command(window, cx) {
                                                cx.stop_propagation();
                                            }
                                        },
                                    ))
                                    .capture_action(cx.listener(|this, _: &InputEscape, _, cx| {
                                        if this.dismiss_slash_popover(cx) {
                                            cx.stop_propagation();
                                        }
                                    }))
                                    .capture_action(cx.listener(|this, _: &InputMoveUp, _, cx| {
                                        if this.step_slash_popover(false, cx) {
                                            cx.stop_propagation();
                                        }
                                    }))
                                    .capture_action(cx.listener(
                                        |this, _: &InputMoveDown, _, cx| {
                                            if this.step_slash_popover(true, cx) {
                                                cx.stop_propagation();
                                            }
                                        },
                                    ))
                                    .capture_action(cx.listener(
                                        |this, _: &InputIndent, window, cx| {
                                            if this.accept_highlighted_slash_command(window, cx) {
                                                cx.stop_propagation();
                                            }
                                        },
                                    ))
                                    .capture_action(cx.listener(
                                        |this, action: &InputEnter, window, cx| {
                                            if !action.secondary
                                                && this.handle_slash_enter(window, cx)
                                            {
                                                cx.stop_propagation();
                                            }
                                        },
                                    ))
                                    .capture_key_down(cx.listener(Self::handle_editor_key_down))
                                    .child(Textarea::new(&input).w_full().bordered(false)),
                            )
                            .child(
                                div()
                                    .id("composer-toolbar")
                                    .test_support()
                                    .flex()
                                    .items_center()
                                    .gap_2()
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

pub(super) fn primary_action(
    connection: ConnectionState,
    execution: ExecutionState,
    approval_pending: bool,
    model_available: bool,
    draft: &str,
) -> Option<ComposerAction> {
    if connection == ConnectionState::Offline || !model_available || draft.trim().is_empty() {
        return None;
    }
    let action = action_kind(execution, approval_pending);
    (action == ComposerAction::Queue || execution.is_idle()).then_some(action)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ComposerAction {
    Send,
    Queue,
}
