//! Pure Host Session projection over the ordered durable journal.
//!
//! Transport ownership stays outside this module. The reducer never submits an
//! intent, infers success from connectivity, or revives an approval without a
//! current-generation request.

use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    rc::Rc,
};

use metis::{
    client::{
        ApprovalRequest, ClientError, ClientResult, FileAttachmentRef, HostEvent,
        ImageAttachmentRef, ImageLimitsProjection, JobChunk, JobFollowFrame, JobKillOutcome,
        JobOutputMeta, JobStatus, JobView, ModelSelection, PermissionSelection,
        SessionProjectionUpdate, SessionProjections, UserQuestionItem, UserQuestionRequest,
        UserQuestionWait, parse_file_attachment_ref, parse_image_attachment_ref,
        parse_image_limits, parse_job_status, parse_model_selection, parse_permission_selection,
    },
    journal::{JournalUpdate, SessionJournal},
};
use serde_json::Value;

use super::{
    ActiveTurn, ApprovalState, CommandProjection, CompactionProjection, ExecutionState,
    SessionCommandState, SessionKey, SessionPermissionState, SessionProjection, SharedText,
    StandaloneApprovalProjection, StandaloneApprovalState, TimelineItem, ToolCallKey,
    ToolCallProjection, TurnSpan, UnanswerableApprovalReason,
};
use crate::workbench::{
    history::ApprovalDecision,
    stats::{self, ActivityInput, ContextBreakdown, ContextPressureInput, StatsInput, UsageInput},
};

const VISIBLE_ITEM_LIMIT: usize = 200;
/// Hard ceiling on visible timeline items after explicit upward history paging
/// so repeated pagination stays bounded while never immediately evicting loaded pages.
const MAX_VISIBLE_ITEM_LIMIT: usize = 2_000;
const LIVE_APPROVAL_LIMIT: usize = 64;
const STANDALONE_AUDIT_LIMIT: usize = 64;
const STANDALONE_AUDIT_PREFIX: &str = "audit:";
const MAX_STANDALONE_TOOL_NAME_BYTES: usize = 128;
const MAX_STANDALONE_REASON_BYTES: usize = 512;
const MAX_STANDALONE_ERROR_BYTES: usize = 512;
const LIVE_USER_QUESTION_LIMIT: usize = 32;
const JOB_HISTORY_LIMIT: usize = 256;
pub(super) const JOB_OUTPUT_BUFFER_BYTES: usize = 128 * 1024;
const MAX_TRACKED_COMMANDS: usize = 256;
const MAX_COMMAND_ID_BYTES: usize = 256;
const MAX_COMMAND_NAME_BYTES: usize = 128;
const MAX_COMMAND_ARGS_BYTES: usize = 1024;
const MAX_COMMAND_TEXT_BYTES: usize = 16 * 1024;
const MAX_TRACKED_COMPACTIONS: usize = 128;
const MAX_COMPACTION_ID_BYTES: usize = 256;
const MAX_COMPACTION_SUMMARY_BYTES: usize = 32 * 1024;
const MAX_COMPACTION_ERROR_BYTES: usize = 4 * 1024;
const MAX_OFFLOADED_IMAGE_SEQS: usize = 512;
const MAX_OFFLOADED_IMAGES_PER_SEQ: usize = 64;
const MAX_TRACKED_USER_ATTACHMENTS: usize = 512;
const MAX_ATTACHMENTS_PER_USER_MESSAGE: usize = 64;
const MAX_USER_ATTACHMENT_NAME_BYTES: usize = 512;

/// Projected durable attachment carried by one `user/message`.
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(dead_code)] // Consumed by HostSessionBridge and timeline user attachment rendering.
pub(super) enum HostUserAttachment {
    Image {
        attachment: ImageAttachmentRef,
        image_index: usize,
        offloaded: bool,
    },
    File(FileAttachmentRef),
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct TrackedUserAttachments {
    seq: i64,
    attachments: Vec<HostUserAttachment>,
}

/// Summary returned after prepending one older `session/page` into the projection.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[allow(dead_code)] // Consumed by HostSessionBridge and timeline scroll-anchor logic.
pub(super) struct PrependedPageSummary {
    /// Number of durable events accepted from the page.
    pub(super) event_count: usize,
    /// Number of visible `TimelineItem`s inserted before the previous window.
    pub(super) inserted_items: usize,
    /// Updated oldest sequence covered by the visible projection, if any.
    pub(super) window_start: Option<i64>,
    /// Whether older durable history still remains above the visible projection.
    pub(super) has_more: bool,
}

/// Snapshot of upward-history pagination state exposed by `HostSessionReducer`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[allow(dead_code)] // Consumed by HostSessionBridge and SessionTimeline.
pub(super) struct HistoryPaginationState {
    pub(super) has_more: bool,
    pub(super) window_start: Option<i64>,
    pub(super) through_seq: Option<i64>,
    pub(super) visible_item_limit: usize,
    pub(super) reached_visible_limit: bool,
}

/// Lifecycle status of one durable Host slash-command entry.
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(dead_code)] // Consumed by HostSessionBridge and timeline command cards.
pub(super) enum HostCommandStatus {
    Running,
    Success {
        text: Option<String>,
        source_event_seq: Option<i64>,
    },
    Error {
        text: String,
    },
}

/// Projected durable slash-command execution tracked independently of conversation turns.
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(dead_code)] // Consumed by HostSessionBridge and timeline command cards.
pub(super) struct HostCommandEntry {
    pub(super) command_id: String,
    pub(super) name: String,
    pub(super) args: Option<String>,
    pub(super) status: HostCommandStatus,
    pub(super) run_seq: Option<i64>,
    pub(super) done_seq: Option<i64>,
    pub(super) anchor_seq: i64,
}

/// Lifecycle status of one durable Host context-compaction entry.
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(dead_code)] // Consumed by HostSessionBridge and timeline compaction cards.
pub(super) enum HostCompactionStatus {
    Running,
    Completed,
    Failed { error: String },
}

/// Projected durable context-compaction entry tracked independently of turns.
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(dead_code)] // Consumed by HostSessionBridge and timeline compaction cards.
pub(super) struct HostCompactionEntry {
    pub(super) compaction_id: String,
    pub(super) source_command_id: Option<String>,
    pub(super) turn: Option<i64>,
    pub(super) status: HostCompactionStatus,
    pub(super) summary: Option<String>,
    pub(super) shadowed_item_count: Option<usize>,
    pub(super) shadowed_token_count: Option<i64>,
    pub(super) shadowed_range: Option<(i64, i64)>,
    pub(super) start_seq: Option<i64>,
    pub(super) summary_seq: Option<i64>,
    pub(super) checkpoint_seq: Option<i64>,
    pub(super) end_seq: Option<i64>,
    pub(super) anchor_seq: i64,
}

/// Cause of a durable `job/settled` record (`@deepseek-ai/dsh-jobs/types`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum JobSettleCause {
    Producer,
    Kill,
    Teardown,
}

/// Honest UI-facing status of one background job joined from durable Session
/// events, live `job/list` rows, in-flight stop requests, and link state.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum JobProjectionStatus {
    Running,
    Stopping,
    Completed,
    Killed,
    Failed,
    /// Durable history recorded `job/registered` without `job/settled`, and the
    /// live `job/list` registry does not contain this job (e.g. after Host restart).
    Unknown,
    /// Transport disconnected while this job was live; state is uncertain until reconnected.
    Offline,
}

#[allow(dead_code)] // Consumed by the Jobs Rail and ToolCall card surfaces.
impl JobProjectionStatus {
    pub(super) const fn is_active(self) -> bool {
        matches!(self, Self::Running | Self::Stopping)
    }

    pub(super) const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Killed | Self::Failed)
    }

    pub(super) const fn is_stoppable(self) -> bool {
        matches!(self, Self::Running)
    }

    fn sort_rank(self) -> u8 {
        match self {
            Self::Running => 0,
            Self::Stopping => 1,
            Self::Offline => 2,
            Self::Unknown => 3,
            Self::Failed => 4,
            Self::Killed => 5,
            Self::Completed => 6,
        }
    }
}

/// Compact summary attached via lookup to an originating `ToolCall` card.
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(dead_code)] // Consumed by ToolCall cards.
pub(super) struct JobSummary {
    pub(super) job_id: String,
    pub(super) kind: String,
    pub(super) label: String,
    pub(super) status: JobProjectionStatus,
    pub(super) progress: Option<String>,
    pub(super) detail: Option<String>,
    pub(super) in_live_registry: bool,
}

/// Unified projection of one background job joined from durable Session events
/// (`job/registered`, `job/settled`) and live `job/list` `JobView` rows.
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(dead_code)] // Fields exposed for Jobs Rail and ToolCall inspection.
pub(super) struct JobRecordProjection {
    pub(super) job_id: String,
    pub(super) kind: String,
    pub(super) label: String,
    pub(super) owner: Option<String>,
    pub(super) status: JobProjectionStatus,
    pub(super) progress: Option<String>,
    pub(super) detail: Option<String>,
    pub(super) started_at: u64,
    pub(super) finished_at: Option<u64>,
    pub(super) output: JobOutputMeta,
    pub(super) output_limit_bytes: Option<u64>,
    pub(super) cause: Option<JobSettleCause>,
    pub(super) producer_reported: Option<bool>,
    /// Originating `ToolCallKey` resolved from `toolCall.rootCallId` (falling back
    /// to `toolCall.callId`). `None` for unowned or non-tool jobs.
    pub(super) tool_call: Option<ToolCallKey>,
    /// Exact nested call id when `toolCall.callId` differed from `rootCallId`.
    pub(super) exact_call_id: Option<String>,
    /// Whether this job is currently present in the Host's live `job/list` registry.
    pub(super) in_live_registry: bool,
}

#[allow(dead_code)] // Consumed by ToolCall card summaries.
impl JobRecordProjection {
    pub(super) fn summary(&self) -> JobSummary {
        JobSummary {
            job_id: self.job_id.clone(),
            kind: self.kind.clone(),
            label: self.label.clone(),
            status: self.status,
            progress: self.progress.clone(),
            detail: self.detail.clone(),
            in_live_registry: self.in_live_registry,
        }
    }
}

/// Complete background-job projection for one Session, supporting bidirectional
/// lookup between `job_id` and originating `ToolCallKey` without spawning
/// duplicate `ToolCall` cards.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
#[allow(dead_code)] // Consumed by Jobs Rail and ToolCall cards.
pub(super) struct SessionJobsProjection {
    pub(super) jobs: Vec<JobRecordProjection>,
    pub(super) job_list_synced: bool,
    pub(super) job_list_error: Option<String>,
    pub(super) offline: bool,
    /// Durable `turn/end` sequence numbers by completed turn number, used by
    /// Timeline checkpoint fork actions (`session/fork` `atSeq`).
    pub(super) turn_checkpoints: BTreeMap<u32, i64>,
}

#[allow(dead_code)] // Consumed by Jobs Rail and ToolCall lookup callers.
impl SessionJobsProjection {
    pub(super) fn job(&self, job_id: &str) -> Option<&JobRecordProjection> {
        self.jobs.iter().find(|job| job.job_id == job_id)
    }

    pub(super) fn job_for_tool_call(&self, key: &ToolCallKey) -> Option<&JobRecordProjection> {
        self.jobs
            .iter()
            .find(|job| job.tool_call.as_ref() == Some(key))
    }

    pub(super) fn jobs_for_tool_call<'a>(
        &'a self,
        key: &'a ToolCallKey,
    ) -> Vec<&'a JobRecordProjection> {
        self.jobs
            .iter()
            .filter(|job| job.tool_call.as_ref() == Some(key))
            .collect()
    }

    pub(super) fn summary_for_tool_call(&self, key: &ToolCallKey) -> Option<JobSummary> {
        self.job_for_tool_call(key)
            .map(JobRecordProjection::summary)
    }

    pub(super) fn active_count(&self) -> usize {
        self.jobs
            .iter()
            .filter(|job| job.status.is_active())
            .count()
    }

    pub(super) fn has_active_jobs(&self) -> bool {
        self.jobs.iter().any(|job| job.status.is_active())
    }
}

/// Bounded (`128 KiB`) client-side tail buffer for one followed job's output stream.
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(dead_code)] // Consumed by Jobs Rail output inspector.
pub(super) struct JobOutputProjection {
    pub(super) job_id: String,
    pub(super) chunks: Vec<JobChunk>,
    pub(super) buffered_bytes: usize,
    pub(super) truncated_bytes: usize,
    pub(super) next_offset: u64,
    pub(super) earliest_offset: u64,
    pub(super) total_bytes: u64,
    pub(super) lossy: bool,
    pub(super) gap_detected: bool,
    pub(super) spill_paths: Vec<String>,
    pub(super) following: bool,
    pub(super) error: Option<String>,
}

#[allow(dead_code)] // Consumed by Jobs Rail output inspector and tests.
impl JobOutputProjection {
    pub(super) const fn is_truncated(&self) -> bool {
        self.truncated_bytes > 0
    }

    pub(super) fn text(&self) -> String {
        let mut out = String::with_capacity(self.buffered_bytes);
        for chunk in &self.chunks {
            out.push_str(&chunk.text);
        }
        out
    }
}

#[derive(Clone, Debug)]
struct JobToolCallRef {
    call_id: String,
    root_call_id: String,
}

#[derive(Clone, Debug)]
struct DurableJobRecord {
    owner: Option<String>,
    kind: String,
    label: String,
    started_at: u64,
    finished_at: Option<u64>,
    settled_status: Option<JobStatus>,
    cause: Option<JobSettleCause>,
    producer_reported: Option<bool>,
    detail: Option<String>,
    tool_call: Option<JobToolCallRef>,
    last_seq: i64,
}

#[derive(Clone, Debug)]
pub(super) struct JobOutputBuffer {
    job_id: String,
    active_follow_id: Option<u64>,
    chunks: Vec<JobChunk>,
    buffered_bytes: usize,
    truncated_bytes: usize,
    next_offset: u64,
    earliest_offset: u64,
    total_bytes: u64,
    lossy: bool,
    gap_detected: bool,
    spill_paths: Vec<String>,
    following: bool,
    resuming_from: Option<u64>,
    error: Option<String>,
}

impl JobOutputBuffer {
    fn new(job_id: String, follow_id: u64) -> Self {
        Self {
            job_id,
            active_follow_id: Some(follow_id),
            chunks: Vec::new(),
            buffered_bytes: 0,
            truncated_bytes: 0,
            next_offset: 0,
            earliest_offset: 0,
            total_bytes: 0,
            lossy: false,
            gap_detected: false,
            spill_paths: Vec::new(),
            following: true,
            resuming_from: None,
            error: None,
        }
    }

    fn apply_frame(&mut self, frame: &JobFollowFrame) {
        match frame {
            JobFollowFrame::Opened { job, from } => {
                if let Some(requested) = self.resuming_from.take() {
                    if *from < requested {
                        // Host reset or clamped the stream offset behind our buffered
                        // tail; clear prior chunks so incoming frames do not duplicate text.
                        self.chunks.clear();
                        self.buffered_bytes = 0;
                        self.truncated_bytes = 0;
                        self.lossy = false;
                        self.gap_detected = false;
                    } else if *from > requested {
                        self.lossy = true;
                        self.gap_detected = true;
                    }
                } else {
                    self.chunks.clear();
                    self.buffered_bytes = 0;
                    self.truncated_bytes = 0;
                    self.lossy = false;
                    self.gap_detected = false;
                }
                self.following = true;
                self.next_offset = *from;
                self.earliest_offset = job.output.earliest;
                self.total_bytes = job.output.total;
                self.spill_paths.clone_from(&job.output.spill_paths);
                self.error = None;
            }
            JobFollowFrame::Output {
                chunks,
                next,
                lossy,
            } => {
                if *lossy {
                    self.lossy = true;
                    self.gap_detected = true;
                }
                for chunk in chunks {
                    if chunk.gap_before {
                        self.gap_detected = true;
                    }
                    self.buffered_bytes += chunk.text.len();
                    self.chunks.push(chunk.clone());
                }
                let dropped = trim_output_chunks_to_budget(
                    &mut self.chunks,
                    &mut self.buffered_bytes,
                    JOB_OUTPUT_BUFFER_BYTES,
                );
                if dropped > 0 {
                    self.truncated_bytes = self.truncated_bytes.saturating_add(dropped);
                    self.gap_detected = true;
                }
                self.next_offset = self.next_offset.max(*next);
                self.total_bytes = self.total_bytes.max(*next);
            }
            JobFollowFrame::Status { job } => {
                self.earliest_offset = job.output.earliest;
                self.total_bytes = self.total_bytes.max(job.output.total);
                self.spill_paths.clone_from(&job.output.spill_paths);
            }
        }
    }

    fn projection(&self) -> JobOutputProjection {
        JobOutputProjection {
            job_id: self.job_id.clone(),
            chunks: self.chunks.clone(),
            buffered_bytes: self.buffered_bytes,
            truncated_bytes: self.truncated_bytes,
            next_offset: self.next_offset,
            earliest_offset: self.earliest_offset,
            total_bytes: self.total_bytes,
            lossy: self.lossy,
            gap_detected: self.gap_detected,
            spill_paths: self.spill_paths.clone(),
            following: self.following,
            error: self.error.clone(),
        }
    }
}

fn trim_output_chunks_to_budget(
    chunks: &mut Vec<JobChunk>,
    buffered_bytes: &mut usize,
    budget: usize,
) -> usize {
    let mut dropped = 0usize;
    while *buffered_bytes > budget {
        let Some(first) = chunks.first_mut() else {
            *buffered_bytes = 0;
            break;
        };
        let excess = *buffered_bytes - budget;
        if excess >= first.text.len() {
            let removed = chunks.remove(0);
            *buffered_bytes -= removed.text.len();
            dropped = dropped.saturating_add(removed.text.len());
            if let Some(next_first) = chunks.first_mut() {
                next_first.gap_before = true;
            }
        } else {
            let mut cut = excess;
            while !first.text.is_char_boundary(cut) {
                cut += 1;
            }
            first.text.drain(..cut);
            first.at = first.at.saturating_add(cut as u64);
            first.gap_before = true;
            *buffered_bytes -= cut;
            dropped = dropped.saturating_add(cut);
            if first.text.is_empty() {
                chunks.remove(0);
                if let Some(next_first) = chunks.first_mut() {
                    next_first.gap_before = true;
                }
            }
        }
    }
    dropped
}

#[derive(Default)]
struct LiveJobsState {
    live_jobs: BTreeMap<String, JobView>,
    list_synced: bool,
    list_error: Option<String>,
    offline: bool,
    stopping: BTreeSet<String>,
    outputs: BTreeMap<String, JobOutputBuffer>,
}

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

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum TrackedStandaloneLifecycle {
    Active(StandaloneApprovalState),
    /// Hidden placeholder after `$events/result` acknowledged the decision,
    /// suppressing the matching durable `approval/asked` until `approval/decided`
    /// arrives or the generation changes.
    Decided,
}

struct TrackedStandaloneApproval {
    approval_id: String,
    /// Retained ONLY while live in the current generation; cleared on terminal
    /// transitions so non-live entries can never be answered.
    live_request: Option<ApprovalRequest>,
    generation: u64,
    tool_name: String,
    reason: Option<SharedText>,
    /// Sanitized raw `reason` field (matching `approval/asked.reason`) used only
    /// for display deduplication against durable audits; never for answering.
    raw_reason: Option<String>,
    lifecycle: TrackedStandaloneLifecycle,
    last_error: Option<String>,
}

impl TrackedStandaloneApproval {
    fn projection(&self, state: StandaloneApprovalState) -> StandaloneApprovalProjection {
        let live_event_id = state
            .is_active_blocking()
            .then(|| {
                self.live_request
                    .as_ref()
                    .map(|request| request.event_id.clone())
            })
            .flatten();
        StandaloneApprovalProjection {
            approval_id: self.approval_id.clone(),
            live_event_id,
            generation: self.generation,
            tool_name: Rc::from(self.tool_name.as_str()),
            reason: self.reason.clone(),
            state,
            last_error: self.last_error.clone(),
        }
    }

    fn is_active_blocking(&self) -> bool {
        matches!(
            self.lifecycle,
            TrackedStandaloneLifecycle::Active(state) if state.is_active_blocking()
        )
    }

    fn is_dismissible(&self) -> bool {
        matches!(
            self.lifecycle,
            TrackedStandaloneLifecycle::Active(state) if state.is_dismissible()
        )
    }
}

struct CarriedUnresolvedStandaloneAudit {
    id: String,
    seq: i64,
    tool_name: String,
    raw_reason: Option<String>,
}

/// Undismissed standalone approvals, dismissed durable audit IDs, and pre-snapshot
/// unresolved audit context carried across a bridge replacement so reconnect
/// preserves `Offline` -> `Stale` transitions and pre-snapshot dismissals without
/// resurrecting previously dismissed history entries.
pub(super) struct CarriedStandaloneApprovals {
    approvals: VecDeque<TrackedStandaloneApproval>,
    dismissed_audits: VecDeque<String>,
    unresolved_audits: Vec<CarriedUnresolvedStandaloneAudit>,
    pending_dismissed_signatures: BTreeMap<(String, Option<String>), usize>,
}

impl CarriedStandaloneApprovals {
    pub(super) fn is_empty(&self) -> bool {
        self.approvals.is_empty()
            && self.dismissed_audits.is_empty()
            && self.unresolved_audits.is_empty()
            && self.pending_dismissed_signatures.is_empty()
    }
}

/// Monotonic Host-projected Session values tracked independently of the visible
/// timeline window so upward history paging never disturbs whole-log figures.
///
/// Key dispatching stays modular (`apply_key_value`) so additional projection
/// keys (such as `"permissions"`) can plug in alongside the stats keys.
#[derive(Clone, Debug, Default, PartialEq)]
struct HostProjectionState {
    as_of_seq: Option<i64>,
    activity: Option<ActivityInput>,
    usage: Option<UsageInput>,
    context_pressure: Option<ContextPressureInput>,
    context_breakdown: Option<ContextBreakdown>,
    permission_preset: Option<PermissionSelection>,
    image_limits: Option<ImageLimitsProjection>,
}

impl HostProjectionState {
    fn reset(&mut self) {
        self.as_of_seq = None;
        self.activity = None;
        self.usage = None;
        self.context_pressure = None;
        self.context_breakdown = None;
        self.permission_preset = None;
        self.image_limits = None;
    }

    fn stats_input(&self) -> StatsInput {
        StatsInput {
            activity: self.activity.clone(),
            usage: self.usage.clone(),
            context: stats::combine_context_input(
                self.context_pressure.as_ref(),
                self.context_breakdown.as_ref(),
            ),
        }
    }

    fn observable_snapshot(
        &self,
    ) -> (
        StatsInput,
        Option<PermissionSelection>,
        Option<ImageLimitsProjection>,
    ) {
        (
            self.stats_input(),
            self.permission_preset.clone(),
            self.image_limits.clone(),
        )
    }

    fn apply_key_value(&mut self, key: &str, value: &Value) {
        match key {
            "sessionStats" => {
                self.activity = stats::parse_activity_projection(value);
            }
            "tokenUsage" => {
                self.usage = stats::parse_usage_projection(value);
            }
            "contextPressure" => {
                self.context_pressure = stats::parse_context_pressure_projection(value);
            }
            "contextBreakdown" => {
                self.context_breakdown = stats::parse_context_breakdown_projection(value);
            }
            "permissions" => {
                self.permission_preset = parse_permission_selection(value).ok();
            }
            "imageLimits" => {
                self.image_limits = parse_image_limits(value).ok();
            }
            _ => {}
        }
    }

    fn replace_values<'a, I>(&mut self, values: I)
    where
        I: IntoIterator<Item = (&'a String, &'a Value)>,
    {
        self.activity = None;
        self.usage = None;
        self.context_pressure = None;
        self.context_breakdown = None;
        self.permission_preset = None;
        self.image_limits = None;
        for (key, value) in values {
            self.apply_key_value(key, value);
        }
    }

    /// Apply the optional `projections` block from a `session/follow` opening
    /// snapshot without overwriting an already-applied baseline at the same or
    /// newer sequence cursor.
    fn apply_follow_snapshot(&mut self, frame: &Value) -> bool {
        let Some(projections) = frame.get("projections").and_then(Value::as_object) else {
            return false;
        };
        let Some(as_of_seq) = projections
            .get("asOfSeq")
            .and_then(Value::as_i64)
            .filter(|seq| *seq >= -1)
        else {
            return false;
        };
        let Some(values) = projections.get("values").and_then(Value::as_object) else {
            return false;
        };
        if self.as_of_seq.is_some_and(|current| as_of_seq <= current) {
            return false;
        }
        let before = self.observable_snapshot();
        self.as_of_seq = Some(as_of_seq);
        self.replace_values(values);
        self.observable_snapshot() != before
    }

    /// Apply an authoritative `session/projections` snapshot.
    ///
    /// Sequenced snapshots advance or refresh at `as_of_seq >= current` and
    /// ignore stale snapshots strictly older than the applied cursor.
    /// `MigrationRequired` hints only seed state when no sequenced cursor has
    /// been established yet.
    fn apply_projections_snapshot(&mut self, snapshot: &SessionProjections) -> bool {
        let before = self.observable_snapshot();
        match snapshot {
            SessionProjections::Sequenced(baseline) => {
                if baseline.as_of_seq < -1
                    || self
                        .as_of_seq
                        .is_some_and(|current| baseline.as_of_seq < current)
                {
                    return false;
                }
                self.as_of_seq = Some(baseline.as_of_seq);
                self.replace_values(&baseline.values);
            }
            SessionProjections::MigrationRequired { values } => {
                if self.as_of_seq.is_some() {
                    return false;
                }
                self.replace_values(values);
            }
        }
        self.observable_snapshot() != before
    }

    /// Apply one incremental `session/observeProjections` frame strictly newer
    /// than the applied cursor (`seq > as_of_seq`).
    fn apply_projection_update(&mut self, update: &SessionProjectionUpdate) -> bool {
        if update.seq < 0 || self.as_of_seq.is_some_and(|current| update.seq <= current) {
            return false;
        }
        let before = self.observable_snapshot();
        self.as_of_seq = Some(update.seq);
        for change in &update.changes {
            self.apply_key_value(&change.key, &change.val);
        }
        self.observable_snapshot() != before
    }
}

/// One Session's bounded visible projection plus the approval and user-question
/// requests answerable by the current `$events` generation.
pub(super) struct HostSessionReducer {
    key: SessionKey,
    client_id: String,
    journal: SessionJournal,
    state: ProjectionState,
    projections: HostProjectionState,
    generation: u64,
    live_approvals: BTreeMap<String, ApprovalRequest>,
    standalone_approvals: VecDeque<TrackedStandaloneApproval>,
    dismissed_standalone_audits: VecDeque<String>,
    /// True once at least one `JournalUpdate::Replace` snapshot has populated
    /// `self.state.standalone_audits`.
    has_applied_snapshot: bool,
    /// Unresolved durable standalone audits carried from a replaced bridge until
    /// the replacement receives its first snapshot, so pre-snapshot dismissals
    /// record exact `asked_id`s instead of resurrecting on snapshot arrival.
    carried_unresolved_standalone_audits: Vec<CarriedUnresolvedStandaloneAudit>,
    /// Bounded `(tool_name, raw_reason)` suppression counts for carried entries
    /// dismissed before a snapshot when no carried audit id was observed yet;
    /// consumed once on the next `JournalUpdate::Replace`.
    pending_dismissed_standalone_signatures: BTreeMap<(String, Option<String>), usize>,
    approval_overflow: bool,
    user_questions: VecDeque<TrackedUserQuestion>,
    user_question_overflow: bool,
    jobs: LiveJobsState,
}

impl HostSessionReducer {
    pub(super) fn new(key: SessionKey, generation: u64, client_id: impl Into<String>) -> Self {
        let title = key.session_id.clone();
        Self {
            journal: SessionJournal::new(key.session_id.clone()),
            state: ProjectionState::new(title, ExecutionState::NotExecuted),
            projections: HostProjectionState::default(),
            key,
            client_id: client_id.into(),
            generation,
            live_approvals: BTreeMap::new(),
            standalone_approvals: VecDeque::new(),
            dismissed_standalone_audits: VecDeque::new(),
            has_applied_snapshot: false,
            carried_unresolved_standalone_audits: Vec::new(),
            pending_dismissed_standalone_signatures: BTreeMap::new(),
            approval_overflow: false,
            user_questions: VecDeque::new(),
            user_question_overflow: false,
            jobs: LiveJobsState::default(),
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
                self.has_applied_snapshot = true;
                self.carried_unresolved_standalone_audits.clear();
                self.apply_pending_dismissed_standalone_signatures();
                self.prune_decided_standalone_placeholders();
                self.projections.apply_follow_snapshot(frame);
                self.prune_settled_stopping_jobs();
            }
            JournalUpdate::Append(events) => {
                let events = parse_events(&events, &self.key)?;
                self.journal = journal;
                for event in events {
                    if let Some(resolved) = self.state.apply(event, &mut self.live_approvals) {
                        self.reconcile_standalone_approval_decided(&resolved);
                    }
                }
                self.prune_settled_stopping_jobs();
            }
        }
        Ok(())
    }

    /// Prepend one older `session/page` result ahead of the current visible window.
    ///
    /// Validation is atomic: a malformed or mismatched page leaves `journal`,
    /// `state`, and live approvals/questions untouched. Existing live items,
    /// streaming state, active turn/execution state, pending approvals, and
    /// user questions remain intact.
    #[allow(dead_code)] // Consumed by HostSessionBridge upward history pagination.
    pub(super) fn apply_older_page(&mut self, page: &Value) -> ClientResult<PrependedPageSummary> {
        let mut journal = self.journal.clone();
        let events = journal.prepend_page(page)?;
        let event_count = events.len();
        let parsed = parse_events(&events, &self.key)?;
        let mut older = ProjectionState::new(self.state.title.clone(), ExecutionState::NotExecuted);
        // Older pages are bounded by the page itself; never evict within the
        // page before merging it into the current projection.
        older.visible_item_limit = usize::MAX;
        let mut empty_live = BTreeMap::new();
        for event in parsed {
            older.apply(event, &mut empty_live);
        }

        let inserted_items = self.state.prepend_older_state(older, &self.live_approvals);
        self.journal = journal;
        self.prune_settled_stopping_jobs();

        Ok(PrependedPageSummary {
            event_count,
            inserted_items,
            window_start: self.visible_window_start(),
            has_more: self.has_older_history(),
        })
    }

    /// True when older durable history exists before the current visible window
    /// (either reported by the journal or evicted locally during live streaming).
    #[allow(dead_code)] // Consumed by HostSessionBridge and SessionTimeline.
    pub(super) fn has_older_history(&self) -> bool {
        self.journal.has_more() || self.state.evicted_older_history
    }

    /// Parameters `(through_seq, before_seq)` for the next `session/page`
    /// request, or `None` when no older durable history can be loaded.
    ///
    /// Note: if live streaming previously evicted items locally while the
    /// journal itself had `has_more == false`, `has_older_history()` stays true
    /// while `next_page_request()` returns `None` until the journal supports
    /// re-fetching evicted sequences or a reconnect snapshot resets the window.
    #[allow(dead_code)] // Consumed by HostSessionBridge to call SessionTransport::request_page.
    pub(super) fn next_page_request(&self) -> Option<(i64, i64)> {
        if self.state.items.len() >= MAX_VISIBLE_ITEM_LIMIT {
            return None;
        }
        self.journal.next_page_request()
    }

    /// Snapshot of current upward-history pagination state for UI/bridge wiring.
    #[allow(dead_code)] // Consumed by HostSessionBridge and SessionTimeline.
    pub(super) fn pagination_state(&self) -> HistoryPaginationState {
        HistoryPaginationState {
            has_more: self.has_older_history(),
            window_start: self.visible_window_start(),
            through_seq: self.journal.pagination_through_seq(),
            visible_item_limit: self.state.visible_item_limit,
            reached_visible_limit: self.state.items.len() >= MAX_VISIBLE_ITEM_LIMIT,
        }
    }

    fn visible_window_start(&self) -> Option<i64> {
        if self.state.evicted_older_history {
            self.state
                .items
                .first()
                .map(|entry| entry.seq)
                .or_else(|| self.journal.window_start())
        } else {
            self.journal.window_start()
        }
    }

    /// Merge the independent `$events` approval stream. A live request alone
    /// does not create a durable `TimelineItem::Tool` card.
    pub(super) fn apply_host_event(&mut self, event: HostEvent) -> ClientResult<bool> {
        match event {
            HostEvent::Approval(request) => self.apply_host_approval_event(request),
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
            HostEvent::Cancelled { event_id } => Ok(self.apply_host_cancelled_event(&event_id)),
            HostEvent::Emit { .. }
            | HostEvent::PermissionPresetsCatalogChanged
            | HostEvent::CommandsChanged
            | HostEvent::Waterfall { .. } => Ok(false),
        }
    }

    fn apply_host_approval_event(&mut self, request: ApprovalRequest) -> ClientResult<bool> {
        if request.client_id != self.client_id
            || request.agent_id != self.key.session_id
            || self.approval_overflow
        {
            return Ok(false);
        }
        let call_id = request
            .request
            .get("callId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        match call_id {
            Some(call_id) => {
                let is_new = !self.live_approvals.contains_key(&request.event_id);
                if is_new && self.active_live_approval_count() >= LIVE_APPROVAL_LIMIT {
                    self.fail_closed_approval_overflow(None);
                    return Err(ClientError::Protocol(
                        "Live approval capacity exceeded; answerability disabled for this generation",
                    ));
                }
                let changed = self
                    .live_approvals
                    .insert(request.event_id.clone(), request)
                    .is_none();
                self.state
                    .recompute_approval(&call_id, &self.live_approvals);
                Ok(changed)
            }
            None => self.apply_live_standalone_approval(request),
        }
    }

    fn apply_host_cancelled_event(&mut self, event_id: &str) -> bool {
        let mut changed = false;
        if let Some(request) = self.live_approvals.remove(event_id) {
            // `$events` delivers a request at most once within one client
            // generation, so cancellation needs no unbounded tombstones.
            if let Some(call_id) = request.request.get("callId").and_then(Value::as_str) {
                self.state.recompute_approval(call_id, &self.live_approvals);
            }
            changed = true;
        }
        if let Some(standalone) = self
            .standalone_approvals
            .iter_mut()
            .find(|entry| entry.approval_id == event_id)
        {
            standalone.live_request = None;
            if standalone.is_active_blocking() {
                standalone.lifecycle =
                    TrackedStandaloneLifecycle::Active(StandaloneApprovalState::Unanswerable {
                        reason: UnanswerableApprovalReason::Cancelled,
                    });
                changed = true;
            }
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
        changed
    }

    fn recompute_approvals(&mut self) {
        let calls = self.state.audits.keys().cloned().collect::<Vec<_>>();
        for call_id in calls {
            self.state
                .recompute_approval(&call_id, &self.live_approvals);
        }
    }

    fn active_live_approval_count(&self) -> usize {
        self.live_approvals.len()
            + self
                .standalone_approvals
                .iter()
                .filter(|entry| entry.is_active_blocking())
                .count()
    }

    fn fail_closed_approval_overflow(&mut self, overflowing_standalone: Option<&ApprovalRequest>) {
        self.live_approvals.clear();
        self.approval_overflow = true;
        self.recompute_approvals();
        let mut marked_any_standalone = false;
        for entry in &mut self.standalone_approvals {
            if entry.is_active_blocking() {
                entry.live_request = None;
                entry.lifecycle =
                    TrackedStandaloneLifecycle::Active(StandaloneApprovalState::Unanswerable {
                        reason: UnanswerableApprovalReason::CapacityExceeded,
                    });
                marked_any_standalone = true;
            }
        }
        if !marked_any_standalone && let Some(request) = overflowing_standalone {
            if self.standalone_approvals.len() >= LIVE_APPROVAL_LIMIT {
                self.standalone_approvals.pop_front();
            }
            self.standalone_approvals
                .push_back(TrackedStandaloneApproval {
                    approval_id: request.event_id.clone(),
                    live_request: None,
                    generation: self.generation,
                    tool_name: extract_standalone_tool_name(&request.request),
                    reason: extract_standalone_display_reason(&request.request).map(Into::into),
                    raw_reason: extract_standalone_raw_reason(&request.request),
                    lifecycle: TrackedStandaloneLifecycle::Active(
                        StandaloneApprovalState::Unanswerable {
                            reason: UnanswerableApprovalReason::CapacityExceeded,
                        },
                    ),
                    last_error: None,
                });
        }
    }

    fn apply_live_standalone_approval(&mut self, request: ApprovalRequest) -> ClientResult<bool> {
        if self
            .standalone_approvals
            .iter()
            .any(|entry| entry.approval_id == request.event_id)
        {
            return Ok(false);
        }
        while self.standalone_approvals.len() >= LIVE_APPROVAL_LIMIT {
            if let Some(index) = self
                .standalone_approvals
                .iter()
                .position(|entry| matches!(entry.lifecycle, TrackedStandaloneLifecycle::Decided))
                .or_else(|| {
                    self.standalone_approvals
                        .iter()
                        .position(TrackedStandaloneApproval::is_dismissible)
                })
            {
                self.standalone_approvals.remove(index);
            } else {
                break;
            }
        }
        if self.active_live_approval_count() >= LIVE_APPROVAL_LIMIT {
            self.fail_closed_approval_overflow(Some(&request));
            return Err(ClientError::Protocol(
                "Live approval capacity exceeded; answerability disabled for this generation",
            ));
        }
        let tool_name = extract_standalone_tool_name(&request.request);
        let reason = extract_standalone_display_reason(&request.request).map(Into::into);
        let raw_reason = extract_standalone_raw_reason(&request.request);
        self.standalone_approvals
            .push_back(TrackedStandaloneApproval {
                approval_id: request.event_id.clone(),
                live_request: Some(request),
                generation: self.generation,
                tool_name,
                reason,
                raw_reason,
                lifecycle: TrackedStandaloneLifecycle::Active(StandaloneApprovalState::Pending),
                last_error: None,
            });
        Ok(true)
    }

    fn is_dismissed_standalone_audit(&self, audit_id: &str) -> bool {
        self.dismissed_standalone_audits
            .iter()
            .any(|id| id == audit_id)
    }

    fn prune_decided_standalone_placeholders(&mut self) {
        let mut unresolved_counts: BTreeMap<(String, Option<String>), usize> = BTreeMap::new();
        for audit in self.state.standalone_audits.values() {
            if audit.outcome.is_none() && !self.is_dismissed_standalone_audit(&audit.id) {
                *unresolved_counts
                    .entry((audit.tool_name.clone(), audit.raw_reason.clone()))
                    .or_insert(0) += 1;
            }
        }
        // Non-`Decided` tracked entries already cover matching unresolved audits;
        // keep at most the remaining uncovered count as `Decided` placeholders.
        for entry in &self.standalone_approvals {
            if !matches!(entry.lifecycle, TrackedStandaloneLifecycle::Decided) {
                let key = (entry.tool_name.clone(), entry.raw_reason.clone());
                if let Some(count) = unresolved_counts.get_mut(&key) {
                    *count = count.saturating_sub(1);
                }
            }
        }
        self.standalone_approvals.retain(|entry| {
            if !matches!(entry.lifecycle, TrackedStandaloneLifecycle::Decided) {
                return true;
            }
            let key = (entry.tool_name.clone(), entry.raw_reason.clone());
            if let Some(count) = unresolved_counts.get_mut(&key)
                && *count > 0
            {
                *count -= 1;
                return true;
            }
            false
        });
    }

    fn apply_pending_dismissed_standalone_signatures(&mut self) {
        let pending = std::mem::take(&mut self.pending_dismissed_standalone_signatures);
        for ((tool_name, raw_reason), suppress_count) in pending {
            let tracked_covering = self
                .standalone_approvals
                .iter()
                .filter(|entry| entry.tool_name == tool_name && entry.raw_reason == raw_reason)
                .count();
            let mut matching_audits: Vec<(String, i64)> = self
                .state
                .standalone_audits
                .values()
                .filter(|audit| {
                    audit.outcome.is_none()
                        && audit.tool_name == tool_name
                        && audit.raw_reason == raw_reason
                        && !self.is_dismissed_standalone_audit(&audit.id)
                })
                .map(|audit| (audit.id.clone(), audit.seq))
                .collect();
            let to_dismiss_count =
                suppress_count.min(matching_audits.len().saturating_sub(tracked_covering));
            if to_dismiss_count > 0 {
                matching_audits.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
                for (audit_id, _) in matching_audits.into_iter().take(to_dismiss_count) {
                    self.record_dismissed_standalone_audit(audit_id);
                }
            }
        }
    }

    fn record_pending_dismissed_signature(
        &mut self,
        tool_name: String,
        raw_reason: Option<String>,
        count: usize,
    ) {
        let total: usize = self.pending_dismissed_standalone_signatures.values().sum();
        let add = count.min(LIVE_APPROVAL_LIMIT.saturating_sub(total));
        if add > 0 {
            *self
                .pending_dismissed_standalone_signatures
                .entry((tool_name, raw_reason))
                .or_insert(0) += add;
        }
    }

    fn reconcile_standalone_approval_decided(&mut self, resolved: &ResolvedStandaloneAudit) {
        let matches_resolved = |entry: &TrackedStandaloneApproval| {
            entry.tool_name == resolved.tool_name && entry.raw_reason == resolved.raw_reason
        };
        if let Some(index) = self.standalone_approvals.iter().position(|entry| {
            matches!(entry.lifecycle, TrackedStandaloneLifecycle::Decided)
                && matches_resolved(entry)
        }) {
            self.standalone_approvals.remove(index);
            return;
        }
        let unresolved_durable = self
            .state
            .standalone_audits
            .values()
            .filter(|audit| {
                audit.outcome.is_none()
                    && audit.tool_name == resolved.tool_name
                    && audit.raw_reason == resolved.raw_reason
                    && !self.is_dismissed_standalone_audit(&audit.id)
            })
            .count();
        let active_current_gen = self
            .standalone_approvals
            .iter()
            .filter(|entry| {
                entry.generation == self.generation
                    && entry.is_active_blocking()
                    && matches_resolved(entry)
            })
            .count();
        match resolved.outcome.as_str() {
            "allowed-once" | "rejected" => {
                if unresolved_durable == active_current_gen {
                    let non_active: Vec<usize> = self
                        .standalone_approvals
                        .iter()
                        .enumerate()
                        .filter(|(_, entry)| entry.is_dismissible() && matches_resolved(entry))
                        .map(|(index, _)| index)
                        .collect();
                    if non_active.len() == 1 {
                        self.standalone_approvals.remove(non_active[0]);
                        return;
                    }
                }
                if unresolved_durable == 0 {
                    let matching: Vec<usize> = self
                        .standalone_approvals
                        .iter()
                        .enumerate()
                        .filter(|(_, entry)| matches_resolved(entry))
                        .map(|(index, _)| index)
                        .collect();
                    if matching.len() == 1 {
                        self.standalone_approvals.remove(matching[0]);
                    }
                }
            }
            outcome => {
                let reason = if outcome == "cancelled" {
                    UnanswerableApprovalReason::Cancelled
                } else {
                    UnanswerableApprovalReason::Stale
                };
                if unresolved_durable == 0 {
                    let active: Vec<usize> = self
                        .standalone_approvals
                        .iter()
                        .enumerate()
                        .filter(|(_, entry)| entry.is_active_blocking() && matches_resolved(entry))
                        .map(|(index, _)| index)
                        .collect();
                    if active.len() == 1 {
                        let entry = &mut self.standalone_approvals[active[0]];
                        entry.live_request = None;
                        entry.lifecycle = TrackedStandaloneLifecycle::Active(
                            StandaloneApprovalState::Unanswerable { reason },
                        );
                    }
                }
            }
        }
    }

    fn record_dismissed_standalone_audit(&mut self, audit_id: String) {
        if self
            .dismissed_standalone_audits
            .iter()
            .any(|existing| existing == &audit_id)
        {
            return;
        }
        while self.dismissed_standalone_audits.len() >= STANDALONE_AUDIT_LIMIT * 2 {
            self.dismissed_standalone_audits.pop_front();
        }
        self.dismissed_standalone_audits.push_back(audit_id);
    }

    fn projected_standalone_approvals(&self) -> Vec<StandaloneApprovalProjection> {
        let mut covered_counts: BTreeMap<(&str, Option<&str>), usize> = BTreeMap::new();
        let mut projected = Vec::with_capacity(self.standalone_approvals.len());
        for entry in &self.standalone_approvals {
            *covered_counts
                .entry((entry.tool_name.as_str(), entry.raw_reason.as_deref()))
                .or_insert(0) += 1;
            if let TrackedStandaloneLifecycle::Active(state) = entry.lifecycle {
                projected.push(entry.projection(state));
            }
        }
        let mut unresolved: Vec<&StandaloneApprovalAudit> = self
            .state
            .standalone_audits
            .values()
            .filter(|audit| {
                audit.outcome.is_none()
                    && !self
                        .dismissed_standalone_audits
                        .iter()
                        .any(|id| id == &audit.id)
            })
            .collect();
        unresolved.sort_by(|a, b| b.seq.cmp(&a.seq).then_with(|| b.id.cmp(&a.id)));

        let mut history_only = Vec::new();
        for audit in unresolved {
            let key = (audit.tool_name.as_str(), audit.raw_reason.as_deref());
            if let Some(remaining) = covered_counts.get_mut(&key)
                && *remaining > 0
            {
                *remaining -= 1;
                continue;
            }
            history_only.push(audit);
        }
        history_only.sort_by(|a, b| a.seq.cmp(&b.seq).then_with(|| a.id.cmp(&b.id)));
        for audit in history_only {
            projected.push(StandaloneApprovalProjection {
                approval_id: format!("{STANDALONE_AUDIT_PREFIX}{}", audit.id),
                live_event_id: None,
                generation: 0,
                tool_name: Rc::from(audit.tool_name.as_str()),
                reason: audit.reason.clone(),
                state: StandaloneApprovalState::Unanswerable {
                    reason: UnanswerableApprovalReason::Stale,
                },
                last_error: None,
            });
        }
        projected
    }

    /// Apply an authoritative `session/projections` baseline snapshot.
    /// Returns `true` when the exposed stats or permissions projection changed.
    pub(super) fn apply_projections_snapshot(&mut self, snapshot: &SessionProjections) -> bool {
        self.projections.apply_projections_snapshot(snapshot)
    }

    /// Apply an incremental `session/observeProjections` frame.
    /// Returns `true` when the exposed stats or permissions projection changed.
    pub(super) fn apply_projection_update(&mut self, update: &SessionProjectionUpdate) -> bool {
        self.projections.apply_projection_update(update)
    }

    /// Current Host-projected `permissions` selection, or `None` when the Host
    /// did not mount permission presets (or the payload was malformed).
    pub(super) fn permission_selection(&self) -> Option<&PermissionSelection> {
        self.projections.permission_preset.as_ref()
    }

    /// Current Host-projected `imageLimits`, or `None` when the Host did not
    /// mount image intake limits (or the payload was malformed).
    #[allow(dead_code)] // Consumed by HostSessionBridge and Composer attachment intake.
    pub(super) fn image_limits(&self) -> Option<&ImageLimitsProjection> {
        self.projections.image_limits.as_ref()
    }

    /// Last applied projection sequence cursor, if any sequenced baseline or
    /// incremental projection update has been accepted in this generation.
    pub(super) fn projections_as_of_seq(&self) -> Option<i64> {
        self.projections.as_of_seq
    }

    /// Switch the opaque client generation without treating a durable sequence
    /// number as approval relevance.
    pub(super) fn replace_generation(&mut self, generation: u64, client_id: impl Into<String>) {
        self.generation = generation;
        self.client_id = client_id.into();
        self.projections.reset();
        self.live_approvals.clear();
        self.approval_overflow = false;
        self.user_question_overflow = false;
        self.jobs.live_jobs.clear();
        self.jobs.list_synced = false;
        self.jobs.list_error = None;
        self.jobs.offline = false;
        self.jobs.stopping.clear();
        for output in self.jobs.outputs.values_mut() {
            output.active_follow_id = None;
            output.following = false;
        }
        self.standalone_approvals
            .retain(|entry| !matches!(entry.lifecycle, TrackedStandaloneLifecycle::Decided));
        for entry in &mut self.standalone_approvals {
            entry.live_request = None;
            if matches!(
                entry.lifecycle,
                TrackedStandaloneLifecycle::Active(
                    StandaloneApprovalState::Pending
                        | StandaloneApprovalState::Submitting { .. }
                        | StandaloneApprovalState::Unanswerable {
                            reason: UnanswerableApprovalReason::Offline,
                        }
                )
            ) {
                entry.lifecycle =
                    TrackedStandaloneLifecycle::Active(StandaloneApprovalState::Unanswerable {
                        reason: UnanswerableApprovalReason::Stale,
                    });
            }
        }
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

    #[cfg(all(test, unix))]
    pub(super) fn cursor(&self) -> Option<i64> {
        self.journal.cursor()
    }

    #[cfg(test)]
    pub(super) fn prompt_is_idle(&self) -> bool {
        self.state.execution.is_idle()
            && !self.has_pending_user_question()
            && !self.has_blocking_standalone_approval()
            && !self.state.items.iter().any(|entry| matches!(
                &entry.item,
                TimelineItem::Tool(call) if matches!(call.approval, ApprovalState::Pending | ApprovalState::Submitting)
            ))
    }

    #[cfg(test)]
    pub(super) fn has_blocking_standalone_approval(&self) -> bool {
        self.standalone_approvals
            .iter()
            .any(TrackedStandaloneApproval::is_active_blocking)
    }

    /// Validate `(approval_id, generation, client_id)` fail-closed and transition
    /// a live `Pending` standalone approval to `Submitting` to prevent duplicate submits.
    pub(super) fn begin_standalone_approval_submit(
        &mut self,
        approval_id: &str,
        decision: ApprovalDecision,
        generation: u64,
    ) -> Option<ApprovalRequest> {
        if generation != self.generation || self.approval_overflow {
            return None;
        }
        let entry = self
            .standalone_approvals
            .iter_mut()
            .find(|entry| entry.approval_id == approval_id)?;
        if entry.generation != self.generation
            || !matches!(
                entry.lifecycle,
                TrackedStandaloneLifecycle::Active(StandaloneApprovalState::Pending)
            )
        {
            return None;
        }
        let request = entry.live_request.as_ref()?;
        if request.client_id != self.client_id {
            return None;
        }
        let cloned = request.clone();
        entry.lifecycle =
            TrackedStandaloneLifecycle::Active(StandaloneApprovalState::Submitting { decision });
        entry.last_error = None;
        Some(cloned)
    }

    /// Settle a standalone approval once `$events/result` succeeds. Keeps a hidden
    /// placeholder only when an uncovered matching durable `approval/asked` is still
    /// unresolved so it does not flash as `Stale` before `approval/decided` arrives.
    pub(super) fn complete_standalone_approval(&mut self, event_id: &str) -> bool {
        let Some(index) = self
            .standalone_approvals
            .iter()
            .position(|entry| entry.approval_id == event_id)
        else {
            return false;
        };
        let tool_name = self.standalone_approvals[index].tool_name.clone();
        let raw_reason = self.standalone_approvals[index].raw_reason.clone();
        let unresolved_matching = self
            .state
            .standalone_audits
            .values()
            .filter(|audit| {
                audit.outcome.is_none()
                    && audit.tool_name == tool_name
                    && audit.raw_reason == raw_reason
                    && !self
                        .dismissed_standalone_audits
                        .iter()
                        .any(|id| id == &audit.id)
            })
            .count();
        let other_tracked_matching = self
            .standalone_approvals
            .iter()
            .enumerate()
            .filter(|(i, entry)| {
                *i != index && entry.tool_name == tool_name && entry.raw_reason == raw_reason
            })
            .count();
        if unresolved_matching > other_tracked_matching {
            let entry = &mut self.standalone_approvals[index];
            entry.live_request = None;
            entry.lifecycle = TrackedStandaloneLifecycle::Decided;
            entry.last_error = None;
        } else {
            self.standalone_approvals.remove(index);
        }
        true
    }

    /// Record a `$events/result` failure for an in-flight `Submitting` standalone
    /// approval without overwriting already-settled terminal states.
    pub(super) fn fail_standalone_approval(&mut self, event_id: &str, error: &ClientError) -> bool {
        let Some(entry) = self
            .standalone_approvals
            .iter_mut()
            .find(|entry| entry.approval_id == event_id)
        else {
            return false;
        };
        if !matches!(
            entry.lifecycle,
            TrackedStandaloneLifecycle::Active(StandaloneApprovalState::Submitting { .. })
        ) {
            return false;
        }
        let message = sanitize_plain_text(&error.to_string(), MAX_STANDALONE_ERROR_BYTES);
        entry.last_error = (!message.is_empty()).then_some(message);
        let stale = entry.generation != self.generation
            || entry
                .live_request
                .as_ref()
                .is_none_or(|request| request.client_id != self.client_id)
            || matches!(error, ClientError::Protocol(_));
        if stale {
            entry.live_request = None;
            entry.lifecycle =
                TrackedStandaloneLifecycle::Active(StandaloneApprovalState::Unanswerable {
                    reason: UnanswerableApprovalReason::Stale,
                });
        } else if matches!(
            error,
            ClientError::ConnectionClosed | ClientError::Transport { .. }
        ) {
            entry.live_request = None;
            entry.lifecycle =
                TrackedStandaloneLifecycle::Active(StandaloneApprovalState::Unanswerable {
                    reason: UnanswerableApprovalReason::Offline,
                });
        } else {
            entry.lifecycle = TrackedStandaloneLifecycle::Active(StandaloneApprovalState::Pending);
        }
        true
    }

    /// Mark live standalone approvals `Offline` on transport disconnect so they
    /// remain visible with an explicit reason until reconnect turns them `Stale`.
    pub(super) fn mark_standalone_approvals_offline(&mut self) -> bool {
        let mut changed = false;
        for entry in &mut self.standalone_approvals {
            if entry.is_active_blocking() {
                entry.live_request = None;
                entry.lifecycle =
                    TrackedStandaloneLifecycle::Active(StandaloneApprovalState::Unanswerable {
                        reason: UnanswerableApprovalReason::Offline,
                    });
                changed = true;
            }
        }
        changed
    }

    /// Extract undismissed standalone approvals, dismissed durable audit IDs, and
    /// unresolved audit metadata for a replacement bridge, marking live entries
    /// `Offline` until `replace_generation`.
    pub(super) fn take_carried_standalone_approvals(&mut self) -> CarriedStandaloneApprovals {
        self.mark_standalone_approvals_offline();
        self.standalone_approvals
            .retain(|entry| !matches!(entry.lifecycle, TrackedStandaloneLifecycle::Decided));
        let dismissed_audits = std::mem::take(&mut self.dismissed_standalone_audits);
        let unresolved_audits = if self.has_applied_snapshot {
            let mut carried: Vec<CarriedUnresolvedStandaloneAudit> = self
                .state
                .standalone_audits
                .values()
                .filter(|audit| {
                    audit.outcome.is_none() && !dismissed_audits.iter().any(|id| id == &audit.id)
                })
                .map(|audit| CarriedUnresolvedStandaloneAudit {
                    id: audit.id.clone(),
                    seq: audit.seq,
                    tool_name: audit.tool_name.clone(),
                    raw_reason: audit.raw_reason.clone(),
                })
                .collect();
            carried.sort_by(|a, b| a.seq.cmp(&b.seq).then_with(|| a.id.cmp(&b.id)));
            carried
        } else {
            std::mem::take(&mut self.carried_unresolved_standalone_audits)
                .into_iter()
                .filter(|audit| !dismissed_audits.iter().any(|id| id == &audit.id))
                .collect()
        };
        CarriedStandaloneApprovals {
            approvals: std::mem::take(&mut self.standalone_approvals),
            dismissed_audits,
            unresolved_audits,
            pending_dismissed_signatures: std::mem::take(
                &mut self.pending_dismissed_standalone_signatures,
            ),
        }
    }

    /// Restore carried-over standalone approvals from a replaced bridge's reducer.
    pub(super) fn carry_standalone_approvals(&mut self, carried: CarriedStandaloneApprovals) {
        if !carried.approvals.is_empty() {
            self.standalone_approvals.extend(carried.approvals);
            self.mark_standalone_approvals_offline();
        }
        for audit_id in carried.dismissed_audits {
            self.record_dismissed_standalone_audit(audit_id);
        }
        if !carried.unresolved_audits.is_empty() {
            self.carried_unresolved_standalone_audits = carried.unresolved_audits;
        }
        for (signature, count) in carried.pending_dismissed_signatures {
            self.record_pending_dismissed_signature(signature.0, signature.1, count);
        }
    }

    /// Dismiss one unanswerable standalone approval (either a terminal tracked
    /// entry or a durable history-only `audit:<asked_id>` record).
    pub(super) fn dismiss_standalone_approval(&mut self, approval_id: &str) -> bool {
        if let Some(index) = self
            .standalone_approvals
            .iter()
            .position(|entry| entry.approval_id == approval_id && entry.is_dismissible())
        {
            let removed = self
                .standalone_approvals
                .remove(index)
                .expect("checked dismissible standalone approval");
            // Suppress the newest matching unresolved durable audit that this
            // carried/cancelled entry was covering so dismissing it does not
            // immediately expose a duplicate `audit:<asked_id>` card.
            let remaining_covered = self
                .standalone_approvals
                .iter()
                .filter(|entry| {
                    entry.tool_name == removed.tool_name && entry.raw_reason == removed.raw_reason
                })
                .count();
            let mut matching_audits: Vec<(String, i64)> = if self.has_applied_snapshot {
                self.state
                    .standalone_audits
                    .values()
                    .filter(|audit| {
                        audit.outcome.is_none()
                            && audit.tool_name == removed.tool_name
                            && audit.raw_reason == removed.raw_reason
                            && !self
                                .dismissed_standalone_audits
                                .iter()
                                .any(|id| id == &audit.id)
                    })
                    .map(|audit| (audit.id.clone(), audit.seq))
                    .collect()
            } else {
                self.carried_unresolved_standalone_audits
                    .iter()
                    .filter(|audit| {
                        audit.tool_name == removed.tool_name
                            && audit.raw_reason == removed.raw_reason
                            && !self
                                .dismissed_standalone_audits
                                .iter()
                                .any(|id| id == &audit.id)
                    })
                    .map(|audit| (audit.id.clone(), audit.seq))
                    .collect()
            };
            if matching_audits.len() > remaining_covered {
                matching_audits.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
                let to_dismiss = matching_audits.swap_remove(0).0;
                self.record_dismissed_standalone_audit(to_dismiss);
            } else if !self.has_applied_snapshot {
                self.record_pending_dismissed_signature(removed.tool_name, removed.raw_reason, 1);
            }
            return true;
        }
        if let Some(audit_id) = approval_id.strip_prefix(STANDALONE_AUDIT_PREFIX) {
            if audit_id.is_empty() {
                return false;
            }
            let already_dismissed = self
                .dismissed_standalone_audits
                .iter()
                .any(|id| id == audit_id);
            if already_dismissed {
                return false;
            }
            let exists_unresolved = self
                .state
                .standalone_audits
                .get(audit_id)
                .is_some_and(|audit| audit.outcome.is_none());
            // During the pre-snapshot reconnect window `state.standalone_audits`
            // is empty while the UI still displays cached `audit:<id>` entries;
            // record the dismissal so it succeeds cleanly and prevents resurrection.
            if exists_unresolved || self.state.standalone_audits.is_empty() {
                self.record_dismissed_standalone_audit(audit_id.to_owned());
                return true;
            }
        }
        false
    }

    /// True when at least one live blocking user question is awaiting an answer or retry.
    #[cfg(test)]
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

    fn prune_settled_stopping_jobs(&mut self) {
        self.jobs.stopping.retain(|job_id| {
            let durable_settled = self
                .state
                .durable_jobs
                .get(job_id)
                .is_some_and(|record| record.settled_status.is_some());
            let live_terminal = self
                .jobs
                .live_jobs
                .get(job_id)
                .is_some_and(|view| view.status.is_terminal());
            !(durable_settled || live_terminal)
        });
    }

    /// Replace the live `job/list` roster with the Host's whole-set snapshot.
    pub(super) fn apply_job_list(&mut self, jobs: Vec<JobView>) {
        self.jobs.live_jobs.clear();
        for job in jobs {
            if job.status.is_terminal() {
                self.jobs.stopping.remove(&job.id);
            }
            self.jobs.live_jobs.insert(job.id.clone(), job);
        }
        self.jobs.list_synced = true;
        self.jobs.list_error = None;
        self.jobs.offline = false;
        self.prune_settled_stopping_jobs();
    }

    /// Record a `job/list` stream end or failure honestly without clobbering
    /// durable history or claiming unverified live jobs are still running.
    pub(super) fn apply_job_list_status(&mut self, error: Option<String>) {
        self.jobs.list_synced = false;
        self.jobs.stopping.clear();
        self.jobs.list_error = error;
    }

    /// Extract retained job output buffers for a replacement bridge, clearing
    /// active follow state so reconnect can resume from `next_offset`.
    pub(super) fn take_carried_job_outputs(&mut self) -> BTreeMap<String, JobOutputBuffer> {
        let mut outputs = std::mem::take(&mut self.jobs.outputs);
        for output in outputs.values_mut() {
            output.following = false;
            output.active_follow_id = None;
            output.resuming_from = None;
        }
        outputs
    }

    /// Restore carried-over job output buffers from a replaced bridge's reducer
    /// so re-following a job after reconnect can resume from `next_offset`.
    pub(super) fn carry_job_outputs(&mut self, mut outputs: BTreeMap<String, JobOutputBuffer>) {
        if outputs.is_empty() {
            return;
        }
        for output in outputs.values_mut() {
            output.following = false;
            output.active_follow_id = None;
            output.resuming_from = None;
        }
        self.jobs.outputs.extend(outputs);
    }

    /// Return the active follow correlation id for `job_id`, if any.
    #[allow(dead_code)] // Consumed via HostSessionBridge::unfollow_job_output.
    pub(super) fn active_job_follow_id(&self, job_id: &str) -> Option<u64> {
        self.jobs
            .outputs
            .get(job_id)
            .and_then(|buffer| buffer.active_follow_id)
    }

    /// Prepare to follow `job_id`'s output stream. Returns `Some(next_offset)`
    /// when resuming a previously buffered stream for the same job, or `None`
    /// for a fresh follow; drops any other job's output buffer so only inspected
    /// jobs retain memory.
    #[allow(dead_code)] // Consumed via HostSessionBridge::follow_job_output.
    pub(super) fn begin_job_follow(&mut self, job_id: &str, follow_id: u64) -> Option<u64> {
        self.jobs.outputs.retain(|id, _| id == job_id);
        if let Some(existing) = self.jobs.outputs.get_mut(job_id) {
            let resume = (existing.next_offset > 0).then_some(existing.next_offset);
            existing.active_follow_id = Some(follow_id);
            existing.following = true;
            existing.resuming_from = resume;
            existing.error = None;
            resume
        } else {
            self.jobs.outputs.insert(
                job_id.to_owned(),
                JobOutputBuffer::new(job_id.to_owned(), follow_id),
            );
            None
        }
    }

    /// Apply one frame from an active `job/follow` stream, ignoring stale frames
    /// whose `follow_id` does not match the active follow buffer.
    pub(super) fn apply_job_follow_frame(
        &mut self,
        job_id: &str,
        follow_id: u64,
        frame: &JobFollowFrame,
    ) -> bool {
        let Some(buffer) = self.jobs.outputs.get_mut(job_id) else {
            return false;
        };
        if buffer.active_follow_id != Some(follow_id) {
            return false;
        }
        match frame {
            JobFollowFrame::Opened { job, .. } | JobFollowFrame::Status { job } => {
                if job.status.is_terminal() {
                    self.jobs.stopping.remove(&job.id);
                }
                self.jobs.live_jobs.insert(job.id.clone(), job.clone());
            }
            JobFollowFrame::Output { .. } => {}
        }
        buffer.apply_frame(frame);
        true
    }

    /// Record that the active `job/follow` stream for `job_id` ended, ignoring
    /// stale endings whose `follow_id` does not match the active follow buffer.
    pub(super) fn apply_job_follow_ended(
        &mut self,
        job_id: &str,
        follow_id: u64,
        error: Option<String>,
    ) -> bool {
        let Some(buffer) = self.jobs.outputs.get_mut(job_id) else {
            return false;
        };
        if buffer.active_follow_id != Some(follow_id) {
            return false;
        }
        let changed = buffer.following || error.is_some();
        buffer.following = false;
        buffer.active_follow_id = None;
        if error.is_some() {
            buffer.error = error;
        }
        changed
    }

    /// Drop the output buffer for `job_id` when collapsing or closing the inspector.
    #[allow(dead_code)] // Consumed via HostSessionBridge::unfollow_job_output.
    pub(super) fn unfollow_job_output(&mut self, job_id: &str) -> bool {
        self.jobs.outputs.remove(job_id).is_some()
    }

    /// Optimistically mark a live non-terminal job as `Stopping` while `job/kill`
    /// is in flight or confirmed `Requested`.
    #[allow(dead_code)] // Consumed via HostSessionBridge::kill_job.
    pub(super) fn begin_job_kill(&mut self, job_id: &str) -> bool {
        let Some(status) = self.project_job_status(job_id) else {
            return false;
        };
        if !status.is_stoppable() {
            return false;
        }
        self.jobs.stopping.insert(job_id.to_owned())
    }

    /// Reconcile a `job/kill` RPC receipt with optimistic stop state.
    pub(super) fn apply_job_kill_result(&mut self, job_id: &str, outcome: JobKillOutcome) -> bool {
        match outcome {
            JobKillOutcome::Requested => {
                let already_terminal = self
                    .state
                    .durable_jobs
                    .get(job_id)
                    .is_some_and(|record| record.settled_status.is_some())
                    || self
                        .jobs
                        .live_jobs
                        .get(job_id)
                        .is_some_and(|view| view.status.is_terminal());
                if already_terminal {
                    self.jobs.stopping.remove(job_id)
                } else {
                    self.jobs.stopping.insert(job_id.to_owned())
                }
            }
            JobKillOutcome::AlreadyFinished => self.jobs.stopping.remove(job_id),
            JobKillOutcome::NotFound => {
                let removed_stop = self.jobs.stopping.remove(job_id);
                let removed_live = self.jobs.live_jobs.remove(job_id).is_some();
                removed_stop || removed_live
            }
        }
    }

    /// Revert optimistic `Stopping` when `job/kill` fails before Host acceptance.
    pub(super) fn fail_job_kill(&mut self, job_id: &str) -> bool {
        self.jobs.stopping.remove(job_id)
    }

    /// Mark live jobs and active output streams offline on transport disconnect
    /// without falsifying terminal history or post-restart `Unknown` records.
    pub(super) fn mark_jobs_offline(&mut self) -> bool {
        let mut changed = !self.jobs.offline;
        self.jobs.offline = true;
        self.jobs.stopping.clear();
        for output in self.jobs.outputs.values_mut() {
            output.active_follow_id = None;
            if output.following {
                output.following = false;
                changed = true;
            }
        }
        changed
    }

    fn resolve_tool_call_key(&self, tool_call: &JobToolCallRef) -> (ToolCallKey, Option<String>) {
        let target_id = if tool_call.root_call_id.is_empty() {
            tool_call.call_id.clone()
        } else {
            tool_call.root_call_id.clone()
        };
        let exact = (tool_call.call_id != target_id).then(|| tool_call.call_id.clone());
        (
            ToolCallKey {
                session: self.key.clone(),
                call_id: target_id,
            },
            exact,
        )
    }

    fn project_job_status(&self, job_id: &str) -> Option<JobProjectionStatus> {
        let durable = self.state.durable_jobs.get(job_id);
        let live = self.jobs.live_jobs.get(job_id);
        if durable.is_none() && live.is_none() {
            return None;
        }
        Some(self.reconcile_job_status(job_id, durable, live))
    }

    fn reconcile_job_status(
        &self,
        job_id: &str,
        durable: Option<&DurableJobRecord>,
        live: Option<&JobView>,
    ) -> JobProjectionStatus {
        if let Some(status) = durable.and_then(|record| record.settled_status) {
            return match status {
                JobStatus::Completed => JobProjectionStatus::Completed,
                JobStatus::Killed => JobProjectionStatus::Killed,
                JobStatus::Failed => JobProjectionStatus::Failed,
                JobStatus::Running | JobStatus::Stopping => JobProjectionStatus::Unknown,
            };
        }
        if let Some(view) = live {
            if view.status.is_terminal() {
                return match view.status {
                    JobStatus::Completed => JobProjectionStatus::Completed,
                    JobStatus::Killed => JobProjectionStatus::Killed,
                    JobStatus::Failed => JobProjectionStatus::Failed,
                    JobStatus::Running | JobStatus::Stopping => unreachable!(),
                };
            }
            if self.jobs.offline {
                return JobProjectionStatus::Offline;
            }
            if !self.jobs.list_synced {
                return JobProjectionStatus::Unknown;
            }
            if view.status == JobStatus::Stopping || self.jobs.stopping.contains(job_id) {
                return JobProjectionStatus::Stopping;
            }
            return JobProjectionStatus::Running;
        }
        // Durable `job/registered` without `job/settled` and absent from live `job/list`:
        // never fabricate `Running` across a restart or before live registry confirmation.
        if self.jobs.list_synced {
            JobProjectionStatus::Unknown
        } else if self.jobs.offline {
            JobProjectionStatus::Offline
        } else {
            JobProjectionStatus::Unknown
        }
    }

    /// Build the unified, deterministically ordered background-job projection for this Session.
    #[allow(dead_code)] // Consumed via HostSessionBridge::jobs_projection.
    pub(super) fn jobs_projection(&self) -> SessionJobsProjection {
        let mut all_ids = BTreeSet::new();
        all_ids.extend(self.state.durable_jobs.keys().cloned());
        all_ids.extend(self.jobs.live_jobs.keys().cloned());

        let mut jobs = Vec::with_capacity(all_ids.len());
        for job_id in all_ids {
            let durable = self.state.durable_jobs.get(&job_id);
            let live = self.jobs.live_jobs.get(&job_id);
            let status = self.reconcile_job_status(&job_id, durable, live);
            let (tool_call, exact_call_id) = durable
                .and_then(|record| record.tool_call.as_ref())
                .map_or((None, None), |tc| {
                    let (key, exact) = self.resolve_tool_call_key(tc);
                    (Some(key), exact)
                });
            let record = match (durable, live) {
                (Some(d), Some(l)) => JobRecordProjection {
                    job_id,
                    kind: l.kind.clone(),
                    label: l.label.clone(),
                    owner: l.owner.clone().or_else(|| d.owner.clone()),
                    status,
                    progress: if status.is_terminal() {
                        None
                    } else {
                        l.progress.clone()
                    },
                    detail: d.detail.clone().or_else(|| l.detail.clone()),
                    started_at: l.started_at,
                    finished_at: d.finished_at.or(l.finished_at),
                    output: l.output.clone(),
                    output_limit_bytes: l.output_limit_bytes,
                    cause: d.cause,
                    producer_reported: d.producer_reported,
                    tool_call,
                    exact_call_id,
                    in_live_registry: self.jobs.list_synced,
                },
                (Some(d), None) => JobRecordProjection {
                    job_id,
                    kind: d.kind.clone(),
                    label: d.label.clone(),
                    owner: d.owner.clone(),
                    status,
                    progress: None,
                    detail: d.detail.clone(),
                    started_at: d.started_at,
                    finished_at: d.finished_at,
                    output: JobOutputMeta::default(),
                    output_limit_bytes: None,
                    cause: d.cause,
                    producer_reported: d.producer_reported,
                    tool_call,
                    exact_call_id,
                    in_live_registry: false,
                },
                (None, Some(l)) => JobRecordProjection {
                    job_id,
                    kind: l.kind.clone(),
                    label: l.label.clone(),
                    owner: l.owner.clone(),
                    status,
                    progress: if status.is_terminal() {
                        None
                    } else {
                        l.progress.clone()
                    },
                    detail: l.detail.clone(),
                    started_at: l.started_at,
                    finished_at: l.finished_at,
                    output: l.output.clone(),
                    output_limit_bytes: l.output_limit_bytes,
                    cause: None,
                    producer_reported: None,
                    tool_call: None,
                    exact_call_id: None,
                    in_live_registry: self.jobs.list_synced,
                },
                (None, None) => continue,
            };
            jobs.push(record);
        }
        jobs.sort_by(|a, b| {
            a.status
                .sort_rank()
                .cmp(&b.status.sort_rank())
                .then_with(|| b.started_at.cmp(&a.started_at))
                .then_with(|| a.job_id.cmp(&b.job_id))
        });
        SessionJobsProjection {
            jobs,
            job_list_synced: self.jobs.list_synced,
            job_list_error: self.jobs.list_error.clone(),
            offline: self.jobs.offline,
            turn_checkpoints: self.state.turn_checkpoints.clone(),
        }
    }

    /// Durable `turn/end` checkpoint sequence numbers keyed by completed turn number.
    #[cfg(test)]
    pub(super) fn turn_checkpoints(&self) -> &BTreeMap<u32, i64> {
        &self.state.turn_checkpoints
    }

    /// Return the bounded output tail projection for a followed job, if active/retained.
    #[allow(dead_code)] // Consumed via HostSessionBridge::job_output.
    pub(super) fn job_output(&self, job_id: &str) -> Option<JobOutputProjection> {
        self.jobs
            .outputs
            .get(job_id)
            .map(JobOutputBuffer::projection)
    }

    /// Projected durable slash-command entries ordered deterministically by
    /// `(anchor_seq, command_id)`.
    #[allow(dead_code)] // Consumed by HostSessionBridge and timeline command cards.
    pub(super) fn command_entries(&self) -> Vec<HostCommandEntry> {
        let mut entries: Vec<HostCommandEntry> = self.state.commands.values().cloned().collect();
        entries.sort_by(|a, b| {
            a.anchor_seq
                .cmp(&b.anchor_seq)
                .then_with(|| a.command_id.cmp(&b.command_id))
        });
        entries
    }

    /// Projected durable compaction entries ordered deterministically by
    /// `(anchor_seq, compaction_id)`.
    pub(super) fn compaction_entries(&self) -> Vec<HostCompactionEntry> {
        let mut entries: Vec<HostCompactionEntry> =
            self.state.compactions.values().cloned().collect();
        entries.sort_by(|a, b| {
            a.anchor_seq
                .cmp(&b.anchor_seq)
                .then_with(|| a.compaction_id.cmp(&b.compaction_id))
        });
        entries
    }

    /// True while any durable compaction lifecycle is still `Running` (before
    /// its matching `compaction/end` closes the maintenance lock).
    #[allow(dead_code)] // Consumed by HostSessionBridge and composer maintenance gating.
    pub(super) fn has_active_compaction(&self) -> bool {
        self.state
            .compactions
            .values()
            .any(|entry| matches!(entry.status, HostCompactionStatus::Running))
    }

    /// True when `image/offload` has recorded `image_index` at `seq` as offloaded.
    pub(super) fn is_image_offloaded(&self, seq: i64, image_index: usize) -> bool {
        self.state
            .offloaded_images
            .get(&seq)
            .is_some_and(|indexes| indexes.contains(&image_index))
    }

    /// Map of durable event sequence to offloaded image block indexes.
    #[cfg(test)]
    pub(super) fn offloaded_image_targets(&self) -> &BTreeMap<i64, BTreeSet<usize>> {
        &self.state.offloaded_images
    }

    /// Projected durable image and file attachments keyed by `TimelineItem::User` id,
    /// with any matching `image/offload` targets merged onto image blocks.
    #[allow(dead_code)] // Consumed by HostSessionBridge and timeline user attachment rendering.
    pub(super) fn user_message_attachments(&self) -> BTreeMap<String, Vec<HostUserAttachment>> {
        self.state
            .user_attachments
            .iter()
            .map(|(message_id, tracked)| {
                let resolved = tracked
                    .attachments
                    .iter()
                    .map(|attachment| match attachment {
                        HostUserAttachment::Image {
                            attachment,
                            image_index,
                            offloaded,
                        } => HostUserAttachment::Image {
                            attachment: attachment.clone(),
                            image_index: *image_index,
                            offloaded: *offloaded
                                || self.is_image_offloaded(tracked.seq, *image_index),
                        },
                        HostUserAttachment::File(file) => HostUserAttachment::File(file.clone()),
                    })
                    .collect();
                (message_id.clone(), resolved)
            })
            .collect()
    }

    fn resolved_user_attachments(&self, message_id: &str) -> Vec<super::UserAttachmentProjection> {
        let Some(tracked) = self.state.user_attachments.get(message_id) else {
            return Vec::new();
        };
        tracked
            .attachments
            .iter()
            .map(|attachment| match attachment {
                HostUserAttachment::Image {
                    attachment,
                    image_index,
                    offloaded,
                } => super::UserAttachmentProjection::Image {
                    attachment: attachment.clone(),
                    image_index: *image_index,
                    offloaded: *offloaded || self.is_image_offloaded(tracked.seq, *image_index),
                },
                HostUserAttachment::File(file) => {
                    super::UserAttachmentProjection::File(file.clone())
                }
            })
            .collect()
    }

    pub(super) fn projection(&mut self) -> SessionProjection {
        self.state.sync_assistant_stream();
        let base_turns = turn_spans(&self.state.items);
        let compactions = self.compaction_entries();
        let claimed_command_ids: BTreeSet<&str> = compactions
            .iter()
            .filter_map(|entry| entry.source_command_id.as_deref())
            .collect();
        let visible_commands: Vec<HostCommandEntry> = self
            .command_entries()
            .into_iter()
            .filter(|entry| {
                should_project_command_entry(entry)
                    && !claimed_command_ids.contains(entry.command_id.as_str())
            })
            .collect();
        let (mut items, turns) = interleave_out_of_turn_items(
            &self.state.items,
            base_turns,
            &visible_commands,
            &compactions,
        );
        for item in &mut items {
            if let TimelineItem::User {
                id, attachments, ..
            } = item
            {
                *attachments = self.resolved_user_attachments(id);
            }
        }
        SessionProjection {
            key: self.key.clone(),
            connection: super::ConnectionState::Offline,
            project_title: String::new(),
            title: self.state.title.clone(),
            generation: self.generation,
            execution: self.state.execution,
            items: Rc::new(items),
            turns: Rc::new(turns),
            active_turn: self.state.current_turn.map(|number| ActiveTurn {
                number,
                steps: self.state.max_step,
            }),
            standalone_approvals: self.projected_standalone_approvals(),
            queue: Vec::new(),
            permission: SessionPermissionState::from_selection(
                self.permission_selection().cloned(),
            ),
            commands: SessionCommandState::default(),
            image_limits: self.projections.image_limits.clone(),
            models: Rc::default(),
            initial_selection: self.state.selection.clone(),
            loading_models: false,
            prompt_pending: false,
            stats: self.projections.stats_input(),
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
    current_turn: Option<u32>,
    max_step: u32,
    last_ended_turn: Option<u32>,
    selection: Option<ModelSelection>,
    items: Vec<SourcedItem>,
    visible_item_limit: usize,
    evicted_older_history: bool,
    tool_positions: BTreeMap<String, usize>,
    message_positions: BTreeMap<String, usize>,
    audits: BTreeMap<String, ApprovalAudit>,
    standalone_audits: BTreeMap<String, StandaloneApprovalAudit>,
    standalone_decided: BTreeMap<String, String>,
    assistant_stream: Option<AssistantStream>,
    durable_jobs: BTreeMap<String, DurableJobRecord>,
    turn_checkpoints: BTreeMap<u32, i64>,
    commands: BTreeMap<String, HostCommandEntry>,
    compactions: BTreeMap<String, HostCompactionEntry>,
    offloaded_images: BTreeMap<i64, BTreeSet<usize>>,
    user_attachments: BTreeMap<String, TrackedUserAttachments>,
}

impl ProjectionState {
    fn new(title: String, execution: ExecutionState) -> Self {
        Self {
            title,
            execution,
            current_turn: None,
            max_step: 0,
            last_ended_turn: None,
            selection: None,
            items: Vec::new(),
            visible_item_limit: VISIBLE_ITEM_LIMIT,
            evicted_older_history: false,
            tool_positions: BTreeMap::new(),
            message_positions: BTreeMap::new(),
            audits: BTreeMap::new(),
            standalone_audits: BTreeMap::new(),
            standalone_decided: BTreeMap::new(),
            assistant_stream: None,
            durable_jobs: BTreeMap::new(),
            turn_checkpoints: BTreeMap::new(),
            commands: BTreeMap::new(),
            compactions: BTreeMap::new(),
            offloaded_images: BTreeMap::new(),
            user_attachments: BTreeMap::new(),
        }
    }

    fn apply(
        &mut self,
        event: DomainEvent,
        live_approvals: &mut BTreeMap<String, ApprovalRequest>,
    ) -> Option<ResolvedStandaloneAudit> {
        let mut resolved_standalone = None;
        match event {
            // `CompactionPrune` only shrinks model-side context and never
            // removes or overwrites human-visible tool outputs.
            DomainEvent::Ignored | DomainEvent::CompactionPrune => {}
            DomainEvent::Title(title) => self.title = title,
            DomainEvent::ModelSelected(selection) => self.selection = Some(selection),
            DomainEvent::TurnStart { turn } => {
                if self.begin_turn(turn) {
                    self.execution = ExecutionState::Running;
                }
            }
            DomainEvent::TurnEnd {
                seq,
                turn,
                execution,
            } => {
                if seq >= 0 {
                    self.turn_checkpoints.insert(turn, seq);
                }
                if self.end_turn(turn) {
                    self.execution = execution;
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
                attachments,
            } => self.apply_message(seq, StepContext { turn, step }, surface, item, attachments),
            DomainEvent::ToolCall {
                seq,
                turn,
                step,
                call,
            } => self.apply_tool_call(seq, StepContext { turn, step }, call),
            DomainEvent::ToolResult {
                turn,
                step,
                surface,
                call_id,
                execution,
                output,
            } => self.apply_tool_result(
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
            DomainEvent::StandaloneApprovalAsked {
                seq,
                id,
                tool_name,
                reason,
            } => self.apply_standalone_approval_asked(seq, id, &tool_name, reason.as_deref()),
            DomainEvent::ApprovalDecided { id, outcome } => {
                resolved_standalone = self.apply_approval_decided(id, outcome, live_approvals);
            }
            DomainEvent::JobRegistered(registered) => self.apply_job_registered(*registered),
            DomainEvent::JobSettled(settled) => self.apply_job_settled(*settled),
            DomainEvent::CommandRun(run) => self.apply_command_run(run),
            DomainEvent::CommandDone(done) => self.apply_command_done(done),
            DomainEvent::CompactionStart(start) => self.apply_compaction_start(start),
            DomainEvent::CompactionSummary(summary) => self.apply_compaction_summary(summary),
            DomainEvent::CompactionCheckpoint(checkpoint) => {
                self.apply_compaction_checkpoint(checkpoint);
            }
            DomainEvent::CompactionEnd(end) => self.apply_compaction_end(end),
            DomainEvent::ImageOffload(targets) => self.apply_image_offload(targets),
        }
        self.evict(live_approvals);
        resolved_standalone
    }

    fn apply_standalone_approval_asked(
        &mut self,
        seq: i64,
        id: String,
        tool_name: &str,
        reason: Option<&str>,
    ) {
        let sanitized_tool = sanitize_plain_text(tool_name, MAX_STANDALONE_TOOL_NAME_BYTES);
        let tool_name = if sanitized_tool.is_empty() {
            "Host approval".to_owned()
        } else {
            sanitized_tool
        };
        let sanitized_reason = reason
            .map(|text| sanitize_plain_text(text, MAX_STANDALONE_REASON_BYTES))
            .filter(|text| !text.is_empty());
        let outcome = self.standalone_decided.get(&id).cloned();
        self.standalone_audits.insert(
            id.clone(),
            StandaloneApprovalAudit {
                id,
                seq,
                tool_name,
                reason: sanitized_reason.as_deref().map(Into::into),
                raw_reason: sanitized_reason,
                outcome,
            },
        );
        self.evict_standalone_audits();
    }

    fn apply_approval_decided(
        &mut self,
        id: String,
        outcome: String,
        live_approvals: &BTreeMap<String, ApprovalRequest>,
    ) -> Option<ResolvedStandaloneAudit> {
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
            return None;
        }
        if let Some(audit) = self.standalone_audits.get_mut(&id) {
            let was_unresolved = audit.outcome.is_none();
            audit.outcome = Some(outcome.clone());
            return was_unresolved.then(|| ResolvedStandaloneAudit {
                tool_name: audit.tool_name.clone(),
                raw_reason: audit.raw_reason.clone(),
                outcome,
            });
        }
        self.record_standalone_decided(id, outcome);
        None
    }

    fn record_standalone_decided(&mut self, id: String, outcome: String) {
        self.standalone_decided.insert(id, outcome);
        while self.standalone_decided.len() > STANDALONE_AUDIT_LIMIT * 2 {
            let Some(oldest) = self.standalone_decided.keys().next().cloned() else {
                break;
            };
            self.standalone_decided.remove(&oldest);
        }
    }

    fn evict_standalone_audits(&mut self) {
        while self.standalone_audits.len() > STANDALONE_AUDIT_LIMIT {
            // Evict oldest decided audits first so unresolved records survive.
            let victim = self
                .standalone_audits
                .iter()
                .filter(|(_, audit)| audit.outcome.is_some())
                .min_by_key(|(_, audit)| audit.seq)
                .or_else(|| {
                    self.standalone_audits
                        .iter()
                        .min_by_key(|(_, audit)| audit.seq)
                })
                .map(|(id, _)| id.clone());
            let Some(victim) = victim else {
                break;
            };
            self.standalone_audits.remove(&victim);
        }
    }

    fn apply_job_registered(&mut self, event: JobRegisteredEvent) {
        let JobRegisteredEvent {
            seq,
            job_id,
            owner,
            kind,
            label,
            started_at,
            tool_call,
        } = event;
        self.durable_jobs
            .entry(job_id)
            .and_modify(|existing| {
                existing.owner = owner.clone().or_else(|| existing.owner.clone());
                existing.kind.clone_from(&kind);
                existing.label.clone_from(&label);
                existing.started_at = started_at;
                if tool_call.is_some() {
                    existing.tool_call.clone_from(&tool_call);
                }
                existing.last_seq = existing.last_seq.max(seq);
            })
            .or_insert_with(|| DurableJobRecord {
                owner,
                kind,
                label,
                started_at,
                finished_at: None,
                settled_status: None,
                cause: None,
                producer_reported: None,
                detail: None,
                tool_call,
                last_seq: seq,
            });
        self.evict_durable_jobs();
    }

    fn apply_job_settled(&mut self, event: JobSettledEvent) {
        let JobSettledEvent {
            seq,
            job_id,
            owner,
            kind,
            label,
            started_at,
            finished_at,
            status,
            cause,
            producer_reported,
            detail,
            tool_call,
        } = event;
        self.durable_jobs
            .entry(job_id)
            .and_modify(|existing| {
                existing.owner = owner.clone().or_else(|| existing.owner.clone());
                existing.kind.clone_from(&kind);
                existing.label.clone_from(&label);
                existing.started_at = started_at;
                existing.finished_at = Some(finished_at);
                existing.settled_status = Some(status);
                existing.cause = Some(cause);
                existing.producer_reported = Some(producer_reported);
                existing.detail.clone_from(&detail);
                if tool_call.is_some() {
                    existing.tool_call.clone_from(&tool_call);
                }
                existing.last_seq = existing.last_seq.max(seq);
            })
            .or_insert_with(|| DurableJobRecord {
                owner,
                kind,
                label,
                started_at,
                finished_at: Some(finished_at),
                settled_status: Some(status),
                cause: Some(cause),
                producer_reported: Some(producer_reported),
                detail,
                tool_call,
                last_seq: seq,
            });
        self.evict_durable_jobs();
    }

    fn evict_durable_jobs(&mut self) {
        while self.durable_jobs.len() > JOB_HISTORY_LIMIT {
            // Evict oldest settled jobs first so active/unsettled records are preserved.
            let victim = self
                .durable_jobs
                .iter()
                .filter(|(_, record)| record.settled_status.is_some())
                .min_by_key(|(_, record)| record.last_seq)
                .or_else(|| {
                    self.durable_jobs
                        .iter()
                        .min_by_key(|(_, record)| record.last_seq)
                })
                .map(|(id, _)| id.clone());
            let Some(victim) = victim else {
                break;
            };
            self.durable_jobs.remove(&victim);
        }
    }

    fn apply_command_run(&mut self, event: CommandRunEvent) {
        let CommandRunEvent {
            seq,
            command_id,
            name,
            args,
        } = event;
        self.commands
            .entry(command_id.clone())
            .and_modify(|existing| {
                if existing.run_seq.is_none() || existing.name.is_empty() {
                    existing.name.clone_from(&name);
                    existing.args.clone_from(&args);
                }
                let run_seq = existing.run_seq.map_or(seq, |prev| prev.min(seq));
                existing.run_seq = Some(run_seq);
                existing.anchor_seq = run_seq;
            })
            .or_insert_with(|| HostCommandEntry {
                command_id,
                name,
                args,
                status: HostCommandStatus::Running,
                run_seq: Some(seq),
                done_seq: None,
                anchor_seq: seq,
            });
        self.evict_commands();
    }

    fn apply_command_done(&mut self, event: CommandDoneEvent) {
        let CommandDoneEvent {
            seq,
            command_id,
            status,
        } = event;
        self.commands
            .entry(command_id.clone())
            .and_modify(|existing| {
                if existing.done_seq.is_none_or(|prev| seq >= prev) {
                    existing.status = status.clone();
                    existing.done_seq = Some(seq);
                    existing.anchor_seq = existing.run_seq.unwrap_or(seq);
                }
            })
            .or_insert_with(|| HostCommandEntry {
                command_id,
                name: String::new(),
                args: None,
                status,
                run_seq: None,
                done_seq: Some(seq),
                anchor_seq: seq,
            });
        self.evict_commands();
    }

    fn merge_older_commands(&mut self, older: BTreeMap<String, HostCommandEntry>) {
        // Backfill window-split `command/done` entries when their matching
        // `command/run` arrives from an older page without duplicating entries.
        for (command_id, older_entry) in older {
            self.commands
                .entry(command_id)
                .and_modify(|existing| {
                    if existing.name.is_empty() && !older_entry.name.is_empty() {
                        existing.name.clone_from(&older_entry.name);
                    }
                    if existing.args.is_none() && older_entry.args.is_some() {
                        existing.args.clone_from(&older_entry.args);
                    }
                    if let Some(older_run_seq) = older_entry.run_seq {
                        let run_seq = existing
                            .run_seq
                            .map_or(older_run_seq, |current| current.min(older_run_seq));
                        existing.run_seq = Some(run_seq);
                        existing.anchor_seq = run_seq;
                    }
                    if existing.done_seq.is_none()
                        && let Some(older_done_seq) = older_entry.done_seq
                    {
                        existing.done_seq = Some(older_done_seq);
                        existing.status = older_entry.status.clone();
                        if existing.run_seq.is_none() {
                            existing.anchor_seq = older_done_seq;
                        }
                    }
                })
                .or_insert(older_entry);
        }
        self.evict_commands();
    }

    fn evict_commands(&mut self) {
        while self.commands.len() > MAX_TRACKED_COMMANDS {
            let victim = self
                .commands
                .iter()
                .min_by(|(id_a, entry_a), (id_b, entry_b)| {
                    entry_a
                        .anchor_seq
                        .cmp(&entry_b.anchor_seq)
                        .then_with(|| id_a.cmp(id_b))
                })
                .map(|(id, _)| id.clone());
            let Some(victim) = victim else {
                break;
            };
            self.commands.remove(&victim);
        }
    }

    fn apply_compaction_start(&mut self, event: CompactionStartEvent) {
        let CompactionStartEvent {
            seq,
            compaction_id,
            source_command_id,
            turn,
        } = event;
        self.compactions
            .entry(compaction_id.clone())
            .and_modify(|existing| {
                if existing.source_command_id.is_none() && source_command_id.is_some() {
                    existing.source_command_id.clone_from(&source_command_id);
                }
                if existing.turn.is_none() && turn.is_some() {
                    existing.turn = turn;
                }
                let start_seq = existing.start_seq.map_or(seq, |prev| prev.min(seq));
                existing.start_seq = Some(start_seq);
                existing.anchor_seq = compute_compaction_anchor_seq(existing);
            })
            .or_insert_with(|| HostCompactionEntry {
                compaction_id,
                source_command_id,
                turn,
                status: HostCompactionStatus::Running,
                summary: None,
                shadowed_item_count: None,
                shadowed_token_count: None,
                shadowed_range: None,
                start_seq: Some(seq),
                summary_seq: None,
                checkpoint_seq: None,
                end_seq: None,
                anchor_seq: seq,
            });
        self.evict_compactions();
    }

    fn apply_compaction_summary(&mut self, event: CompactionSummaryEvent) {
        let CompactionSummaryEvent {
            seq,
            compaction_id,
            source_command_id,
            summary,
            shadowed_item_count,
            shadowed_token_count,
            shadowed_range,
        } = event;
        self.compactions
            .entry(compaction_id.clone())
            .and_modify(|existing| {
                if existing.source_command_id.is_none() && source_command_id.is_some() {
                    existing.source_command_id.clone_from(&source_command_id);
                }
                if existing.summary_seq.is_none_or(|prev| seq >= prev) {
                    existing.summary_seq = Some(seq);
                    if summary.is_some() {
                        existing.summary.clone_from(&summary);
                    }
                    if shadowed_item_count.is_some() {
                        existing.shadowed_item_count = shadowed_item_count;
                    }
                    if shadowed_token_count.is_some() {
                        existing.shadowed_token_count = shadowed_token_count;
                    }
                    if shadowed_range.is_some() {
                        existing.shadowed_range = shadowed_range;
                    }
                }
                existing.anchor_seq = compute_compaction_anchor_seq(existing);
            })
            .or_insert_with(|| HostCompactionEntry {
                compaction_id,
                source_command_id,
                turn: None,
                status: HostCompactionStatus::Running,
                summary,
                shadowed_item_count,
                shadowed_token_count,
                shadowed_range,
                start_seq: None,
                summary_seq: Some(seq),
                checkpoint_seq: None,
                end_seq: None,
                anchor_seq: seq,
            });
        self.evict_compactions();
    }

    fn apply_compaction_checkpoint(&mut self, event: CompactionCheckpointEvent) {
        let CompactionCheckpointEvent {
            seq,
            compaction_id,
            source_command_id,
        } = event;
        self.compactions
            .entry(compaction_id.clone())
            .and_modify(|existing| {
                if existing.source_command_id.is_none() && source_command_id.is_some() {
                    existing.source_command_id.clone_from(&source_command_id);
                }
                if existing.checkpoint_seq.is_none_or(|prev| seq >= prev) {
                    existing.checkpoint_seq = Some(seq);
                }
                if existing.start_seq.is_none()
                    && existing.end_seq.is_none()
                    && matches!(existing.status, HostCompactionStatus::Running)
                {
                    existing.status = HostCompactionStatus::Completed;
                }
                existing.anchor_seq = compute_compaction_anchor_seq(existing);
            })
            .or_insert_with(|| HostCompactionEntry {
                compaction_id,
                source_command_id,
                turn: None,
                status: HostCompactionStatus::Completed,
                summary: None,
                shadowed_item_count: None,
                shadowed_token_count: None,
                shadowed_range: None,
                start_seq: None,
                summary_seq: None,
                checkpoint_seq: Some(seq),
                end_seq: None,
                anchor_seq: seq,
            });
        self.evict_compactions();
    }

    fn apply_compaction_end(&mut self, event: CompactionEndEvent) {
        let CompactionEndEvent {
            seq,
            compaction_id,
            source_command_id,
            turn,
            error,
        } = event;
        let status = match error {
            Some(error) => HostCompactionStatus::Failed { error },
            None => HostCompactionStatus::Completed,
        };
        self.compactions
            .entry(compaction_id.clone())
            .and_modify(|existing| {
                if existing.source_command_id.is_none() && source_command_id.is_some() {
                    existing.source_command_id.clone_from(&source_command_id);
                }
                if existing.turn.is_none() && turn.is_some() {
                    existing.turn = turn;
                }
                if existing.end_seq.is_none_or(|prev| seq >= prev) {
                    existing.end_seq = Some(seq);
                    existing.status = status.clone();
                }
                existing.anchor_seq = compute_compaction_anchor_seq(existing);
            })
            .or_insert_with(|| HostCompactionEntry {
                compaction_id,
                source_command_id,
                turn,
                status,
                summary: None,
                shadowed_item_count: None,
                shadowed_token_count: None,
                shadowed_range: None,
                start_seq: None,
                summary_seq: None,
                checkpoint_seq: None,
                end_seq: Some(seq),
                anchor_seq: seq,
            });
        self.evict_compactions();
    }

    fn merge_older_compactions(&mut self, older: BTreeMap<String, HostCompactionEntry>) {
        // Backfill window-split compaction entries when their earlier
        // `compaction/start`, `compaction/summary`, or `compact-checkpoint`
        // events arrive from an older page without duplicating entries or
        // downgrading terminal status.
        for (compaction_id, older_entry) in older {
            self.compactions
                .entry(compaction_id)
                .and_modify(|existing| {
                    if existing.source_command_id.is_none()
                        && older_entry.source_command_id.is_some()
                    {
                        existing
                            .source_command_id
                            .clone_from(&older_entry.source_command_id);
                    }
                    if existing.turn.is_none() && older_entry.turn.is_some() {
                        existing.turn = older_entry.turn;
                    }
                    if let Some(older_start) = older_entry.start_seq {
                        existing.start_seq = Some(
                            existing
                                .start_seq
                                .map_or(older_start, |current| current.min(older_start)),
                        );
                    }
                    if let Some(older_summary_seq) = older_entry.summary_seq
                        && existing
                            .summary_seq
                            .is_none_or(|current| older_summary_seq > current)
                    {
                        existing.summary_seq = Some(older_summary_seq);
                    }
                    if existing.summary.is_none() && older_entry.summary.is_some() {
                        existing.summary.clone_from(&older_entry.summary);
                    }
                    if existing.shadowed_item_count.is_none()
                        && older_entry.shadowed_item_count.is_some()
                    {
                        existing.shadowed_item_count = older_entry.shadowed_item_count;
                    }
                    if existing.shadowed_token_count.is_none()
                        && older_entry.shadowed_token_count.is_some()
                    {
                        existing.shadowed_token_count = older_entry.shadowed_token_count;
                    }
                    if existing.shadowed_range.is_none() && older_entry.shadowed_range.is_some() {
                        existing.shadowed_range = older_entry.shadowed_range;
                    }
                    if let Some(older_checkpoint) = older_entry.checkpoint_seq {
                        existing.checkpoint_seq = Some(
                            existing
                                .checkpoint_seq
                                .map_or(older_checkpoint, |current| current.max(older_checkpoint)),
                        );
                    }
                    if existing.end_seq.is_none()
                        && let Some(older_end) = older_entry.end_seq
                    {
                        existing.end_seq = Some(older_end);
                        if matches!(existing.status, HostCompactionStatus::Running) {
                            existing.status = older_entry.status.clone();
                        }
                    }
                    existing.anchor_seq = compute_compaction_anchor_seq(existing);
                })
                .or_insert(older_entry);
        }
        self.evict_compactions();
    }

    fn evict_compactions(&mut self) {
        while self.compactions.len() > MAX_TRACKED_COMPACTIONS {
            let victim = self
                .compactions
                .iter()
                .min_by(|(id_a, entry_a), (id_b, entry_b)| {
                    entry_a
                        .anchor_seq
                        .cmp(&entry_b.anchor_seq)
                        .then_with(|| id_a.cmp(id_b))
                })
                .map(|(id, _)| id.clone());
            let Some(victim) = victim else {
                break;
            };
            self.compactions.remove(&victim);
        }
    }

    fn apply_image_offload(&mut self, targets: Vec<(i64, Vec<usize>)>) {
        for (target_seq, indexes) in targets {
            let entry = self.offloaded_images.entry(target_seq).or_default();
            for index in indexes {
                if entry.len() >= MAX_OFFLOADED_IMAGES_PER_SEQ {
                    break;
                }
                entry.insert(index);
            }
        }
        self.evict_offloaded_images();
    }

    fn merge_older_offloaded_images(&mut self, older: BTreeMap<i64, BTreeSet<usize>>) {
        for (target_seq, indexes) in older {
            let entry = self.offloaded_images.entry(target_seq).or_default();
            for index in indexes {
                if entry.len() >= MAX_OFFLOADED_IMAGES_PER_SEQ {
                    break;
                }
                entry.insert(index);
            }
        }
        self.evict_offloaded_images();
    }

    fn evict_offloaded_images(&mut self) {
        while self.offloaded_images.len() > MAX_OFFLOADED_IMAGE_SEQS {
            self.offloaded_images.pop_first();
        }
    }

    fn evict_user_attachments(&mut self) {
        while self.user_attachments.len() > MAX_TRACKED_USER_ATTACHMENTS {
            let Some(victim) = self
                .user_attachments
                .iter()
                .min_by(|(a_id, a), (b_id, b)| a.seq.cmp(&b.seq).then_with(|| a_id.cmp(b_id)))
                .map(|(id, _)| id.clone())
            else {
                break;
            };
            self.user_attachments.remove(&victim);
        }
    }

    fn apply_message(
        &mut self,
        seq: i64,
        step: StepContext,
        surface: SurfaceOp,
        item: Option<TimelineItem>,
        attachments: Vec<HostUserAttachment>,
    ) {
        self.note_step_opt(step.turn, step.step);
        let item_turn = step.turn.or(self.current_turn);
        // `surfaceOp: replace` only replaces model-side context; never delete
        // earlier human-visible conversation history or tool outputs.
        if let Some(TimelineItem::User { id, .. }) = item.as_ref()
            && !attachments.is_empty()
        {
            self.user_attachments
                .insert(id.clone(), TrackedUserAttachments { seq, attachments });
            self.evict_user_attachments();
        }
        self.insert_message(seq, item_turn, item);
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
        step: StepContext,
        surface: SurfaceOp,
        call_id: &str,
        execution: ExecutionState,
        output: SharedText,
    ) {
        self.note_step_opt(step.turn, step.step);
        // A `surfaceOp: replace` tool result (e.g. `tool-result-pruner`) only
        // shrinks model-side context. Preserve any already-projected
        // human-visible output; only fall back to the replacement when no prior
        // output exists in the visible window.
        if let Some(call) = self.tool_mut(call_id) {
            if matches!(surface, SurfaceOp::Replace) && call.output.is_some() {
                return;
            }
            call.execution = execution;
            call.output = Some(output);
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

    fn insert_message(&mut self, seq: i64, turn: Option<u32>, item: Option<TimelineItem>) {
        let Some(item) = item else {
            return;
        };
        if let Some(index) = self.message_positions.get(&item.stable_id()).copied() {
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

    fn drop_evicted_item(
        &mut self,
        item: TimelineItem,
        live_approvals: Option<&mut BTreeMap<String, ApprovalRequest>>,
    ) {
        match item {
            TimelineItem::Tool(call) => {
                let call_id = call.key.call_id;
                self.audits.remove(&call_id);
                if let Some(live_approvals) = live_approvals {
                    live_approvals.retain(|_, request| {
                        request.request.get("callId").and_then(Value::as_str)
                            != Some(call_id.as_str())
                    });
                }
            }
            TimelineItem::User { id, .. } => {
                self.user_attachments.remove(&id);
            }
            TimelineItem::Model { .. } | TimelineItem::Command(_) | TimelineItem::Compaction(_) => {
            }
        }
    }

    fn evict(&mut self, live_approvals: &mut BTreeMap<String, ApprovalRequest>) {
        if self.items.len() <= self.visible_item_limit {
            return;
        }
        let removed = self
            .items
            .drain(..self.items.len() - self.visible_item_limit)
            .collect::<Vec<_>>();
        self.evicted_older_history = true;
        for entry in removed {
            self.drop_evicted_item(entry.item, Some(live_approvals));
        }
        self.rebuild_indexes();
    }

    /// Merge a projected older page before the current visible items without
    /// disturbing active turn/execution state, live streaming, or newer items.
    fn prepend_older_state(
        &mut self,
        older: Self,
        live_approvals: &BTreeMap<String, ApprovalRequest>,
    ) -> usize {
        let mut older_items = Vec::with_capacity(older.items.len());
        let mut new_call_ids = Vec::new();
        for mut entry in older.items {
            match &mut entry.item {
                TimelineItem::Tool(call) => {
                    let call_id = call.key.call_id.clone();
                    if self.tool_positions.contains_key(&call_id) {
                        continue;
                    }
                    // If a result or approval audit for this tool call landed in
                    // the newer window before the tool/call itself was paged in,
                    // preserve the newer result/audit state.
                    if let Some(audit) = older.audits.get(&call_id) {
                        self.audits
                            .entry(call_id.clone())
                            .or_insert_with(|| audit.clone());
                    }
                    new_call_ids.push(call_id);
                    older_items.push(entry);
                }
                item => {
                    if self.message_positions.contains_key(&item.stable_id()) {
                        continue;
                    }
                    if let TimelineItem::User { id, .. } = item
                        && let Some(tracked) = older.user_attachments.get(id)
                    {
                        self.user_attachments
                            .entry(id.clone())
                            .or_insert_with(|| tracked.clone());
                    }
                    older_items.push(entry);
                }
            }
        }

        // Merge older durable job records without overwriting newer entries.
        for (job_id, older_job) in older.durable_jobs {
            self.durable_jobs
                .entry(job_id)
                .and_modify(|existing| {
                    if existing.owner.is_none() {
                        existing.owner.clone_from(&older_job.owner);
                    }
                    if existing.tool_call.is_none() {
                        existing.tool_call.clone_from(&older_job.tool_call);
                    }
                })
                .or_insert(older_job);
        }
        self.evict_durable_jobs();
        // Merge older standalone approval audits without overwriting newer decisions.
        for (id, outcome) in older.standalone_decided {
            if let Some(existing) = self.standalone_audits.get_mut(&id) {
                if existing.outcome.is_none() {
                    existing.outcome = Some(outcome);
                }
            } else if !self.standalone_decided.contains_key(&id) {
                self.record_standalone_decided(id, outcome);
            }
        }
        for (id, mut older_audit) in older.standalone_audits {
            if let Some(outcome) = self.standalone_decided.get(&id)
                && older_audit.outcome.is_none()
            {
                older_audit.outcome = Some(outcome.clone());
            }
            self.standalone_audits.entry(id).or_insert(older_audit);
        }
        self.evict_standalone_audits();
        for (turn, seq) in older.turn_checkpoints {
            self.turn_checkpoints.entry(turn).or_insert(seq);
        }
        self.merge_older_commands(older.commands);
        self.merge_older_compactions(older.compactions);
        self.merge_older_offloaded_images(older.offloaded_images);

        let mut inserted = older_items.len();
        if inserted > 0 {
            let new_total = self.items.len().saturating_add(inserted);
            // Expand the window budget to accommodate explicitly requested
            // history up to `MAX_VISIBLE_ITEM_LIMIT`.
            self.visible_item_limit = self
                .visible_item_limit
                .max(new_total)
                .min(MAX_VISIBLE_ITEM_LIMIT);
            older_items.append(&mut self.items);
            self.items = older_items;
            if self.items.len() > self.visible_item_limit {
                let overflow = self.items.len() - self.visible_item_limit;
                inserted = inserted.saturating_sub(overflow);
                let removed = self.items.drain(..overflow).collect::<Vec<_>>();
                self.evicted_older_history = true;
                for entry in removed {
                    self.drop_evicted_item(entry.item, None);
                }
            }
            self.evict_user_attachments();
            self.rebuild_indexes();
            for call_id in new_call_ids {
                self.recompute_approval(&call_id, live_approvals);
            }
        }
        inserted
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

/// Suppress error-free `/permission <preset>` switch commands that are already
/// reflected by the Permission Preset selector (matching `dsh-client-ui-chat`),
/// while preserving no-arg `/permission` queries and any `/permission` `Error`.
pub(super) fn should_project_command_entry(entry: &HostCommandEntry) -> bool {
    !(entry.name == "permission"
        && entry
            .args
            .as_deref()
            .is_some_and(|args| !args.trim().is_empty())
        && !matches!(entry.status, HostCommandStatus::Error { .. }))
}

struct OutOfTurnItem {
    anchor_seq: i64,
    kind_rank: u8,
    sort_id: String,
    item: TimelineItem,
}

/// Interleave visible durable slash-command and compaction entries into the
/// timeline at their chronological `anchor_seq` boundaries without attributing
/// them to any conversation [`TurnSpan`] or splitting a Turn's contiguous item range.
fn interleave_out_of_turn_items(
    items: &[SourcedItem],
    base_turns: Vec<TurnSpan>,
    commands: &[HostCommandEntry],
    compactions: &[HostCompactionEntry],
) -> (Vec<TimelineItem>, Vec<TurnSpan>) {
    if commands.is_empty() && compactions.is_empty() {
        return (
            items.iter().map(|entry| entry.item.clone()).collect(),
            base_turns,
        );
    }

    let mut extras = Vec::with_capacity(commands.len() + compactions.len());
    for entry in commands {
        extras.push(OutOfTurnItem {
            anchor_seq: entry.anchor_seq,
            kind_rank: 0,
            sort_id: entry.command_id.clone(),
            item: TimelineItem::Command(CommandProjection::from_host_entry(entry)),
        });
    }
    for entry in compactions {
        extras.push(OutOfTurnItem {
            anchor_seq: entry.anchor_seq,
            kind_rank: 1,
            sort_id: entry.compaction_id.clone(),
            item: TimelineItem::Compaction(CompactionProjection::from_host_entry(entry)),
        });
    }
    extras.sort_by(|a, b| {
        a.anchor_seq
            .cmp(&b.anchor_seq)
            .then_with(|| a.kind_rank.cmp(&b.kind_rank))
            .then_with(|| a.sort_id.cmp(&b.sort_id))
    });

    let mut out_items = Vec::with_capacity(items.len() + extras.len());
    let mut out_turns = Vec::with_capacity(base_turns.len());
    let mut extra_idx = 0;
    let mut item_cursor = 0;

    let emit_extras_before =
        |seq: i64, extra_idx: &mut usize, out_items: &mut Vec<TimelineItem>| {
            while *extra_idx < extras.len() && extras[*extra_idx].anchor_seq < seq {
                out_items.push(extras[*extra_idx].item.clone());
                *extra_idx += 1;
            }
        };

    for span in base_turns {
        let start = span.start.min(items.len());
        while item_cursor < start {
            emit_extras_before(items[item_cursor].seq, &mut extra_idx, &mut out_items);
            out_items.push(items[item_cursor].item.clone());
            item_cursor += 1;
        }
        let end = start.saturating_add(span.len).min(items.len());
        let len = end.saturating_sub(start);
        if len == 0 {
            continue;
        }
        emit_extras_before(items[start].seq, &mut extra_idx, &mut out_items);
        let new_start = out_items.len();
        for entry in &items[start..end] {
            out_items.push(entry.item.clone());
        }
        out_turns.push(TurnSpan {
            number: span.number,
            start: new_start,
            len,
        });
        item_cursor = end;
    }

    while item_cursor < items.len() {
        emit_extras_before(items[item_cursor].seq, &mut extra_idx, &mut out_items);
        out_items.push(items[item_cursor].item.clone());
        item_cursor += 1;
    }

    while extra_idx < extras.len() {
        out_items.push(extras[extra_idx].item.clone());
        extra_idx += 1;
    }

    (out_items, out_turns)
}

fn compute_compaction_anchor_seq(entry: &HostCompactionEntry) -> i64 {
    entry
        .checkpoint_seq
        .or(entry.start_seq)
        .or(entry.summary_seq)
        .or(entry.end_seq)
        .unwrap_or(entry.anchor_seq)
}

#[derive(Clone)]
struct ApprovalAudit {
    id: String,
    tool_name: String,
    reason: Option<SharedText>,
    outcome: Option<String>,
    ambiguous: bool,
}

#[derive(Clone)]
struct StandaloneApprovalAudit {
    id: String,
    seq: i64,
    tool_name: String,
    reason: Option<SharedText>,
    raw_reason: Option<String>,
    outcome: Option<String>,
}

struct ResolvedStandaloneAudit {
    tool_name: String,
    raw_reason: Option<String>,
    outcome: String,
}

#[derive(Clone, Copy)]
struct StepContext {
    turn: Option<u32>,
    step: Option<u32>,
}

#[derive(Clone, Copy)]
enum SurfaceOp {
    Append,
    Replace,
}

enum DomainEvent {
    Ignored,
    Title(String),
    ModelSelected(ModelSelection),
    TurnStart {
        turn: u32,
    },
    TurnEnd {
        seq: i64,
        turn: u32,
        execution: ExecutionState,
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
        attachments: Vec<HostUserAttachment>,
    },
    ToolCall {
        seq: i64,
        turn: Option<u32>,
        step: Option<u32>,
        call: ToolCallProjection,
    },
    ToolResult {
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
    StandaloneApprovalAsked {
        seq: i64,
        id: String,
        tool_name: String,
        reason: Option<String>,
    },
    ApprovalDecided {
        id: String,
        outcome: String,
    },
    JobRegistered(Box<JobRegisteredEvent>),
    JobSettled(Box<JobSettledEvent>),
    CommandRun(CommandRunEvent),
    CommandDone(CommandDoneEvent),
    CompactionStart(CompactionStartEvent),
    CompactionSummary(CompactionSummaryEvent),
    CompactionCheckpoint(CompactionCheckpointEvent),
    CompactionEnd(CompactionEndEvent),
    CompactionPrune,
    ImageOffload(Vec<(i64, Vec<usize>)>),
}

struct CompactionStartEvent {
    seq: i64,
    compaction_id: String,
    source_command_id: Option<String>,
    turn: Option<i64>,
}

struct CompactionSummaryEvent {
    seq: i64,
    compaction_id: String,
    source_command_id: Option<String>,
    summary: Option<String>,
    shadowed_item_count: Option<usize>,
    shadowed_token_count: Option<i64>,
    shadowed_range: Option<(i64, i64)>,
}

struct CompactionCheckpointEvent {
    seq: i64,
    compaction_id: String,
    source_command_id: Option<String>,
}

struct CompactionEndEvent {
    seq: i64,
    compaction_id: String,
    source_command_id: Option<String>,
    turn: Option<i64>,
    error: Option<String>,
}

struct CommandRunEvent {
    seq: i64,
    command_id: String,
    name: String,
    args: Option<String>,
}

struct CommandDoneEvent {
    seq: i64,
    command_id: String,
    status: HostCommandStatus,
}

struct JobRegisteredEvent {
    seq: i64,
    job_id: String,
    owner: Option<String>,
    kind: String,
    label: String,
    started_at: u64,
    tool_call: Option<JobToolCallRef>,
}

struct JobSettledEvent {
    seq: i64,
    job_id: String,
    owner: Option<String>,
    kind: String,
    label: String,
    started_at: u64,
    finished_at: u64,
    status: JobStatus,
    cause: JobSettleCause,
    producer_reported: bool,
    detail: Option<String>,
    tool_call: Option<JobToolCallRef>,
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
        Some("user/message") => parse_user_message(event),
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
                attachments: Vec::new(),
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
        Some("approval/asked") => parse_approval_asked(event),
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
        Some("job/registered") => parse_job_registered(event),
        Some("job/settled") => parse_job_settled(event),
        Some("command/run") => parse_command_run(event),
        Some("command/done") => parse_command_done(event),
        Some("compaction/start") => parse_compaction_start(event),
        Some("compaction/summary") => parse_compaction_summary(event),
        Some("compaction/end") => parse_compaction_end(event),
        Some("compaction/prune") => parse_compaction_prune(event),
        Some("image/offload") => parse_image_offload(event),
        _ => Ok(DomainEvent::Ignored),
    }
}

fn parse_user_message(event: &Value) -> ClientResult<DomainEvent> {
    let seq = event_seq(event)?;
    let surface = surface_op(event)?;
    let data = event
        .get("data")
        .ok_or(ClientError::Protocol("User message omitted its payload"))?;
    if data.pointer("/source/kind").and_then(Value::as_str) == Some("compact-checkpoint") {
        let Some(compaction_id) = data
            .pointer("/source/compactionId")
            .and_then(Value::as_str)
            .map(|id| sanitize_plain_text(id, MAX_COMPACTION_ID_BYTES))
            .filter(|id| !id.is_empty())
        else {
            return Ok(DomainEvent::Ignored);
        };
        let source_command_id = data
            .pointer("/source/sourceCommandId")
            .and_then(Value::as_str)
            .map(|id| sanitize_plain_text(id, MAX_COMMAND_ID_BYTES))
            .filter(|id| !id.is_empty());
        return Ok(DomainEvent::CompactionCheckpoint(
            CompactionCheckpointEvent {
                seq,
                compaction_id,
                source_command_id,
            },
        ));
    }
    let (item, attachments) = human_message(data)?;
    Ok(DomainEvent::Message {
        seq,
        turn: None,
        step: None,
        surface,
        item,
        attachments,
    })
}

fn parse_compaction_id(data: &Value) -> Option<String> {
    data.get("compactionId")
        .and_then(Value::as_str)
        .map(|id| sanitize_plain_text(id, MAX_COMPACTION_ID_BYTES))
        .filter(|id| !id.is_empty())
}

fn parse_compaction_source_command_id(data: &Value) -> Option<String> {
    data.get("sourceCommandId")
        .and_then(Value::as_str)
        .map(|id| sanitize_plain_text(id, MAX_COMMAND_ID_BYTES))
        .filter(|id| !id.is_empty())
}

fn parse_compaction_turn(data: &Value) -> Option<i64> {
    data.get("turn")
        .and_then(Value::as_i64)
        .filter(|turn| *turn >= 0)
}

fn parse_shadowed_range(data: &Value) -> Option<(i64, i64)> {
    let range = data.get("shadowedRange")?.as_object()?;
    let start = range
        .get("start")
        .and_then(Value::as_i64)
        .filter(|seq| *seq >= 0)?;
    let end = range
        .get("end")
        .and_then(Value::as_i64)
        .filter(|seq| *seq >= 0)?;
    Some((start, end))
}

fn parse_shadowed_item_count(data: &Value) -> Option<usize> {
    data.get("shadowedSeqs")
        .and_then(Value::as_array)
        .map(|seqs| {
            seqs.iter()
                .filter(|value| value.as_i64().is_some_and(|seq| seq >= 0))
                .count()
        })
}

fn parse_shadowed_token_count(data: &Value) -> Option<i64> {
    data.get("shadowedTokenCount")
        .and_then(Value::as_i64)
        .filter(|tokens| *tokens >= 0)
}

fn extract_compaction_summary(data: &Value) -> Option<String> {
    let raw = match data.get("summary")? {
        Value::Array(blocks) => {
            let mut text = String::new();
            for block in blocks {
                if block.get("type").and_then(Value::as_str) != Some("text") {
                    continue;
                }
                let Some(part) = block.get("text").and_then(Value::as_str) else {
                    continue;
                };
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(part);
            }
            text
        }
        Value::String(text) => text.clone(),
        _ => return None,
    };
    let sanitized = sanitize_multiline_text(&raw, MAX_COMPACTION_SUMMARY_BYTES);
    (!sanitized.is_empty()).then_some(sanitized)
}

fn parse_compaction_start(event: &Value) -> ClientResult<DomainEvent> {
    let seq = event_seq(event)?;
    let Some(data) = event.get("data").filter(|value| value.is_object()) else {
        return Ok(DomainEvent::Ignored);
    };
    let Some(compaction_id) = parse_compaction_id(data) else {
        return Ok(DomainEvent::Ignored);
    };
    Ok(DomainEvent::CompactionStart(CompactionStartEvent {
        seq,
        compaction_id,
        source_command_id: parse_compaction_source_command_id(data),
        turn: parse_compaction_turn(data),
    }))
}

fn parse_compaction_summary(event: &Value) -> ClientResult<DomainEvent> {
    let seq = event_seq(event)?;
    let Some(data) = event.get("data").filter(|value| value.is_object()) else {
        return Ok(DomainEvent::Ignored);
    };
    let Some(compaction_id) = parse_compaction_id(data) else {
        return Ok(DomainEvent::Ignored);
    };
    Ok(DomainEvent::CompactionSummary(CompactionSummaryEvent {
        seq,
        compaction_id,
        source_command_id: parse_compaction_source_command_id(data),
        summary: extract_compaction_summary(data),
        shadowed_item_count: parse_shadowed_item_count(data),
        shadowed_token_count: parse_shadowed_token_count(data),
        shadowed_range: parse_shadowed_range(data),
    }))
}

fn parse_compaction_end(event: &Value) -> ClientResult<DomainEvent> {
    let seq = event_seq(event)?;
    let Some(data) = event.get("data").filter(|value| value.is_object()) else {
        return Ok(DomainEvent::Ignored);
    };
    let Some(compaction_id) = parse_compaction_id(data) else {
        return Ok(DomainEvent::Ignored);
    };
    let error = data
        .get("error")
        .filter(|value| !matches!(value, Value::Null | Value::Bool(false)))
        .map(|value| {
            value
                .as_str()
                .or_else(|| value.get("message").and_then(Value::as_str))
                .map_or_default(|raw| sanitize_multiline_text(raw, MAX_COMPACTION_ERROR_BYTES))
        });
    Ok(DomainEvent::CompactionEnd(CompactionEndEvent {
        seq,
        compaction_id,
        source_command_id: parse_compaction_source_command_id(data),
        turn: parse_compaction_turn(data),
        error,
    }))
}

fn parse_compaction_prune(event: &Value) -> ClientResult<DomainEvent> {
    let _seq = event_seq(event)?;
    if !event.get("data").is_some_and(Value::is_object) {
        return Ok(DomainEvent::Ignored);
    }
    Ok(DomainEvent::CompactionPrune)
}

fn parse_image_offload(event: &Value) -> ClientResult<DomainEvent> {
    let _seq = event_seq(event)?;
    let Some(data) = event.get("data").filter(|value| value.is_object()) else {
        return Ok(DomainEvent::Ignored);
    };
    let Some(raw_targets) = data.get("targets").and_then(Value::as_array) else {
        return Ok(DomainEvent::Ignored);
    };
    let mut targets = Vec::new();
    for raw_target in raw_targets {
        let Some(target) = raw_target.as_object() else {
            continue;
        };
        let Some(target_seq) = target
            .get("seq")
            .and_then(Value::as_i64)
            .filter(|seq| *seq >= 0)
        else {
            continue;
        };
        let Some(raw_indexes) = target.get("imageIndexes").and_then(Value::as_array) else {
            continue;
        };
        let mut indexes = Vec::new();
        for raw_index in raw_indexes {
            if indexes.len() >= MAX_OFFLOADED_IMAGES_PER_SEQ {
                break;
            }
            if let Some(index) = raw_index
                .as_u64()
                .and_then(|value| usize::try_from(value).ok())
            {
                indexes.push(index);
            }
        }
        if !indexes.is_empty() {
            targets.push((target_seq, indexes));
        }
    }
    Ok(DomainEvent::ImageOffload(targets))
}

fn parse_command_run(event: &Value) -> ClientResult<DomainEvent> {
    let seq = event_seq(event)?;
    let Some(data) = event.get("data").filter(|value| value.is_object()) else {
        return Ok(DomainEvent::Ignored);
    };
    let Some(command_id) = data
        .get("commandId")
        .and_then(Value::as_str)
        .map(|id| sanitize_plain_text(id, MAX_COMMAND_ID_BYTES))
        .filter(|id| !id.is_empty())
    else {
        return Ok(DomainEvent::Ignored);
    };
    let Some(name) = data
        .get("name")
        .and_then(Value::as_str)
        .map(|name| sanitize_plain_text(name, MAX_COMMAND_NAME_BYTES))
        .filter(|name| !name.is_empty())
    else {
        return Ok(DomainEvent::Ignored);
    };
    let args = data
        .get("args")
        .and_then(Value::as_str)
        .map(|raw| sanitize_plain_text(raw, MAX_COMMAND_ARGS_BYTES))
        .filter(|raw| !raw.is_empty());
    Ok(DomainEvent::CommandRun(CommandRunEvent {
        seq,
        command_id,
        name,
        args,
    }))
}

fn parse_command_done(event: &Value) -> ClientResult<DomainEvent> {
    let seq = event_seq(event)?;
    let Some(data) = event.get("data").filter(|value| value.is_object()) else {
        return Ok(DomainEvent::Ignored);
    };
    let Some(command_id) = data
        .get("commandId")
        .and_then(Value::as_str)
        .map(|id| sanitize_plain_text(id, MAX_COMMAND_ID_BYTES))
        .filter(|id| !id.is_empty())
    else {
        return Ok(DomainEvent::Ignored);
    };
    let Some(kind) = data.get("kind").and_then(Value::as_str) else {
        return Ok(DomainEvent::Ignored);
    };
    let text = data
        .get("text")
        .and_then(Value::as_str)
        .map(|raw| sanitize_multiline_text(raw, MAX_COMMAND_TEXT_BYTES))
        .filter(|raw| !raw.is_empty());
    let source_event_seq = data
        .get("sourceEventSeq")
        .and_then(Value::as_i64)
        .filter(|seq| *seq >= 0);
    let status = match kind {
        "success" => HostCommandStatus::Success {
            text,
            source_event_seq,
        },
        "error" => HostCommandStatus::Error {
            text: text.unwrap_or_default(),
        },
        _ => return Ok(DomainEvent::Ignored),
    };
    Ok(DomainEvent::CommandDone(CommandDoneEvent {
        seq,
        command_id,
        status,
    }))
}

fn parse_approval_asked(event: &Value) -> ClientResult<DomainEvent> {
    let data = event.get("data").ok_or(ClientError::Protocol(
        "Approval request omitted its payload",
    ))?;
    let id = required_string(data, "id", "Approval request omitted its id")?.to_owned();
    let tool_name =
        required_string(data, "toolName", "Approval request omitted its tool name")?.to_owned();
    let reason = optional_string(data, "reason", "Approval reason was not text")?;
    let call_id = optional_string(data, "callId", "Approval callId was not text")?
        .filter(|id| !id.is_empty());
    match call_id {
        Some(call_id) => Ok(DomainEvent::ApprovalAsked {
            id,
            call_id,
            tool_name,
            reason: reason.map(Into::into),
        }),
        None => Ok(DomainEvent::StandaloneApprovalAsked {
            seq: event_seq(event)?,
            id,
            tool_name,
            reason,
        }),
    }
}

fn parse_job_tool_call(data: &Value) -> ClientResult<Option<JobToolCallRef>> {
    let Some(value) = data.get("toolCall").filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    if !value.is_object() {
        return Err(ClientError::Protocol("Job toolCall was not an object"));
    }
    let call_id = required_string(value, "callId", "Job toolCall omitted callId")?.to_owned();
    let root_call_id =
        optional_string(value, "rootCallId", "Job toolCall rootCallId was not text")?
            .filter(|id| !id.is_empty())
            .unwrap_or_else(|| call_id.clone());
    Ok(Some(JobToolCallRef {
        call_id,
        root_call_id,
    }))
}

fn parse_job_registered(event: &Value) -> ClientResult<DomainEvent> {
    let data = event.get("data").ok_or(ClientError::Protocol(
        "Job registered event omitted its payload",
    ))?;
    Ok(DomainEvent::JobRegistered(Box::new(JobRegisteredEvent {
        seq: event_seq(event)?,
        job_id: required_string(data, "jobId", "Job registered event omitted jobId")?.to_owned(),
        owner: optional_string(data, "owner", "Job registered owner was not text")?
            .filter(|owner| !owner.is_empty()),
        kind: required_string(data, "kind", "Job registered event omitted kind")?.to_owned(),
        label: required_string(data, "label", "Job registered event omitted label")?.to_owned(),
        started_at: required_u64(data, "startedAt", "Job registered event omitted startedAt")?,
        tool_call: parse_job_tool_call(data)?,
    })))
}

fn parse_job_settled(event: &Value) -> ClientResult<DomainEvent> {
    let data = event.get("data").ok_or(ClientError::Protocol(
        "Job settled event omitted its payload",
    ))?;
    let status = parse_job_status(required_string(
        data,
        "status",
        "Job settled event omitted status",
    )?)?;
    if !status.is_terminal() {
        return Err(ClientError::Protocol(
            "Job settled event carried a non-terminal status",
        ));
    }
    let cause = match required_string(data, "cause", "Job settled event omitted cause")? {
        "producer" => JobSettleCause::Producer,
        "kill" => JobSettleCause::Kill,
        "teardown" => JobSettleCause::Teardown,
        _ => return Err(ClientError::Protocol("Job settled event had unknown cause")),
    };
    let producer_reported = data
        .get("producerReported")
        .and_then(Value::as_bool)
        .ok_or(ClientError::Protocol(
            "Job settled event omitted producerReported",
        ))?;
    Ok(DomainEvent::JobSettled(Box::new(JobSettledEvent {
        seq: event_seq(event)?,
        job_id: required_string(data, "jobId", "Job settled event omitted jobId")?.to_owned(),
        owner: optional_string(data, "owner", "Job settled owner was not text")?
            .filter(|owner| !owner.is_empty()),
        kind: required_string(data, "kind", "Job settled event omitted kind")?.to_owned(),
        label: required_string(data, "label", "Job settled event omitted label")?.to_owned(),
        started_at: required_u64(data, "startedAt", "Job settled event omitted startedAt")?,
        finished_at: required_u64(data, "finishedAt", "Job settled event omitted finishedAt")?,
        status,
        cause,
        producer_reported,
        detail: optional_string(data, "detail", "Job settled detail was not text")?,
        tool_call: parse_job_tool_call(data)?,
    })))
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
    let seq = event_seq(event)?;
    Ok(DomainEvent::TurnEnd {
        seq,
        turn: required_event_turn(event, "Turn end omitted its turn")?,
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
    let _seq = event_seq(event)?;
    Ok(DomainEvent::ToolResult {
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

fn sanitize_plain_text(text: &str, max_bytes: usize) -> String {
    let mut normalized = String::new();
    for part in text.split(|ch: char| ch.is_whitespace() || ch.is_control()) {
        if part.is_empty() {
            continue;
        }
        if !normalized.is_empty() {
            normalized.push(' ');
        }
        normalized.push_str(part);
    }
    if normalized.len() <= max_bytes {
        return normalized;
    }
    let mut boundary = max_bytes;
    while !normalized.is_char_boundary(boundary) {
        boundary -= 1;
    }
    normalized.truncate(boundary);
    normalized.push('…');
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

fn extract_standalone_tool_name(request: &Value) -> String {
    request
        .get("toolName")
        .and_then(Value::as_str)
        .map(|name| sanitize_plain_text(name, MAX_STANDALONE_TOOL_NAME_BYTES))
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Host approval".to_owned())
}

fn extract_standalone_raw_reason(request: &Value) -> Option<String> {
    request
        .get("reason")
        .and_then(Value::as_str)
        .map(|text| sanitize_plain_text(text, MAX_STANDALONE_REASON_BYTES))
        .filter(|text| !text.is_empty())
}

fn extract_standalone_display_reason(request: &Value) -> Option<String> {
    if let Some(display) = request.get("displayReason").and_then(Value::as_object) {
        if let Some(en) = display
            .get("en")
            .and_then(Value::as_str)
            .map(|text| sanitize_plain_text(text, MAX_STANDALONE_REASON_BYTES))
            .filter(|text| !text.is_empty())
        {
            return Some(en);
        }
        let mut keys: Vec<&str> = display.keys().map(String::as_str).collect();
        keys.sort_unstable();
        for key in keys {
            if let Some(text) = display
                .get(key)
                .and_then(Value::as_str)
                .map(|text| sanitize_plain_text(text, MAX_STANDALONE_REASON_BYTES))
                .filter(|text| !text.is_empty())
            {
                return Some(text);
            }
        }
    }
    extract_standalone_raw_reason(request)
}

fn surface_op(event: &Value) -> ClientResult<SurfaceOp> {
    match event.get("surfaceOp") {
        Some(Value::String(operation)) if operation == "append" => Ok(SurfaceOp::Append),
        Some(Value::Object(operation))
            if operation.get("op").and_then(Value::as_str) == Some("replace") =>
        {
            // `startSeq`/`endSeq` address positions on the model-side surface;
            // a later compaction replacing a high-seq checkpoint legitimately
            // produces `startSeq > endSeq`, so validate both as non-negative
            // integers without enforcing monotonic ordering.
            let _start = operation
                .get("startSeq")
                .and_then(Value::as_i64)
                .filter(|seq| *seq >= 0)
                .ok_or(ClientError::Protocol(
                    "Surface replacement omitted valid startSeq",
                ))?;
            let _end = operation
                .get("endSeq")
                .and_then(Value::as_i64)
                .filter(|seq| *seq >= 0)
                .ok_or(ClientError::Protocol(
                    "Surface replacement omitted valid endSeq",
                ))?;
            Ok(SurfaceOp::Replace)
        }
        _ => Err(ClientError::Protocol(
            "Surface event omitted a valid surfaceOp",
        )),
    }
}

fn human_message(message: &Value) -> ClientResult<(Option<TimelineItem>, Vec<HostUserAttachment>)> {
    if message.pointer("/source/kind").and_then(Value::as_str) != Some("user") {
        return Ok((None, Vec::new()));
    }
    let id = required_string(message, "id", "User message omitted its id")?;
    let text = text_content(message)?;
    let attachments = user_message_attachment_blocks(message)?;
    if text.is_empty() && attachments.is_empty() {
        return Ok((None, Vec::new()));
    }
    Ok((
        Some(TimelineItem::User {
            id: id.to_owned(),
            text,
            attachments: Vec::new(),
        }),
        attachments,
    ))
}

fn is_safe_attachment_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_USER_ATTACHMENT_NAME_BYTES
        && !name.chars().any(|ch| {
            ch.is_control()
                || matches!(
                    ch,
                    '\u{061C}'
                        | '\u{200E}'
                        | '\u{200F}'
                        | '\u{202A}'..='\u{202E}'
                        | '\u{2066}'..='\u{2069}'
                )
        })
}

fn user_message_attachment_blocks(message: &Value) -> ClientResult<Vec<HostUserAttachment>> {
    let content = message
        .get("content")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol("Message omitted its content blocks"))?;
    let mut attachments = Vec::new();
    let mut next_image_index = 0usize;
    for block in content {
        match block.get("type").and_then(Value::as_str) {
            Some("image") => {
                let image_index = next_image_index;
                next_image_index = next_image_index.saturating_add(1);
                if attachments.len() < MAX_ATTACHMENTS_PER_USER_MESSAGE
                    && let Some(raw_attachment) = block.get("attachment")
                    && let Ok(attachment) = parse_image_attachment_ref(raw_attachment)
                    && attachment
                        .name
                        .as_deref()
                        .is_none_or(is_safe_attachment_name)
                {
                    let offloaded = block
                        .get("offloaded")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    attachments.push(HostUserAttachment::Image {
                        attachment,
                        image_index,
                        offloaded,
                    });
                }
            }
            Some("file") => {
                if attachments.len() < MAX_ATTACHMENTS_PER_USER_MESSAGE
                    && let Some(raw_attachment) = block.get("attachment")
                    && let Ok(attachment) = parse_file_attachment_ref(raw_attachment)
                    && is_safe_attachment_name(&attachment.name)
                {
                    attachments.push(HostUserAttachment::File(attachment));
                }
            }
            _ => {}
        }
    }
    Ok(attachments)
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
    fn unavailable_approval_is_stale_and_surface_replacement_preserves_history() {
        let mut replacement = assistant(4, "replacement", "replacement");
        replacement["surfaceOp"] = json!({ "op": "replace", "startSeq": 0, "endSeq": 1 });
        let mut pruned_result = tool_result(5, "call-1", "[pruned]", None);
        pruned_result["surfaceOp"] = json!({ "op": "replace", "startSeq": 3, "endSeq": 3 });
        let events = [
            user(0, "old-user", "old"),
            assistant(1, "old-model", "old"),
            tool_call(2, "call-1"),
            tool_result(3, "call-1", "old output", None),
            replacement,
            pruned_result,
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
                "user:old-user",
                "model:old-model",
                "tool:call-1",
                "model:replacement",
            ]
        );
        let call = tool(&projection, "call-1");
        assert_eq!(call.approval, ApprovalState::Stale);
        assert_eq!(call.execution, ExecutionState::Succeeded);
        assert_eq!(call.output.as_deref(), Some("old output"));
        assert!(reducer.approval_request(&call.key, 1).is_none());
        assert!(projection.items.iter().any(|item| matches!(
            item,
            TimelineItem::Model { id, markdown } if id == "replacement" && markdown.as_ref() == "replacement"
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

    fn job_registered_event(
        seq: i64,
        job_id: &str,
        owner: &str,
        label: &str,
        started_at: u64,
        tool_call: Option<(&str, &str)>,
    ) -> Value {
        let mut data = json!({
            "jobId": job_id,
            "owner": owner,
            "kind": "bash",
            "label": label,
            "startedAt": started_at,
        });
        if let Some((call_id, root_call_id)) = tool_call {
            data["toolCall"] = json!({
                "callId": call_id,
                "rootCallId": root_call_id,
            });
        }
        event(seq, "job/registered", data)
    }

    fn job_settled_event(
        seq: i64,
        job_id: &str,
        status: &str,
        cause: &str,
        detail: Option<&str>,
        tool_call: Option<(&str, &str)>,
    ) -> Value {
        let mut data = json!({
            "jobId": job_id,
            "owner": "session-1",
            "kind": "bash",
            "label": "echo hi",
            "startedAt": 2_000u64,
            "finishedAt": 2_010u64,
            "status": status,
            "cause": cause,
            "producerReported": true,
        });
        if let Some(detail) = detail {
            data["detail"] = json!(detail);
        }
        if let Some((call_id, root_call_id)) = tool_call {
            data["toolCall"] = json!({
                "callId": call_id,
                "rootCallId": root_call_id,
            });
        }
        event(seq, "job/settled", data)
    }

    fn live_job_view(
        id: &str,
        owner: Option<&str>,
        label: &str,
        status: JobStatus,
        started_at: u64,
    ) -> JobView {
        JobView {
            id: id.to_owned(),
            kind: "bash".to_owned(),
            label: label.to_owned(),
            owner: owner.map(str::to_owned),
            output_limit_bytes: None,
            status,
            progress: (!status.is_terminal()).then(|| "step 1/2".to_owned()),
            detail: status.is_terminal().then(|| "exit code: 0".to_owned()),
            started_at,
            finished_at: status.is_terminal().then_some(started_at + 500),
            output: JobOutputMeta {
                total: 120,
                earliest: 0,
                spill_paths: Vec::new(),
            },
        }
    }

    #[test]
    fn job_identity_joins_to_root_tool_call_without_duplicate_cards() {
        let mut reducer = reducer();
        let snap = snapshot(
            &[
                tool_call(1, "call-root"),
                job_registered_event(
                    2,
                    "bash-1",
                    "session-1",
                    "sleep 30",
                    1_000,
                    Some(("call-ptc-sub", "call-root")),
                ),
            ],
            2,
            None,
            false,
            false,
        );
        reducer.apply(&snap).expect("apply snapshot with job");
        reducer.apply_job_list(vec![live_job_view(
            "bash-1",
            Some("session-1"),
            "sleep 30",
            JobStatus::Running,
            1_000,
        )]);

        // Joining job/registered + live JobView MUST NOT spawn a duplicate ToolCall card.
        let projection = reducer.projection();
        assert_eq!(projection.items.len(), 1);
        assert_eq!(tool(&projection, "call-root").key.call_id, "call-root");

        let jobs = reducer.jobs_projection();
        assert_eq!(jobs.jobs.len(), 1);
        assert!(jobs.job_list_synced);
        assert_eq!(jobs.active_count(), 1);
        let root_key = ToolCallKey::new(session_key(), "call-root");
        let joined = jobs
            .job_for_tool_call(&root_key)
            .expect("job joined to root ToolCallKey");
        assert_eq!(joined.job_id, "bash-1");
        assert_eq!(joined.status, JobProjectionStatus::Running);
        assert_eq!(joined.tool_call.as_ref(), Some(&root_key));
        assert_eq!(joined.exact_call_id.as_deref(), Some("call-ptc-sub"));
        assert!(joined.in_live_registry);
        assert_eq!(
            jobs.summary_for_tool_call(&root_key).unwrap().status,
            JobProjectionStatus::Running
        );
    }

    #[test]
    fn job_fast_foreground_call_settles_without_ghost_running_or_clobbering_tool_result() {
        let mut reducer = reducer();
        let snap = snapshot(
            &[
                tool_call(1, "call-fast"),
                job_registered_event(
                    2,
                    "bash-fast",
                    "session-1",
                    "echo hi",
                    2_000,
                    Some(("call-fast", "call-fast")),
                ),
                job_settled_event(
                    3,
                    "bash-fast",
                    "completed",
                    "producer",
                    Some("exit code: 0"),
                    Some(("call-fast", "call-fast")),
                ),
                tool_result(4, "call-fast", "hi\n", None),
            ],
            4,
            None,
            false,
            false,
        );
        reducer
            .apply(&snap)
            .expect("apply fast foreground snapshot");
        // Fast foreground bash calls are removed from the live registry on sync completion.
        reducer.apply_job_list(vec![]);

        let projection = reducer.projection();
        assert_eq!(projection.items.len(), 1);
        let call = tool(&projection, "call-fast");
        assert_eq!(call.execution, ExecutionState::Succeeded);
        assert_eq!(call.output.as_deref(), Some("hi\n"));

        let jobs = reducer.jobs_projection();
        assert_eq!(jobs.active_count(), 0);
        let record = jobs.job("bash-fast").expect("settled durable job retained");
        assert_eq!(record.status, JobProjectionStatus::Completed);
        assert_eq!(record.cause, Some(JobSettleCause::Producer));
        assert_eq!(record.producer_reported, Some(true));
        assert_eq!(record.detail.as_deref(), Some("exit code: 0"));
        assert!(!record.in_live_registry);
    }

    #[test]
    fn job_unowned_live_job_projects_without_tool_call() {
        let mut reducer = reducer();
        reducer.apply_job_list(vec![live_job_view(
            "workflow-1",
            None,
            "workspace indexer",
            JobStatus::Running,
            3_000,
        )]);

        let jobs = reducer.jobs_projection();
        assert_eq!(jobs.jobs.len(), 1);
        assert_eq!(jobs.jobs[0].job_id, "workflow-1");
        assert_eq!(jobs.jobs[0].owner, None);
        assert_eq!(jobs.jobs[0].tool_call, None);
        assert_eq!(jobs.jobs[0].status, JobProjectionStatus::Running);
    }

    #[test]
    fn job_post_restart_unsettled_record_projects_unknown_never_running() {
        let mut reducer = reducer();
        let snap = snapshot(
            &[
                tool_call(1, "call-lost"),
                job_registered_event(
                    2,
                    "bash-lost",
                    "session-1",
                    "sleep 300",
                    4_000,
                    Some(("call-lost", "call-lost")),
                ),
            ],
            2,
            None,
            false,
            false,
        );
        reducer.apply(&snap).expect("apply post-restart snapshot");
        // Before job/list syncs, never fabricate Running.
        assert_eq!(
            reducer.jobs_projection().job("bash-lost").unwrap().status,
            JobProjectionStatus::Unknown
        );
        // After job/list syncs empty (Host restarted), status stays honestly Unknown.
        reducer.apply_job_list(vec![]);
        let jobs = reducer.jobs_projection();
        assert!(jobs.job_list_synced);
        let lost = jobs.job("bash-lost").expect("lost job present");
        assert_eq!(lost.status, JobProjectionStatus::Unknown);
        assert!(!lost.status.is_active());
        assert!(!lost.status.is_stoppable());
        assert!(!lost.in_live_registry);
    }

    #[test]
    fn job_kill_optimism_transitions_running_to_stopping_and_settles_to_killed() {
        let mut reducer = reducer();
        reducer.apply_job_list(vec![live_job_view(
            "bash-stop",
            Some("session-1"),
            "long task",
            JobStatus::Running,
            5_000,
        )]);

        assert!(reducer.begin_job_kill("bash-stop"));
        assert_eq!(
            reducer.jobs_projection().job("bash-stop").unwrap().status,
            JobProjectionStatus::Stopping
        );
        assert!(!reducer.begin_job_kill("bash-stop"), "already stopping");

        // Requested keeps Stopping until Host confirms terminal status.
        reducer.apply_job_kill_result("bash-stop", JobKillOutcome::Requested);
        assert_eq!(
            reducer.jobs_projection().job("bash-stop").unwrap().status,
            JobProjectionStatus::Stopping
        );

        // If a kill fails, status honestly reverts to Running.
        assert!(reducer.fail_job_kill("bash-stop"));
        assert_eq!(
            reducer.jobs_projection().job("bash-stop").unwrap().status,
            JobProjectionStatus::Running
        );

        // Re-request kill and confirm Host terminal Killed settles it.
        assert!(reducer.begin_job_kill("bash-stop"));
        reducer.apply_job_kill_result("bash-stop", JobKillOutcome::Requested);
        reducer.apply_job_list(vec![live_job_view(
            "bash-stop",
            Some("session-1"),
            "long task",
            JobStatus::Killed,
            5_000,
        )]);
        assert_eq!(
            reducer.jobs_projection().job("bash-stop").unwrap().status,
            JobProjectionStatus::Killed
        );
    }

    #[test]
    fn job_output_buffer_enforces_utf8_128kib_tail_tracks_loss_and_resumes_offset() {
        use metis::client::JobChunkChannel;

        let mut reducer = reducer();
        assert_eq!(reducer.begin_job_follow("bash-out", 1), None);

        let mut job = live_job_view(
            "bash-out",
            Some("session-1"),
            "noisy",
            JobStatus::Running,
            6_000,
        );
        job.output.spill_paths = vec!["/tmp/noisy.spill".to_owned()];
        assert!(reducer.apply_job_follow_frame(
            "bash-out",
            1,
            &JobFollowFrame::Opened { job, from: 0 },
        ));

        // Push >128 KiB of 4-byte UTF-8 characters to verify char-boundary-safe tail truncation.
        let big = "🚀".repeat(40_000); // 160_000 bytes
        let big_len = big.len() as u64;
        assert!(reducer.apply_job_follow_frame(
            "bash-out",
            1,
            &JobFollowFrame::Output {
                chunks: vec![JobChunk {
                    at: 0,
                    text: big,
                    channel: Some(JobChunkChannel::Stdout),
                    gap_before: false,
                }],
                next: big_len,
                lossy: true,
            },
        ));

        let output = reducer.job_output("bash-out").expect("output projection");
        assert!(output.following);
        assert!(output.buffered_bytes <= JOB_OUTPUT_BUFFER_BYTES);
        assert!(output.is_truncated());
        assert!(output.lossy);
        assert!(output.gap_detected);
        assert_eq!(output.next_offset, big_len);
        assert_eq!(output.spill_paths, vec!["/tmp/noisy.spill"]);
        assert!(output.chunks[0].gap_before);
        assert!(output.text().chars().all(|ch| ch == '🚀'));

        // Disconnect marks following=false and preserves next_offset for resume.
        assert!(reducer.mark_jobs_offline());
        assert!(!reducer.job_output("bash-out").unwrap().following);
        assert_eq!(
            reducer.jobs_projection().job("bash-out").unwrap().status,
            JobProjectionStatus::Offline
        );

        // Resume returns prior next_offset!
        assert_eq!(reducer.begin_job_follow("bash-out", 2), Some(big_len));
        // Unfollow clears the output buffer cleanly.
        assert!(reducer.unfollow_job_output("bash-out"));
        assert!(reducer.job_output("bash-out").is_none());
    }

    #[test]
    fn job_list_status_transitions_running_to_unknown_and_preserves_terminal() {
        let mut reducer = reducer();
        let snap = snapshot(
            &[
                tool_call(1, "call-live"),
                job_registered_event(
                    2,
                    "bash-live",
                    "session-1",
                    "long build",
                    1_000,
                    Some(("call-live", "call-live")),
                ),
            ],
            2,
            None,
            false,
            false,
        );
        reducer.apply(&snap).expect("apply snapshot");

        let mut terminal_live = live_job_view(
            "bash-done",
            None,
            "finished unowned",
            JobStatus::Completed,
            2_000,
        );
        // Simulate a stale progress string on a terminal live-only row to verify clearing.
        terminal_live.progress = Some("99%".to_owned());

        reducer.apply_job_list(vec![
            live_job_view(
                "bash-live",
                Some("session-1"),
                "long build",
                JobStatus::Running,
                1_000,
            ),
            live_job_view("bash-unowned", None, "watcher", JobStatus::Running, 1_500),
            terminal_live,
        ]);
        assert!(reducer.begin_job_kill("bash-live"));
        assert_eq!(
            reducer.jobs_projection().job("bash-live").unwrap().status,
            JobProjectionStatus::Stopping
        );
        assert_eq!(
            reducer.jobs_projection().job("bash-done").unwrap().progress,
            None
        );

        reducer.apply_job_list_status(Some("job/list stream failed".to_owned()));
        let jobs = reducer.jobs_projection();
        assert!(!jobs.job_list_synced);
        assert_eq!(
            jobs.job_list_error.as_deref(),
            Some("job/list stream failed")
        );

        let live_durable = jobs.job("bash-live").expect("durable job preserved");
        assert_eq!(live_durable.status, JobProjectionStatus::Unknown);
        assert!(!live_durable.status.is_stoppable());
        assert!(!reducer.begin_job_kill("bash-live"));

        let unowned = jobs.job("bash-unowned").expect("unowned job preserved");
        assert_eq!(unowned.status, JobProjectionStatus::Unknown);
        assert!(!unowned.status.is_stoppable());

        let done = jobs.job("bash-done").expect("terminal live job preserved");
        assert_eq!(done.status, JobProjectionStatus::Completed);
        assert_eq!(done.progress, None);
    }

    #[test]
    fn job_follow_correlates_follow_id_and_resets_buffer_when_resume_offset_clamps() {
        use metis::client::JobChunkChannel;

        let mut reducer = reducer();
        // Rapid A -> B -> A follow sequence.
        assert_eq!(reducer.begin_job_follow("job-a", 1), None);
        assert_eq!(reducer.begin_job_follow("job-b", 2), None);
        assert_eq!(reducer.begin_job_follow("job-a", 3), None);

        // Stale end and frame from follow_id=1 must NOT clobber active follow_id=3.
        assert!(!reducer.apply_job_follow_ended(
            "job-a",
            1,
            Some("cancelled old follow".to_owned()),
        ));
        assert!(!reducer.apply_job_follow_frame(
            "job-a",
            1,
            &JobFollowFrame::Output {
                chunks: vec![JobChunk {
                    at: 0,
                    text: "stale".to_owned(),
                    channel: Some(JobChunkChannel::Stdout),
                    gap_before: false,
                }],
                next: 5,
                lossy: false,
            },
        ));
        let active = reducer.job_output("job-a").expect("active follow buffer");
        assert!(active.following);
        assert!(active.error.is_none());
        assert_eq!(active.text(), "");

        // Active follow_id=3 opens and receives output.
        let view_a = live_job_view("job-a", Some("session-1"), "cmd a", JobStatus::Running, 100);
        assert!(reducer.apply_job_follow_frame(
            "job-a",
            3,
            &JobFollowFrame::Opened {
                job: view_a.clone(),
                from: 0,
            },
        ));
        assert!(reducer.apply_job_follow_frame(
            "job-a",
            3,
            &JobFollowFrame::Output {
                chunks: vec![JobChunk {
                    at: 0,
                    text: "hello\n".to_owned(),
                    channel: Some(JobChunkChannel::Stdout),
                    gap_before: false,
                }],
                next: 6,
                lossy: false,
            },
        ));
        assert_eq!(reducer.job_output("job-a").unwrap().text(), "hello\n");

        // Re-follow resumes from offset 6; if Host clamps/resets to from=0 (< 6),
        // prior chunks are cleared so incoming output does not duplicate text.
        assert_eq!(reducer.begin_job_follow("job-a", 4), Some(6));
        assert!(reducer.apply_job_follow_frame(
            "job-a",
            4,
            &JobFollowFrame::Opened {
                job: view_a,
                from: 0,
            },
        ));
        assert!(reducer.job_output("job-a").unwrap().following);
        assert_eq!(reducer.job_output("job-a").unwrap().text(), "");
        assert!(reducer.apply_job_follow_frame(
            "job-a",
            4,
            &JobFollowFrame::Output {
                chunks: vec![JobChunk {
                    at: 0,
                    text: "hello\nworld\n".to_owned(),
                    channel: Some(JobChunkChannel::Stdout),
                    gap_before: false,
                }],
                next: 12,
                lossy: false,
            },
        ));
        let resumed = reducer.job_output("job-a").unwrap();
        assert_eq!(resumed.text(), "hello\nworld\n");
        assert_eq!(resumed.buffered_bytes, 12);
        assert_eq!(resumed.next_offset, 12);
    }

    fn history_page(events: &[Value], cursor: i64, has_more: bool) -> Value {
        json!({
            "cursor": cursor,
            "hasMore": has_more,
            "records": events
                .iter()
                .map(|event| json!({ "type": "event", "event": event }))
                .collect::<Vec<_>>(),
        })
    }

    fn assert_full_three_turn_projection(reducer: &mut HostSessionReducer) {
        let projection = reducer.projection();
        assert_eq!(
            ids(&projection),
            [
                "user:user-1",
                "model:assistant-1",
                "user:user-2",
                "model:assistant-2",
                "user:user-3",
                "model:assistant-3",
                "tool:call-live",
            ]
        );
        assert_eq!(
            projection.turns.as_slice(),
            &[
                TurnSpan {
                    number: 1,
                    start: 0,
                    len: 2,
                },
                TurnSpan {
                    number: 2,
                    start: 2,
                    len: 2,
                },
                TurnSpan {
                    number: 3,
                    start: 4,
                    len: 3,
                },
            ]
        );
        // Active turn, pending live approval, and user question stay intact.
        assert_eq!(
            projection.active_turn,
            Some(ActiveTurn {
                number: 3,
                steps: 1,
            })
        );
        assert_eq!(
            tool(&projection, "call-live").approval,
            ApprovalState::Pending
        );
        assert!(reducer.has_pending_user_question());
    }

    #[test]
    fn older_history_pagination_prepends_pages_after_live_events_and_advances_before_seq() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    turn_start_at(6, 3),
                    user(7, "user-3", "third"),
                    assistant_at(8, 3, 1, "assistant-3", "reply 3"),
                ],
                8,
                Some("Long session"),
                false,
                true,
            ))
            .unwrap();

        assert!(reducer.has_older_history());
        assert_eq!(reducer.next_page_request(), Some((8, 6)));

        // Live events advance the cursor, start a tool call with a live
        // approval, and open a pending user question before the older page lands.
        reducer
            .apply(&frame(tool_call_at(9, 3, 1, "call-live")))
            .unwrap();
        reducer
            .apply(&frame(approval_asked(10, "approval-live", "call-live")))
            .unwrap();
        reducer
            .apply_host_event(live_approval("client-a", "evt-live", "call-live"))
            .unwrap();
        reducer
            .apply_host_event(live_user_question("client-a", "q-live"))
            .unwrap();
        assert_eq!(reducer.next_page_request(), Some((8, 6)));

        // Page 1 (turn 2, seqs 3..=5) arrives anchored at snapshot cutoff 8.
        let summary_1 = reducer
            .apply_older_page(&history_page(
                &[
                    turn_start_at(3, 2),
                    user(4, "user-2", "second"),
                    assistant_at(5, 2, 1, "assistant-2", "reply 2"),
                ],
                8,
                true,
            ))
            .unwrap();
        assert_eq!(
            summary_1,
            PrependedPageSummary {
                event_count: 3,
                inserted_items: 2,
                window_start: Some(3),
                has_more: true,
            }
        );
        assert_eq!(reducer.next_page_request(), Some((8, 3)));

        // Page 2 (turn 1, seqs 0..=2) completes the history.
        let summary_2 = reducer
            .apply_older_page(&history_page(
                &[
                    turn_start_at(0, 1),
                    user(1, "user-1", "first"),
                    assistant_at(2, 1, 1, "assistant-1", "reply 1"),
                ],
                8,
                false,
            ))
            .unwrap();
        assert_eq!(
            summary_2,
            PrependedPageSummary {
                event_count: 3,
                inserted_items: 2,
                window_start: Some(0),
                has_more: false,
            }
        );
        assert!(!reducer.has_older_history());
        assert_eq!(reducer.next_page_request(), None);
        assert_full_three_turn_projection(&mut reducer);
    }

    #[test]
    fn prepended_older_items_expand_visible_window_instead_of_immediately_evicting() {
        let mut reducer = reducer();
        // Start with a snapshot containing VISIBLE_ITEM_LIMIT items at seqs 50..250.
        let tail_events = (50..250_i64)
            .map(|seq| user(seq, &format!("user-{seq}"), "tail"))
            .collect::<Vec<_>>();
        reducer
            .apply(&snapshot(&tail_events, 249, None, false, true))
            .unwrap();
        assert_eq!(reducer.projection().items.len(), VISIBLE_ITEM_LIMIT);
        assert_eq!(reducer.next_page_request(), Some((249, 50)));

        // Prepend 50 older items (seqs 0..50); none of them should be evicted.
        let older_events = (0..50_i64)
            .map(|seq| user(seq, &format!("user-{seq}"), "older"))
            .collect::<Vec<_>>();
        let summary = reducer
            .apply_older_page(&history_page(&older_events, 249, false))
            .unwrap();
        assert_eq!(summary.inserted_items, 50);
        assert_eq!(summary.window_start, Some(0));
        assert!(!summary.has_more);

        let projection = reducer.projection();
        assert_eq!(projection.items.len(), VISIBLE_ITEM_LIMIT + 50);
        assert_eq!(ids(&projection).first().unwrap(), "user:user-0");
        assert_eq!(ids(&projection).last().unwrap(), "user:user-249");
        assert_eq!(
            reducer.pagination_state().visible_item_limit,
            VISIBLE_ITEM_LIMIT + 50
        );

        // Live streaming after expansion still honors the expanded budget and
        // marks `has_older_history()` once eviction occurs.
        reducer
            .apply(&frame(user(250, "user-250", "live")))
            .unwrap();
        assert_eq!(reducer.projection().items.len(), VISIBLE_ITEM_LIMIT + 50);
        assert_eq!(ids(&reducer.projection()).first().unwrap(), "user:user-1");
        assert!(reducer.has_older_history());
    }

    #[test]
    fn malformed_older_page_is_atomic_and_leaves_projection_unchanged() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[user(2, "user-2", "tail")],
                2,
                None,
                false,
                true,
            ))
            .unwrap();
        let before = reducer.projection();

        // Malformed payload in older page fails cleanly without advancing journal.
        let mut bad_user = user(1, "user-1", "bad");
        bad_user["data"]["content"][0]["text"] = json!(123);
        assert!(
            reducer
                .apply_older_page(&history_page(&[bad_user], 2, true))
                .is_err()
        );
        assert_eq!(reducer.projection(), before);
        assert_eq!(reducer.next_page_request(), Some((2, 2)));

        // Non-contiguous page also fails atomically.
        assert!(
            reducer
                .apply_older_page(&history_page(&[user(0, "user-0", "gap")], 2, false))
                .is_err()
        );
        assert_eq!(reducer.projection(), before);
        assert_eq!(reducer.next_page_request(), Some((2, 2)));
    }

    #[test]
    fn turn_checkpoints_track_durable_turn_end_seqs_across_live_and_older_pages() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    turn_start_at(4, 2),
                    user(5, "user-2", "second"),
                    assistant_at(6, 2, 1, "assistant-2", "reply 2"),
                    turn_end_at(7, 2, "completed"),
                    turn_start_at(8, 3),
                    user(9, "user-3", "third"),
                ],
                9,
                None,
                false,
                true,
            ))
            .unwrap();

        assert_eq!(reducer.turn_checkpoints().get(&2), Some(&7));
        assert_eq!(reducer.turn_checkpoints().get(&3), None);
        assert_eq!(reducer.jobs_projection().turn_checkpoints.get(&2), Some(&7));

        reducer
            .apply_older_page(&history_page(
                &[
                    turn_start_at(0, 1),
                    user(1, "user-1", "first"),
                    assistant_at(2, 1, 1, "assistant-1", "reply 1"),
                    turn_end_at(3, 1, "completed"),
                ],
                9,
                false,
            ))
            .unwrap();

        assert_eq!(reducer.turn_checkpoints().get(&1), Some(&3));
        assert_eq!(reducer.turn_checkpoints().get(&2), Some(&7));
        assert_eq!(reducer.turn_checkpoints().get(&3), None);
        assert_eq!(
            reducer.jobs_projection().turn_checkpoints,
            BTreeMap::from([(1, 3), (2, 7)])
        );
    }

    fn sample_stats_values() -> std::collections::HashMap<String, Value> {
        std::collections::HashMap::from([
            (
                "sessionStats".to_owned(),
                json!({
                    "turns": 1,
                    "steps": 2,
                    "llmMs": 1500,
                    "toolMs": 250,
                    "ttftMs": 400,
                    "ttftSteps": 2,
                    "decodeMs": 1000,
                    "decodeTokens": 25,
                }),
            ),
            (
                "tokenUsage".to_owned(),
                json!({
                    "uncachedInputTokens": 100,
                    "outputTokens": 50,
                    "cacheReadTokens": 50,
                    "cacheWriteTokens": 0,
                }),
            ),
            (
                "contextPressure".to_owned(),
                json!({ "contextWindow": 128_000 }),
            ),
            (
                "contextBreakdown".to_owned(),
                json!({ "systemTokens": 200, "toolsTokens": 100, "messageTokens": 700 }),
            ),
            ("permissions".to_owned(), json!({ "currentValue": "auto" })),
        ])
    }

    #[test]
    fn stats_projections_hide_blank_follow_snapshot_and_sync_baseline() {
        use metis::client::SessionProjectionBaseline;

        use crate::workbench::stats::StatsProjection;

        let mut reducer = reducer();
        let mut blank_snapshot = snapshot(&[], -1, Some("Blank"), true, false);
        blank_snapshot["projections"]["values"]["sessionStats"] = json!({
            "turns": 0,
            "steps": 0,
            "llmMs": 0,
            "toolMs": 0,
            "ttftMs": 0,
            "ttftSteps": 0,
            "decodeMs": 0,
            "decodeTokens": 0,
        });
        blank_snapshot["projections"]["values"]["tokenUsage"] = json!({
            "uncachedInputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "cacheWriteTokens": 0,
        });
        blank_snapshot["projections"]["values"]["contextPressure"] = json!({});
        blank_snapshot["projections"]["values"]["contextBreakdown"] = json!({
            "systemTokens": 0,
            "toolsTokens": 0,
            "messageTokens": 0,
        });
        reducer.apply(&blank_snapshot).unwrap();
        assert!(!StatsProjection::project(reducer.projection().stats).has_visible_domain());

        // Sequenced baseline at seq 5 populates Activity + Usage while keeping Context hidden
        // because `contextPressure` omitted `projectedTokens`.
        let baseline_5 = SessionProjections::Sequenced(SessionProjectionBaseline {
            as_of_seq: 5,
            values: sample_stats_values(),
        });
        assert!(reducer.apply_projections_snapshot(&baseline_5));
        let stats_5 = StatsProjection::project(reducer.projection().stats);
        assert_eq!(
            stats_5.activity.as_ref().map(|a| (a.turns, a.steps)),
            Some((1, 2))
        );
        assert_eq!(stats_5.usage.as_ref().map(|u| u.total), Some(200));
        assert_eq!(stats_5.context, None);
    }

    #[test]
    fn stats_projections_enforce_seq_monotonicity_and_degrade_malformed_domains() {
        use std::collections::HashMap;

        use metis::client::{SessionProjectionBaseline, SessionProjectionChange};

        use crate::workbench::stats::StatsProjection;

        let mut reducer = reducer();
        let baseline_5 = SessionProjections::Sequenced(SessionProjectionBaseline {
            as_of_seq: 5,
            values: sample_stats_values(),
        });
        assert!(reducer.apply_projections_snapshot(&baseline_5));

        // Stale update (seq <= 5) is ignored; newer update (seq 6) pairs with cached breakdown.
        assert!(!reducer.apply_projection_update(&SessionProjectionUpdate {
            seq: 5,
            changes: vec![SessionProjectionChange {
                key: "tokenUsage".to_owned(),
                val: json!({
                    "uncachedInputTokens": 999,
                    "outputTokens": 1,
                    "cacheReadTokens": 0,
                    "cacheWriteTokens": 0,
                }),
            }],
        }));
        assert_eq!(
            StatsProjection::project(reducer.projection().stats)
                .usage
                .map(|u| u.total),
            Some(200)
        );

        assert!(reducer.apply_projection_update(&SessionProjectionUpdate {
            seq: 6,
            changes: vec![SessionProjectionChange {
                key: "contextPressure".to_owned(),
                val: json!({
                    "contextWindow": 100_000,
                    "pressureTokens": 20_000,
                    "projectedTokens": 25_000,
                }),
            }],
        }));
        let ctx_6 = StatsProjection::project(reducer.projection().stats)
            .context
            .expect("context visible once projectedTokens lands");
        assert_eq!(ctx_6.percent, 25);
        assert_eq!(ctx_6.segments.len(), 3);

        // Stale Sequenced snapshot (as_of_seq < 6) and MigrationRequired must not regress live state.
        assert!(!reducer.apply_projections_snapshot(&baseline_5));
        assert!(
            !reducer.apply_projections_snapshot(&SessionProjections::MigrationRequired {
                values: HashMap::from([(
                    "tokenUsage".to_owned(),
                    json!({
                        "uncachedInputTokens": 1,
                        "outputTokens": 1,
                        "cacheReadTokens": 0,
                        "cacheWriteTokens": 0,
                    }),
                )]),
            })
        );

        // Malformed update degrades only that domain without crashing or affecting others.
        assert!(reducer.apply_projection_update(&SessionProjectionUpdate {
            seq: 7,
            changes: vec![
                SessionProjectionChange {
                    key: "contextBreakdown".to_owned(),
                    val: json!("corrupted"),
                },
                SessionProjectionChange {
                    key: "unknownFutureKey".to_owned(),
                    val: json!({ "anything": true }),
                },
            ],
        }));
        let stats_7 = StatsProjection::project(reducer.projection().stats);
        assert_eq!(stats_7.activity.as_ref().map(|a| a.turns), Some(1));
        assert_eq!(stats_7.usage.as_ref().map(|u| u.total), Some(200));
        let ctx_7 = stats_7.context.expect("context falls back to unclassified");
        assert_eq!(ctx_7.percent, 25);
        assert_eq!(ctx_7.segments.len(), 1);
    }

    #[test]
    fn stats_projections_survive_older_history_pagination_and_reset_on_reconnect() {
        use std::collections::HashMap;

        use metis::client::SessionProjectionBaseline;

        let mut reducer = reducer();
        let mut tail = snapshot(
            &[
                turn_start_at(6, 2),
                user(7, "user-2", "second"),
                assistant_at(8, 2, 1, "assistant-2", "reply 2"),
            ],
            8,
            Some("Long"),
            false,
            true,
        );
        tail["projections"]["values"]["sessionStats"] = json!({
            "turns": 12,
            "steps": 30,
            "llmMs": 90_000,
            "toolMs": 12_000,
            "ttftMs": 15_000,
            "ttftSteps": 30,
            "decodeMs": 60_000,
            "decodeTokens": 3000,
        });
        tail["projections"]["values"]["tokenUsage"] = json!({
            "uncachedInputTokens": 40_000,
            "outputTokens": 10_000,
            "cacheReadTokens": 50_000,
            "cacheWriteTokens": 0,
        });
        reducer.apply(&tail).unwrap();
        let before_page = reducer.projection().stats;
        assert_eq!(before_page.activity.as_ref().map(|a| a.turns), Some(12));
        assert_eq!(before_page.usage.as_ref().map(|u| u.output), Some(10_000));

        // Prepending an older page must never overwrite or zero Host-projected whole-log stats.
        reducer
            .apply_older_page(&history_page(
                &[
                    turn_start_at(3, 1),
                    user(4, "user-1", "first"),
                    assistant_at(5, 1, 1, "assistant-1", "reply 1"),
                ],
                8,
                false,
            ))
            .unwrap();
        assert_eq!(reducer.projection().stats, before_page);

        // Reconnect (`replace_generation`) clears old stats and resets `as_of_seq` so a
        // fresh session or lower cursor is accepted cleanly.
        reducer.replace_generation(2, "client-b");
        assert_eq!(reducer.projection().stats, StatsInput::default());

        // MigrationRequired hints work before a sequenced cursor exists on the new generation,
        // and a subsequent Sequenced baseline supersedes them.
        assert!(
            reducer.apply_projections_snapshot(&SessionProjections::MigrationRequired {
                values: HashMap::from([(
                    "tokenUsage".to_owned(),
                    json!({
                        "uncachedInputTokens": 5,
                        "outputTokens": 3,
                        "cacheReadTokens": 0,
                        "cacheWriteTokens": 0,
                    }),
                )]),
            })
        );
        assert_eq!(reducer.projection().stats.usage.map(|u| u.output), Some(3));

        assert!(
            reducer.apply_projections_snapshot(&SessionProjections::Sequenced(
                SessionProjectionBaseline {
                    as_of_seq: 1,
                    values: HashMap::from([(
                        "tokenUsage".to_owned(),
                        json!({
                            "uncachedInputTokens": 50,
                            "outputTokens": 20,
                            "cacheReadTokens": 0,
                            "cacheWriteTokens": 0,
                        }),
                    )]),
                }
            ))
        );
        assert_eq!(reducer.projection().stats.usage.map(|u| u.output), Some(20));
    }

    #[test]
    fn permission_projection_parses_follow_snapshot_baseline_updates_and_dedups_seq() {
        use std::collections::HashMap;

        use metis::client::{
            PermissionSelection, SessionProjectionBaseline, SessionProjectionChange,
        };

        let mut reducer = reducer();

        // Older/minimal Host snapshot without a `"permissions"` key leaves selection `None`.
        let bare = snapshot(&[], -1, Some("Bare"), true, false);
        reducer.apply(&bare).unwrap();
        assert_eq!(reducer.permission_selection(), None);
        assert_eq!(reducer.projection().permission.selection, None);
        assert!(!reducer.projection().permission.is_visible());

        // Sequenced baseline at the same cursor (`-1`) populates `"permissions"` and marks changed.
        let baseline = SessionProjections::Sequenced(SessionProjectionBaseline {
            as_of_seq: -1,
            values: HashMap::from([(
                "permissions".to_owned(),
                json!({ "currentValue": "workspace-write" }),
            )]),
        });
        assert!(reducer.apply_projections_snapshot(&baseline));
        assert_eq!(
            reducer.permission_selection(),
            Some(&PermissionSelection {
                current_value: "workspace-write".to_owned(),
            })
        );
        assert_eq!(
            reducer.projection().permission.current_value(),
            Some("workspace-write")
        );

        // Incremental update at newer seq updates `"permissions"` even when stats do not change.
        assert!(reducer.apply_projection_update(&SessionProjectionUpdate {
            seq: 2,
            changes: vec![SessionProjectionChange {
                key: "permissions".to_owned(),
                val: json!({ "currentValue": "read-only" }),
            }],
        }));
        assert_eq!(
            reducer.permission_selection(),
            Some(&PermissionSelection {
                current_value: "read-only".to_owned(),
            })
        );

        // Duplicate / stale sequence updates and older baselines are ignored.
        assert!(!reducer.apply_projection_update(&SessionProjectionUpdate {
            seq: 2,
            changes: vec![SessionProjectionChange {
                key: "permissions".to_owned(),
                val: json!({ "currentValue": "danger-full-access" }),
            }],
        }));
        assert!(!reducer.apply_projections_snapshot(&baseline));
        assert_eq!(
            reducer.permission_selection(),
            Some(&PermissionSelection {
                current_value: "read-only".to_owned(),
            })
        );

        // Updating another projection key (`tokenUsage`) preserves `"permissions"`.
        assert!(reducer.apply_projection_update(&SessionProjectionUpdate {
            seq: 3,
            changes: vec![SessionProjectionChange {
                key: "tokenUsage".to_owned(),
                val: json!({
                    "uncachedInputTokens": 10,
                    "outputTokens": 5,
                    "cacheReadTokens": 0,
                    "cacheWriteTokens": 0,
                }),
            }],
        }));
        assert_eq!(
            reducer.permission_selection(),
            Some(&PermissionSelection {
                current_value: "read-only".to_owned(),
            })
        );
    }

    #[test]
    fn permission_projection_preserves_builtin_auto_custom_unknown_and_degrades_malformed() {
        use metis::client::{PermissionSelection, SessionProjectionChange};

        let mut reducer = reducer();
        let mut initial = snapshot(&[], -1, Some("Perm"), true, false);
        initial["projections"]["values"]["permissions"] =
            json!({ "currentValue": "workspace-write" });
        reducer.apply(&initial).unwrap();
        assert_eq!(
            reducer.permission_selection(),
            Some(&PermissionSelection {
                current_value: "workspace-write".to_owned(),
            })
        );

        let mut seq = 1i64;
        for value in [
            "read-only",
            "danger-full-access",
            "auto",
            "custom",
            "future-org-sandbox-v2",
        ] {
            assert!(reducer.apply_projection_update(&SessionProjectionUpdate {
                seq,
                changes: vec![SessionProjectionChange {
                    key: "permissions".to_owned(),
                    val: json!({ "currentValue": value }),
                }],
            }));
            let selection = reducer
                .permission_selection()
                .expect("valid permission selection preserved");
            assert_eq!(selection.current_value, value);
            assert_eq!(selection.is_custom(), value == "custom");
            seq += 1;
        }

        // Malformed values degrade cleanly to `None` without failing the session.
        for malformed in [
            json!("corrupted"),
            json!({}),
            json!({ "currentValue": "" }),
            json!({ "currentValue": 42 }),
            json!(null),
        ] {
            let _ = reducer.apply_projection_update(&SessionProjectionUpdate {
                seq,
                changes: vec![SessionProjectionChange {
                    key: "permissions".to_owned(),
                    val: malformed,
                }],
            });
            assert_eq!(reducer.permission_selection(), None);
            seq += 1;
        }
    }

    #[test]
    fn permission_projection_survives_older_history_pagination_and_resets_on_new_generation() {
        use std::collections::HashMap;

        use metis::client::{PermissionSelection, SessionProjectionBaseline};

        let mut reducer = reducer();
        let mut tail = snapshot(
            &[
                turn_start_at(6, 2),
                user(7, "user-2", "second"),
                assistant_at(8, 2, 1, "assistant-2", "reply 2"),
            ],
            8,
            Some("Paged"),
            false,
            true,
        );
        tail["projections"]["values"]["permissions"] =
            json!({ "currentValue": "danger-full-access" });
        reducer.apply(&tail).unwrap();
        assert_eq!(
            reducer.permission_selection(),
            Some(&PermissionSelection {
                current_value: "danger-full-access".to_owned(),
            })
        );

        // Upward history pagination must never clear or overwrite `"permissions"`.
        reducer
            .apply_older_page(&history_page(
                &[
                    turn_start_at(3, 1),
                    user(4, "user-1", "first"),
                    assistant_at(5, 1, 1, "assistant-1", "reply 1"),
                ],
                8,
                false,
            ))
            .unwrap();
        assert_eq!(
            reducer.permission_selection(),
            Some(&PermissionSelection {
                current_value: "danger-full-access".to_owned(),
            })
        );

        // Reconnect / new generation resets `"permissions"` and `as_of_seq` cleanly.
        reducer.replace_generation(2, "client-b");
        assert_eq!(reducer.permission_selection(), None);

        assert!(
            reducer.apply_projections_snapshot(&SessionProjections::MigrationRequired {
                values: HashMap::from([(
                    "permissions".to_owned(),
                    json!({ "currentValue": "custom" }),
                )]),
            })
        );
        assert!(
            reducer
                .permission_selection()
                .is_some_and(PermissionSelection::is_custom)
        );

        assert!(
            reducer.apply_projections_snapshot(&SessionProjections::Sequenced(
                SessionProjectionBaseline {
                    as_of_seq: 1,
                    values: HashMap::from([(
                        "permissions".to_owned(),
                        json!({ "currentValue": "auto" }),
                    )]),
                }
            ))
        );
        assert_eq!(
            reducer.permission_selection(),
            Some(&PermissionSelection {
                current_value: "auto".to_owned(),
            })
        );
    }

    fn standalone_approval_asked(
        seq: i64,
        id: &str,
        tool_name: &str,
        reason: Option<&str>,
    ) -> Value {
        let mut data = json!({
            "id": id,
            "toolName": tool_name,
        });
        if let Some(reason) = reason {
            data["reason"] = json!(reason);
        }
        event(seq, "approval/asked", data)
    }

    fn live_standalone_approval(
        client_id: &str,
        event_id: &str,
        tool_name: &str,
        reason: Option<&str>,
        display_reason_en: Option<&str>,
    ) -> HostEvent {
        let mut request = json!({ "toolName": tool_name });
        if let Some(reason) = reason {
            request["reason"] = json!(reason);
        }
        if let Some(display) = display_reason_en {
            request["displayReason"] = json!({ "en": display });
        }
        HostEvent::Approval(ApprovalRequest {
            client_id: client_id.to_owned(),
            event_id: event_id.to_owned(),
            agent_id: "session-1".to_owned(),
            request,
        })
    }

    #[test]
    fn standalone_live_approval_does_not_fabricate_tool_card_and_dedups_with_durable_asked() {
        use super::super::ApprovalDockItem;

        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, None, true, false))
            .unwrap();
        reducer.apply(&frame(turn_start(0))).unwrap();
        reducer
            .apply(&frame(user(1, "user-1", "run host check")))
            .unwrap();

        // Live turn: durable `approval/asked` without `callId` arrives before `$events`.
        reducer
            .apply(&frame(standalone_approval_asked(
                2,
                "ask-1",
                "mcp_admin",
                Some("Read host config"),
            )))
            .unwrap();
        assert!(
            reducer
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "event-1",
                    "mcp_admin\n\t\x07",
                    Some("Read host config"),
                    Some("Allow\treading\nhost\x07 config"),
                ))
                .unwrap()
        );

        let mut projection = reducer.projection();
        projection.connection = super::super::ConnectionState::Online;
        // Must NEVER fabricate a TimelineItem::Tool card.
        assert_eq!(ids(&projection), ["user:user-1"]);
        // Durable `approval/asked` + live `$events` must produce ONE entry, not two.
        assert_eq!(projection.standalone_approvals.len(), 1);
        let standalone = &projection.standalone_approvals[0];
        assert_eq!(standalone.approval_id, "event-1");
        assert_eq!(standalone.live_event_id.as_deref(), Some("event-1"));
        assert_eq!(standalone.generation, 1);
        assert_eq!(standalone.tool_name.as_ref(), "mcp_admin");
        assert_eq!(
            standalone.reason.as_deref(),
            Some("Allow reading host config")
        );
        assert_eq!(standalone.state, StandaloneApprovalState::Pending);
        assert_eq!(standalone.last_error, None);
        assert!(matches!(
            projection.decision_surface(),
            Some(ApprovalDockItem::Standalone(ref item)) if item.approval_id == "event-1" && item.state.is_active_blocking()
        ));
        assert_eq!(
            projection.active_turn_header().unwrap().status.as_ref(),
            "Waiting for approval"
        );
        assert!(!reducer.prompt_is_idle());

        // Wrong generation fails closed; current generation transitions to Submitting.
        assert!(
            reducer
                .begin_standalone_approval_submit("event-1", ApprovalDecision::AllowOnce, 99)
                .is_none()
        );
        let submitted = reducer
            .begin_standalone_approval_submit("event-1", ApprovalDecision::AllowOnce, 1)
            .expect("live standalone request");
        assert_eq!(submitted.event_id, "event-1");
        assert_eq!(submitted.client_id, "client-a");
        // Duplicate submit while in-flight fails closed.
        assert!(
            reducer
                .begin_standalone_approval_submit("event-1", ApprovalDecision::AllowOnce, 1)
                .is_none()
        );
        let mut submitting_proj = reducer.projection();
        submitting_proj.connection = super::super::ConnectionState::Online;
        assert_eq!(
            submitting_proj.standalone_approvals[0].state,
            StandaloneApprovalState::Submitting {
                decision: ApprovalDecision::AllowOnce,
            }
        );
        assert_eq!(
            submitting_proj
                .active_turn_header()
                .unwrap()
                .status
                .as_ref(),
            "Submitting decision"
        );

        // `$events/result` ack hides the standalone entry immediately without flashing `audit:ask-1`.
        assert!(reducer.complete_standalone_approval("event-1"));
        assert_eq!(reducer.projection().standalone_approvals, []);

        // Matching `approval/decided` clears the durable audit cleanly too.
        reducer
            .apply(&frame(approval_decided(3, "ask-1", "allowed-once")))
            .unwrap();
        assert_eq!(reducer.projection().standalone_approvals, []);
        assert_eq!(ids(&reducer.projection()), ["user:user-1"]);
    }

    #[test]
    fn standalone_live_before_durable_asked_deduplicates_cleanly() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, None, true, false))
            .unwrap();
        assert!(
            reducer
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "event-2",
                    "bash",
                    Some("Check disk"),
                    None,
                ))
                .unwrap()
        );
        reducer
            .apply(&frame(standalone_approval_asked(
                0,
                "ask-2",
                "bash",
                Some("Check disk"),
            )))
            .unwrap();
        let reverse = reducer.projection();
        assert_eq!(reverse.standalone_approvals.len(), 1);
        assert_eq!(reverse.standalone_approvals[0].approval_id, "event-2");
        assert_eq!(
            reverse.standalone_approvals[0].state,
            StandaloneApprovalState::Pending
        );
    }

    #[test]
    fn standalone_history_only_and_reconnect_become_stale_never_fuzzily_rearmed() {
        let mut reducer = reducer();
        // History-only unresolved durable `approval/asked` (no live `$events`).
        reducer
            .apply(&snapshot(
                &[
                    user(0, "user-1", "prompt"),
                    standalone_approval_asked(1, "ask-hist", "bash", Some("Old escalation")),
                ],
                1,
                None,
                false,
                false,
            ))
            .unwrap();

        let history_proj = reducer.projection();
        assert_eq!(ids(&history_proj), ["user:user-1"]);
        assert_eq!(history_proj.standalone_approvals.len(), 1);
        let hist = &history_proj.standalone_approvals[0];
        assert_eq!(hist.approval_id, "audit:ask-hist");
        assert_eq!(hist.live_event_id, None);
        assert_eq!(hist.generation, 0);
        assert_eq!(hist.tool_name.as_ref(), "bash");
        assert_eq!(hist.reason.as_deref(), Some("Old escalation"));
        assert_eq!(
            hist.state,
            StandaloneApprovalState::Unanswerable {
                reason: UnanswerableApprovalReason::Stale,
            }
        );
        assert!(
            reducer
                .begin_standalone_approval_submit("audit:ask-hist", ApprovalDecision::AllowOnce, 1)
                .is_none(),
            "durable history-only audit must never be answerable"
        );
        assert!(reducer.dismiss_standalone_approval("audit:ask-hist"));
        assert_eq!(reducer.projection().standalone_approvals, []);

        // Live approval in gen 1 becomes Stale on reconnect (gen 2) and never re-arms.
        reducer
            .apply(&frame(standalone_approval_asked(
                2,
                "ask-live",
                "mcp_tool",
                Some("Run query"),
            )))
            .unwrap();
        assert!(
            reducer
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "event-1",
                    "mcp_tool",
                    Some("Run query"),
                    None,
                ))
                .unwrap()
        );
        assert_eq!(reducer.projection().standalone_approvals.len(), 1);
        assert_eq!(
            reducer.projection().standalone_approvals[0].state,
            StandaloneApprovalState::Pending
        );

        reducer.replace_generation(2, "client-b");
        // Snapshot replay after reconnect still contains unresolved `ask-live`.
        reducer
            .apply(&snapshot(
                &[
                    user(0, "user-1", "prompt"),
                    standalone_approval_asked(1, "ask-hist", "bash", Some("Old escalation")),
                    standalone_approval_asked(2, "ask-live", "mcp_tool", Some("Run query")),
                ],
                2,
                None,
                false,
                false,
            ))
            .unwrap();

        let after_reconnect = reducer.projection();
        // `ask-hist` stays dismissed; `event-1` is Stale and covers `ask-live` (no duplicate).
        assert_eq!(after_reconnect.standalone_approvals.len(), 1);
        let stale = &after_reconnect.standalone_approvals[0];
        assert_eq!(stale.approval_id, "event-1");
        assert_eq!(stale.live_event_id, None);
        assert_eq!(
            stale.state,
            StandaloneApprovalState::Unanswerable {
                reason: UnanswerableApprovalReason::Stale,
            }
        );
        assert!(
            reducer
                .begin_standalone_approval_submit("event-1", ApprovalDecision::AllowOnce, 1)
                .is_none()
        );
        assert!(
            reducer
                .begin_standalone_approval_submit("event-1", ApprovalDecision::AllowOnce, 2)
                .is_none()
        );

        // Dismissing the stale carried entry also suppresses the matching durable `ask-live`.
        assert!(reducer.dismiss_standalone_approval("event-1"));
        assert_eq!(reducer.projection().standalone_approvals, []);
    }

    #[test]
    fn standalone_approval_cancelled_offline_and_decided_transitions() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, None, true, false))
            .unwrap();

        // 1) Cancelled via HostEvent::Cancelled stays visible with explicit reason until Dismiss.
        reducer
            .apply(&frame(standalone_approval_asked(
                0,
                "ask-cancel",
                "bash",
                Some("Need approval"),
            )))
            .unwrap();
        assert!(
            reducer
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "ev-cancel",
                    "bash",
                    Some("Need approval"),
                    None,
                ))
                .unwrap()
        );
        assert!(
            reducer
                .apply_host_event(HostEvent::Cancelled {
                    event_id: "ev-cancel".to_owned(),
                })
                .unwrap()
        );
        // Host also appends `approval/decided("cancelled")`; card remains dismissible.
        reducer
            .apply(&frame(approval_decided(1, "ask-cancel", "cancelled")))
            .unwrap();
        let cancelled = reducer.projection();
        assert_eq!(cancelled.standalone_approvals.len(), 1);
        assert_eq!(
            cancelled.standalone_approvals[0].state,
            StandaloneApprovalState::Unanswerable {
                reason: UnanswerableApprovalReason::Cancelled,
            }
        );
        assert_eq!(cancelled.standalone_approvals[0].live_event_id, None);
        assert!(
            reducer
                .begin_standalone_approval_submit("ev-cancel", ApprovalDecision::AllowOnce, 1)
                .is_none()
        );
        assert!(reducer.dismiss_standalone_approval("ev-cancel"));
        assert_eq!(reducer.projection().standalone_approvals, []);

        // 2) Durable `approval/decided("allowed-once")` clears matching live entries cleanly.
        reducer
            .apply(&frame(standalone_approval_asked(
                2,
                "ask-decided",
                "mcp_write",
                Some("Write record"),
            )))
            .unwrap();
        assert!(
            reducer
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "ev-decided",
                    "mcp_write",
                    Some("Write record"),
                    None,
                ))
                .unwrap()
        );
        assert_eq!(reducer.projection().standalone_approvals.len(), 1);
        reducer
            .apply(&frame(approval_decided(3, "ask-decided", "allowed-once")))
            .unwrap();
        assert_eq!(reducer.projection().standalone_approvals, []);

        // 3) Offline marks live standalone approvals unanswerable with `Offline`.
        assert!(
            reducer
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "ev-offline",
                    "bash",
                    Some("Offline check"),
                    None,
                ))
                .unwrap()
        );
        assert!(reducer.mark_standalone_approvals_offline());
        let offline = reducer.projection();
        assert_eq!(offline.standalone_approvals.len(), 1);
        assert_eq!(
            offline.standalone_approvals[0].state,
            StandaloneApprovalState::Unanswerable {
                reason: UnanswerableApprovalReason::Offline,
            }
        );
        assert_eq!(offline.standalone_approvals[0].live_event_id, None);
        assert!(reducer.dismiss_standalone_approval("ev-offline"));
    }

    #[test]
    fn standalone_approval_capacity_overflow_fails_closed_visibly() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, None, true, false))
            .unwrap();
        for index in 0..LIVE_APPROVAL_LIMIT {
            assert!(
                reducer
                    .apply_host_event(live_standalone_approval(
                        "client-a",
                        &format!("ev-cap-{index}"),
                        "bash",
                        Some(&format!("req {index}")),
                        None,
                    ))
                    .unwrap()
            );
        }
        assert!(
            reducer
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "ev-cap-overflow",
                    "bash",
                    Some("overflow"),
                    None,
                ))
                .is_err()
        );
        assert!(reducer.approval_overflow);
        let overflowed = reducer.projection();
        assert_eq!(overflowed.standalone_approvals.len(), LIVE_APPROVAL_LIMIT);
        assert!(overflowed.standalone_approvals.iter().all(|item| {
            item.live_event_id.is_none()
                && item.state
                    == StandaloneApprovalState::Unanswerable {
                        reason: UnanswerableApprovalReason::CapacityExceeded,
                    }
        }));
        assert!(
            reducer
                .begin_standalone_approval_submit("ev-cap-0", ApprovalDecision::AllowOnce, 1)
                .is_none()
        );
        assert!(reducer.dismiss_standalone_approval("ev-cap-0"));
    }

    #[test]
    fn standalone_approval_duplicate_signature_decided_before_ack_does_not_leak_placeholder() {
        let mut reducer = reducer();
        // Start with an earlier unresolved audit of the same signature that the user
        // already dismissed, so it must never inflate unresolved counts.
        reducer
            .apply(&snapshot(
                &[standalone_approval_asked(
                    0,
                    "ask-old",
                    "bash",
                    Some("Run check"),
                )],
                0,
                None,
                true,
                false,
            ))
            .unwrap();
        assert!(reducer.dismiss_standalone_approval("audit:ask-old"));
        assert_eq!(reducer.projection().standalone_approvals, []);

        // Two identical `(tool_name, raw_reason)` live standalone approvals arrive.
        reducer
            .apply(&frame(standalone_approval_asked(
                1,
                "ask-1",
                "bash",
                Some("Run check"),
            )))
            .unwrap();
        assert!(
            reducer
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "ev-1",
                    "bash",
                    Some("Run check"),
                    None,
                ))
                .unwrap()
        );
        reducer
            .apply(&frame(standalone_approval_asked(
                2,
                "ask-2",
                "bash",
                Some("Run check"),
            )))
            .unwrap();
        assert!(
            reducer
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "ev-2",
                    "bash",
                    Some("Run check"),
                    None,
                ))
                .unwrap()
        );
        assert_eq!(reducer.projection().standalone_approvals.len(), 2);

        // Submit `ev-1`, then `approval/decided(ask-1)` arrives BEFORE `ApprovalAnswered(ev-1)`.
        assert!(
            reducer
                .begin_standalone_approval_submit("ev-1", ApprovalDecision::AllowOnce, 1)
                .is_some()
        );
        reducer
            .apply(&frame(approval_decided(3, "ask-1", "allowed-once")))
            .unwrap();
        assert!(reducer.complete_standalone_approval("ev-1"));

        // `ev-1` must be removed outright (no leaked `Decided` placeholder), leaving
        // only `ev-2` cleanly `Pending`.
        assert_eq!(reducer.standalone_approvals.len(), 1);
        assert_eq!(reducer.standalone_approvals[0].approval_id, "ev-2");
        let after_first = reducer.projection();
        assert_eq!(after_first.standalone_approvals.len(), 1);
        assert_eq!(after_first.standalone_approvals[0].approval_id, "ev-2");
        assert_eq!(
            after_first.standalone_approvals[0].state,
            StandaloneApprovalState::Pending
        );

        // Submit `ev-2`, complete before `approval/decided(ask-2)`, then settle `ask-2`.
        assert!(
            reducer
                .begin_standalone_approval_submit("ev-2", ApprovalDecision::Reject, 1)
                .is_some()
        );
        assert!(reducer.complete_standalone_approval("ev-2"));
        assert_eq!(reducer.projection().standalone_approvals, []);
        reducer
            .apply(&frame(approval_decided(4, "ask-2", "rejected")))
            .unwrap();
        assert!(reducer.standalone_approvals.is_empty());
        assert_eq!(reducer.projection().standalone_approvals, []);
    }

    #[test]
    fn standalone_approval_snapshot_prunes_decided_placeholders_against_dismissed_and_live() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    standalone_approval_asked(0, "ask-old", "bash", Some("Run check")),
                    standalone_approval_asked(1, "ask-3", "bash", Some("Run check")),
                ],
                1,
                None,
                true,
                false,
            ))
            .unwrap();
        assert!(reducer.dismiss_standalone_approval("audit:ask-old"));
        assert!(
            reducer
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "ev-3",
                    "bash",
                    Some("Run check"),
                    None,
                ))
                .unwrap()
        );
        assert!(
            reducer
                .begin_standalone_approval_submit("ev-3", ApprovalDecision::AllowOnce, 1)
                .is_some()
        );
        assert!(reducer.complete_standalone_approval("ev-3"));
        assert_eq!(reducer.standalone_approvals.len(), 1);
        assert!(
            reducer
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "ev-4",
                    "bash",
                    Some("Run check"),
                    None,
                ))
                .unwrap()
        );
        reducer
            .apply(&snapshot(
                &[
                    standalone_approval_asked(0, "ask-old", "bash", Some("Run check")),
                    standalone_approval_asked(1, "ask-3", "bash", Some("Run check")),
                ],
                1,
                None,
                true,
                false,
            ))
            .unwrap();
        assert_eq!(reducer.standalone_approvals.len(), 1);
        assert_eq!(reducer.standalone_approvals[0].approval_id, "ev-4");
    }

    #[test]
    fn standalone_approval_reconnect_window_dismiss_prevents_resurrection_and_clears_live_request()
    {
        let mut reducer_1 = reducer();
        reducer_1
            .apply(&snapshot(
                &[
                    standalone_approval_asked(0, "ask-hist", "bash", Some("History ask")),
                    standalone_approval_asked(1, "ask-live", "mcp_admin", Some("Live ask")),
                ],
                1,
                None,
                true,
                false,
            ))
            .unwrap();
        assert!(
            reducer_1
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "ev-live",
                    "mcp_admin",
                    Some("Live ask"),
                    None,
                ))
                .unwrap()
        );
        // Live standalone approval whose durable `approval/asked` had not yet arrived on bridge 1.
        assert!(
            reducer_1
                .apply_host_event(live_standalone_approval(
                    "client-a",
                    "ev-no-audit",
                    "mcp_sync",
                    Some("Sync state"),
                    None,
                ))
                .unwrap()
        );
        // Submitting + transport failure must clear `live_request` strictly.
        assert!(
            reducer_1
                .begin_standalone_approval_submit("ev-no-audit", ApprovalDecision::AllowOnce, 1)
                .is_some()
        );
        assert!(reducer_1.fail_standalone_approval("ev-no-audit", &ClientError::ConnectionClosed));
        assert!(
            reducer_1
                .standalone_approvals
                .iter()
                .find(|entry| entry.approval_id == "ev-no-audit")
                .is_some_and(|entry| entry.live_request.is_none())
        );

        let carried = reducer_1.take_carried_standalone_approvals();
        assert!(
            carried
                .approvals
                .iter()
                .all(|entry| entry.live_request.is_none())
        );

        let mut reducer_2 = HostSessionReducer::new(session_key(), 2, "client-b");
        reducer_2.carry_standalone_approvals(carried);

        // Pre-snapshot reconnect window (`state.standalone_audits` is still empty):
        // dismiss both carried Offline entries and the cached `audit:ask-hist`.
        assert!(reducer_2.dismiss_standalone_approval("ev-live"));
        assert!(reducer_2.dismiss_standalone_approval("ev-no-audit"));
        assert!(reducer_2.dismiss_standalone_approval("audit:ask-hist"));
        assert!(!reducer_2.dismiss_standalone_approval("audit:ask-hist"));

        // Reconnect snapshot replays all three unresolved durable audits; none may resurrect.
        reducer_2
            .apply(&snapshot(
                &[
                    standalone_approval_asked(0, "ask-hist", "bash", Some("History ask")),
                    standalone_approval_asked(1, "ask-live", "mcp_admin", Some("Live ask")),
                    standalone_approval_asked(2, "ask-late", "mcp_sync", Some("Sync state")),
                ],
                2,
                None,
                false,
                false,
            ))
            .unwrap();
        assert_eq!(reducer_2.projection().standalone_approvals, []);

        // Pending signature suppression was consumed once on snapshot, so a later
        // unrelated durable ask with the same signature is NOT suppressed.
        reducer_2
            .apply(&frame(standalone_approval_asked(
                3,
                "ask-future",
                "mcp_sync",
                Some("Sync state"),
            )))
            .unwrap();
        let future = reducer_2.projection();
        assert_eq!(future.standalone_approvals.len(), 1);
        assert_eq!(
            future.standalone_approvals[0].approval_id,
            "audit:ask-future"
        );
    }

    fn command_run_event(seq: i64, command_id: &str, name: &str, args: Option<&str>) -> Value {
        let mut data = json!({
            "commandId": command_id,
            "name": name,
            "source": { "kind": "user" },
        });
        if let Some(args) = args {
            data["args"] = json!(args);
        }
        event(seq, "command/run", data)
    }

    fn command_done_event(
        seq: i64,
        command_id: &str,
        kind: &str,
        text: Option<&str>,
        source_event_seq: Option<i64>,
    ) -> Value {
        let mut data = json!({
            "commandId": command_id,
            "kind": kind,
        });
        if let Some(text) = text {
            data["text"] = json!(text);
        }
        if let Some(source_event_seq) = source_event_seq {
            data["sourceEventSeq"] = json!(source_event_seq);
        }
        event(seq, "command/done", data)
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn slash_command_run_and_done_project_independently_of_turns() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    turn_start_at(1, 1),
                    user(2, "user-1", "hello"),
                    assistant_at(3, 1, 1, "assistant-1", "hi there"),
                    turn_end_at(4, 1, "completed"),
                ],
                4,
                Some("Session"),
                false,
                false,
            ))
            .unwrap();

        // Live command/run starts in Running state without touching timeline items or turns.
        reducer
            .apply(&frame(command_run_event(
                5,
                "cmd-1",
                "compact",
                Some("keep 3"),
            )))
            .unwrap();
        assert_eq!(
            reducer.command_entries(),
            vec![HostCommandEntry {
                command_id: "cmd-1".to_owned(),
                name: "compact".to_owned(),
                args: Some("keep 3".to_owned()),
                status: HostCommandStatus::Running,
                run_seq: Some(5),
                done_seq: None,
                anchor_seq: 5,
            }]
        );

        // Matching command/done updates the single entry in place and preserves anchor_seq = run_seq.
        reducer
            .apply(&frame(command_done_event(
                6,
                "cmd-1",
                "success",
                Some("Compacted history.\nRetained 3 turns."),
                Some(6),
            )))
            .unwrap();

        // Second command settles with an error.
        reducer
            .apply(&frame(command_run_event(7, "cmd-2", "unknown", None)))
            .unwrap();
        reducer
            .apply(&frame(command_done_event(
                8,
                "cmd-2",
                "error",
                Some("Unknown command: /unknown"),
                None,
            )))
            .unwrap();

        assert_eq!(
            reducer.command_entries(),
            vec![
                HostCommandEntry {
                    command_id: "cmd-1".to_owned(),
                    name: "compact".to_owned(),
                    args: Some("keep 3".to_owned()),
                    status: HostCommandStatus::Success {
                        text: Some("Compacted history.\nRetained 3 turns.".to_owned()),
                        source_event_seq: Some(6),
                    },
                    run_seq: Some(5),
                    done_seq: Some(6),
                    anchor_seq: 5,
                },
                HostCommandEntry {
                    command_id: "cmd-2".to_owned(),
                    name: "unknown".to_owned(),
                    args: None,
                    status: HostCommandStatus::Error {
                        text: "Unknown command: /unknown".to_owned(),
                    },
                    run_seq: Some(7),
                    done_seq: Some(8),
                    anchor_seq: 7,
                },
            ]
        );

        let projection = reducer.projection();
        assert_eq!(
            ids(&projection),
            [
                "user:user-1",
                "model:assistant-1",
                "command:cmd-1",
                "command:cmd-2"
            ]
        );
        assert_eq!(
            projection.turns.as_ref(),
            &[TurnSpan {
                number: 1,
                start: 0,
                len: 2,
            }]
        );
    }

    #[test]
    fn slash_command_timeline_interleaves_chronologically_outside_turns_and_suppresses_permission_switches()
     {
        use super::super::CommandStatus;

        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    // Command before Turn 1.
                    command_run_event(1, "cmd-pre", "permission", None),
                    command_done_event(
                        2,
                        "cmd-pre",
                        "success",
                        Some("Current permission preset: workspace-write"),
                        None,
                    ),
                    // Turn 1 (seqs 3..=10), with a mid-turn `/compact` at seq 5..=6 and a
                    // suppressed `/permission workspace-write` switch at seq 7..=8.
                    turn_start_at(3, 1),
                    user(4, "user-1", "first prompt"),
                    command_run_event(5, "cmd-mid", "compact", None),
                    command_done_event(6, "cmd-mid", "success", Some("Compacted"), Some(6)),
                    command_run_event(7, "cmd-perm-ok", "permission", Some("workspace-write")),
                    command_done_event(8, "cmd-perm-ok", "success", Some("Switched"), None),
                    assistant_at(9, 1, 1, "assistant-1", "first reply"),
                    turn_end_at(10, 1, "completed"),
                    // Suppressed running `/permission read-only` switch and visible `/permission` error
                    // between Turn 1 and Turn 2.
                    command_run_event(11, "cmd-perm-run", "permission", Some("read-only")),
                    command_run_event(12, "cmd-perm-err", "permission", Some("bogus")),
                    command_done_event(13, "cmd-perm-err", "error", Some("Unknown preset"), None),
                    // Turn 2 (seqs 14..=17).
                    turn_start_at(14, 2),
                    user(15, "user-2", "second prompt"),
                    assistant_at(16, 2, 1, "assistant-2", "second reply"),
                    turn_end_at(17, 2, "completed"),
                    // Running command after Turn 2.
                    command_run_event(18, "cmd-tail", "goal", Some("ship slice")),
                ],
                18,
                Some("Interleaved commands"),
                false,
                false,
            ))
            .unwrap();

        let projection = reducer.projection();
        // `cmd-perm-ok` (Success with args) and `cmd-perm-run` (Running with args) are suppressed;
        // `cmd-pre` (no-arg `/permission` query) and `cmd-perm-err` (Error with args) remain visible.
        // Mid-turn `cmd-mid` sits right after Turn 1 without splitting Turn 1 or entering TurnSpan 1.
        assert_eq!(
            ids(&projection),
            [
                "command:cmd-pre",
                "user:user-1",
                "model:assistant-1",
                "command:cmd-mid",
                "command:cmd-perm-err",
                "user:user-2",
                "model:assistant-2",
                "command:cmd-tail",
            ]
        );
        assert_eq!(
            projection.turns.as_ref(),
            &[
                TurnSpan {
                    number: 1,
                    start: 1,
                    len: 2,
                },
                TurnSpan {
                    number: 2,
                    start: 5,
                    len: 2,
                },
            ]
        );
        let TimelineItem::Command(pre) = &projection.items[0] else {
            panic!("expected pre-turn command item");
        };
        assert_eq!(pre.command_line(), "/permission");
        assert!(matches!(
            pre.status,
            CommandStatus::Success { text: Some(ref t) } if t.as_ref() == "Current permission preset: workspace-write"
        ));
        let TimelineItem::Command(err) = &projection.items[4] else {
            panic!("expected permission error command item");
        };
        assert_eq!(err.command_line(), "/permission bogus");
        assert!(matches!(
            err.status,
            CommandStatus::Error { ref text } if text.as_ref() == "Unknown preset"
        ));
        let TimelineItem::Command(tail) = &projection.items[7] else {
            panic!("expected trailing running command item");
        };
        assert_eq!(tail.command_line(), "/goal ship slice");
        assert_eq!(tail.status, CommandStatus::Running);
    }

    #[test]
    fn slash_command_older_page_backfills_window_split_done_entry() {
        let mut reducer = reducer();
        // Initial window starts mid-command: only `command/done` is in the snapshot.
        reducer
            .apply(&snapshot(
                &[
                    command_done_event(5, "cmd-split", "success", Some("Line 1\nLine 2"), Some(5)),
                    turn_start_at(6, 2),
                    user(7, "user-2", "after command"),
                ],
                7,
                Some("Paged session"),
                false,
                true,
            ))
            .unwrap();

        assert_eq!(
            reducer.command_entries(),
            vec![HostCommandEntry {
                command_id: "cmd-split".to_owned(),
                name: String::new(),
                args: None,
                status: HostCommandStatus::Success {
                    text: Some("Line 1\nLine 2".to_owned()),
                    source_event_seq: Some(5),
                },
                run_seq: None,
                done_seq: Some(5),
                anchor_seq: 5,
            }]
        );

        // Older page brings an earlier complete command plus the matching `command/run` for `cmd-split`.
        let summary = reducer
            .apply_older_page(&history_page(
                &[
                    command_run_event(2, "cmd-earlier", "status", None),
                    command_done_event(3, "cmd-earlier", "success", Some("OK"), None),
                    command_run_event(4, "cmd-split", "compact", Some("--force")),
                ],
                7,
                false,
            ))
            .unwrap();
        assert_eq!(summary.event_count, 3);
        assert_eq!(summary.inserted_items, 0);

        assert_eq!(
            reducer.command_entries(),
            vec![
                HostCommandEntry {
                    command_id: "cmd-earlier".to_owned(),
                    name: "status".to_owned(),
                    args: None,
                    status: HostCommandStatus::Success {
                        text: Some("OK".to_owned()),
                        source_event_seq: None,
                    },
                    run_seq: Some(2),
                    done_seq: Some(3),
                    anchor_seq: 2,
                },
                HostCommandEntry {
                    command_id: "cmd-split".to_owned(),
                    name: "compact".to_owned(),
                    args: Some("--force".to_owned()),
                    status: HostCommandStatus::Success {
                        text: Some("Line 1\nLine 2".to_owned()),
                        source_event_seq: Some(5),
                    },
                    run_seq: Some(4),
                    done_seq: Some(5),
                    anchor_seq: 4,
                },
            ]
        );
    }

    #[test]
    fn slash_command_replace_snapshot_rebuilds_cleanly() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    command_run_event(1, "cmd-stale", "help", None),
                    command_done_event(2, "cmd-stale", "success", Some("Old help"), None),
                ],
                2,
                Some("Before reconnect"),
                false,
                false,
            ))
            .unwrap();
        assert_eq!(reducer.command_entries().len(), 1);
        assert_eq!(reducer.command_entries()[0].command_id, "cmd-stale");

        // Authoritative reconnect snapshot replaces the window; stale commands must not leak.
        reducer
            .apply(&snapshot(
                &[
                    command_run_event(10, "cmd-fresh", "model", Some("gpt-5")),
                    command_done_event(11, "cmd-fresh", "success", Some("Switched model"), None),
                ],
                11,
                Some("After reconnect"),
                false,
                false,
            ))
            .unwrap();

        assert_eq!(
            reducer.command_entries(),
            vec![HostCommandEntry {
                command_id: "cmd-fresh".to_owned(),
                name: "model".to_owned(),
                args: Some("gpt-5".to_owned()),
                status: HostCommandStatus::Success {
                    text: Some("Switched model".to_owned()),
                    source_event_seq: None,
                },
                run_seq: Some(10),
                done_seq: Some(11),
                anchor_seq: 10,
            }]
        );
    }

    #[test]
    fn slash_command_malformed_payloads_sanitization_and_eviction_stay_bounded() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, Some("Bounded"), true, false))
            .unwrap();

        // Malformed command payloads are ignored gracefully without failing the session.
        let malformed = [
            event(0, "command/run", json!({ "name": "compact" })),
            event(
                1,
                "command/run",
                json!({ "commandId": "   ", "name": "compact" }),
            ),
            event(
                2,
                "command/run",
                json!({ "commandId": "cmd-bad", "name": "" }),
            ),
            event(3, "command/done", json!({ "commandId": "cmd-bad" })),
            event(
                4,
                "command/done",
                json!({ "commandId": "cmd-bad", "kind": "mystery" }),
            ),
            event(5, "command/done", json!("not-an-object")),
        ];
        for ev in malformed {
            reducer.apply(&frame(ev)).unwrap();
        }
        assert_eq!(reducer.command_entries(), []);

        // Control chars are stripped, CRLF normalized, newlines preserved, and oversized UTF-8 bounded.
        let huge = format!("line1\r\n\x00\x1bline2\n{}", "你".repeat(6_000));
        reducer
            .apply(&frame(command_run_event(
                6,
                "cmd-sanitized",
                "help\x07\nnow",
                Some("  --all\t\x1b "),
            )))
            .unwrap();
        reducer
            .apply(&frame(command_done_event(
                7,
                "cmd-sanitized",
                "success",
                Some(&huge),
                None,
            )))
            .unwrap();

        let entries = reducer.command_entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "help now");
        assert_eq!(entries[0].args.as_deref(), Some("--all"));
        let HostCommandStatus::Success {
            text: Some(ref text),
            ..
        } = entries[0].status
        else {
            panic!("expected sanitized success text");
        };
        assert!(text.starts_with("line1\nline2\n"));
        assert!(!text.contains('\r'));
        assert!(!text.contains('\0'));
        assert!(!text.contains('\x1b'));
        assert!(text.ends_with('…'));
        assert!(text.len() <= MAX_COMMAND_TEXT_BYTES + '…'.len_utf8());

        // Exceeding MAX_TRACKED_COMMANDS evicts the oldest entries by anchor_seq.
        for (seq, idx) in (8_i64..).zip(0..MAX_TRACKED_COMMANDS) {
            let id = format!("cmd-{idx:03}");
            reducer
                .apply(&frame(command_run_event(seq, &id, "ping", None)))
                .unwrap();
        }
        let bounded = reducer.command_entries();
        assert_eq!(bounded.len(), MAX_TRACKED_COMMANDS);
        assert!(
            bounded
                .iter()
                .all(|entry| entry.command_id != "cmd-sanitized"),
            "oldest entry should have been evicted"
        );
        assert_eq!(bounded[0].command_id, "cmd-000");
        assert_eq!(
            bounded[MAX_TRACKED_COMMANDS - 1].command_id,
            format!("cmd-{:03}", MAX_TRACKED_COMMANDS - 1)
        );
    }

    fn compaction_start_event(
        seq: i64,
        compaction_id: &str,
        source_command_id: Option<&str>,
        turn: Option<i64>,
    ) -> Value {
        let mut data = json!({
            "compactionId": compaction_id,
            "turn": turn,
        });
        if let Some(source_command_id) = source_command_id {
            data["sourceCommandId"] = json!(source_command_id);
        }
        event(seq, "compaction/start", data)
    }

    fn compaction_summary_event(
        seq: i64,
        compaction_id: &str,
        source_command_id: Option<&str>,
        summary: &str,
        shadowed_range: Option<(i64, i64)>,
        shadowed_seqs: Option<&[i64]>,
        shadowed_token_count: Option<i64>,
    ) -> Value {
        let mut data = json!({
            "compactionId": compaction_id,
            "summary": [{ "type": "text", "text": summary }],
        });
        if let Some(source_command_id) = source_command_id {
            data["sourceCommandId"] = json!(source_command_id);
        }
        if let Some((start, end)) = shadowed_range {
            data["shadowedRange"] = json!({ "start": start, "end": end });
        }
        if let Some(seqs) = shadowed_seqs {
            data["shadowedSeqs"] = json!(seqs);
        }
        if let Some(tokens) = shadowed_token_count {
            data["shadowedTokenCount"] = json!(tokens);
        }
        event(seq, "compaction/summary", data)
    }

    fn compact_checkpoint_event(
        seq: i64,
        compaction_id: &str,
        source_command_id: Option<&str>,
        start_seq: i64,
        end_seq: i64,
    ) -> Value {
        let mut source = json!({
            "kind": "compact-checkpoint",
            "compactionId": compaction_id,
        });
        if let Some(source_command_id) = source_command_id {
            source["sourceCommandId"] = json!(source_command_id);
        }
        let mut ev = event(
            seq,
            "user/message",
            json!({
                "id": format!("checkpoint-{compaction_id}-{seq}"),
                "role": "user",
                "content": [{ "type": "text", "text": "<compaction-envelope>INTERNAL MODEL PROMPT</compaction-envelope>" }],
                "source": source,
            }),
        );
        ev["surfaceOp"] = json!({ "op": "replace", "startSeq": start_seq, "endSeq": end_seq });
        ev
    }

    fn compaction_end_event(
        seq: i64,
        compaction_id: &str,
        source_command_id: Option<&str>,
        turn: Option<i64>,
        error: Option<&str>,
    ) -> Value {
        let mut data = json!({
            "compactionId": compaction_id,
            "turn": turn,
        });
        if let Some(source_command_id) = source_command_id {
            data["sourceCommandId"] = json!(source_command_id);
        }
        if let Some(error) = error {
            data["error"] = json!(error);
        }
        event(seq, "compaction/end", data)
    }

    #[test]
    fn compaction_checkpoint_preserves_prior_history_and_never_renders_model_envelope() {
        let mut reducer = reducer();
        let events = [
            turn_start_at(1, 1),
            user(2, "user-1", "first question"),
            tool_call(3, "call-1"),
            tool_result(4, "call-1", "full bash output", None),
            assistant_at(5, 1, 1, "model-1", "first answer"),
            turn_end_at(6, 1, "completed"),
            compaction_start_event(7, "cmp-1", Some("cmd-1"), None),
            compaction_summary_event(
                8,
                "cmp-1",
                Some("cmd-1"),
                "Kept summary line 1\nKept summary line 2",
                Some((2, 5)),
                Some(&[2, 3, 4, 5]),
                Some(1280),
            ),
            compact_checkpoint_event(9, "cmp-1", Some("cmd-1"), 2, 5),
            compaction_end_event(10, "cmp-1", Some("cmd-1"), None, None),
            turn_start_at(11, 2),
            user(12, "user-2", "follow-up question"),
        ];
        reducer
            .apply(&snapshot(&events, 12, Some("Compacted"), false, false))
            .unwrap();

        let projection = reducer.projection();
        assert_eq!(
            ids(&projection),
            [
                "user:user-1",
                "tool:call-1",
                "model:model-1",
                "compaction:cmp-1",
                "user:user-2"
            ]
        );
        let call = tool(&projection, "call-1");
        assert_eq!(call.execution, ExecutionState::Succeeded);
        assert_eq!(call.output.as_deref(), Some("full bash output"));
        assert!(projection.items.iter().all(|item| match item {
            TimelineItem::User { text, .. } => !text.contains("INTERNAL MODEL PROMPT"),
            TimelineItem::Model { markdown, .. } => !markdown.contains("INTERNAL MODEL PROMPT"),
            TimelineItem::Tool(_) | TimelineItem::Command(_) | TimelineItem::Compaction(_) => true,
        }));
        assert!(!reducer.has_active_compaction());
        assert_eq!(
            reducer.compaction_entries(),
            vec![HostCompactionEntry {
                compaction_id: "cmp-1".to_owned(),
                source_command_id: Some("cmd-1".to_owned()),
                turn: None,
                status: HostCompactionStatus::Completed,
                summary: Some("Kept summary line 1\nKept summary line 2".to_owned()),
                shadowed_item_count: Some(4),
                shadowed_token_count: Some(1280),
                shadowed_range: Some((2, 5)),
                start_seq: Some(7),
                summary_seq: Some(8),
                checkpoint_seq: Some(9),
                end_seq: Some(10),
                anchor_seq: 9,
            }]
        );
    }

    #[test]
    fn compaction_second_pass_accepts_start_seq_greater_than_end_seq() {
        let mut reducer = reducer();
        // Second compaction replaces a surface span starting at the earlier
        // high-seq checkpoint (seq 5) through an older/lower seq (seq 2).
        let events = [
            user(1, "user-1", "turn 1"),
            assistant(2, "model-1", "reply 1"),
            compaction_start_event(3, "cmp-1", None, Some(1)),
            compaction_summary_event(
                4,
                "cmp-1",
                None,
                "first summary",
                Some((1, 2)),
                Some(&[1, 2]),
                Some(200),
            ),
            compact_checkpoint_event(5, "cmp-1", None, 1, 2),
            compaction_end_event(6, "cmp-1", None, Some(1), None),
            user(7, "user-2", "turn 2"),
            compaction_start_event(8, "cmp-2", None, Some(2)),
            compaction_summary_event(
                9,
                "cmp-2",
                None,
                "second summary",
                Some((5, 2)),
                Some(&[5, 7]),
                Some(400),
            ),
            compact_checkpoint_event(10, "cmp-2", None, 5, 2),
            compaction_end_event(11, "cmp-2", None, Some(2), None),
        ];
        reducer
            .apply(&snapshot(&events, 11, Some("Multi-compact"), false, false))
            .unwrap();

        let projection = reducer.projection();
        assert_eq!(
            ids(&projection),
            [
                "user:user-1",
                "model:model-1",
                "user:user-2",
                "compaction:cmp-1",
                "compaction:cmp-2"
            ]
        );
        let entries = reducer.compaction_entries();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].compaction_id, "cmp-1");
        assert_eq!(entries[0].anchor_seq, 5);
        assert_eq!(entries[1].compaction_id, "cmp-2");
        assert_eq!(entries[1].anchor_seq, 10);
        assert_eq!(entries[1].shadowed_range, Some((5, 2)));

        // Negative startSeq/endSeq must still be rejected as protocol errors.
        let mut bad_checkpoint = compact_checkpoint_event(12, "cmp-bad", None, -1, 2);
        assert!(reducer.apply(&frame(bad_checkpoint.clone())).is_err());
        bad_checkpoint["surfaceOp"] = json!({ "op": "replace", "startSeq": 5, "endSeq": -2 });
        assert!(reducer.apply(&frame(bad_checkpoint)).is_err());
    }

    #[test]
    fn compaction_running_completed_failed_and_manual_source_command_id_projection() {
        let mut reducer = reducer();
        reducer
            .apply(&snapshot(&[], -1, Some("Live compaction"), true, false))
            .unwrap();
        assert!(!reducer.has_active_compaction());

        // Manual `/compact` (turn == null) starts compaction while session execution stays idle.
        reducer
            .apply(&frame(command_run_event(0, "cmd-compact", "compact", None)))
            .unwrap();
        reducer
            .apply(&frame(compaction_start_event(
                1,
                "cmp-manual",
                Some("cmd-compact"),
                None,
            )))
            .unwrap();
        assert!(reducer.has_active_compaction());
        let running = &reducer.compaction_entries()[0];
        assert_eq!(
            (
                running.compaction_id.as_str(),
                running.source_command_id.as_deref(),
                running.turn,
                &running.status,
                running.start_seq,
                running.anchor_seq,
            ),
            (
                "cmp-manual",
                Some("cmd-compact"),
                None,
                &HostCompactionStatus::Running,
                Some(1),
                1,
            )
        );

        // Summary + checkpoint keep lock active until compaction/end closes it.
        let oversized_summary = format!("Line 1\r\n\x00Line 2\n{}", "文".repeat(12_000));
        for ev in [
            compaction_summary_event(
                2,
                "cmp-manual",
                Some("cmd-compact"),
                &oversized_summary,
                Some((0, 1)),
                Some(&[0, 1]),
                Some(512),
            ),
            compact_checkpoint_event(3, "cmp-manual", Some("cmd-compact"), 0, 1),
        ] {
            reducer.apply(&frame(ev)).unwrap();
        }
        assert!(reducer.has_active_compaction());
        reducer
            .apply(&frame(compaction_end_event(
                4,
                "cmp-manual",
                Some("cmd-compact"),
                None,
                None,
            )))
            .unwrap();
        assert!(!reducer.has_active_compaction());

        // Automatic in-turn compaction (turn == Some(3)) that fails with a sanitized error.
        let fail_start = compaction_start_event(5, "cmp-auto-fail", None, Some(3));
        reducer.apply(&frame(fail_start)).unwrap();
        assert!(reducer.has_active_compaction());
        let fail_end = compaction_end_event(
            6,
            "cmp-auto-fail",
            None,
            Some(3),
            Some("Model timeout\r\n\x1bretry later"),
        );
        reducer.apply(&frame(fail_end)).unwrap();
        assert!(!reducer.has_active_compaction());

        let entries = reducer.compaction_entries();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].compaction_id, "cmp-manual");
        assert_eq!(entries[0].status, HostCompactionStatus::Completed);
        assert_eq!(entries[0].source_command_id.as_deref(), Some("cmd-compact"));
        assert_eq!(entries[0].turn, None);
        let summary = entries[0].summary.as_deref().unwrap();
        assert!(summary.starts_with("Line 1\nLine 2\n"));
        assert!(!summary.contains('\r') && !summary.contains('\0'));
        assert!(summary.ends_with('…'));
        assert!(summary.len() <= MAX_COMPACTION_SUMMARY_BYTES + '…'.len_utf8());

        assert_eq!(entries[1].compaction_id, "cmp-auto-fail");
        assert_eq!(entries[1].source_command_id, None);
        assert_eq!(entries[1].turn, Some(3));
        assert_eq!(
            entries[1].status,
            HostCompactionStatus::Failed {
                error: "Model timeout\nretry later".to_owned(),
            }
        );
        assert_eq!(entries[1].anchor_seq, 5);
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn compaction_older_page_backfills_split_summary_and_preserves_pre_compaction_messages() {
        let mut reducer = reducer();
        // Initial snapshot starts mid-compaction at compact-checkpoint + compaction/end.
        reducer
            .apply(&snapshot(
                &[
                    compact_checkpoint_event(9, "cmp-split", None, 2, 5),
                    compaction_end_event(10, "cmp-split", None, None, None),
                    turn_start_at(11, 2),
                    user(12, "user-2", "after compaction"),
                ],
                12,
                Some("Split compaction"),
                false,
                true,
            ))
            .unwrap();

        assert!(!reducer.has_active_compaction());
        let split_projection = reducer.projection();
        assert_eq!(
            ids(&split_projection),
            ["compaction:cmp-split", "user:user-2"]
        );
        let TimelineItem::Compaction(split_item) = &split_projection.items[0] else {
            panic!("expected window-split TimelineItem::Compaction");
        };
        assert_eq!(split_item.compaction_id, "cmp-split");
        assert_eq!(split_item.summary, None);
        assert!(!split_item.is_manual);
        assert_eq!(
            reducer.compaction_entries(),
            vec![HostCompactionEntry {
                compaction_id: "cmp-split".to_owned(),
                source_command_id: None,
                turn: None,
                status: HostCompactionStatus::Completed,
                summary: None,
                shadowed_item_count: None,
                shadowed_token_count: None,
                shadowed_range: None,
                start_seq: None,
                summary_seq: None,
                checkpoint_seq: Some(9),
                end_seq: Some(10),
                anchor_seq: 9,
            }]
        );

        // Older page brings pre-compaction messages + tool result plus start & summary for `cmp-split`.
        let page = history_page(
            &[
                turn_start_at(1, 1),
                user(2, "user-1", "before compaction"),
                tool_call(3, "call-old"),
                tool_result(4, "call-old", "older full output", None),
                assistant_at(5, 1, 1, "model-1", "older answer"),
                turn_end_at(6, 1, "completed"),
                compaction_start_event(7, "cmp-split", Some("cmd-split"), Some(1)),
                compaction_summary_event(
                    8,
                    "cmp-split",
                    Some("cmd-split"),
                    "Backfilled summary\nWith details",
                    Some((2, 5)),
                    Some(&[2, 3, 4, 5]),
                    Some(2048),
                ),
            ],
            12,
            false,
        );
        let summary = reducer.apply_older_page(&page).unwrap();
        assert_eq!(summary.event_count, 8);
        assert_eq!(summary.inserted_items, 3);

        let projection = reducer.projection();
        assert_eq!(
            ids(&projection),
            [
                "user:user-1",
                "tool:call-old",
                "model:model-1",
                "compaction:cmp-split",
                "user:user-2"
            ]
        );
        let TimelineItem::Compaction(backfilled_item) = &projection.items[3] else {
            panic!("expected backfilled TimelineItem::Compaction");
        };
        assert_eq!(backfilled_item.compaction_id, "cmp-split");
        assert_eq!(
            projection.items[3].stable_id(),
            split_projection.items[0].stable_id()
        );
        assert!(backfilled_item.is_manual);
        assert_eq!(
            backfilled_item.source_command_id.as_deref(),
            Some("cmd-split")
        );
        assert_eq!(
            backfilled_item.summary.as_deref(),
            Some("Backfilled summary\nWith details")
        );
        assert_eq!(backfilled_item.shadowed_item_count, Some(4));
        assert_eq!(backfilled_item.shadowed_token_count, Some(2048));
        let old_call = tool(&projection, "call-old");
        assert_eq!(old_call.execution, ExecutionState::Succeeded);
        assert_eq!(old_call.output.as_deref(), Some("older full output"));

        // Single deduplicated entry backfilled with summary, counts, and metadata; status stays Completed.
        assert!(!reducer.has_active_compaction());
        assert_eq!(
            reducer.compaction_entries(),
            vec![HostCompactionEntry {
                compaction_id: "cmp-split".to_owned(),
                source_command_id: Some("cmd-split".to_owned()),
                turn: Some(1),
                status: HostCompactionStatus::Completed,
                summary: Some("Backfilled summary\nWith details".to_owned()),
                shadowed_item_count: Some(4),
                shadowed_token_count: Some(2048),
                shadowed_range: Some((2, 5)),
                start_seq: Some(7),
                summary_seq: Some(8),
                checkpoint_seq: Some(9),
                end_seq: Some(10),
                anchor_seq: 9,
            }]
        );
    }

    #[test]
    fn compaction_prune_and_image_offload_preserve_visible_tool_output_and_track_offloads() {
        let mut reducer = reducer();
        let mut pruned_existing = tool_result(5, "call-1", "[pruned by tool-result-pruner]", None);
        pruned_existing["surfaceOp"] = json!({ "op": "replace", "startSeq": 3, "endSeq": 3 });
        let mut pruned_fallback = tool_result(7, "call-2", "[pruned fallback output]", None);
        pruned_fallback["surfaceOp"] = json!({ "op": "replace", "startSeq": 6, "endSeq": 6 });

        let mut pruned_empty = tool_result(10, "call-3", "[pruned empty output]", None);
        pruned_empty["surfaceOp"] = json!({ "op": "replace", "startSeq": 9, "endSeq": 9 });

        let events = [
            user(1, "user-1", "inspect screenshot"),
            tool_call(2, "call-1"),
            tool_result(3, "call-1", "full untruncated tool output", None),
            event(
                4,
                "compaction/prune",
                json!({
                    "shadowedRange": { "start": 3, "end": 3 },
                    "shadowedSeqs": [3],
                    "shadowedTokenCount": 900,
                }),
            ),
            pruned_existing,
            tool_call(6, "call-2"),
            pruned_fallback,
            tool_call(8, "call-3"),
            tool_result(9, "call-3", "", None),
            pruned_empty,
            event(
                11,
                "image/offload",
                json!({
                    "targets": [
                        { "seq": 1, "imageIndexes": [0, 2] },
                        { "seq": 3, "imageIndexes": [1] },
                    ],
                }),
            ),
        ];
        reducer
            .apply(&snapshot(
                &events,
                11,
                Some("Prune and offload"),
                false,
                false,
            ))
            .unwrap();

        let projection = reducer.projection();
        assert_eq!(
            ids(&projection),
            ["user:user-1", "tool:call-1", "tool:call-2", "tool:call-3"]
        );

        // Existing full tool output is preserved despite compaction/prune + replace tool/result.
        let call_1 = tool(&projection, "call-1");
        assert_eq!(call_1.execution, ExecutionState::Succeeded);
        assert_eq!(
            call_1.output.as_deref(),
            Some("full untruncated tool output")
        );

        // When no prior output existed in the visible window, the replacement fallback is used.
        let call_2 = tool(&projection, "call-2");
        assert_eq!(call_2.execution, ExecutionState::Succeeded);
        assert_eq!(call_2.output.as_deref(), Some("[pruned fallback output]"));

        // A legitimate empty tool output is also preserved instead of overwritten by replace.
        let call_3 = tool(&projection, "call-3");
        assert_eq!(call_3.execution, ExecutionState::Succeeded);
        assert_eq!(call_3.output.as_deref(), Some(""));

        // Offloaded image targets are tracked by `(seq, image_index)`.
        assert!(reducer.is_image_offloaded(1, 0));
        assert!(!reducer.is_image_offloaded(1, 1));
        assert!(reducer.is_image_offloaded(1, 2));
        assert!(reducer.is_image_offloaded(3, 1));
        assert!(!reducer.is_image_offloaded(99, 0));
        assert_eq!(
            reducer.offloaded_image_targets(),
            &BTreeMap::from([(1, BTreeSet::from([0, 2])), (3, BTreeSet::from([1])),])
        );
    }

    #[test]
    fn compaction_eviction_empty_error_and_older_image_offload_merge() {
        use HostCompactionStatus::{Completed, Failed};
        let end = |seq, id, err| {
            event(
                seq,
                "compaction/end",
                json!({ "compactionId": id, "error": err }),
            )
        };
        let offload = |seq, targets| event(seq, "image/offload", json!({ "targets": targets }));
        let failed = |msg: &str| Failed {
            error: msg.to_owned(),
        };

        // 1. Empty string and message-less object errors still mark compaction Failed,
        // while `null` and `false` remain Completed.
        let mut errors = reducer();
        let error_events = [
            end(1, "cmp-empty-str", json!("")),
            end(2, "cmp-obj-no-msg", json!({ "code": "E_FAIL" })),
            end(3, "cmp-obj-msg", json!({ "message": "rate limited" })),
            end(4, "cmp-null", Value::Null),
            end(5, "cmp-false", json!(false)),
        ];
        errors
            .apply(&snapshot(&error_events, 5, Some("Errors"), false, false))
            .unwrap();
        let statuses: Vec<_> = errors
            .compaction_entries()
            .into_iter()
            .map(|e| e.status)
            .collect();
        assert_eq!(
            statuses,
            vec![
                failed(""),
                failed(""),
                failed("rate limited"),
                Completed,
                Completed
            ]
        );

        // 2. Older-page `image/offload` merges into existing targets without losing newer indexes.
        let mut paged = reducer();
        let new_events = [
            user(10, "user-new", "later"),
            offload(
                11,
                json!([{ "seq": 5, "imageIndexes": [2] }, { "seq": 10, "imageIndexes": [0] }]),
            ),
        ];
        paged
            .apply(&snapshot(&new_events, 11, Some("Paged"), false, true))
            .unwrap();
        let old_events = [
            user(8, "user-old", "earlier"),
            offload(
                9,
                json!([{ "seq": 5, "imageIndexes": [0, 1] }, { "seq": 2, "imageIndexes": [3] }]),
            ),
        ];
        paged
            .apply_older_page(&history_page(&old_events, 11, false))
            .unwrap();
        let expected = BTreeMap::from([
            (2, BTreeSet::from([3])),
            (5, BTreeSet::from([0, 1, 2])),
            (10, BTreeSet::from([0])),
        ]);
        assert_eq!(paged.offloaded_image_targets(), &expected);

        // 3. Compaction and offloaded-image tracking stay bounded by their respective caps.
        let mut bounded = reducer();
        let total_cmp = i64::try_from(MAX_TRACKED_COMPACTIONS + 4).unwrap();
        let cmp_events: Vec<_> = (0..total_cmp)
            .map(|i| compaction_end_event(i, &format!("cmp-{i:03}"), None, None, None))
            .collect();
        bounded
            .apply(&snapshot(
                &cmp_events,
                total_cmp - 1,
                Some("Bounded"),
                false,
                false,
            ))
            .unwrap();
        let entries = bounded.compaction_entries();
        assert_eq!(entries.len(), MAX_TRACKED_COMPACTIONS);
        assert_eq!(entries[0].compaction_id, "cmp-004");
        assert_eq!(
            entries.last().unwrap().compaction_id,
            format!("cmp-{:03}", total_cmp - 1)
        );

        let total_seqs = i64::try_from(MAX_OFFLOADED_IMAGE_SEQS + 4).unwrap();
        let targets: Vec<_> = (0..total_seqs)
            .map(|s| json!({ "seq": s, "imageIndexes": [0] }))
            .collect();
        bounded
            .apply(&frame(offload(total_cmp, json!(targets))))
            .unwrap();
        assert_eq!(
            bounded.offloaded_image_targets().len(),
            MAX_OFFLOADED_IMAGE_SEQS
        );
        assert!(!bounded.is_image_offloaded(0, 0) && !bounded.is_image_offloaded(3, 0));
        assert!(bounded.is_image_offloaded(4, 0) && bounded.is_image_offloaded(total_seqs - 1, 0));
    }

    #[test]
    #[allow(clippy::too_many_lines)]
    fn compaction_manual_compact_merges_by_source_command_id_and_preserves_noop_or_busy_commands() {
        use super::super::{CommandStatus, CompactionStatus};

        let mut reducer = reducer();
        reducer
            .apply(&snapshot(
                &[
                    turn_start_at(1, 1),
                    user(2, "user-1", "initial prompt"),
                    assistant_at(3, 1, 1, "model-1", "initial reply"),
                    turn_end_at(4, 1, "completed"),
                ],
                4,
                Some("Compact merge"),
                false,
                false,
            ))
            .unwrap();

        // 1. `/compact` returning no-op (no `compaction/*`) stays a standard TimelineItem::Command.
        reducer
            .apply(&frame(command_run_event(5, "cmd-noop", "compact", None)))
            .unwrap();
        reducer
            .apply(&frame(command_done_event(
                6,
                "cmd-noop",
                "success",
                Some("No compactable history yet."),
                None,
            )))
            .unwrap();

        // 2. `/compact` failing with busy error (no `compaction/*`) stays a TimelineItem::Command.
        reducer
            .apply(&frame(command_run_event(7, "cmd-busy", "compact", None)))
            .unwrap();
        reducer
            .apply(&frame(command_done_event(
                8,
                "cmd-busy",
                "error",
                Some("Compaction is unavailable because the agent is busy."),
                None,
            )))
            .unwrap();

        // 3. Manual `/compact` brief window: `command/run` alone shows as Command until `compaction/start` lands.
        reducer
            .apply(&frame(command_run_event(9, "cmd-manual", "compact", None)))
            .unwrap();
        let brief = reducer.projection();
        assert!(!brief.has_active_compaction());
        assert_eq!(
            ids(&brief),
            [
                "user:user-1",
                "model:model-1",
                "command:cmd-noop",
                "command:cmd-busy",
                "command:cmd-manual",
            ]
        );

        // 4. Once `compaction/start` lands with `sourceCommandId == "cmd-manual"`, the duplicate
        //    Command disappears immediately and ONE single `TimelineItem::Compaction` renders.
        reducer
            .apply(&frame(compaction_start_event(
                10,
                "cmp-manual",
                Some("cmd-manual"),
                None,
            )))
            .unwrap();
        let running = reducer.projection();
        assert!(running.has_active_compaction());
        assert_eq!(
            ids(&running),
            [
                "user:user-1",
                "model:model-1",
                "command:cmd-noop",
                "command:cmd-busy",
                "compaction:cmp-manual",
            ]
        );
        let TimelineItem::Compaction(running_item) = &running.items[4] else {
            panic!("expected merged running TimelineItem::Compaction");
        };
        assert_eq!(running_item.compaction_id, "cmp-manual");
        assert_eq!(
            running_item.source_command_id.as_deref(),
            Some("cmd-manual")
        );
        assert!(running_item.is_manual);
        assert_eq!(running_item.status, CompactionStatus::Running);
        assert_eq!(running_item.summary, None);

        // 5. Compaction completes and `command/done` lands: still ZERO duplicate `Command` for `cmd-manual`.
        for ev in [
            compaction_summary_event(
                11,
                "cmp-manual",
                Some("cmd-manual"),
                "Merged manual compaction summary",
                Some((2, 3)),
                Some(&[2, 3]),
                Some(640),
            ),
            compact_checkpoint_event(12, "cmp-manual", Some("cmd-manual"), 2, 3),
            compaction_end_event(13, "cmp-manual", Some("cmd-manual"), None, None),
            command_done_event(
                14,
                "cmd-manual",
                "success",
                Some("Compacted 2 items"),
                Some(11),
            ),
        ] {
            reducer.apply(&frame(ev)).unwrap();
        }
        let completed = reducer.projection();
        assert!(!completed.has_active_compaction());
        assert_eq!(
            ids(&completed),
            [
                "user:user-1",
                "model:model-1",
                "command:cmd-noop",
                "command:cmd-busy",
                "compaction:cmp-manual",
            ]
        );
        let TimelineItem::Command(noop_cmd) = &completed.items[2] else {
            panic!("expected noop TimelineItem::Command");
        };
        assert!(matches!(
            &noop_cmd.status,
            CommandStatus::Success { text: Some(text) } if text.as_ref() == "No compactable history yet."
        ));
        let TimelineItem::Command(busy_cmd) = &completed.items[3] else {
            panic!("expected busy TimelineItem::Command");
        };
        assert!(matches!(
            &busy_cmd.status,
            CommandStatus::Error { text } if text.contains("busy")
        ));
        let TimelineItem::Compaction(done_item) = &completed.items[4] else {
            panic!("expected completed TimelineItem::Compaction");
        };
        assert_eq!(done_item.status, CompactionStatus::Completed);
        assert!(done_item.is_manual);
        assert_eq!(
            done_item.summary.as_deref(),
            Some("Merged manual compaction summary")
        );
        assert_eq!(done_item.shadowed_item_count, Some(2));
        assert_eq!(done_item.shadowed_token_count, Some(640));
        assert_eq!(done_item.anchor_seq, 12);
    }

    #[test]
    fn compaction_interleaves_outside_turn_spans_and_updates_active_turn_header() {
        use super::super::{CompactionStatus, ConnectionState};

        let mut reducer = reducer();
        let events = [
            turn_start_at(1, 1),
            user(2, "user-1", "turn 1 prompt"),
            assistant_at(3, 1, 1, "model-1", "turn 1 reply"),
            turn_end_at(4, 1, "completed"),
            command_run_event(5, "cmd-compact-1", "compact", None),
            compaction_start_event(6, "cmp-between", Some("cmd-compact-1"), None),
            compaction_summary_event(
                7,
                "cmp-between",
                Some("cmd-compact-1"),
                "Between turns summary",
                Some((2, 3)),
                Some(&[2, 3]),
                Some(320),
            ),
            compact_checkpoint_event(8, "cmp-between", Some("cmd-compact-1"), 2, 3),
            compaction_end_event(9, "cmp-between", Some("cmd-compact-1"), None, None),
            command_done_event(
                10,
                "cmd-compact-1",
                "success",
                Some("Compacted 2 items"),
                Some(7),
            ),
            turn_start_at(11, 2),
            user(12, "user-2", "turn 2 prompt"),
            compaction_start_event(13, "cmp-in-turn", None, Some(2)),
            assistant_at(14, 2, 1, "model-2", "turn 2 partial"),
        ];
        reducer
            .apply(&snapshot(&events, 14, Some("Interleave"), true, false))
            .unwrap();

        let mut projection = reducer.projection();
        projection.connection = ConnectionState::Online;
        assert_eq!(
            ids(&projection),
            [
                "user:user-1",
                "model:model-1",
                "compaction:cmp-between",
                "user:user-2",
                "model:model-2",
                "compaction:cmp-in-turn",
            ]
        );
        // Both TurnSpans stay contiguous and exclude Compaction nodes.
        assert_eq!(
            projection.turns.as_ref(),
            &vec![
                TurnSpan {
                    number: 1,
                    start: 0,
                    len: 2,
                },
                TurnSpan {
                    number: 2,
                    start: 3,
                    len: 2,
                },
            ]
        );
        assert!(projection.has_active_compaction());
        let header = projection
            .active_turn_header()
            .expect("active turn header during auto compaction");
        assert_eq!(header.number, 2);
        assert_eq!(header.status.as_ref(), "Compacting context · 1 step");

        let TimelineItem::Compaction(in_turn) = &projection.items[5] else {
            panic!("expected in-turn auto compaction item");
        };
        assert!(!in_turn.is_manual);
        assert_eq!(in_turn.status, CompactionStatus::Running);

        // Once auto compaction completes while Turn 2 is still running, header returns to Working.
        reducer
            .apply(&frame(compaction_end_event(
                15,
                "cmp-in-turn",
                None,
                Some(2),
                None,
            )))
            .unwrap();
        let mut after_compaction = reducer.projection();
        after_compaction.connection = ConnectionState::Online;
        assert!(!after_compaction.has_active_compaction());
        let header_after = after_compaction
            .active_turn_header()
            .expect("active turn header after compaction");
        assert_eq!(header_after.status.as_ref(), "Working · 1 step");
    }

    fn user_with_content(seq: i64, id: &str, content: &Value) -> Value {
        surface(
            seq,
            "user/message",
            json!({
                "id": id,
                "role": "user",
                "source": { "kind": "user" },
                "content": content,
            }),
        )
    }

    fn sample_image_attachment(id: &str, name: Option<&str>) -> Value {
        json!({
            "attachmentId": id,
            "mediaType": "image/png",
            "bytes": 2048,
            "width": 320,
            "height": 240,
            "name": name,
        })
    }

    fn expected_image_attachment(id: &str, name: Option<&str>) -> ImageAttachmentRef {
        ImageAttachmentRef {
            attachment_id: id.to_owned(),
            media_type: "image/png".to_owned(),
            bytes: 2048,
            width: 320,
            height: 240,
            name: name.map(str::to_owned),
            original_dimensions: None,
        }
    }

    fn sample_file_attachment(id: &str, name: &str, bytes: u64) -> Value {
        json!({
            "attachmentId": id,
            "name": name,
            "bytes": bytes,
        })
    }

    #[test]
    fn attachment_user_message_preserves_image_and_file_blocks_including_attachment_only() {
        let mut reducer = reducer();
        let events = [
            // Attachment-only user message (empty text, file + image) must NOT be dropped.
            user_with_content(
                1,
                "u-attach-only",
                &json!([
                    { "type": "file", "attachment": sample_file_attachment("sha256:f1", "notes.txt", 42) },
                    { "type": "image", "attachment": sample_image_attachment("sha256:i1", Some("shot.png")) },
                ]),
            ),
            // Mixed text + multiple images (with inline `offloaded: true` on second) + file.
            user_with_content(
                2,
                "u-mixed",
                &json!([
                    { "type": "text", "text": "compare these" },
                    { "type": "image", "attachment": sample_image_attachment("sha256:i2", None) },
                    { "type": "file", "attachment": sample_file_attachment("sha256:f2", "spec.md", 128) },
                    { "type": "image", "attachment": sample_image_attachment("sha256:i3", Some("after.png")), "offloaded": true },
                ]),
            ),
            // Empty text + no valid attachments is still omitted.
            user_with_content(3, "u-empty", &json!([])),
        ];

        reducer
            .apply(&snapshot(&events, 3, Some("Attachments"), false, false))
            .unwrap();

        let projection = reducer.projection();
        assert_eq!(ids(&projection), ["user:u-attach-only", "user:u-mixed"]);

        let attachments = reducer.user_message_attachments();
        assert_eq!(attachments.len(), 2);
        let expected_attach_only = vec![
            HostUserAttachment::File(FileAttachmentRef {
                attachment_id: "sha256:f1".to_owned(),
                name: "notes.txt".to_owned(),
                bytes: 42,
            }),
            HostUserAttachment::Image {
                attachment: expected_image_attachment("sha256:i1", Some("shot.png")),
                image_index: 0,
                offloaded: false,
            },
        ];
        let expected_mixed = vec![
            HostUserAttachment::Image {
                attachment: expected_image_attachment("sha256:i2", None),
                image_index: 0,
                offloaded: false,
            },
            HostUserAttachment::File(FileAttachmentRef {
                attachment_id: "sha256:f2".to_owned(),
                name: "spec.md".to_owned(),
                bytes: 128,
            }),
            HostUserAttachment::Image {
                attachment: expected_image_attachment("sha256:i3", Some("after.png")),
                image_index: 1,
                offloaded: true,
            },
        ];
        assert_eq!(attachments["u-attach-only"], expected_attach_only);
        assert_eq!(attachments["u-mixed"], expected_mixed);
        assert_eq!(
            projection.items[0],
            TimelineItem::User {
                id: "u-attach-only".to_owned(),
                text: Rc::from(""),
                attachments: expected_attach_only
                    .iter()
                    .map(super::super::UserAttachmentProjection::from)
                    .collect(),
            }
        );
        assert_eq!(
            projection.items[1],
            TimelineItem::User {
                id: "u-mixed".to_owned(),
                text: Rc::from("compare these"),
                attachments: expected_mixed
                    .iter()
                    .map(super::super::UserAttachmentProjection::from)
                    .collect(),
            }
        );

        // Replacing snapshot rebuilds user attachments cleanly without leaking prior messages.
        reducer
            .apply(&snapshot(
                &[user(4, "u-text-only", "plain")],
                4,
                Some("Clean"),
                false,
                false,
            ))
            .unwrap();
        assert!(reducer.user_message_attachments().is_empty());
    }

    #[test]
    fn attachment_image_offload_and_older_page_merge_marks_images_offloaded() {
        let mut reducer = reducer();
        // Tail window already contains a newer `image/offload` targeting seq 2 imageIndex 1
        // plus a newer user message at seq 10.
        let tail_events = [
            user_with_content(
                10,
                "u-new",
                &json!([
                    { "type": "image", "attachment": sample_image_attachment("sha256:new0", Some("new.png")) },
                ]),
            ),
            event(
                11,
                "image/offload",
                json!({
                    "targets": [
                        { "seq": 8, "imageIndexes": [1] },
                        { "seq": 10, "imageIndexes": [0] },
                    ],
                }),
            ),
        ];
        reducer
            .apply(&snapshot(
                &tail_events,
                11,
                Some("Offload merge"),
                false,
                true,
            ))
            .unwrap();

        let tail_attachments = reducer.user_message_attachments();
        assert!(matches!(
            tail_attachments["u-new"].as_slice(),
            [HostUserAttachment::Image {
                image_index: 0,
                offloaded: true,
                ..
            }]
        ));

        // Page in an older user message at seq 8 with two images (indexes 0 and 1) and an older
        // `image/offload` targeting seq 8 imageIndex 0.
        let older_events = [
            user_with_content(
                8,
                "u-old",
                &json!([
                    { "type": "image", "attachment": sample_image_attachment("sha256:old0", Some("a.png")) },
                    { "type": "image", "attachment": sample_image_attachment("sha256:old1", Some("b.png")) },
                ]),
            ),
            event(
                9,
                "image/offload",
                json!({
                    "targets": [{ "seq": 8, "imageIndexes": [0] }],
                }),
            ),
        ];
        reducer
            .apply_older_page(&history_page(&older_events, 11, false))
            .unwrap();

        let projection = reducer.projection();
        assert_eq!(ids(&projection), ["user:u-old", "user:u-new"]);

        let merged = reducer.user_message_attachments();
        assert_eq!(merged["u-old"].len(), 2);
        assert!(matches!(
            merged["u-old"][0],
            HostUserAttachment::Image {
                image_index: 0,
                offloaded: true,
                ..
            }
        ));
        assert!(matches!(
            merged["u-old"][1],
            HostUserAttachment::Image {
                image_index: 1,
                offloaded: true,
                ..
            }
        ));
        let merged_projection = reducer.projection();
        assert!(merged_projection.items.iter().any(|item| matches!(
            item,
            TimelineItem::User { id, attachments, .. }
                if id == "u-old"
                    && matches!(
                        attachments.as_slice(),
                        [
                            super::super::UserAttachmentProjection::Image { image_index: 0, offloaded: true, .. },
                            super::super::UserAttachmentProjection::Image { image_index: 1, offloaded: true, .. },
                        ]
                    )
        )));
    }

    #[test]
    fn attachment_image_limits_projection_parses_updates_and_resets() {
        let mut reducer = reducer();
        assert_eq!(reducer.image_limits(), None);

        // 1. Follow snapshot with `imageLimits` populates the projection.
        let mut snap = snapshot(&[user(1, "u-1", "hi")], 1, Some("Limits"), false, false);
        snap["projections"] = json!({
            "asOfSeq": 1,
            "values": {
                "imageLimits": {
                    "mediaTypes": ["image/png", "image/jpeg"],
                    "maxImageBytes": 5_000_000,
                    "maxImagesPerMessage": 4,
                    "maxMessageImageBytes": 10_000_000,
                    "maxImagePixels": 16_000_000,
                    "maxImageDimension": 4096,
                }
            }
        });
        reducer.apply(&snap).unwrap();
        let expected_v1 = ImageLimitsProjection {
            media_types: vec!["image/png".to_owned(), "image/jpeg".to_owned()],
            max_image_bytes: 5_000_000,
            max_images_per_message: 4,
            max_message_image_bytes: 10_000_000,
            max_image_pixels: 16_000_000,
            max_image_dimension: 4096,
        };
        assert_eq!(reducer.image_limits(), Some(&expected_v1));
        assert_eq!(reducer.projection().image_limits, Some(expected_v1));

        // 2. Authoritative `SessionProjections` snapshot updates `imageLimits` and returns true.
        let baseline = SessionProjections::Sequenced(metis::client::SessionProjectionBaseline {
            as_of_seq: 2,
            values: std::collections::HashMap::from([(
                "imageLimits".to_owned(),
                json!({
                    "mediaTypes": ["image/png", "image/webp"],
                    "maxImageBytes": 8_000_000,
                    "maxImagesPerMessage": 6,
                    "maxMessageImageBytes": 16_000_000,
                    "maxImagePixels": 20_000_000,
                    "maxImageDimension": 8192,
                }),
            )]),
        });
        assert!(reducer.apply_projections_snapshot(&baseline));
        let expected_v2 = ImageLimitsProjection {
            media_types: vec!["image/png".to_owned(), "image/webp".to_owned()],
            max_image_bytes: 8_000_000,
            max_images_per_message: 6,
            max_message_image_bytes: 16_000_000,
            max_image_pixels: 20_000_000,
            max_image_dimension: 8192,
        };
        assert_eq!(reducer.image_limits(), Some(&expected_v2));
        assert_eq!(reducer.projection().image_limits, Some(expected_v2));

        // 3. Incremental `ProjectionUpdated` with malformed `imageLimits` degrades cleanly to None.
        let malformed_update = SessionProjectionUpdate {
            seq: 3,
            changes: vec![metis::client::SessionProjectionChange {
                key: "imageLimits".to_owned(),
                val: json!({ "mediaTypes": [] }),
            }],
        };
        assert!(reducer.apply_projection_update(&malformed_update));
        assert_eq!(reducer.image_limits(), None);

        // 4. Valid update restores `imageLimits`, and `replace_generation` resets it to None.
        let restored_update = SessionProjectionUpdate {
            seq: 4,
            changes: vec![metis::client::SessionProjectionChange {
                key: "imageLimits".to_owned(),
                val: json!({
                    "mediaTypes": ["image/png"],
                    "maxImageBytes": 1_000_000,
                    "maxImagesPerMessage": 2,
                    "maxMessageImageBytes": 2_000_000,
                    "maxImagePixels": 4_000_000,
                    "maxImageDimension": 2048,
                }),
            }],
        };
        assert!(reducer.apply_projection_update(&restored_update));
        assert!(reducer.image_limits().is_some());

        reducer.replace_generation(2, "client-2");
        assert_eq!(reducer.image_limits(), None);
    }

    #[test]
    fn attachment_user_message_rejects_control_bidi_oversized_and_zero_byte_images() {
        let mut reducer = reducer();
        let oversized = "x".repeat(MAX_USER_ATTACHMENT_NAME_BYTES + 1);
        let events = [user_with_content(
            1,
            "u-sanitized",
            &json!([
                { "type": "text", "text": "check" },
                { "type": "file", "attachment": sample_file_attachment("sha256:bad1", "evil\nname.txt", 10) },
                { "type": "file", "attachment": sample_file_attachment("sha256:bad2", "spoof\u{202E}txt.exe", 10) },
                { "type": "file", "attachment": sample_file_attachment("sha256:bad3", &oversized, 10) },
                { "type": "image", "attachment": {
                    "attachmentId": "sha256:zero",
                    "mediaType": "image/png",
                    "bytes": 0,
                    "width": 10,
                    "height": 10,
                    "name": "zero.png"
                }},
                { "type": "image", "attachment": sample_image_attachment("sha256:bad-img", Some("bad\x1b.png")) },
                { "type": "image", "attachment": sample_image_attachment("sha256:empty-name", Some("")) },
                { "type": "file", "attachment": sample_file_attachment("sha256:good-file", "clean.rs", 25) },
            ]),
        )];
        reducer
            .apply(&snapshot(&events, 1, Some("Sanitized"), false, false))
            .unwrap();
        let attachments = reducer.user_message_attachments();
        assert_eq!(
            attachments["u-sanitized"],
            vec![
                HostUserAttachment::Image {
                    attachment: expected_image_attachment("sha256:empty-name", None),
                    image_index: 2,
                    offloaded: false,
                },
                HostUserAttachment::File(FileAttachmentRef {
                    attachment_id: "sha256:good-file".to_owned(),
                    name: "clean.rs".to_owned(),
                    bytes: 25,
                }),
            ]
        );
    }
}
