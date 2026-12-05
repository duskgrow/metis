//! UI-thread Host Session bridge between the async transport and the bounded
//! projection reducer. No GPUI types appear here: the product entry drains
//! this bridge and hands the resulting projection to the native Workbench.

use std::{collections::VecDeque, rc::Rc};

use metis::{
    client::{
        ApprovalOutcome, CatalogModel, CatalogProviderFailure, ClientError, ClientResult,
        HostEvent, ModelCatalog, ModelSelection, UserQuestionOutcome,
    },
    session_transport::{TransportCommand, TransportEvent},
};
use tokio::sync::mpsc;

use super::{
    ConnectionState, EffectResult, SessionIntent, SessionKey, SessionProjection,
    host_projection::{
        HostSessionReducer, JobOutputProjection, SessionJobsProjection, UserQuestionProjection,
    },
};
use crate::workbench::history::ApprovalDecision;

/// Notice delivery is best-effort; the oldest entries drop first so a broken
/// Host cannot grow the queue without bound.
const NOTICE_LIMIT: usize = 8;
const NOTICE_TEXT_BYTES: usize = 2 * 1024;
const NOTICE_TOTAL_BYTES: usize = 4 * 1024;

pub(super) struct GitDiffResult {
    pub(super) request_id: u64,
    pub(super) result: ClientResult<String>,
}

pub(super) struct PromptReceipt {
    pub(super) session: SessionKey,
    pub(super) request_id: String,
    pub(super) accepted: bool,
}

struct PendingPrompt {
    request_id: String,
    admitted_through: Option<i64>,
}

#[derive(Default)]
enum CatalogState {
    #[default]
    Unavailable,
    Loading,
    Ready {
        models: Rc<Vec<CatalogModel>>,
        default_selection: Option<ModelSelection>,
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

pub(super) struct HostSessionBridge {
    session: SessionKey,
    project_title: String,
    reducer: HostSessionReducer,
    commands: mpsc::Sender<TransportCommand>,
    events: mpsc::Receiver<TransportEvent>,
    link: LinkState,
    generation: u64,
    prompt_counter: u64,
    follow_counter: u64,
    pending_prompt: Option<PendingPrompt>,
    prompt_receipt: Option<PromptReceipt>,
    catalog: CatalogState,
    has_snapshot: bool,

    dirty: bool,
    notices: VecDeque<String>,
    cancel_failed: bool,
    pending_git_diff: Option<u64>,
    git_diff_result: Option<GitDiffResult>,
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
            generation: previous_generation,
            prompt_counter: 0,
            follow_counter: 0,
            pending_prompt: None,
            prompt_receipt: None,
            catalog: CatalogState::Unavailable,
            has_snapshot: false,

            dirty: false,
            notices: VecDeque::new(),
            cancel_failed: false,
            pending_git_diff: None,
            git_diff_result: None,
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

    /// Reports that the last stop request failed, so the UI can re-enable Stop.
    pub(super) fn take_cancel_failed(&mut self) -> bool {
        std::mem::take(&mut self.cancel_failed)
    }

    pub(super) fn take_git_diff_result(&mut self) -> Option<GitDiffResult> {
        self.git_diff_result.take()
    }

    pub(super) fn take_prompt_receipt(&mut self) -> Option<PromptReceipt> {
        self.prompt_receipt.take()
    }

    pub(super) fn has_snapshot(&self) -> bool {
        self.has_snapshot
    }

    pub(super) fn has_terminated(&self) -> bool {
        self.link == LinkState::Terminated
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

    fn apply(&mut self, event: TransportEvent) {
        match event {
            TransportEvent::Connected { client_id } => {
                self.pending_git_diff = None;
                self.git_diff_result = None;
                self.finish_unacknowledged_prompt();
                self.catalog = CatalogState::Loading;
                self.has_snapshot = false;
                self.generation += 1;
                self.reducer.replace_generation(self.generation, client_id);
                self.link = LinkState::Online;
                self.dirty = true;
            }
            TransportEvent::FollowFrame(frame) => self.apply_follow_frame(&frame),
            TransportEvent::Host(event) => {
                if self.link != LinkState::Online {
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
            TransportEvent::PromptAccepted {
                request_id,
                admitted_through,
            } => {
                if let Some(prompt) = &mut self.pending_prompt
                    && prompt.request_id == request_id
                {
                    self.prompt_receipt = Some(PromptReceipt {
                        session: self.session.clone(),
                        request_id,
                        accepted: true,
                    });
                    prompt.admitted_through = admitted_through;
                    if admitted_through.is_none() {
                        // The Host recognized a retry without admitting new work.
                        self.pending_prompt = None;
                    } else {
                        self.release_completed_prompt();
                    }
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
                if self.pending_git_diff == Some(request_id) {
                    self.pending_git_diff = None;
                    self.git_diff_result = Some(GitDiffResult { request_id, result });
                }
            }
            TransportEvent::Closed { reason } => {
                self.pending_git_diff = None;
                self.finish_unacknowledged_prompt();
                self.reducer.mark_user_questions_offline();
                self.reducer.mark_jobs_offline();
                if matches!(self.catalog, CatalogState::Loading) {
                    self.catalog = CatalogState::Unavailable;
                }
                self.link = LinkState::Terminated;
                self.dirty = true;
                if let Some(error) = reason {
                    self.push_notice(format!("Host connection closed: {error}"));
                }
            }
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
            && self.reducer.fail_user_question(event_id, error.to_string())
        {
            self.dirty = true;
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
        match self.reducer.apply(frame) {
            Ok(()) => {
                self.has_snapshot |= frame["type"] == "snapshot";
                self.release_completed_prompt();
            }
            Err(error) => {
                self.link = LinkState::Terminated;
                self.pending_git_diff = None;
                self.finish_unacknowledged_prompt();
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
                let default_selection = resolve_catalog_default(&catalog);
                self.catalog = CatalogState::Ready {
                    models: Rc::new(catalog.models),
                    default_selection,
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
        if let Some(prompt) = self.pending_prompt.take()
            && prompt.admitted_through.is_none()
        {
            self.prompt_receipt = Some(PromptReceipt {
                session: self.session.clone(),
                request_id: prompt.request_id,
                accepted: false,
            });
        }
    }

    fn release_completed_prompt(&mut self) {
        // A short turn can finish before the RPC receipt reaches the UI. Compare
        // its journal position to the cut sampled by the Host at admission.
        let admission = self
            .pending_prompt
            .as_ref()
            .and_then(|prompt| prompt.admitted_through);
        if let Some(cut) = admission
            && self.reducer.turn_end_seq().is_some_and(|seq| seq > cut)
        {
            self.pending_prompt = None;
        }
    }

    pub(super) fn record(&mut self, intent: SessionIntent) -> EffectResult {
        if self.link != LinkState::Online {
            return EffectResult::Unavailable;
        }
        let command = match intent {
            // A queued item is a client-local record: the Composer owns the
            // queue and the Host learns about the prompt only when a later
            // step dispatches it as a Send.
            SessionIntent::Queue { session, .. } => {
                if session != self.session {
                    return EffectResult::Unavailable;
                }
                return EffectResult::Recorded;
            }
            SessionIntent::Send {
                session,
                generation,
                text,
                selection,
                retry_id,
            } => {
                if session != self.session || generation != self.generation {
                    return EffectResult::Unavailable;
                }
                return self.record_prompt(text, selection, retry_id);
            }
            SessionIntent::GitDiff { request_id, origin } => {
                if origin != self.session {
                    return EffectResult::Unavailable;
                }
                TransportCommand::GitDiff {
                    request_id,
                    project_id: self.session.worktree.project.project_id.clone(),
                }
            }
            SessionIntent::Cancel {
                session,
                generation,
            } => {
                if session != self.session || generation != self.generation {
                    return EffectResult::Unavailable;
                }
                return self
                    .commands
                    .try_send(TransportCommand::Cancel)
                    .map_or(EffectResult::Unavailable, |()| EffectResult::Recorded);
            }
            SessionIntent::Approval {
                call,
                decision,
                generation,
            } => {
                let Some(request) = self.reducer.approval_request(&call, generation).cloned()
                else {
                    return EffectResult::Unavailable;
                };
                TransportCommand::Answer {
                    request,
                    outcome: match decision {
                        ApprovalDecision::AllowOnce => ApprovalOutcome::AllowedOnce,
                        ApprovalDecision::Reject => ApprovalOutcome::Rejected,
                    },
                }
            }
        };
        let diff_request = match &command {
            TransportCommand::GitDiff { request_id, .. } => Some(*request_id),
            _ => None,
        };
        if self.commands.try_send(command).is_err() {
            return EffectResult::Unavailable;
        }
        if let Some(request_id) = diff_request {
            self.pending_git_diff = Some(request_id);
            self.git_diff_result = None;
        }
        EffectResult::Recorded
    }

    fn record_prompt(
        &mut self,
        text: String,
        selection: ModelSelection,
        retry_id: Option<String>,
    ) -> EffectResult {
        let CatalogState::Ready { models, .. } = &self.catalog else {
            return EffectResult::Unavailable;
        };
        if !self.has_snapshot
            || self.pending_prompt.is_some()
            || !self.reducer.prompt_is_idle()
            || !models.iter().any(|model| model.supports(&selection))
            || text.trim().is_empty()
        {
            return EffectResult::Unavailable;
        }
        let request_id = retry_id.unwrap_or_else(|| {
            self.prompt_counter += 1;
            format!(
                "metis-prompt-{}-{}",
                self.reducer.client_id(),
                self.prompt_counter
            )
        });
        if self
            .commands
            .try_send(TransportCommand::Prompt {
                request_id: request_id.clone(),
                text,
                selection: Some(selection),
            })
            .is_err()
        {
            return EffectResult::Unavailable;
        }
        self.pending_prompt = Some(PendingPrompt {
            request_id,
            admitted_through: None,
        });
        self.dirty = true;
        EffectResult::PromptSubmitted
    }

    fn push_notice(&mut self, mut notice: String) {
        if notice.len() > NOTICE_TEXT_BYTES {
            let mut boundary = NOTICE_TEXT_BYTES;
            while !notice.is_char_boundary(boundary) {
                boundary -= 1;
            }
            notice.truncate(boundary);
            notice.push('…');
        }
        while self.notices.len() >= NOTICE_LIMIT
            || self.notices.iter().map(String::len).sum::<usize>() + notice.len()
                > NOTICE_TOTAL_BYTES
        {
            self.notices.pop_front();
        }
        self.notices.push_back(notice);
    }
}

fn resolve_catalog_default(catalog: &ModelCatalog) -> Option<ModelSelection> {
    if catalog
        .models
        .iter()
        .any(|model| model.supports(&catalog.default))
    {
        return Some(catalog.default.clone());
    }
    catalog
        .models
        .iter()
        .find(|model| model.route == catalog.default.route)
        .or_else(|| catalog.models.first())
        .map(CatalogModel::default_selection)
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
        send_intent(
            fixture,
            SessionIntent::Send {
                session: session_key(),
                generation,
                text: text.to_owned(),
                selection: selection(Some("high")),
                retry_id: None,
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

    #[test]
    fn queue_intent_records_locally_without_a_prompt() {
        let mut fixture = fixture();
        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::Queue {
                    session: session_key(),
                    item_id: "offline-queue".to_owned(),
                    text: "offline text".to_owned(),
                    selection: selection(None),
                }
            ),
            EffectResult::Unavailable
        );

        connect(&fixture);
        fixture.bridge.borrow_mut().poll();

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::Queue {
                    session: session_key(),
                    item_id: "queue-1".to_owned(),
                    text: "queued text".to_owned(),
                    selection: selection(Some("high")),
                }
            ),
            EffectResult::Recorded
        );
        assert!(fixture.commands.try_recv().is_err());
    }

    #[test]
    fn queue_and_send_reject_a_foreign_session() {
        let mut fixture = fixture();
        connect(&fixture);
        fixture.bridge.borrow_mut().poll();

        let foreign = SessionKey::new(
            WorktreeKey::new(ProjectKey::new("host", "project"), "worktree"),
            "other-session",
        );
        for intent in [
            SessionIntent::Send {
                session: foreign.clone(),
                generation: 1,
                text: "send text".to_owned(),
                selection: selection(None),
                retry_id: None,
            },
            SessionIntent::Queue {
                session: foreign,
                item_id: "queue-1".to_owned(),
                text: "queued text".to_owned(),
                selection: selection(None),
            },
        ] {
            assert_eq!(send_intent(&fixture, intent), EffectResult::Unavailable);
        }
        assert!(fixture.commands.try_recv().is_err());
    }

    #[test]
    fn send_requires_snapshot_and_catalog_and_serializes_model_selection() {
        let mut fixture = fixture();
        connect(&fixture);
        offer_models(&fixture);
        fixture.bridge.borrow_mut().poll();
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
            send_prompt(&fixture, 1, "first text"),
            EffectResult::PromptSubmitted
        );
        let request_id = match fixture.commands.try_recv().unwrap() {
            TransportCommand::Prompt {
                request_id,
                text,
                selection: chosen,
            } => {
                assert_eq!(text, "first text");
                assert_eq!(chosen, Some(selection(Some("high"))));
                assert_eq!(request_id, "metis-prompt-client-a-1");
                request_id
            }
            other => panic!("expected prompt command, got {other:?}"),
        };
        assert_eq!(
            send_prompt(&fixture, 1, "during submission"),
            EffectResult::Unavailable
        );
        send(
            &fixture,
            TransportEvent::PromptAccepted {
                request_id,
                admitted_through: Some(0),
            },
        );
        assert!(fixture.bridge.borrow_mut().poll().unwrap().prompt_pending);
        assert!(
            fixture
                .bridge
                .borrow_mut()
                .take_prompt_receipt()
                .unwrap()
                .accepted
        );
        assert_eq!(
            send_prompt(&fixture, 1, "before turn end"),
            EffectResult::Unavailable
        );

        send(
            &fixture,
            TransportEvent::FollowFrame(
                json!({ "type": "event", "event": event(0, "turn/start", json!({ "turn": 1 })) }),
            ),
        );
        send(
            &fixture,
            TransportEvent::FollowFrame(
                json!({ "type": "event", "event": event(1, "turn/end", json!({ "turn": 1, "reason": {"kind": "completed"} })) }),
            ),
        );
        assert!(!fixture.bridge.borrow_mut().poll().unwrap().prompt_pending);
        assert_eq!(
            send_prompt(&fixture, 1, "second text"),
            EffectResult::PromptSubmitted
        );
        assert!(
            matches!(fixture.commands.try_recv(), Ok(TransportCommand::Prompt { request_id, .. }) if request_id == "metis-prompt-client-a-2")
        );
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
                SessionIntent::Send {
                    session: session_key(),
                    generation: 1,
                    text: "hello fallback".to_owned(),
                    selection: expected.clone(),
                    retry_id: None,
                }
            ),
            EffectResult::PromptSubmitted
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::Prompt { selection: Some(chosen), .. }) if chosen == expected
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
                SessionIntent::Send {
                    session: session_key(),
                    generation: 1,
                    text: "should stay blocked".to_owned(),
                    selection: explicit,
                    retry_id: None,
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
        let send_prompt = |text: &str, selection: ModelSelection| {
            send_intent(
                &fixture,
                SessionIntent::Send {
                    session: session_key(),
                    generation: 1,
                    text: text.to_owned(),
                    selection,
                    retry_id: None,
                },
            )
        };
        send(
            &fixture,
            TransportEvent::ModelCatalog(Ok(shared_name_catalog(&alpha_route, &beta_route))),
        );

        let projection = fixture.bridge.borrow_mut().poll().expect("catalog ready");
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
        assert_eq!(
            send_prompt("invalid beta effort", invalid_beta),
            EffectResult::Unavailable
        );
        let alpha_selection = ModelSelection {
            route: alpha_route,
            effort: Some("low".to_owned()),
        };
        assert_eq!(
            send_prompt("alpha route", alpha_selection.clone()),
            EffectResult::PromptSubmitted
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::Prompt { selection: Some(chosen), .. })
                if chosen == alpha_selection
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

        assert_eq!(
            send_intent(
                &fixture,
                SessionIntent::Send {
                    session: session_key(),
                    generation: 1,
                    text: "hello refreshed model".to_owned(),
                    selection: refreshed_selection.clone(),
                    retry_id: None,
                },
            ),
            EffectResult::PromptSubmitted
        );
        assert!(matches!(
            fixture.commands.try_recv(),
            Ok(TransportCommand::Prompt {
                selection: Some(chosen),
                ..
            }) if chosen == refreshed_selection
        ));
    }

    #[test]
    fn provider_bridge_refresh_model_catalog_ignores_terminated_and_notices_full_queue() {
        let (commands, _command_rx) = mpsc::channel(1);
        let (event_tx, events) = mpsc::channel(4);
        let mut bridge =
            HostSessionBridge::new(session_key(), "Project".to_owned(), 0, commands, events);
        event_tx
            .try_send(TransportEvent::Connected {
                client_id: "client-1".to_owned(),
            })
            .expect("queue connected");
        let _ = bridge.poll();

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

        send(
            &fixture,
            TransportEvent::Host(live_user_question("client-a", "uq-1")),
        );
        assert!(fixture.bridge.borrow_mut().poll().is_some());
        assert!(fixture.bridge.borrow().has_pending_user_question());
        assert_eq!(
            send_prompt(&fixture, 1, "blocked by pending question"),
            EffectResult::Unavailable
        );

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
}
