//! Pure Host Session projection over the ordered durable journal.
//!
//! Transport ownership stays outside this module. The reducer never submits an
//! intent, infers success from connectivity, or revives an approval without a
//! current-generation request.

use std::{
    collections::{BTreeMap, VecDeque},
    rc::Rc,
};

use metis::{
    client::{
        ApprovalRequest, ClientError, ClientResult, HostEvent, ModelSelection, UserQuestionItem,
        UserQuestionRequest, UserQuestionWait, parse_model_selection,
    },
    journal::{JournalUpdate, SessionJournal},
};
use serde_json::Value;

use super::{
    ActiveTurn, ApprovalState, ExecutionState, SessionKey, SessionPermissionPolicy,
    SessionProjection, SharedText, TimelineItem, ToolCallKey, ToolCallProjection, TurnSpan,
};
use crate::workbench::{history::ApprovalDecision, stats::StatsInput};

const VISIBLE_ITEM_LIMIT: usize = 200;
const LIVE_APPROVAL_LIMIT: usize = 64;
const LIVE_USER_QUESTION_LIMIT: usize = 32;

/// Lifecycle state of one live or recently settled `user-questions/request`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum UserQuestionLifecycle {
    Pending,
    Submitting,
    Cancelled,
    Stale,
    Offline,
    Failed { reason: String },
}

impl UserQuestionLifecycle {
    /// Whether this question can accept an initial submission or retry.
    pub(super) fn is_answerable(&self) -> bool {
        matches!(self, Self::Pending | Self::Failed { .. })
    }

    /// Whether this question blocks Composer prompt dispatch.
    pub(super) fn blocks_composer(&self) -> bool {
        matches!(self, Self::Pending | Self::Submitting | Self::Failed { .. })
    }

    /// Whether this question is a terminal status card the user may dismiss.
    pub(super) fn is_terminal_dismissible(&self) -> bool {
        matches!(self, Self::Cancelled | Self::Stale | Self::Offline)
    }
}

/// UI-facing projection of one `user-questions/request` tracked by the reducer.
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(dead_code)] // `client_id` and `generation` stay available for diagnostics & test assertions.
pub(super) struct UserQuestionProjection {
    pub(super) event_id: String,
    pub(super) client_id: String,
    pub(super) generation: u64,
    pub(super) questions: Vec<UserQuestionItem>,
    pub(super) wait: Option<UserQuestionWait>,
    pub(super) lifecycle: UserQuestionLifecycle,
}

impl UserQuestionProjection {
    /// True when the request asks for timed foreground wait semantics unsupported in v1.
    pub(super) fn is_timed(&self) -> bool {
        self.wait.as_ref().is_some_and(|wait| wait.timed)
    }
}

pub(super) struct TrackedUserQuestion {
    request: UserQuestionRequest,
    generation: u64,
    lifecycle: UserQuestionLifecycle,
}

impl TrackedUserQuestion {
    fn projection(&self) -> UserQuestionProjection {
        UserQuestionProjection {
            event_id: self.request.event_id.clone(),
            client_id: self.request.client_id.clone(),
            generation: self.generation,
            questions: self.request.questions.clone(),
            wait: self.request.wait.clone(),
            lifecycle: self.lifecycle.clone(),
        }
    }
}

/// One Session's bounded visible projection plus the approval and user-question
/// requests answerable by the current `$events` generation.
pub(super) struct HostSessionReducer {
    key: SessionKey,
    client_id: String,
    journal: SessionJournal,
    state: ProjectionState,
    generation: u64,
    live_approvals: BTreeMap<String, ApprovalRequest>,
    approval_overflow: bool,
    user_questions: VecDeque<TrackedUserQuestion>,
    user_question_overflow: bool,
}

impl HostSessionReducer {
    pub(super) fn new(key: SessionKey, generation: u64, client_id: impl Into<String>) -> Self {
        let title = key.session_id.clone();
        Self {
            journal: SessionJournal::new(key.session_id.clone()),
            state: ProjectionState::new(title, ExecutionState::NotExecuted),
            key,
            client_id: client_id.into(),
            generation,
            live_approvals: BTreeMap::new(),
            approval_overflow: false,
            user_questions: VecDeque::new(),
            user_question_overflow: false,
        }
    }

    /// Apply one follow frame atomically. Snapshots build a replacement once;
    /// live events apply incrementally without replaying the visible window.
    pub(super) fn apply(&mut self, frame: &Value) -> ClientResult<()> {
        let mut journal = self.journal.clone();
        if frame.get("type").and_then(Value::as_str) == Some("assistant-stream") {
            journal.apply(frame)?;
            self.journal = journal;
            let frame = frame.get("frame").ok_or(ClientError::Protocol(
                "Assistant stream frame omitted its payload",
            ))?;
            return self.state.apply_assistant_stream(frame);
        }
        let update = journal.apply(frame)?;
        match update {
            JournalUpdate::Replace(events) => {
                let events = parse_events(&events, &self.key)?;
                let title = snapshot_title(frame, &self.key.session_id)?;
                let mut state = ProjectionState::new(title, snapshot_execution(frame)?);
                let selection = frame.pointer("/projections/values/modelSelection/next");
                state.selection = selection
                    .filter(|value| !value.is_null())
                    .map(parse_model_selection)
                    .transpose()?;
                let mut live_approvals = self.live_approvals.clone();
                let baseline_title = frame
                    .pointer("/projections/values/title")
                    .and_then(Value::as_str)
                    .is_some();
                for event in events {
                    if baseline_title && matches!(event, DomainEvent::Title(_))
                        || selection.is_some() && matches!(event, DomainEvent::ModelSelected(_))
                    {
                        continue;
                    }
                    state.apply(event, &mut live_approvals);
                }
                state.restore_assistant_stream(frame)?;
                self.journal = journal;
                self.state = state;
                self.live_approvals = live_approvals;
            }
            JournalUpdate::Append(events) => {
                let events = parse_events(&events, &self.key)?;
                self.journal = journal;
                for event in events {
                    self.state.apply(event, &mut self.live_approvals);
                }
            }
        }
        Ok(())
    }

    /// Merge the independent `$events` approval stream. A live request alone
    /// does not create a durable pending audit card.
    pub(super) fn apply_host_event(&mut self, event: HostEvent) -> ClientResult<bool> {
        match event {
            HostEvent::Approval(request) => {
                if request.client_id != self.client_id
                    || request.agent_id != self.key.session_id
                    || self.approval_overflow
                    || request
                        .request
                        .get("callId")
                        .and_then(Value::as_str)
                        .is_none()
                {
                    return Ok(false);
                }
                let is_new = !self.live_approvals.contains_key(&request.event_id);
                if is_new && self.live_approvals.len() >= LIVE_APPROVAL_LIMIT {
                    self.live_approvals.clear();
                    self.approval_overflow = true;
                    self.recompute_approvals();
                    return Err(ClientError::Protocol(
                        "Live approval capacity exceeded; answerability disabled for this generation",
                    ));
                }
                let call_id = request
                    .request
                    .get("callId")
                    .and_then(Value::as_str)
                    .expect("checked callId")
                    .to_owned();
                let changed = self
                    .live_approvals
                    .insert(request.event_id.clone(), request)
                    .is_none();
                self.state
                    .recompute_approval(&call_id, &self.live_approvals);
                Ok(changed)
            }
            HostEvent::UserQuestion(request) => {
                if request.client_id != self.client_id
                    || request.agent_id != self.key.session_id
                    || self.user_question_overflow
                    || self
                        .user_questions
                        .iter()
                        .any(|entry| entry.request.event_id == request.event_id)
                {
                    return Ok(false);
                }
                if self.user_questions.len() >= LIVE_USER_QUESTION_LIMIT {
                    if let Some(index) = self
                        .user_questions
                        .iter()
                        .position(|entry| entry.lifecycle.is_terminal_dismissible())
                    {
                        self.user_questions.remove(index);
                    } else {
                        self.user_questions.clear();
                        self.user_question_overflow = true;
                        return Err(ClientError::Protocol(
                            "Live user question capacity exceeded; answerability disabled for this generation",
                        ));
                    }
                }
                self.user_questions.push_back(TrackedUserQuestion {
                    request,
                    generation: self.generation,
                    lifecycle: UserQuestionLifecycle::Pending,
                });
                Ok(true)
            }
            HostEvent::Cancelled { event_id } => {
                let mut changed = false;
                if let Some(request) = self.live_approvals.remove(&event_id) {
                    // `$events` delivers a request at most once within one client
                    // generation, so cancellation needs no unbounded tombstones.
                    if let Some(call_id) = request.request.get("callId").and_then(Value::as_str) {
                        self.state.recompute_approval(call_id, &self.live_approvals);
                    }
                    changed = true;
                }
                if let Some(question) = self
                    .user_questions
                    .iter_mut()
                    .find(|entry| entry.request.event_id == event_id)
                    && !matches!(
                        question.lifecycle,
                        UserQuestionLifecycle::Cancelled | UserQuestionLifecycle::Stale
                    )
                {
                    question.lifecycle = UserQuestionLifecycle::Cancelled;
                    changed = true;
                }
                Ok(changed)
            }
            HostEvent::Emit { .. } | HostEvent::Waterfall { .. } => Ok(false),
        }
    }

    fn recompute_approvals(&mut self) {
        let calls = self.state.audits.keys().cloned().collect::<Vec<_>>();
        for call_id in calls {
            self.state
                .recompute_approval(&call_id, &self.live_approvals);
        }
    }

    /// Switch the opaque client generation without treating a durable sequence
    /// number as approval relevance.
    pub(super) fn replace_generation(&mut self, generation: u64, client_id: impl Into<String>) {
        self.generation = generation;
        self.client_id = client_id.into();
        self.live_approvals.clear();
        self.approval_overflow = false;
        self.user_question_overflow = false;
        for question in &mut self.user_questions {
            if !matches!(
                question.lifecycle,
                UserQuestionLifecycle::Cancelled | UserQuestionLifecycle::Stale
            ) {
                question.lifecycle = UserQuestionLifecycle::Stale;
            }
        }
        self.recompute_approvals();
    }

    /// Opaque id of the current `$events` generation; the bridge derives
    /// caller-owned prompt request ids from it.
    pub(super) fn client_id(&self) -> &str {
        &self.client_id
    }

    #[cfg(all(test, unix))]
    pub(super) fn cursor(&self) -> Option<i64> {
        self.journal.cursor()
    }

    pub(super) fn turn_end_seq(&self) -> Option<i64> {
        self.state.turn_end_seq
    }

    pub(super) fn prompt_is_idle(&self) -> bool {
        self.state.execution.is_idle()
            && !self.has_pending_user_question()
            && !self.state.items.iter().any(|entry| matches!(
                &entry.item,
                TimelineItem::Tool(call) if matches!(call.approval, ApprovalState::Pending | ApprovalState::Submitting)
            ))
    }

    /// True when at least one live blocking user question is awaiting an answer or retry.
    pub(super) fn has_pending_user_question(&self) -> bool {
        self.user_questions
            .iter()
            .any(|entry| entry.lifecycle.blocks_composer())
    }

    /// Return the current visible user question: the oldest live blocking question
    /// when one exists, otherwise the oldest undismissed terminal status card.
    pub(super) fn active_user_question(&self) -> Option<UserQuestionProjection> {
        self.user_questions
            .iter()
            .find(|entry| entry.lifecycle.blocks_composer())
            .or_else(|| self.user_questions.front())
            .map(TrackedUserQuestion::projection)
    }

    /// Validate `generation` and `client_id` fail-closed and transition a `Pending` or
    /// `Failed` question to `Submitting` to prevent duplicate submission.
    pub(super) fn begin_user_question_submit(
        &mut self,
        event_id: &str,
        generation: u64,
    ) -> Option<UserQuestionRequest> {
        if generation != self.generation || self.user_question_overflow {
            return None;
        }
        let question = self
            .user_questions
            .iter_mut()
            .find(|entry| entry.request.event_id == event_id)?;
        if question.generation != self.generation
            || question.request.client_id != self.client_id
            || !question.lifecycle.is_answerable()
        {
            return None;
        }
        question.lifecycle = UserQuestionLifecycle::Submitting;
        Some(question.request.clone())
    }

    /// Remove a user question once the Host acknowledges its `$events/result`.
    pub(super) fn complete_user_question(&mut self, event_id: &str) -> bool {
        let Some(index) = self
            .user_questions
            .iter()
            .position(|entry| entry.request.event_id == event_id)
        else {
            return false;
        };
        self.user_questions.remove(index);
        true
    }

    /// Mark an in-flight `Submitting` question as retryable `Failed` without
    /// overwriting terminal `Cancelled`, `Stale`, or `Offline` states.
    pub(super) fn fail_user_question(&mut self, event_id: &str, reason: impl Into<String>) -> bool {
        let Some(question) = self
            .user_questions
            .iter_mut()
            .find(|entry| entry.request.event_id == event_id)
        else {
            return false;
        };
        if question.lifecycle != UserQuestionLifecycle::Submitting {
            return false;
        }
        if question.generation != self.generation || question.request.client_id != self.client_id {
            question.lifecycle = UserQuestionLifecycle::Stale;
        } else {
            question.lifecycle = UserQuestionLifecycle::Failed {
                reason: reason.into(),
            };
        }
        true
    }

    /// Mark live questions `Offline` when the Host transport disconnects so
    /// drafts stay visible and submission is disabled until reconnection.
    pub(super) fn mark_user_questions_offline(&mut self) -> bool {
        let mut changed = false;
        for question in &mut self.user_questions {
            if question.lifecycle.blocks_composer() {
                question.lifecycle = UserQuestionLifecycle::Offline;
                changed = true;
            }
        }
        changed
    }

    /// Extract undismissed user questions for a replacement bridge, marking any
    /// live entries `Offline` until the new connection replaces the generation.
    pub(super) fn take_carried_user_questions(&mut self) -> VecDeque<TrackedUserQuestion> {
        self.mark_user_questions_offline();
        std::mem::take(&mut self.user_questions)
    }

    /// Restore carried-over user questions from a replaced bridge's reducer,
    /// keeping live entries `Offline` until `replace_generation` marks them `Stale`.
    pub(super) fn carry_user_questions(&mut self, questions: VecDeque<TrackedUserQuestion>) {
        if questions.is_empty() {
            return;
        }
        self.user_questions.extend(questions);
        self.mark_user_questions_offline();
    }

    /// Dismiss one terminal (`Cancelled`, `Stale`, or `Offline`) question notice.
    pub(super) fn dismiss_settled_user_question(&mut self, event_id: &str) -> bool {
        let Some(index) = self.user_questions.iter().position(|entry| {
            entry.request.event_id == event_id && entry.lifecycle.is_terminal_dismissible()
        }) else {
            return false;
        };
        self.user_questions.remove(index);
        true
    }

    pub(super) fn projection(&mut self) -> SessionProjection {
        self.state.sync_assistant_stream();
        SessionProjection {
            key: self.key.clone(),
            connection: super::ConnectionState::Offline,
            project_title: String::new(),
            title: self.state.title.clone(),
            generation: self.generation,
            execution: self.state.execution,
            items: Rc::new(
                self.state
                    .items
                    .iter()
                    .map(|entry| entry.item.clone())
                    .collect(),
            ),
            turns: Rc::new(turn_spans(&self.state.items)),
            active_turn: self.state.current_turn.map(|number| ActiveTurn {
                number,
                steps: self.state.max_step,
            }),
            queue: Vec::new(),
            permission: SessionPermissionPolicy::AskEachTime,
            models: Rc::default(),
            initial_selection: self.state.selection.clone(),
            loading_models: false,
            prompt_pending: false,
            stats: StatsInput::default(),
            subagents: Vec::new(),
        }
    }

    /// Return the original request only when the current durable card and live
    /// generation still identify exactly the same answerable `ToolCall`.
    pub(super) fn approval_request(
        &self,
        key: &ToolCallKey,
        generation: u64,
    ) -> Option<&ApprovalRequest> {
        if generation != self.generation {
            return None;
        }
        let call = self.state.tool(&key.call_id)?;
        if &call.key != key || call.approval != ApprovalState::Pending {
            return None;
        }
        live_request(call, &self.live_approvals)
    }
}

struct ProjectionState {
    title: String,
    execution: ExecutionState,
    turn_end_seq: Option<i64>,
    current_turn: Option<u32>,
    max_step: u32,
    last_ended_turn: Option<u32>,
    selection: Option<ModelSelection>,
    items: Vec<SourcedItem>,
    tool_positions: BTreeMap<String, usize>,
    message_positions: BTreeMap<String, usize>,
    audits: BTreeMap<String, ApprovalAudit>,
    results: BTreeMap<String, SourcedResult>,
    assistant_stream: Option<AssistantStream>,
}

impl ProjectionState {
    fn new(title: String, execution: ExecutionState) -> Self {
        Self {
            title,
            execution,
            turn_end_seq: None,
            current_turn: None,
            max_step: 0,
            last_ended_turn: None,
            selection: None,
            items: Vec::new(),
            tool_positions: BTreeMap::new(),
            message_positions: BTreeMap::new(),
            audits: BTreeMap::new(),
            results: BTreeMap::new(),
            assistant_stream: None,
        }
    }

    fn apply(
        &mut self,
        event: DomainEvent,
        live_approvals: &mut BTreeMap<String, ApprovalRequest>,
    ) {
        match event {
            DomainEvent::Ignored => {}
            DomainEvent::Title(title) => self.title = title,
            DomainEvent::ModelSelected(selection) => self.selection = Some(selection),
            DomainEvent::TurnStart { turn } => {
                if self.begin_turn(turn) {
                    self.execution = ExecutionState::Running;
                }
            }
            DomainEvent::TurnEnd {
                turn,
                execution,
                seq,
            } => {
                if self.end_turn(turn) {
                    self.execution = execution;
                    self.turn_end_seq = Some(seq);
                }
            }
            DomainEvent::Step { turn, step } => self.note_step(turn, step),
            DomainEvent::AssistantAttempt { seq, turn, step } => {
                self.note_step(turn, step);
                self.settle_assistant(seq, turn, step);
            }
            DomainEvent::Message {
                seq,
                turn,
                step,
                surface,
                item,
            } => self.apply_message(seq, StepContext { turn, step }, surface, item),
            DomainEvent::ToolCall {
                seq,
                turn,
                step,
                call,
            } => self.apply_tool_call(seq, StepContext { turn, step }, call),
            DomainEvent::ToolResult {
                seq,
                turn,
                step,
                surface,
                call_id,
                execution,
                output,
            } => self.apply_tool_result(
                seq,
                StepContext { turn, step },
                surface,
                &call_id,
                execution,
                output,
            ),
            DomainEvent::ApprovalAsked {
                id,
                call_id,
                tool_name,
                reason,
            } => {
                if self.tool_positions.contains_key(&call_id) {
                    let ambiguous = self.audits.contains_key(&call_id);
                    self.audits.insert(
                        call_id.clone(),
                        ApprovalAudit {
                            id,
                            tool_name,
                            reason,
                            outcome: None,
                            ambiguous,
                        },
                    );
                    self.recompute_approval(&call_id, live_approvals);
                }
            }
            DomainEvent::ApprovalDecided { id, outcome } => {
                let call_id = self
                    .audits
                    .iter()
                    .find(|(_, audit)| audit.id == id)
                    .map(|(call_id, _)| call_id.clone());
                if let Some(call_id) = call_id {
                    if let Some(audit) = self.audits.get_mut(&call_id) {
                        audit.outcome = Some(outcome);
                    }
                    self.recompute_approval(&call_id, live_approvals);
                }
            }
        }
        self.evict(live_approvals);
    }

    fn apply_message(
        &mut self,
        seq: i64,
        step: StepContext,
        surface: SurfaceOp,
        item: Option<TimelineItem>,
    ) {
        self.note_step_opt(step.turn, step.step);
        let item_turn = step.turn.or(self.current_turn);
        let replacement = self.replace_surface(surface);
        self.insert_message(replacement, seq, item_turn, item);
        if matches!(surface, SurfaceOp::Append)
            && let (Some(turn), Some(step)) = (step.turn, step.step)
        {
            self.settle_assistant(seq, turn, step);
        }
    }

    fn apply_assistant_stream(&mut self, frame: &Value) -> ClientResult<()> {
        let kind = frame
            .get("type")
            .and_then(Value::as_str)
            .ok_or(ClientError::Protocol(
                "Assistant stream frame omitted its type",
            ))?;
        let attempt_id = required_string(
            frame,
            "attemptId",
            "Assistant stream frame omitted its attemptId",
        )?;
        match kind {
            "start" => self.start_assistant_stream(frame, attempt_id),
            "chunk" => self.append_assistant_chunk(frame, attempt_id),
            "end" => self.end_assistant_stream(frame, attempt_id),
            _ => Err(ClientError::Protocol(
                "Assistant stream frame type was not recognized",
            )),
        }
    }

    fn start_assistant_stream(&mut self, frame: &Value, attempt_id: &str) -> ClientResult<()> {
        if self.assistant_stream.is_some() {
            return Err(ClientError::Protocol(
                "Assistant stream started before its predecessor settled",
            ));
        }
        self.assistant_stream = Some(assistant_stream_opening(frame, attempt_id, 0)?);
        Ok(())
    }

    fn append_assistant_chunk(&mut self, frame: &Value, attempt_id: &str) -> ClientResult<()> {
        let index = required_u64(frame, "index", "Assistant stream chunk omitted its index")?;
        let chunk = frame.get("chunk").ok_or(ClientError::Protocol(
            "Assistant stream chunk omitted its content",
        ))?;
        let text = match chunk.get("type").and_then(Value::as_str) {
            Some("text-delta") => Some((
                required_u64(
                    chunk,
                    "index",
                    "Assistant text delta omitted its block index",
                )?,
                chunk
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or(ClientError::Protocol(
                        "Assistant text delta omitted its text",
                    ))?,
            )),
            _ => None,
        };
        let Some(stream) = self.assistant_stream.as_mut() else {
            return Ok(());
        };
        if stream.attempt_id != attempt_id {
            return Ok(());
        }
        if stream.next_index != index {
            return Err(ClientError::Protocol(
                "Assistant stream skipped a chunk index",
            ));
        }
        stream.next_index += 1;
        if let Some((block_index, text)) = text {
            stream.blocks.entry(block_index).or_default().push_str(text);
            stream.dirty = true;
        }
        Ok(())
    }

    fn end_assistant_stream(&mut self, frame: &Value, attempt_id: &str) -> ClientResult<()> {
        let index = required_u64(frame, "index", "Assistant stream end omitted its index")?;
        let outcome = frame.get("outcome").ok_or(ClientError::Protocol(
            "Assistant stream end omitted its outcome",
        ))?;
        let outcome_kind =
            required_string(outcome, "kind", "Assistant stream outcome omitted its kind")?;
        let Some(stream) = self.assistant_stream.as_ref() else {
            return Ok(());
        };
        if stream.attempt_id != attempt_id {
            return Ok(());
        }
        if stream.next_index != index {
            return Err(ClientError::Protocol(
                "Assistant stream ended at a different chunk index",
            ));
        }
        match outcome_kind {
            "abandoned" => {
                self.clear_assistant_stream();
                Ok(())
            }
            "committed" => {
                let event_type = required_string(
                    outcome,
                    "eventType",
                    "Assistant stream settlement omitted its event type",
                )?;
                if !matches!(event_type, "assistant/message" | "assistant/attempt") {
                    return Err(ClientError::Protocol(
                        "Assistant stream settlement named an unknown event type",
                    ));
                }
                let seq = required_i64(
                    outcome,
                    "seq",
                    "Assistant stream settlement omitted its sequence",
                )?;
                self.assistant_stream
                    .as_mut()
                    .expect("checked active Assistant stream")
                    .committed_seq = Some(seq);
                Ok(())
            }
            _ => Err(ClientError::Protocol(
                "Assistant stream outcome was not recognized",
            )),
        }
    }

    fn restore_assistant_stream(&mut self, snapshot: &Value) -> ClientResult<()> {
        let Some(opening) = snapshot
            .pointer("/assistantStream/activeAttempt")
            .filter(|opening| !opening.is_null())
        else {
            return Ok(());
        };
        let attempt_id = required_string(
            opening,
            "attemptId",
            "Assistant stream baseline omitted its attemptId",
        )?;
        let next_index = required_u64(
            opening,
            "nextIndex",
            "Assistant stream baseline omitted nextIndex",
        )?;
        let records =
            opening
                .get("stream")
                .and_then(Value::as_array)
                .ok_or(ClientError::Protocol(
                    "Assistant stream baseline omitted its records",
                ))?;
        let mut stream = assistant_stream_opening(opening, attempt_id, next_index)?;
        for record in records {
            append_assistant_record_text(record, &mut stream.blocks)?;
            stream.dirty = true;
        }
        self.assistant_stream = Some(stream);
        Ok(())
    }

    fn sync_assistant_stream(&mut self) {
        let Some(stream) = self.assistant_stream.as_mut() else {
            return;
        };
        if !stream.dirty {
            return;
        }
        stream.dirty = false;
        let markdown = assistant_stream_text(&stream.blocks);
        if markdown.is_empty() {
            return;
        }
        let seq = stream.started_after_seq;
        let turn = stream.turn;
        let id = format!("stream:{}", stream.attempt_id);
        self.insert_message(
            None,
            seq,
            Some(turn),
            Some(TimelineItem::Model {
                id,
                markdown: Rc::from(markdown),
            }),
        );
    }

    fn settle_assistant(&mut self, seq: i64, turn: u32, step: u32) {
        let settled = self.assistant_stream.as_ref().is_some_and(|stream| {
            stream.turn == turn
                && stream.step == step
                && stream.started_after_seq < seq
                && stream.committed_seq.is_none_or(|expected| expected == seq)
        });
        if settled {
            self.clear_assistant_stream();
        }
    }

    fn clear_assistant_stream(&mut self) {
        let Some(stream) = self.assistant_stream.take() else {
            return;
        };
        let key = format!("model:stream:{}", stream.attempt_id);
        if let Some(index) = self.message_positions.get(&key).copied() {
            self.items.remove(index);
            self.rebuild_indexes();
        }
    }

    fn apply_tool_call(&mut self, seq: i64, step: StepContext, call: ToolCallProjection) {
        self.note_step_opt(step.turn, step.step);
        let item_turn = step.turn.or(self.current_turn);
        let call_id = call.key.call_id.clone();
        if let Some(existing) = self.tool_mut(&call_id) {
            existing.title = call.title;
            existing.arguments = call.arguments;
        } else {
            self.tool_positions.insert(call_id, self.items.len());
            self.items.push(SourcedItem {
                seq,
                turn: item_turn,
                item: TimelineItem::Tool(call),
            });
        }
    }

    fn apply_tool_result(
        &mut self,
        seq: i64,
        step: StepContext,
        surface: SurfaceOp,
        call_id: &str,
        execution: ExecutionState,
        output: SharedText,
    ) {
        self.note_step_opt(step.turn, step.step);
        self.replace_surface(surface);
        if self.tool_positions.contains_key(call_id) {
            self.results
                .insert(call_id.to_owned(), SourcedResult { seq });
            if let Some(call) = self.tool_mut(call_id) {
                call.execution = execution;
                call.output = Some(output);
            }
        }
    }

    fn begin_turn(&mut self, turn: u32) -> bool {
        if self.current_turn == Some(turn)
            || self.current_turn.is_some_and(|current| turn < current)
            || self.last_ended_turn.is_some_and(|ended| turn <= ended)
        {
            return false;
        }
        self.current_turn = Some(turn);
        self.max_step = 0;
        true
    }

    fn end_turn(&mut self, turn: u32) -> bool {
        if self.last_ended_turn.is_some_and(|ended| turn <= ended)
            || self.current_turn.is_some_and(|current| turn < current)
        {
            return false;
        }
        self.last_ended_turn = Some(self.last_ended_turn.map_or(turn, |ended| ended.max(turn)));
        if self.current_turn.is_none_or(|current| current <= turn) {
            self.current_turn = None;
            self.max_step = 0;
        }
        true
    }

    /// A late settlement for a closed Turn still belongs to its own Turn, but
    /// must not revive the active card or overwrite the current step count.
    fn note_step(&mut self, turn: u32, step: u32) {
        if self.last_ended_turn.is_some_and(|ended| turn <= ended) {
            return;
        }
        match self.current_turn {
            Some(current) if turn < current => return,
            Some(current) if turn == current => {}
            _ => {
                self.current_turn = Some(turn);
                self.max_step = 0;
            }
        }
        self.max_step = self.max_step.max(step);
    }

    fn note_step_opt(&mut self, turn: Option<u32>, step: Option<u32>) {
        if let (Some(turn), Some(step)) = (turn, step) {
            self.note_step(turn, step);
        }
    }

    fn replace_surface(&mut self, surface: SurfaceOp) -> Option<usize> {
        let SurfaceOp::Replace { start, end } = surface else {
            return None;
        };
        let index = self
            .items
            .iter()
            .position(|entry| {
                entry.seq >= start
                    && entry.seq <= end
                    && !matches!(entry.item, TimelineItem::Tool(_))
            })
            .or_else(|| {
                self.items
                    .iter()
                    .rposition(|entry| entry.seq < start)
                    .map(|index| index + 1)
            })
            .unwrap_or(self.items.len());
        self.items.retain(|entry| {
            entry.seq < start || entry.seq > end || matches!(entry.item, TimelineItem::Tool(_))
        });
        let replaced_results = self
            .results
            .iter()
            .filter(|(_, result)| result.seq >= start && result.seq <= end)
            .map(|(call_id, _)| call_id.clone())
            .collect::<Vec<_>>();
        self.results
            .retain(|_, result| result.seq < start || result.seq > end);
        for call_id in replaced_results {
            if let Some(call) = self.tool_mut(&call_id) {
                call.execution = ExecutionState::Unknown;
                call.output = None;
            }
        }
        self.rebuild_indexes();
        Some(index)
    }

    fn insert_message(
        &mut self,
        replacement: Option<usize>,
        seq: i64,
        turn: Option<u32>,
        item: Option<TimelineItem>,
    ) {
        let Some(item) = item else {
            return;
        };
        if let Some(index) = replacement {
            self.items.insert(index, SourcedItem { seq, turn, item });
            self.rebuild_indexes();
        } else if let Some(index) = self.message_positions.get(&item.stable_id()).copied() {
            self.items[index].item = item;
            self.items[index].turn = turn.or(self.items[index].turn);
        } else {
            self.message_positions
                .insert(item.stable_id(), self.items.len());
            self.items.push(SourcedItem { seq, turn, item });
        }
    }

    fn recompute_approval(
        &mut self,
        call_id: &str,
        live_approvals: &BTreeMap<String, ApprovalRequest>,
    ) {
        let Some(audit) = self.audits.get(call_id).cloned() else {
            return;
        };
        let Some(call) = self.tool(call_id) else {
            return;
        };
        let approval = match audit.outcome.as_deref() {
            Some("allowed-once") => ApprovalState::Decided(ApprovalDecision::AllowOnce),
            Some("rejected") => ApprovalState::Decided(ApprovalDecision::Reject),
            None if !audit.ambiguous
                && audit.tool_name.as_str() == call.title.as_ref()
                && live_request(call, live_approvals).is_some() =>
            {
                ApprovalState::Pending
            }
            Some(_) | None => ApprovalState::Stale,
        };
        if let Some(call) = self.tool_mut(call_id) {
            call.reason = audit.reason;
            call.approval = approval;
        }
    }

    fn evict(&mut self, live_approvals: &mut BTreeMap<String, ApprovalRequest>) {
        if self.items.len() <= VISIBLE_ITEM_LIMIT {
            return;
        }
        let removed = self
            .items
            .drain(..self.items.len() - VISIBLE_ITEM_LIMIT)
            .collect::<Vec<_>>();
        for entry in removed {
            let TimelineItem::Tool(call) = entry.item else {
                continue;
            };
            let call_id = call.key.call_id;
            self.audits.remove(&call_id);
            self.results.remove(&call_id);
            live_approvals.retain(|_, request| {
                request.request.get("callId").and_then(Value::as_str) != Some(call_id.as_str())
            });
        }
        self.rebuild_indexes();
    }

    fn rebuild_indexes(&mut self) {
        self.tool_positions.clear();
        self.message_positions.clear();
        for (index, entry) in self.items.iter().enumerate() {
            match &entry.item {
                TimelineItem::Tool(call) => {
                    self.tool_positions.insert(call.key.call_id.clone(), index);
                }
                item => {
                    self.message_positions.insert(item.stable_id(), index);
                }
            }
        }
    }

    fn tool(&self, call_id: &str) -> Option<&ToolCallProjection> {
        let index = self.tool_positions.get(call_id).copied()?;
        match &self.items.get(index)?.item {
            TimelineItem::Tool(call) => Some(call),
            _ => None,
        }
    }

    fn tool_mut(&mut self, call_id: &str) -> Option<&mut ToolCallProjection> {
        let index = self.tool_positions.get(call_id).copied()?;
        match &mut self.items.get_mut(index)?.item {
            TimelineItem::Tool(call) => Some(call),
            _ => None,
        }
    }
}

struct AssistantStream {
    attempt_id: String,
    started_after_seq: i64,
    turn: u32,
    step: u32,
    next_index: u64,
    blocks: BTreeMap<u64, String>,
    dirty: bool,
    committed_seq: Option<i64>,
}

#[derive(Clone)]
struct SourcedItem {
    seq: i64,
    turn: Option<u32>,
    item: TimelineItem,
}

/// Group the bounded item window into contiguous Turn ranges. Leading items
/// without a Turn (a snapshot window can start mid-turn, and user messages do
/// not carry the Host's Turn field) take the first known Turn; interior gaps
/// take the previous one.
fn turn_spans(items: &[SourcedItem]) -> Vec<TurnSpan> {
    let first_known = items.iter().find_map(|entry| entry.turn);
    let mut spans: Vec<TurnSpan> = Vec::new();
    let mut current: Option<u32> = None;
    let mut start = 0;
    for (index, entry) in items.iter().enumerate() {
        let turn = entry.turn.or(current).or(first_known);
        match (current, turn) {
            (Some(current), Some(turn)) if current == turn => {}
            (_, Some(turn)) => {
                if let Some(previous) = current {
                    spans.push(TurnSpan {
                        number: previous,
                        start,
                        len: index - start,
                    });
                }
                current = Some(turn);
                start = index;
            }
            (_, None) => {}
        }
    }
    if let Some(number) = current {
        spans.push(TurnSpan {
            number,
            start,
            len: items.len() - start,
        });
    }
    spans
}

struct SourcedResult {
    seq: i64,
}

#[derive(Clone)]
struct ApprovalAudit {
    id: String,
    tool_name: String,
    reason: Option<SharedText>,
    outcome: Option<String>,
    ambiguous: bool,
}

#[derive(Clone, Copy)]
struct StepContext {
    turn: Option<u32>,
    step: Option<u32>,
}

#[derive(Clone, Copy)]
enum SurfaceOp {
    Append,
    Replace { start: i64, end: i64 },
}

enum DomainEvent {
    Ignored,
    Title(String),
    ModelSelected(ModelSelection),
    TurnStart {
        turn: u32,
    },
    TurnEnd {
        turn: u32,
        execution: ExecutionState,
        seq: i64,
    },
    /// A step boundary or non-Assistant message; counted for the active Turn
    /// header but not rendered.
    Step {
        turn: u32,
        step: u32,
    },
    /// An attempt that settled without a visible Assistant message.
    AssistantAttempt {
        seq: i64,
        turn: u32,
        step: u32,
    },
    Message {
        seq: i64,
        turn: Option<u32>,
        step: Option<u32>,
        surface: SurfaceOp,
        item: Option<TimelineItem>,
    },
    ToolCall {
        seq: i64,
        turn: Option<u32>,
        step: Option<u32>,
        call: ToolCallProjection,
    },
    ToolResult {
        seq: i64,
        turn: Option<u32>,
        step: Option<u32>,
        surface: SurfaceOp,
        call_id: String,
        execution: ExecutionState,
        output: SharedText,
    },
    ApprovalAsked {
        id: String,
        call_id: String,
        tool_name: String,
        reason: Option<SharedText>,
    },
    ApprovalDecided {
        id: String,
        outcome: String,
    },
}

fn parse_events(events: &[Value], key: &SessionKey) -> ClientResult<Vec<DomainEvent>> {
    events.iter().map(|event| parse_event(event, key)).collect()
}

fn event_turn_step(event: &Value) -> ClientResult<(Option<u32>, Option<u32>)> {
    let turn = event.pointer("/data/turn").map(value_u32).transpose()?;
    let step = event.pointer("/data/step").map(value_u32).transpose()?;
    Ok((turn, step))
}

fn required_event_turn(event: &Value, message: &'static str) -> ClientResult<u32> {
    event
        .pointer("/data/turn")
        .ok_or(ClientError::Protocol(message))
        .and_then(value_u32)
}

fn value_u32(value: &Value) -> ClientResult<u32> {
    let number = value.as_u64().ok_or(ClientError::Protocol(
        "Turn metadata was not a non-negative integer",
    ))?;
    u32::try_from(number).map_err(|_| ClientError::Protocol("Turn metadata exceeded u32"))
}

fn required_i64(value: &Value, field: &str, message: &'static str) -> ClientResult<i64> {
    value
        .get(field)
        .and_then(Value::as_i64)
        .ok_or(ClientError::Protocol(message))
}

fn required_u64(value: &Value, field: &str, message: &'static str) -> ClientResult<u64> {
    value
        .get(field)
        .and_then(Value::as_u64)
        .ok_or(ClientError::Protocol(message))
}

fn assistant_stream_opening(
    value: &Value,
    attempt_id: &str,
    next_index: u64,
) -> ClientResult<AssistantStream> {
    let started_after_seq = required_i64(
        value,
        "startedAfterSeq",
        "Assistant stream opening omitted startedAfterSeq",
    )?;
    let turn = value_u32(value.get("turn").ok_or(ClientError::Protocol(
        "Assistant stream opening omitted its turn",
    ))?)?;
    let step = value_u32(value.get("step").ok_or(ClientError::Protocol(
        "Assistant stream opening omitted its step",
    ))?)?;
    Ok(AssistantStream {
        attempt_id: attempt_id.to_owned(),
        started_after_seq,
        turn,
        step,
        next_index,
        blocks: BTreeMap::new(),
        dirty: false,
        committed_seq: None,
    })
}

fn assistant_stream_text(blocks: &BTreeMap<u64, String>) -> String {
    let mut text = String::new();
    for block in blocks.values() {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(block);
    }
    text
}

fn append_assistant_record_text(
    record: &Value,
    blocks: &mut BTreeMap<u64, String>,
) -> ClientResult<()> {
    match record.get("type").and_then(Value::as_str) {
        Some("text-chunks") => {
            let index = required_u64(
                record,
                "index",
                "Assistant text run omitted its block index",
            )?;
            let parts =
                record
                    .get("texts")
                    .and_then(Value::as_array)
                    .ok_or(ClientError::Protocol(
                        "Assistant text run omitted its texts",
                    ))?;
            let block = blocks.entry(index).or_default();
            for part in parts {
                block.push_str(part.as_str().ok_or(ClientError::Protocol(
                    "Assistant text run contained a non-string part",
                ))?);
            }
        }
        Some("chunk")
            if record.pointer("/chunk/type").and_then(Value::as_str) == Some("text-delta") =>
        {
            let chunk = record.get("chunk").expect("checked Assistant chunk");
            let index = required_u64(
                chunk,
                "index",
                "Assistant text delta omitted its block index",
            )?;
            let text = chunk
                .get("text")
                .and_then(Value::as_str)
                .ok_or(ClientError::Protocol(
                    "Assistant text delta omitted its text",
                ))?;
            blocks.entry(index).or_default().push_str(text);
        }
        _ => {}
    }
    Ok(())
}

fn parse_event(event: &Value, session: &SessionKey) -> ClientResult<DomainEvent> {
    match event.get("type").and_then(Value::as_str) {
        Some("session/title") => Ok(DomainEvent::Title(
            required_string(
                event
                    .get("data")
                    .ok_or(ClientError::Protocol("Session title omitted its payload"))?,
                "title",
                "Session title omitted its title",
            )?
            .to_owned(),
        )),
        Some("model/selection") => Ok(DomainEvent::ModelSelected(parse_model_selection(
            &event["data"],
        )?)),
        Some("turn/start") => Ok(DomainEvent::TurnStart {
            turn: required_event_turn(event, "Turn start omitted its turn")?,
        }),
        Some("turn/end") => parse_turn_end(event),
        Some("user/message") => Ok(DomainEvent::Message {
            seq: event_seq(event)?,
            turn: None,
            step: None,
            surface: surface_op(event)?,
            item: human_message(
                event
                    .get("data")
                    .ok_or(ClientError::Protocol("User message omitted its payload"))?,
            )?,
        }),
        Some("assistant/message") => {
            let (turn, step) = event_turn_step(event)?;
            Ok(DomainEvent::Message {
                seq: event_seq(event)?,
                turn,
                step,
                surface: surface_op(event)?,
                item: assistant_message(event.pointer("/data/message").ok_or(
                    ClientError::Protocol("Assistant message omitted its message"),
                )?)?,
            })
        }
        Some("tool/call") => parse_tool_call(event, session),
        Some("assistant/attempt") => {
            let (turn, step) = event_turn_step(event)?;
            Ok(match (turn, step) {
                (Some(turn), Some(step)) => DomainEvent::AssistantAttempt {
                    seq: event_seq(event)?,
                    turn,
                    step,
                },
                _ => DomainEvent::Ignored,
            })
        }
        Some("step/start" | "step/end" | "developer/message" | "system/message") => {
            let (turn, step) = event_turn_step(event)?;
            Ok(match (turn, step) {
                (Some(turn), Some(step)) => DomainEvent::Step { turn, step },
                _ => DomainEvent::Ignored,
            })
        }
        Some("tool/result") => parse_tool_result(event),
        Some("approval/asked") => {
            let data = event.get("data").ok_or(ClientError::Protocol(
                "Approval request omitted its payload",
            ))?;
            let Some(call_id) = data.get("callId").and_then(Value::as_str) else {
                return Ok(DomainEvent::Ignored);
            };
            Ok(DomainEvent::ApprovalAsked {
                id: required_string(data, "id", "Approval request omitted its id")?.to_owned(),
                call_id: call_id.to_owned(),
                tool_name: required_string(
                    data,
                    "toolName",
                    "Approval request omitted its tool name",
                )?
                .to_owned(),
                reason: optional_string(data, "reason", "Approval reason was not text")?
                    .map(Into::into),
            })
        }
        Some("approval/decided") => {
            let data = event.get("data").ok_or(ClientError::Protocol(
                "Approval decision omitted its payload",
            ))?;
            Ok(DomainEvent::ApprovalDecided {
                id: required_string(data, "id", "Approval decision omitted its id")?.to_owned(),
                outcome: required_string(data, "outcome", "Approval decision omitted its outcome")?
                    .to_owned(),
            })
        }
        _ => Ok(DomainEvent::Ignored),
    }
}

fn parse_tool_call(event: &Value, session: &SessionKey) -> ClientResult<DomainEvent> {
    let data = event
        .get("data")
        .ok_or(ClientError::Protocol("Tool call omitted its payload"))?;
    let (turn, step) = event_turn_step(event)?;
    let call_id = required_string(data, "callId", "Tool call omitted callId")?;
    let call = ToolCallProjection {
        key: ToolCallKey {
            session: session.clone(),
            call_id: call_id.to_owned(),
        },
        title: required_string(data, "name", "Tool call omitted its name")?.into(),
        arguments: required_string(data, "arguments", "Tool call omitted its arguments")?.into(),
        cwd: None,
        reason: None,
        execution: ExecutionState::Unknown,
        approval: ApprovalState::NotRequested,
        output: None,
    };
    Ok(DomainEvent::ToolCall {
        seq: event_seq(event)?,
        turn,
        step,
        call,
    })
}

fn parse_turn_end(event: &Value) -> ClientResult<DomainEvent> {
    let kind = event
        .pointer("/data/reason/kind")
        .and_then(Value::as_str)
        .ok_or(ClientError::Protocol("Turn end omitted its reason"))?;
    Ok(DomainEvent::TurnEnd {
        turn: required_event_turn(event, "Turn end omitted its turn")?,
        seq: event_seq(event)?,
        execution: match kind {
            "completed" => ExecutionState::Succeeded,
            "error" => ExecutionState::Failed,
            "aborted" | "max-tokens" => ExecutionState::Stopped,
            "blocked" => ExecutionState::NotExecuted,
            _ => ExecutionState::Unknown,
        },
    })
}

fn parse_tool_result(event: &Value) -> ClientResult<DomainEvent> {
    let (turn, step) = event_turn_step(event)?;
    let data = event
        .get("data")
        .ok_or(ClientError::Protocol("Tool result omitted its payload"))?;
    let message = data
        .get("message")
        .ok_or(ClientError::Protocol("Tool result omitted its message"))?;
    let call_id = required_string(
        message,
        "toolCallId",
        "Tool result omitted its ToolCall identity",
    )?;
    if message.pointer("/source/callId").and_then(Value::as_str) != Some(call_id) {
        return Err(ClientError::Protocol(
            "Tool result source named a different ToolCall",
        ));
    }
    let is_error = message
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let code = data.pointer("/error/code").and_then(Value::as_str);
    if code.is_some() && !is_error {
        return Err(ClientError::Protocol(
            "Tool result carried an error without isError",
        ));
    }
    let execution = match code {
        Some("TOOL_NOT_STARTED") => ExecutionState::NotExecuted,
        Some("TOOL_OUTCOME_UNKNOWN") => ExecutionState::Unknown,
        _ if is_error => ExecutionState::Failed,
        _ => ExecutionState::Succeeded,
    };
    Ok(DomainEvent::ToolResult {
        seq: event_seq(event)?,
        turn,
        step,
        surface: surface_op(event)?,
        call_id: call_id.to_owned(),
        execution,
        output: display_content(message)?.into(),
    })
}

fn live_request<'a>(
    call: &ToolCallProjection,
    approvals: &'a BTreeMap<String, ApprovalRequest>,
) -> Option<&'a ApprovalRequest> {
    let mut candidates = approvals.values().filter(|request| {
        request.request.get("callId").and_then(Value::as_str) == Some(call.key.call_id.as_str())
            && request.request.get("toolName").and_then(Value::as_str) == Some(call.title.as_ref())
    });
    let request = candidates.next()?;
    candidates.next().is_none().then_some(request)
}

fn surface_op(event: &Value) -> ClientResult<SurfaceOp> {
    match event.get("surfaceOp") {
        Some(Value::String(operation)) if operation == "append" => Ok(SurfaceOp::Append),
        Some(Value::Object(operation))
            if operation.get("op").and_then(Value::as_str) == Some("replace") =>
        {
            let start =
                operation
                    .get("startSeq")
                    .and_then(Value::as_i64)
                    .ok_or(ClientError::Protocol(
                        "Surface replacement omitted startSeq",
                    ))?;
            let end = operation
                .get("endSeq")
                .and_then(Value::as_i64)
                .filter(|end| *end >= start)
                .ok_or(ClientError::Protocol(
                    "Surface replacement had an invalid range",
                ))?;
            Ok(SurfaceOp::Replace { start, end })
        }
        _ => Err(ClientError::Protocol(
            "Surface event omitted a valid surfaceOp",
        )),
    }
}

fn human_message(message: &Value) -> ClientResult<Option<TimelineItem>> {
    if message.pointer("/source/kind").and_then(Value::as_str) != Some("user") {
        return Ok(None);
    }
    let id = required_string(message, "id", "User message omitted its id")?;
    let text = text_content(message)?;
    Ok((!text.is_empty()).then(|| TimelineItem::User {
        id: id.to_owned(),
        text,
    }))
}

fn assistant_message(message: &Value) -> ClientResult<Option<TimelineItem>> {
    let id = required_string(message, "id", "Assistant message omitted its id")?;
    let markdown = text_content(message)?;
    Ok((!markdown.is_empty()).then(|| TimelineItem::Model {
        id: id.to_owned(),
        markdown,
    }))
}

fn text_content(message: &Value) -> ClientResult<SharedText> {
    let content = message
        .get("content")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol("Message omitted its content blocks"))?;
    if let [block] = content.as_slice()
        && block.get("type").and_then(Value::as_str) == Some("text")
    {
        let part = block
            .get("text")
            .and_then(Value::as_str)
            .ok_or(ClientError::Protocol("Text content block omitted its text"))?;
        // The common cumulative-stream shape needs only the one unavoidable
        // copy into shared UI storage, not a second temporary String copy.
        return Ok(Rc::from(part));
    }
    let mut text = String::new();
    for block in content {
        if block.get("type").and_then(Value::as_str) != Some("text") {
            continue;
        }
        let part = block
            .get("text")
            .and_then(Value::as_str)
            .ok_or(ClientError::Protocol("Text content block omitted its text"))?;
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(part);
    }
    Ok(text.into())
}

fn display_content(message: &Value) -> ClientResult<String> {
    let content = message
        .get("content")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol(
            "Tool result omitted its content blocks",
        ))?;
    let mut parts = Vec::new();
    for block in content {
        if block.get("type").and_then(Value::as_str) == Some("text") {
            parts.push(
                block
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or(ClientError::Protocol("Text content block omitted its text"))?
                    .to_owned(),
            );
        } else {
            parts.push(
                serde_json::to_string_pretty(block).map_err(|_| {
                    ClientError::Protocol("Tool result content was not serializable")
                })?,
            );
        }
    }
    Ok(parts.join("\n"))
}

fn snapshot_title(snapshot: &Value, fallback: &str) -> ClientResult<String> {
    match snapshot.pointer("/projections/values/title") {
        Some(Value::String(title)) if !title.is_empty() => Ok(title.clone()),
        Some(Value::Null) => {
            let mut title = None;
            for record in snapshot
                .get("records")
                .and_then(Value::as_array)
                .ok_or(ClientError::Protocol("Session snapshot omitted records"))?
            {
                let event = record.get("event").ok_or(ClientError::Protocol(
                    "Session snapshot record omitted its event",
                ))?;
                if event.get("type").and_then(Value::as_str) == Some("session/title") {
                    title = Some(
                        required_string(
                            event.get("data").ok_or(ClientError::Protocol(
                                "Session title omitted its payload",
                            ))?,
                            "title",
                            "Session title omitted its title",
                        )?
                        .to_owned(),
                    );
                }
            }
            Ok(title.unwrap_or_else(|| fallback.to_owned()))
        }
        None => Ok(fallback.to_owned()),
        _ => Err(ClientError::Protocol(
            "Session title projection was invalid",
        )),
    }
}

fn snapshot_execution(snapshot: &Value) -> ClientResult<ExecutionState> {
    let blank = snapshot.pointer("/projections/values/sessionListMetadata/blank");
    if blank.is_some_and(|blank| !blank.is_boolean()) {
        return Err(ClientError::Protocol(
            "Session blank projection was invalid",
        ));
    }
    let cursor = snapshot
        .get("cursor")
        .and_then(Value::as_i64)
        .ok_or(ClientError::Protocol("Session snapshot omitted its cursor"))?;
    Ok(
        if blank.and_then(Value::as_bool) == Some(true) || cursor == -1 {
            ExecutionState::NotExecuted
        } else {
            ExecutionState::Unknown
        },
    )
}

fn event_seq(event: &Value) -> ClientResult<i64> {
    event
        .get("seq")
        .and_then(Value::as_i64)
        .ok_or(ClientError::Protocol("Session event omitted its sequence"))
}

fn required_string<'a>(
    value: &'a Value,
    field: &str,
    message: &'static str,
) -> ClientResult<&'a str> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or(ClientError::Protocol(message))
}

fn optional_string(
    value: &Value,
    field: &str,
    message: &'static str,
) -> ClientResult<Option<String>> {
    match value.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        _ => Err(ClientError::Protocol(message)),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;
    use crate::workbench::identity::{ProjectKey, WorktreeKey};

    fn session_key() -> SessionKey {
        SessionKey::new(
            WorktreeKey::new(ProjectKey::new("host", "project"), "worktree"),
            "session-1",
        )
    }

    fn reducer() -> HostSessionReducer {
        HostSessionReducer::new(session_key(), 1, "client-a")
    }

    fn event(seq: i64, kind: &str, data: Value) -> Value {
        let mut event = json!({ "type": kind, "seq": seq, "time": 100 });
        event["data"] = data;
        event
    }

    fn surface(seq: i64, kind: &str, data: Value) -> Value {
        let mut event = event(seq, kind, data);
        event["surfaceOp"] = json!("append");
        event
    }

    fn user(seq: i64, id: &str, text: &str) -> Value {
        surface(
            seq,
            "user/message",
            json!({
                "id": id,
                "role": "user",
                "content": [{ "type": "text", "text": text }],
                "source": { "kind": "user" },
            }),
        )
    }

    fn assistant(seq: i64, id: &str, text: &str) -> Value {
        surface(
            seq,
            "assistant/message",
            json!({
                "turn": 1,
                "step": 1,
                "message": {
                    "id": id,
                    "role": "assistant",
                    "content": [{ "type": "text", "text": text }],
                    "source": { "kind": "model", "provider": "provider", "model": "model" },
                },
                "stream": [],
            }),
        )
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

    fn tool_result(seq: i64, call_id: &str, text: &str, code: Option<&str>) -> Value {
        let mut data = json!({
            "turn": 1,
            "step": 1,
            "message": {
                "id": format!("result-{call_id}-{seq}"),
                "role": "tool",
                "toolCallId": call_id,
                "source": { "kind": "tool", "callId": call_id },
                "content": [{ "type": "text", "text": text }],
                "isError": code.is_some(),
            },
        });
        if let Some(code) = code {
            data["error"] = json!({ "name": "Recovery", "code": code });
        }
        surface(seq, "tool/result", data)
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

    fn approval_decided(seq: i64, id: &str, outcome: &str) -> Value {
        event(
            seq,
            "approval/decided",
            json!({ "id": id, "outcome": outcome }),
        )
    }

    fn title(seq: i64, value: &str) -> Value {
        event(
            seq,
            "session/title",
            json!({
                "title": value,
                "messageSeqs": [],
                "source": { "kind": "user" },
            }),
        )
    }

    fn turn_start(seq: i64) -> Value {
        event(seq, "turn/start", json!({ "turn": 1 }))
    }

    fn turn_end(seq: i64, kind: &str) -> Value {
        event(
            seq,
            "turn/end",
            json!({ "turn": 1, "reason": { "kind": kind } }),
        )
    }

    fn turn_start_at(seq: i64, turn: u32) -> Value {
        event(seq, "turn/start", json!({ "turn": turn }))
    }

    fn turn_end_at(seq: i64, turn: u32, kind: &str) -> Value {
        event(
            seq,
            "turn/end",
            json!({ "turn": turn, "reason": { "kind": kind } }),
        )
    }

    fn step_start(seq: i64, turn: u32, step: u32) -> Value {
        event(seq, "step/start", json!({ "turn": turn, "step": step }))
    }

    fn assistant_at(seq: i64, turn: u32, step: u32, id: &str, text: &str) -> Value {
        surface(
            seq,
            "assistant/message",
            json!({
                "turn": turn,
                "step": step,
                "message": {
                    "id": id,
                    "role": "assistant",
                    "content": [{ "type": "text", "text": text }],
                    "source": { "kind": "model", "provider": "provider", "model": "model" },
                },
                "stream": [],
            }),
        )
    }

    fn tool_call_at(seq: i64, turn: u32, step: u32, call_id: &str) -> Value {
        event(
            seq,
            "tool/call",
            json!({
                "turn": turn,
                "step": step,
                "callId": call_id,
                "name": "bash",
                "arguments": "{\"command\":\"pwd\"}",
            }),
        )
    }

    fn snapshot(
        events: &[Value],
        cursor: i64,
        title_value: Option<&str>,
        blank: bool,
        has_more: bool,
    ) -> Value {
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
            "hasMore": has_more,
            "records": events.iter().map(|event| json!({ "type": "event", "event": event })).collect::<Vec<_>>(),
            "projections": {
                "asOfSeq": cursor,
                "values": {
                    "title": title_value,
                    "sessionListMetadata": { "blank": blank, "lastPromptAt": null },
                },
            },
            "assistantStream": { "revision": 0 },
        })
    }

    fn frame(event: Value) -> Value {
        let mut frame = json!({ "type": "event" });
        frame["event"] = event;
        frame
    }

    fn assistant_start(attempt_id: &str, revision: u64, started_after_seq: i64) -> Value {
        json!({
            "type": "assistant-stream",
            "frame": {
                "type": "start",
                "attemptId": attempt_id,
                "revision": revision,
                "startedAfterSeq": started_after_seq,
                "turn": 1,
                "step": 1,
            },
        })
    }

    fn assistant_chunk(attempt_id: &str, revision: u64, index: u64, text: &str) -> Value {
        assistant_chunk_at(attempt_id, revision, index, 0, text)
    }

    fn assistant_chunk_at(
        attempt_id: &str,
        revision: u64,
        index: u64,
        block_index: u64,
        text: &str,
    ) -> Value {
        json!({
            "type": "assistant-stream",
            "frame": {
                "type": "chunk",
                "attemptId": attempt_id,
                "revision": revision,
                "index": index,
                "time": 100 + revision,
                "chunk": { "type": "text-delta", "index": block_index, "text": text },
            },
        })
    }

    fn assistant_end(attempt_id: &str, revision: u64, index: u64, outcome: &Value) -> Value {
        json!({
            "type": "assistant-stream",
            "frame": {
                "type": "end",
                "attemptId": attempt_id,
                "revision": revision,
                "index": index,
                "outcome": outcome,
            },
        })
    }

    fn assistant_attempt(seq: i64, turn: u32, step: u32) -> Value {
        event(
            seq,
            "assistant/attempt",
            json!({ "turn": turn, "step": step, "stream": [] }),
        )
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

    fn tool<'a>(projection: &'a SessionProjection, call_id: &str) -> &'a ToolCallProjection {
        projection
            .items
            .iter()
            .find_map(|item| match item {
                TimelineItem::Tool(call) if call.key.call_id == call_id => Some(call),
                _ => None,
            })
            .expect("projected ToolCall")
    }

    fn ids(projection: &SessionProjection) -> Vec<String> {
        projection
            .items
            .iter()
            .map(TimelineItem::stable_id)
            .collect()
    }

    #[test]
    fn streaming_projections_share_unchanged_text_and_replace_changed_text() {
        let long = "x".repeat(16 * 1024);
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    assistant(0, "stable", &long),
                    assistant(1, "stream", "part"),
                ],
                1,
                None,
                false,
                false,
            ))
            .expect("opening snapshot");
        let first = reducer.projection();
        let TimelineItem::Model {
            markdown: stable, ..
        } = &first.items[0]
        else {
            panic!("stable model fixture");
        };
        let stable = Rc::clone(stable);
        let TimelineItem::Model {
            markdown: changed_before,
            ..
        } = &first.items[1]
        else {
            panic!("streaming model fixture");
        };
        let changed_before = Rc::clone(changed_before);

        let mut latest = None;
        for seq in 2..20 {
            reducer
                .apply(&frame(assistant(seq, "stream", &long)))
                .expect("streaming update");
            let projection = reducer.projection();
            let TimelineItem::Model { markdown, .. } = &projection.items[0] else {
                panic!("stable model remains first");
            };
            assert!(Rc::ptr_eq(&stable, markdown));
            latest = Some(projection);
        }
        let latest = latest.expect("streamed projection");
        let TimelineItem::Model { markdown, .. } = &latest.items[1] else {
            panic!("changed model remains second");
        };
        assert!(!Rc::ptr_eq(&changed_before, markdown));
        assert_eq!(markdown.as_ref(), long);
    }

    #[test]
    fn assistant_chunks_appear_before_and_collapse_into_the_durable_message() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, None, true, false))
            .unwrap();
        reducer.apply(&frame(turn_start(0))).unwrap();
        reducer
            .apply(&assistant_start("session-1:1", 1, 0))
            .unwrap();
        reducer
            .apply(&assistant_chunk("session-1:1", 2, 0, "第一部分"))
            .unwrap();
        let first = reducer.projection();
        assert_eq!(ids(&first), ["model:stream:session-1:1"]);
        let TimelineItem::Model { markdown, .. } = &first.items[0] else {
            panic!("streaming model fixture");
        };
        assert_eq!(markdown.as_ref(), "第一部分");
        assert_eq!(first.execution, ExecutionState::Running);

        reducer
            .apply(&assistant_chunk("session-1:1", 3, 1, "，第二部分"))
            .unwrap();
        let TimelineItem::Model { markdown, .. } = &reducer.projection().items[0] else {
            panic!("streaming model remains visible");
        };
        assert_eq!(markdown.as_ref(), "第一部分，第二部分");

        reducer
            .apply(&frame(assistant_at(
                1,
                1,
                1,
                "assistant-1",
                "第一部分，第二部分",
            )))
            .unwrap();
        reducer
            .apply(&assistant_end(
                "session-1:1",
                4,
                2,
                &json!({ "kind": "committed", "eventType": "assistant/message", "seq": 1 }),
            ))
            .unwrap();
        let settled = reducer.projection();
        assert_eq!(ids(&settled), ["model:assistant-1"]);
        let TimelineItem::Model { markdown, .. } = &settled.items[0] else {
            panic!("durable model replaces its stream");
        };
        assert_eq!(markdown.as_ref(), "第一部分，第二部分");
    }

    #[test]
    fn assistant_stream_restores_baseline_and_retires_abandoned_attempts() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, None, true, false))
            .unwrap();
        reducer.apply(&frame(turn_start(0))).unwrap();
        reducer
            .apply(&assistant_start("session-1:1", 1, 0))
            .unwrap();
        reducer
            .apply(&assistant_chunk("session-1:1", 2, 0, "pending"))
            .unwrap();
        reducer
            .apply(&assistant_end(
                "session-1:1",
                3,
                1,
                &json!({ "kind": "committed", "eventType": "assistant/message", "seq": 1 }),
            ))
            .unwrap();
        reducer
            .apply(&frame(assistant_at(1, 1, 1, "assistant-1", "done")))
            .unwrap();
        assert_eq!(ids(&reducer.projection()), ["model:assistant-1"]);

        reducer
            .apply(&assistant_start("session-1:2", 4, 1))
            .unwrap();
        reducer
            .apply(&assistant_chunk("session-1:2", 5, 0, "drop"))
            .unwrap();
        reducer
            .apply(&assistant_end(
                "session-1:2",
                6,
                1,
                &json!({ "kind": "abandoned" }),
            ))
            .unwrap();
        assert_eq!(ids(&reducer.projection()), ["model:assistant-1"]);

        let mut opening = snapshot(
            &[assistant_at(1, 1, 1, "assistant-1", "done")],
            1,
            None,
            false,
            false,
        );
        opening["assistantStream"] = json!({
            "revision": 6,
            "activeAttempt": {
                "attemptId": "session-1:3",
                "startedAfterSeq": 1,
                "turn": 1,
                "step": 1,
                "nextIndex": 2,
                "stream": [
                    { "type": "text-chunks", "time0": 100, "index": 0, "dt": [10], "texts": ["base", " suffix"] },
                    { "type": "text-chunks", "time0": 120, "index": 1, "dt": [], "texts": ["other"] },
                ],
            },
        });
        reducer.apply(&opening).unwrap();
        let restored = reducer.projection();
        assert_eq!(
            ids(&restored),
            ["model:assistant-1", "model:stream:session-1:3"]
        );
        let TimelineItem::Model { markdown, .. } = &restored.items[1] else {
            panic!("opening baseline restores its stream");
        };
        assert_eq!(markdown.as_ref(), "base suffix\nother");

        reducer
            .apply(&assistant_chunk_at("session-1:3", 7, 2, 2, " live"))
            .unwrap();
        let TimelineItem::Model { markdown, .. } = &reducer.projection().items[1] else {
            panic!("baseline stream accepts its next chunk");
        };
        assert_eq!(markdown.as_ref(), "base suffix\nother\n live");
        assert!(
            reducer
                .apply(&assistant_chunk("session-1:3", 8, 4, "gap"))
                .is_err(),
            "a skipped chunk index must be rejected"
        );
    }

    #[test]
    fn assistant_attempt_settles_the_stream_in_either_order() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, None, true, false))
            .unwrap();
        reducer.apply(&frame(turn_start(0))).unwrap();
        reducer
            .apply(&assistant_start("session-1:1", 1, 0))
            .unwrap();
        reducer
            .apply(&assistant_chunk("session-1:1", 2, 0, "failed"))
            .unwrap();
        reducer.apply(&frame(assistant_attempt(1, 1, 1))).unwrap();
        assert!(reducer.projection().items.is_empty());
        reducer
            .apply(&assistant_end(
                "session-1:1",
                3,
                1,
                &json!({ "kind": "committed", "eventType": "assistant/attempt", "seq": 1 }),
            ))
            .unwrap();
        assert!(reducer.projection().items.is_empty());

        reducer
            .apply(&assistant_start("session-1:2", 4, 1))
            .unwrap();
        reducer
            .apply(&assistant_chunk("session-1:2", 5, 0, "pending"))
            .unwrap();
        reducer
            .apply(&assistant_end(
                "session-1:2",
                6,
                1,
                &json!({ "kind": "committed", "eventType": "assistant/attempt", "seq": 2 }),
            ))
            .unwrap();
        assert_eq!(ids(&reducer.projection()), ["model:stream:session-1:2"]);
        reducer.apply(&frame(assistant_attempt(2, 1, 1))).unwrap();
        assert!(reducer.projection().items.is_empty());
    }

    #[test]
    fn durable_frames_drive_messages_approvals_tools_and_execution() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, None, true, false))
            .unwrap();
        assert_eq!(reducer.projection().title, "session-1");
        assert_eq!(reducer.projection().execution, ExecutionState::NotExecuted);

        for event in [
            turn_start(0),
            user(1, "user-1", "请检查当前目录"),
            assistant(2, "assistant-1", "我会先确认目录。"),
            tool_call(3, "call-1"),
        ] {
            reducer.apply(&frame(event)).unwrap();
        }
        reducer
            .apply_host_event(live_approval("client-a", "event-1", "call-1"))
            .unwrap();
        assert_eq!(
            tool(&reducer.projection(), "call-1").approval,
            ApprovalState::NotRequested
        );

        reducer
            .apply(&frame(approval_asked(4, "approval-1", "call-1")))
            .unwrap();
        let pending = reducer.projection();
        assert_eq!(pending.execution, ExecutionState::Running);
        assert_eq!(tool(&pending, "call-1").approval, ApprovalState::Pending);
        assert_eq!(
            tool(&pending, "call-1").reason.as_deref(),
            Some("Verify the working directory")
        );
        assert_eq!(
            reducer
                .approval_request(&tool(&pending, "call-1").key, 1)
                .unwrap()
                .event_id,
            "event-1"
        );

        reducer
            .apply(&frame(approval_decided(5, "approval-1", "allowed-once")))
            .unwrap();
        reducer
            .apply(&frame(tool_result(6, "call-1", "/workspace", None)))
            .unwrap();
        reducer.apply(&frame(turn_end(7, "completed"))).unwrap();

        let projection = reducer.projection();
        assert_eq!(projection.execution, ExecutionState::Succeeded);
        assert_eq!(
            ids(&projection),
            ["user:user-1", "model:assistant-1", "tool:call-1"]
        );
        let call = tool(&projection, "call-1");
        assert_eq!(call.key.session, session_key());
        assert_eq!(
            call.approval,
            ApprovalState::Decided(ApprovalDecision::AllowOnce)
        );
        assert_eq!(call.execution, ExecutionState::Succeeded);
        assert_eq!(call.output.as_deref(), Some("/workspace"));
        assert_eq!(call.cwd, None);
        assert!(reducer.approval_request(&call.key, 1).is_none());
        assert!(projection.models.is_empty());
        assert_eq!(projection.queue, Vec::new());
        assert_eq!(projection.stats, StatsInput::default());
    }

    #[test]
    fn turns_group_items_and_track_active_steps() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, None, true, false))
            .unwrap();
        for event in [
            turn_start_at(0, 1),
            user(1, "user-1", "first"),
            assistant_at(2, 1, 1, "assistant-1", "one"),
            tool_call_at(3, 1, 1, "call-1"),
            turn_end_at(4, 1, "completed"),
            turn_start_at(5, 2),
            user(6, "user-2", "second"),
            assistant_at(7, 2, 1, "assistant-2", "two"),
        ] {
            reducer.apply(&frame(event)).unwrap();
        }
        let projection = reducer.projection();
        assert_eq!(projection.turns.len(), 2);
        assert_eq!(
            projection.turns[0],
            TurnSpan {
                number: 1,
                start: 0,
                len: 3,
            }
        );
        assert_eq!(
            projection.turns[1],
            TurnSpan {
                number: 2,
                start: 3,
                len: 2,
            }
        );
        assert_eq!(
            projection.active_turn,
            Some(ActiveTurn {
                number: 2,
                steps: 1,
            })
        );

        reducer.apply(&frame(step_start(8, 2, 2))).unwrap();
        assert_eq!(
            reducer.projection().active_turn,
            Some(ActiveTurn {
                number: 2,
                steps: 2,
            })
        );

        reducer
            .apply(&frame(turn_end_at(9, 2, "completed")))
            .unwrap();
        // A late settlement for the closed Turn joins its range without
        // reviving the active card.
        reducer
            .apply(&frame(assistant_at(10, 2, 2, "assistant-late", "late")))
            .unwrap();
        let projection = reducer.projection();
        assert_eq!(projection.active_turn, None);
        assert_eq!(projection.turns.last().unwrap().len, 3);
        assert_eq!(projection.items.len(), 6);
    }

    #[test]
    fn a_late_turn_end_does_not_close_the_newer_turn() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, None, true, false))
            .unwrap();
        for event in [
            turn_start_at(0, 1),
            user(1, "user-1", "first"),
            turn_start_at(2, 2),
            user(3, "user-2", "second"),
        ] {
            reducer.apply(&frame(event)).unwrap();
        }
        reducer
            .apply(&frame(turn_end_at(4, 1, "completed")))
            .unwrap();
        let projection = reducer.projection();
        assert_eq!(projection.execution, ExecutionState::Running);
        assert_eq!(
            projection.active_turn,
            Some(ActiveTurn {
                number: 2,
                steps: 0,
            })
        );

        reducer
            .apply(&frame(turn_end_at(5, 2, "completed")))
            .unwrap();
        let projection = reducer.projection();
        assert_eq!(projection.execution, ExecutionState::Succeeded);
        assert_eq!(projection.active_turn, None);
    }

    #[test]
    fn a_window_starting_mid_turn_backfills_leading_messages() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    user(0, "leading", "leading"),
                    assistant_at(1, 7, 2, "mid", "mid-turn"),
                ],
                1,
                None,
                false,
                false,
            ))
            .unwrap();
        let projection = reducer.projection();
        assert_eq!(
            projection.turns.as_slice(),
            &[TurnSpan {
                number: 7,
                start: 0,
                len: 2,
            }]
        );
        assert_eq!(
            projection.active_turn,
            Some(ActiveTurn {
                number: 7,
                steps: 2,
            })
        );
    }

    #[test]
    fn reconnect_replaces_the_window_and_malformed_append_is_atomic() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    user(0, "old-user", "old"),
                    assistant(1, "old-model", "answer"),
                ],
                1,
                Some("Old"),
                false,
                false,
            ))
            .unwrap();
        reducer.apply(&frame(title(2, "Live title"))).unwrap();
        reducer.apply(&frame(title(2, "Live title"))).unwrap();
        let before_gap = reducer.projection();
        assert!(reducer.apply(&frame(user(4, "gap", "gap"))).is_err());
        assert_eq!(reducer.projection(), before_gap);
        let mut malformed = user(3, "malformed", "malformed");
        malformed["data"]["content"][0]["text"] = json!(42);
        assert!(reducer.apply(&frame(malformed)).is_err());
        assert_eq!(reducer.projection(), before_gap);
        reducer.apply(&frame(user(3, "new-user", "new"))).unwrap();
        assert_eq!(reducer.projection().items.len(), 3);

        reducer
            .apply(&snapshot(
                &[user(3, "new-user", "new"), title(4, "Stale event title")],
                4,
                Some("Replacement"),
                false,
                true,
            ))
            .unwrap();
        assert_eq!(reducer.projection().title, "Replacement");
        assert_eq!(ids(&reducer.projection()), ["user:new-user"]);
    }

    #[test]
    fn a_new_events_generation_invalidates_old_approval_closures() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    tool_call(0, "call-1"),
                    approval_asked(1, "approval-1", "call-1"),
                ],
                1,
                None,
                false,
                false,
            ))
            .unwrap();
        reducer
            .apply_host_event(live_approval("client-a", "event-1", "call-1"))
            .unwrap();
        assert_eq!(
            tool(&reducer.projection(), "call-1").approval,
            ApprovalState::Pending
        );

        reducer.replace_generation(2, "client-b");
        assert_eq!(reducer.projection().generation, 2);
        assert_eq!(
            tool(&reducer.projection(), "call-1").approval,
            ApprovalState::Stale
        );
        assert!(
            !reducer
                .apply_host_event(live_approval("client-a", "event-1", "call-1"))
                .unwrap()
        );
        assert_eq!(
            tool(&reducer.projection(), "call-1").approval,
            ApprovalState::Stale
        );

        reducer
            .apply_host_event(live_approval("client-b", "event-1", "call-1"))
            .unwrap();
        let pending = reducer.projection();
        let key = &tool(&pending, "call-1").key;
        assert!(reducer.approval_request(key, 1).is_none());
        assert_eq!(
            reducer.approval_request(key, 2).unwrap().client_id,
            "client-b"
        );
        reducer.apply(&frame(title(2, "Still current"))).unwrap();
        assert_eq!(reducer.projection().generation, 2);
        assert_eq!(
            tool(&reducer.projection(), "call-1").approval,
            ApprovalState::Pending
        );

        reducer
            .apply_host_event(HostEvent::Cancelled {
                event_id: "event-1".to_owned(),
            })
            .unwrap();
        assert_eq!(
            tool(&reducer.projection(), "call-1").approval,
            ApprovalState::Stale
        );
        assert_eq!(
            tool(&reducer.projection(), "call-1").approval,
            ApprovalState::Stale
        );
    }

    #[test]
    fn multiple_durable_approval_generations_fail_closed_without_durable_ids() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    tool_call(0, "call-1"),
                    approval_asked(1, "approval-a", "call-1"),
                    approval_asked(2, "approval-b", "call-1"),
                ],
                2,
                None,
                false,
                false,
            ))
            .unwrap();
        reducer
            .apply_host_event(live_approval("client-a", "event-b", "call-1"))
            .unwrap();
        reducer
            .apply(&frame(approval_decided(3, "approval-a", "rejected")))
            .unwrap();
        let ambiguous = reducer.projection();
        assert_eq!(tool(&ambiguous, "call-1").approval, ApprovalState::Stale);
        assert!(
            reducer
                .approval_request(&tool(&ambiguous, "call-1").key, 1)
                .is_none()
        );
        reducer
            .apply(&frame(approval_decided(4, "approval-b", "rejected")))
            .unwrap();
        assert_eq!(
            tool(&reducer.projection(), "call-1").approval,
            ApprovalState::Decided(ApprovalDecision::Reject)
        );
    }

    #[test]
    fn ambiguous_live_requests_fail_closed_until_one_is_cancelled() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    tool_call(0, "call-1"),
                    approval_asked(1, "approval-1", "call-1"),
                ],
                1,
                None,
                false,
                false,
            ))
            .unwrap();
        reducer
            .apply_host_event(live_approval("client-a", "event-1", "call-1"))
            .unwrap();
        reducer
            .apply_host_event(live_approval("client-a", "event-2", "call-1"))
            .unwrap();
        let ambiguous = reducer.projection();
        let key = &tool(&ambiguous, "call-1").key;
        assert_eq!(tool(&ambiguous, "call-1").approval, ApprovalState::Stale);
        assert!(reducer.approval_request(key, 1).is_none());

        reducer
            .apply_host_event(HostEvent::Cancelled {
                event_id: "event-1".to_owned(),
            })
            .unwrap();
        let pending = reducer.projection();
        assert_eq!(tool(&pending, "call-1").approval, ApprovalState::Pending);
        assert_eq!(
            reducer
                .approval_request(&tool(&pending, "call-1").key, 1)
                .unwrap()
                .event_id,
            "event-2"
        );
    }

    #[test]
    fn approvals_without_a_tool_call_do_not_fabricate_a_card() {
        let asked = event(
            1,
            "approval/asked",
            json!({
                "id": "approval-1",
                "toolName": "bash",
                "reason": "A Host-level question",
            }),
        );
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[user(0, "user-1", "prompt"), asked],
                1,
                None,
                false,
                false,
            ))
            .unwrap();
        reducer
            .apply_host_event(HostEvent::Approval(ApprovalRequest {
                client_id: "client-a".to_owned(),
                event_id: "event-1".to_owned(),
                agent_id: "session-1".to_owned(),
                request: json!({ "toolName": "bash", "reason": "A Host-level question" }),
            }))
            .unwrap();
        assert_eq!(ids(&reducer.projection()), ["user:user-1"]);
    }

    #[test]
    fn recovery_outcomes_do_not_turn_unknown_or_unstarted_tools_into_failures() {
        let events = [
            tool_call(0, "failed"),
            tool_result(1, "failed", "failed", Some("COMMAND_FAILED")),
            tool_call(2, "not-started"),
            tool_result(3, "not-started", "not started", Some("TOOL_NOT_STARTED")),
            tool_call(4, "unknown"),
            tool_result(5, "unknown", "unknown", Some("TOOL_OUTCOME_UNKNOWN")),
            tool_call(6, "succeeded"),
            tool_result(7, "succeeded", "done", None),
            turn_end(8, "aborted"),
        ];
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&events, 8, None, false, false))
            .unwrap();
        let projection = reducer.projection();
        assert_eq!(projection.execution, ExecutionState::Stopped);
        assert_eq!(
            tool(&projection, "failed").execution,
            ExecutionState::Failed
        );
        assert_eq!(
            tool(&projection, "not-started").execution,
            ExecutionState::NotExecuted
        );
        assert_eq!(
            tool(&projection, "unknown").execution,
            ExecutionState::Unknown
        );
        assert_eq!(
            tool(&projection, "succeeded").execution,
            ExecutionState::Succeeded
        );
    }

    #[test]
    fn unavailable_approval_is_stale_and_surface_replacement_drops_stale_output() {
        let mut replacement = assistant(4, "replacement", "replacement");
        replacement["surfaceOp"] = json!({ "op": "replace", "startSeq": 0, "endSeq": 1 });
        let mut result_replacement = assistant(5, "result-replacement", "result replaced");
        result_replacement["surfaceOp"] = json!({ "op": "replace", "startSeq": 3, "endSeq": 3 });
        let events = [
            user(0, "old-user", "old"),
            assistant(1, "old-model", "old"),
            tool_call(2, "call-1"),
            tool_result(3, "call-1", "old output", None),
            replacement,
            result_replacement,
            approval_asked(6, "approval-1", "call-1"),
            approval_decided(7, "approval-1", "unavailable"),
            turn_end(8, "interrupted"),
        ];
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&events, 8, None, false, false))
            .unwrap();
        reducer
            .apply_host_event(live_approval("client-a", "event-1", "call-1"))
            .unwrap();
        let projection = reducer.projection();
        assert_eq!(projection.execution, ExecutionState::Unknown);
        assert_eq!(
            ids(&projection),
            [
                "model:replacement",
                "tool:call-1",
                "model:result-replacement"
            ]
        );
        let call = tool(&projection, "call-1");
        assert_eq!(call.approval, ApprovalState::Stale);
        assert_eq!(call.execution, ExecutionState::Unknown);
        assert_eq!(call.output, None);
        assert!(reducer.approval_request(&call.key, 1).is_none());
        assert!(projection.items.iter().any(|item| matches!(
            item,
            TimelineItem::Model { id, markdown } if id == "replacement" && markdown.as_ref() == "replacement"
        )));
        assert!(projection.items.iter().any(|item| matches!(
            item,
            TimelineItem::Model { id, markdown } if id == "result-replacement" && markdown.as_ref() == "result replaced"
        )));
    }

    #[test]
    fn approval_state_stays_bounded_and_capacity_overflow_fails_closed() {
        let mut audits = reducer();
        audits
            .apply(&snapshot(&[tool_call(0, "call-1")], 0, None, false, false))
            .unwrap();
        for seq in 1..=250 {
            audits
                .apply(&frame(approval_asked(
                    seq,
                    &format!("approval-{seq}"),
                    "call-1",
                )))
                .unwrap();
        }
        assert_eq!(audits.state.audits.len(), 1);
        assert_eq!(
            tool(&audits.projection(), "call-1").approval,
            ApprovalState::Stale
        );

        let mut live = reducer();
        live.apply(&snapshot(
            &[
                tool_call(0, "call-1"),
                approval_asked(1, "approval-1", "call-1"),
            ],
            1,
            None,
            false,
            false,
        ))
        .unwrap();
        live.apply_host_event(live_approval("client-a", "current", "call-1"))
            .unwrap();
        assert_eq!(
            tool(&live.projection(), "call-1").approval,
            ApprovalState::Pending
        );
        for index in 0..(LIVE_APPROVAL_LIMIT - 1) {
            live.apply_host_event(live_approval(
                "client-a",
                &format!("event-{index}"),
                &format!("call-{index}"),
            ))
            .unwrap();
        }
        assert_eq!(live.live_approvals.len(), LIVE_APPROVAL_LIMIT);
        assert!(
            live.apply_host_event(live_approval("client-a", "overflow", "overflow-call"))
                .is_err()
        );
        assert!(live.live_approvals.is_empty());
        assert!(live.approval_overflow);
        let overflowed = live.projection();
        let overflowed_call = tool(&overflowed, "call-1");
        assert_eq!(overflowed_call.approval, ApprovalState::Stale);
        assert!(live.approval_request(&overflowed_call.key, 1).is_none());
        assert!(
            !live
                .apply_host_event(live_approval("client-a", "later", "later-call"))
                .unwrap()
        );
        live.replace_generation(2, "client-b");
        assert!(!live.approval_overflow);
        live.apply_host_event(live_approval("client-b", "current-new", "call-1"))
            .unwrap();
        let recovered = live.projection();
        let recovered_call = tool(&recovered, "call-1");
        assert_eq!(recovered_call.approval, ApprovalState::Pending);
        assert_eq!(
            live.approval_request(&recovered_call.key, 2)
                .unwrap()
                .event_id,
            "current-new"
        );
    }

    #[test]
    fn visible_items_stay_bounded_for_message_and_tool_only_streams() {
        let mut messages = reducer();
        messages
            .apply(&snapshot(&[], -1, None, true, false))
            .unwrap();
        for seq in 0..250 {
            messages
                .apply(&frame(user(seq, &format!("user-{seq}"), "text")))
                .unwrap();
        }
        assert_eq!(messages.state.items.len(), VISIBLE_ITEM_LIMIT);
        assert_eq!(ids(&messages.projection()).first().unwrap(), "user:user-50");
        assert_eq!(ids(&messages.projection()).last().unwrap(), "user:user-249");

        let mut tools = reducer();
        tools.apply(&snapshot(&[], -1, None, true, false)).unwrap();
        for seq in 0..250 {
            tools
                .apply(&frame(tool_call(seq, &format!("call-{seq}"))))
                .unwrap();
        }
        assert_eq!(tools.state.items.len(), VISIBLE_ITEM_LIMIT);
        assert_eq!(ids(&tools.projection()).first().unwrap(), "tool:call-50");
        assert_eq!(ids(&tools.projection()).last().unwrap(), "tool:call-249");
    }

    fn live_user_question(client_id: &str, event_id: &str) -> HostEvent {
        HostEvent::UserQuestion(UserQuestionRequest {
            client_id: client_id.to_owned(),
            event_id: event_id.to_owned(),
            agent_id: "session-1".to_owned(),
            questions: vec![UserQuestionItem {
                id: format!("q-{event_id}"),
                question: format!("Question for {event_id}?"),
                header: Some("Confirm".to_owned()),
                detail: None,
                options: Vec::new(),
                multi_select: false,
                intent: None,
            }],
            wait: None,
        })
    }

    #[test]
    fn user_question_lifecycle_handles_submit_fail_retry_and_complete() {
        let mut reducer = reducer();
        assert!(!reducer.has_pending_user_question());
        assert!(reducer.active_user_question().is_none());

        assert!(
            reducer
                .apply_host_event(live_user_question("client-a", "uq-1"))
                .unwrap()
        );
        assert!(reducer.has_pending_user_question());
        assert!(!reducer.prompt_is_idle());
        assert_eq!(
            reducer.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Pending
        );

        let submitted = reducer
            .begin_user_question_submit("uq-1", 1)
            .expect("Pending transitions to Submitting");
        assert_eq!(submitted.event_id, "uq-1");
        assert_eq!(
            reducer.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Submitting
        );
        assert!(
            reducer.begin_user_question_submit("uq-1", 1).is_none(),
            "duplicate submit while Submitting must fail closed"
        );
        assert!(
            !reducer.dismiss_settled_user_question("uq-1"),
            "live Submitting question cannot be dismissed"
        );

        assert!(reducer.fail_user_question("uq-1", "Host timed out"));
        assert_eq!(
            reducer.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Failed {
                reason: "Host timed out".to_owned(),
            }
        );
        assert!(reducer.has_pending_user_question());

        let retried = reducer
            .begin_user_question_submit("uq-1", 1)
            .expect("Failed question remains retryable");
        assert_eq!(retried.event_id, "uq-1");
        assert!(reducer.complete_user_question("uq-1"));
        assert!(!reducer.has_pending_user_question());
        assert!(reducer.active_user_question().is_none());
        assert!(reducer.prompt_is_idle());
    }

    #[test]
    fn user_question_cancelled_stale_offline_and_dismiss_semantics() {
        let mut reducer = reducer();
        assert!(
            reducer
                .apply_host_event(live_user_question("client-a", "uq-1"))
                .unwrap()
        );
        assert!(
            reducer
                .apply_host_event(HostEvent::Cancelled {
                    event_id: "uq-1".to_owned(),
                })
                .unwrap()
        );
        assert_eq!(
            reducer.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Cancelled
        );
        assert!(!reducer.has_pending_user_question());
        assert!(reducer.begin_user_question_submit("uq-1", 1).is_none());
        assert!(
            !reducer.fail_user_question("uq-1", "late RPC error"),
            "late RPC failure must not revive Cancelled into Failed"
        );
        assert!(reducer.dismiss_settled_user_question("uq-1"));
        assert!(reducer.active_user_question().is_none());

        assert!(
            reducer
                .apply_host_event(live_user_question("client-a", "uq-2"))
                .unwrap()
        );
        assert!(reducer.mark_user_questions_offline());
        assert_eq!(
            reducer.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Offline
        );
        assert!(!reducer.has_pending_user_question());
        assert!(reducer.begin_user_question_submit("uq-2", 1).is_none());

        reducer.replace_generation(2, "client-b");
        assert_eq!(
            reducer.active_user_question().unwrap().lifecycle,
            UserQuestionLifecycle::Stale
        );
        assert!(reducer.begin_user_question_submit("uq-2", 2).is_none());

        assert!(
            reducer
                .apply_host_event(live_user_question("client-b", "uq-3"))
                .unwrap()
        );
        assert_eq!(
            reducer.active_user_question().unwrap().event_id,
            "uq-3",
            "a live question takes precedence over an undismissed Stale card"
        );
        assert!(reducer.dismiss_settled_user_question("uq-2"));
        assert!(reducer.complete_user_question("uq-3"));
        assert!(reducer.active_user_question().is_none());
    }

    #[test]
    fn user_question_queue_is_fifo_and_overflow_fails_closed() {
        let mut reducer = reducer();
        assert!(
            !reducer
                .apply_host_event(live_user_question("foreign-client", "uq-foreign"))
                .unwrap(),
            "foreign client_id must be ignored"
        );

        for index in 0..LIVE_USER_QUESTION_LIMIT {
            assert!(
                reducer
                    .apply_host_event(live_user_question("client-a", &format!("uq-{index}")))
                    .unwrap()
            );
        }
        assert_eq!(reducer.active_user_question().unwrap().event_id, "uq-0");

        let overflow = reducer.apply_host_event(live_user_question("client-a", "uq-overflow"));
        assert!(matches!(overflow, Err(ClientError::Protocol(_))));
        assert!(reducer.active_user_question().is_none());
        assert!(
            !reducer
                .apply_host_event(live_user_question("client-a", "uq-after-overflow"))
                .unwrap(),
            "overflow disables answerability for the remainder of the generation"
        );

        reducer.replace_generation(2, "client-b");
        assert!(
            reducer
                .apply_host_event(live_user_question("client-b", "uq-fresh"))
                .unwrap(),
            "a new generation restores bounded tracking"
        );
        assert_eq!(reducer.active_user_question().unwrap().event_id, "uq-fresh");
    }
}
