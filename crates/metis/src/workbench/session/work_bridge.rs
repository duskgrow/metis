//! Standalone Work ledger projection models, RPC helpers, and `work/follow` sync driver.
//!
//! Pure JSON parsers and tree/attention selectors stay independent of GPUI and
//! network IO so they remain directly unit-testable. Async RPC helpers and
//! [`WorkSyncWorker`] talk to Metis Host through [`DshClient`] and
//! [`LocalProjectClient`].

use std::{
    collections::{HashMap, HashSet},
    thread,
    time::Duration,
};

use metis::{
    client::{
        ClientError, ClientResult, DshClient, TransportErrorDisposition, WorkChangeEvent,
        WorkFollowRequest, WorkFollowStream,
    },
    session_transport::LocalProjectClient,
};
use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, watch};

const DEFAULT_RECENT_DONE_LIMIT: u64 = 20;
const WORK_EVENT_CAPACITY: usize = 128;
const WORK_COMMAND_CAPACITY: usize = 64;
const WORK_STREAM_MIN_BACKOFF: Duration = Duration::from_millis(250);
const WORK_STREAM_MAX_BACKOFF: Duration = Duration::from_secs(5);

/// Summary of one Work space from `work/space` or `work/status`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkSpaceSummary {
    pub(crate) id: String,
    /// Space kind: `"git"`, `"directory"`, or `"global"`.
    pub(crate) kind: String,
    pub(crate) name: String,
    pub(crate) root_path: Option<String>,
    pub(crate) git_branch: Option<String>,
}

/// Summary of one Work item (`goal` or `task`) from `work/list`, `work/status`, or `work/show`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkItemSummary {
    pub(crate) id: String,
    pub(crate) space_id: String,
    /// Item kind: `"goal"` or `"task"`.
    pub(crate) kind: String,
    pub(crate) parent_id: Option<String>,
    pub(crate) batch_id: Option<String>,
    pub(crate) state: String,
    pub(crate) title: String,
    pub(crate) priority: Option<String>,
    pub(crate) review_policy: String,
    pub(crate) blocked_by: Vec<String>,
    pub(crate) child_count: usize,
    pub(crate) child_done_count: usize,
    pub(crate) updated_at: String,
    pub(crate) lease_session_id: Option<String>,
    pub(crate) how_to_experience: Option<String>,
}

impl WorkItemSummary {
    /// Whether this item is a two-level parent `"goal"`.
    #[must_use]
    pub(crate) fn is_goal(&self) -> bool {
        self.kind == "goal"
    }

    /// Whether this item is in a terminal or archived state (`"done"`, `"deferred"`, `"dropped"`).
    #[must_use]
    pub(crate) fn is_terminal_state(&self) -> bool {
        matches!(self.state.as_str(), "done" | "deferred" | "dropped")
    }
}

/// Summary of one Work batch from `work/batch` or `work/status`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkBatchSummary {
    pub(crate) id: String,
    pub(crate) space_id: String,
    /// Batch state: `"suggested"`, `"active"`, `"completed"`, or `"dismissed"`.
    pub(crate) state: String,
    pub(crate) title: String,
    pub(crate) rationale: String,
    pub(crate) shared_approach: String,
    pub(crate) item_ids: Vec<String>,
    pub(crate) suggested_item_ids: Vec<String>,
}

/// One handoff or automatic `turn_trace` entry from `work/show`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkHandoffView {
    pub(crate) id: String,
    /// Handoff kind: `"turn_trace"` or `"handoff"`.
    pub(crate) kind: String,
    pub(crate) actor: String,
    pub(crate) session_id: Option<String>,
    pub(crate) summary: String,
    pub(crate) decisions: Vec<String>,
    pub(crate) pitfalls: Vec<String>,
    pub(crate) next_step: Option<String>,
    pub(crate) changed_paths: Vec<String>,
    pub(crate) created_at: String,
}

/// Metadata for one managed artifact attached to a Work delivery.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkArtifactView {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) mime_type: String,
    pub(crate) bytes: u64,
    pub(crate) sha256: String,
}

/// One delivery record with its resolved verification summary and artifacts.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkDeliveryView {
    pub(crate) id: String,
    pub(crate) status: String,
    pub(crate) summary: String,
    pub(crate) how_to_experience: String,
    pub(crate) verification_status: Option<String>,
    pub(crate) verification_summary: Option<String>,
    pub(crate) artifacts: Vec<WorkArtifactView>,
    pub(crate) created_at: String,
    pub(crate) finalized_at: Option<String>,
}

/// Projected execution plan attached to a Work item.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkPlanView {
    pub(crate) scope: Vec<String>,
    pub(crate) estimated_scale: Option<String>,
    pub(crate) steps: Vec<(String, bool)>,
    pub(crate) verification_kind: Option<String>,
    pub(crate) verification_summary: Option<String>,
}

/// One typed reference attached to an item's intent.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkItemRef {
    pub(crate) kind: String,
    pub(crate) target: String,
    pub(crate) label: Option<String>,
}

/// Full 4-part Work item detail from `work/show`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkItemDetail {
    pub(crate) summary: WorkItemSummary,
    pub(crate) why: String,
    pub(crate) goal: String,
    pub(crate) refs: Vec<WorkItemRef>,
    pub(crate) depends_on: Vec<String>,
    pub(crate) related_to: Vec<String>,
    pub(crate) state_reason: Option<String>,
    pub(crate) plan: Option<WorkPlanView>,
    pub(crate) handoffs: Vec<WorkHandoffView>,
    pub(crate) deliveries: Vec<WorkDeliveryView>,
    pub(crate) children: Vec<WorkItemSummary>,
}

/// Aggregate item state counts for one Work space.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkCounts {
    pub(crate) review: usize,
    pub(crate) inbox: usize,
    pub(crate) in_progress: usize,
    pub(crate) todo_ready: usize,
    pub(crate) todo_blocked: usize,
    pub(crate) done: usize,
    pub(crate) deferred: usize,
    pub(crate) dropped: usize,
}

/// Live connection status for the Work projection bridge.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) enum WorkConnectionState {
    #[default]
    Idle,
    Connecting,
    Live,
    Reconnecting,
    Offline(String),
}

/// Complete projected state for the active Work space.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkSpaceSnapshot {
    pub(crate) spaces: Vec<WorkSpaceSummary>,
    pub(crate) active_space: Option<WorkSpaceSummary>,
    /// Active items merged with `recent_done` (deduplicated by `id`).
    pub(crate) items: Vec<WorkItemSummary>,
    pub(crate) recent_done: Vec<WorkItemSummary>,
    pub(crate) batches: Vec<WorkBatchSummary>,
    pub(crate) counts: WorkCounts,
    pub(crate) latest_seq: u64,
    pub(crate) selected_detail: Option<WorkItemDetail>,
    pub(crate) connection_state: WorkConnectionState,
}

/// One top-level node in the two-level `Goal -> Task` tree projection.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct WorkTreeNode {
    pub(crate) item: WorkItemSummary,
    pub(crate) children: Vec<WorkItemSummary>,
}

/// Owner-only UI actions dispatched to Metis Host `work/*` RPCs.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum WorkOwnerAction {
    Approve {
        item_id: String,
        reason: Option<String>,
    },
    Defer {
        item_id: String,
        reason: Option<String>,
    },
    Drop {
        item_id: String,
        reason: Option<String>,
    },
    Reopen {
        item_id: String,
        reason: String,
    },
    Review {
        item_id: String,
        approve: bool,
        note: Option<String>,
    },
    AcceptBatch {
        batch_id: String,
    },
    DismissBatch {
        batch_id: String,
    },
    ReadArtifact {
        item_id: String,
        artifact_id: String,
    },
}

/// Decoded inline preview payload for a `work/artifact` `action: "read"` response.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct WorkArtifactReadPreview {
    pub(crate) name: Option<String>,
    pub(crate) mime_type: Option<String>,
    pub(crate) content: String,
}

const MAX_ARTIFACT_PREVIEW_BYTES: usize = 64 * 1024;
const ARTIFACT_KIB: u64 = 1024;
const ARTIFACT_MIB: u64 = 1024 * 1024;

/// Selector identifying which Work space to load and follow.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct WorkSpaceTarget {
    pub(crate) cwd: Option<String>,
    pub(crate) space_id: Option<String>,
    pub(crate) global: bool,
}

/// Signal emitted by [`WorkFollowDriver`] when `work/follow` advances.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum WorkFollowSignal {
    RefreshNeeded {
        #[cfg(test)]
        event: WorkChangeEvent,
        #[cfg(test)]
        latest_seq: u64,
    },
}

/// Tracks the monotonic `work/follow` cursor and drives live refresh signaling
/// over a connected [`DshClient`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct WorkFollowDriver {
    target: WorkSpaceTarget,
    last_seq: u64,
    #[cfg(test)]
    connection_state: WorkConnectionState,
    has_connected_once: bool,
}

impl WorkFollowDriver {
    /// Create a driver starting at sequence `0` (`WorkConnectionState::Idle`).
    #[must_use]
    pub(crate) fn new(target: WorkSpaceTarget) -> Self {
        Self {
            target,
            last_seq: 0,
            #[cfg(test)]
            connection_state: WorkConnectionState::Idle,
            has_connected_once: false,
        }
    }

    /// Highest `work/follow` sequence observed so far.
    #[must_use]
    pub(crate) const fn last_seq(&self) -> u64 {
        self.last_seq
    }

    /// Current connection state tracked by this driver.
    #[cfg(test)]
    #[must_use]
    pub(crate) const fn connection_state(&self) -> &WorkConnectionState {
        &self.connection_state
    }

    /// Active space selector targeted by this driver.
    #[must_use]
    pub(crate) const fn target(&self) -> &WorkSpaceTarget {
        &self.target
    }

    /// Switch the watched Work space target.
    pub(crate) fn set_target(&mut self, target: WorkSpaceTarget) {
        self.target = target;
    }

    /// Reset the monotonic cursor explicitly (for example after a full reload).
    #[cfg(test)]
    pub(crate) const fn reset_cursor(&mut self, seq: u64) {
        self.last_seq = seq;
    }

    /// Build the [`WorkFollowRequest`] carrying the current target and `after_seq`.
    #[must_use]
    pub(crate) fn follow_request(&self) -> WorkFollowRequest {
        let after_seq = (self.last_seq > 0).then_some(self.last_seq);
        if let Some(space_id) = non_empty_trimmed(self.target.space_id.as_deref()) {
            WorkFollowRequest {
                space_id: Some(space_id.to_owned()),
                project_id: None,
                cwd: None,
                global: None,
                after_seq,
            }
        } else if self.target.global {
            WorkFollowRequest {
                space_id: None,
                project_id: None,
                cwd: None,
                global: Some(true),
                after_seq,
            }
        } else if let Some(cwd) = non_empty_trimmed(self.target.cwd.as_deref()) {
            WorkFollowRequest {
                space_id: None,
                project_id: None,
                cwd: Some(cwd.to_owned()),
                global: None,
                after_seq,
            }
        } else {
            WorkFollowRequest {
                space_id: None,
                project_id: None,
                cwd: None,
                global: Some(true),
                after_seq,
            }
        }
    }

    /// Advance `last_seq` monotonically on an incoming [`WorkChangeEvent`].
    ///
    /// Duplicate or older events (`event.seq <= self.last_seq`) are ignored and
    /// return `None` so callers never trigger redundant snapshot refreshes.
    #[must_use]
    pub(crate) fn observe_event(&mut self, event: &WorkChangeEvent) -> Option<WorkFollowSignal> {
        if event.seq <= self.last_seq {
            return None;
        }
        self.last_seq = event.seq;
        Some(WorkFollowSignal::RefreshNeeded {
            #[cfg(test)]
            event: event.clone(),
            #[cfg(test)]
            latest_seq: self.last_seq,
        })
    }

    /// Subscribe to `work/follow` on `client` using the current target and `last_seq`.
    pub(crate) async fn subscribe(&mut self, client: &DshClient) -> ClientResult<WorkFollowStream> {
        #[cfg(test)]
        {
            self.connection_state = if self.has_connected_once {
                WorkConnectionState::Reconnecting
            } else {
                WorkConnectionState::Connecting
            };
        }
        match client.follow_work(self.follow_request()).await {
            Ok(stream) => {
                self.has_connected_once = true;
                #[cfg(test)]
                {
                    self.connection_state = WorkConnectionState::Live;
                }
                Ok(stream)
            }
            Err(error) => {
                #[cfg(test)]
                {
                    self.connection_state = connection_state_for_error(&error);
                }
                Err(error)
            }
        }
    }
}

/// Commands accepted by [`WorkSyncWorker`] from Workbench UI code.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum WorkSyncCommand {
    Refresh,
    SelectSpace(WorkSpaceTarget),
    SelectDetail(Option<String>),
    OwnerAction {
        request_id: u64,
        action: WorkOwnerAction,
    },
}

/// Events published by [`WorkSyncWorker`] to Workbench UI code.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum WorkSyncEvent {
    ConnectionState(WorkConnectionState),
    Snapshot(Box<WorkSpaceSnapshot>),
    Detail {
        item_id: String,
        detail: Result<Box<WorkItemDetail>, String>,
    },
    ActionResult {
        request_id: u64,
        result: Result<Value, String>,
    },
}

/// Background worker owning a dedicated `tokio` runtime that keeps Work
/// projections synchronized via unary RPCs and live `work/follow` events.
pub(crate) struct WorkSyncWorker {
    commands: mpsc::Sender<WorkSyncCommand>,
    shutdown: Option<watch::Sender<bool>>,
    thread: Option<thread::JoinHandle<()>>,
}

impl WorkSyncWorker {
    /// Spawn a background Work sync worker against `client`.
    ///
    /// Returns the worker handle alongside the event receiver and wake channel
    /// so a UI pump task can drain [`WorkSyncEvent`]s without polling.
    #[must_use]
    pub(crate) fn spawn(
        client: LocalProjectClient,
        initial_target: WorkSpaceTarget,
    ) -> (Self, mpsc::Receiver<WorkSyncEvent>, mpsc::Receiver<()>) {
        let (command_tx, command_rx) = mpsc::channel(WORK_COMMAND_CAPACITY);
        let (event_tx, event_rx) = mpsc::channel(WORK_EVENT_CAPACITY);
        let (wake_tx, wake_rx) = mpsc::channel(1);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let thread = thread::Builder::new()
            .name("metis-work-sync".to_owned())
            .spawn(move || {
                let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    return;
                };
                runtime.block_on(run_work_sync_loop(
                    client,
                    initial_target,
                    command_rx,
                    event_tx,
                    wake_tx,
                    shutdown_rx,
                ));
            })
            .ok();

        (
            Self {
                commands: command_tx,
                shutdown: Some(shutdown_tx),
                thread,
            },
            event_rx,
            wake_rx,
        )
    }

    /// Enqueue a command without blocking the UI thread.
    pub(crate) fn send(&self, command: WorkSyncCommand) -> bool {
        self.commands.try_send(command).is_ok()
    }

    /// Signal the background thread to stop without blocking on join.
    pub(crate) fn request_close(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(true);
        }
    }

    /// Signal the background thread to stop and wait for it to join.
    pub(crate) fn shutdown(&mut self) {
        self.request_close();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for WorkSyncWorker {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Parse one [`WorkSpaceSummary`] from either a raw `Space` JSON object or a
/// `work/space` `{ action, space }` envelope.
pub(crate) fn parse_work_space_summary(value: &Value) -> ClientResult<WorkSpaceSummary> {
    let raw = value
        .as_object()
        .and_then(|map| map.get("space"))
        .filter(|inner| inner.is_object())
        .unwrap_or(value);
    let obj = raw
        .as_object()
        .ok_or(ClientError::Protocol("work space must be a JSON object"))?;
    let id = required_non_empty_string(obj, "id", "work space omitted id")?;
    let kind = required_non_empty_string(obj, "kind", "work space omitted kind")?;
    let name = required_non_empty_string(obj, "name", "work space omitted name")?;
    let root_path = optional_string(obj, "rootPath");
    let git_branch =
        optional_string(obj, "integrationBranch").or_else(|| optional_string(obj, "gitBranch"));

    Ok(WorkSpaceSummary {
        id,
        kind,
        name,
        root_path,
        git_branch,
    })
}

/// Parse one [`WorkItemSummary`] from a `work/list`, `work/status`, or `work/show` item JSON object.
pub(crate) fn parse_work_item_summary(value: &Value) -> ClientResult<WorkItemSummary> {
    let obj = value
        .as_object()
        .ok_or(ClientError::Protocol("work item must be a JSON object"))?;
    let id = required_non_empty_string(obj, "id", "work item omitted id")?;
    let space_id = required_non_empty_string(obj, "spaceId", "work item omitted spaceId")?;
    let kind = optional_string(obj, "kind").unwrap_or_else(|| "task".to_owned());
    let parent_id = optional_string(obj, "parentId");
    let batch_id = optional_string(obj, "batchId");
    let state = required_non_empty_string(obj, "state", "work item omitted state")?;
    let updated_at = optional_string(obj, "updatedAt").unwrap_or_default();

    let intent = obj.get("intent").and_then(Value::as_object);
    let title = intent
        .and_then(|map| optional_string(map, "title"))
        .or_else(|| optional_string(obj, "title"))
        .ok_or(ClientError::Protocol("work item omitted title"))?;
    let priority = intent
        .and_then(|map| optional_string(map, "priority"))
        .or_else(|| optional_string(obj, "priority"));
    let review_policy = intent
        .and_then(|map| optional_string(map, "reviewPolicy"))
        .or_else(|| optional_string(obj, "reviewPolicy"))
        .unwrap_or_else(|| "auto".to_owned());

    let blocked_by = string_array(obj.get("blockedBy"));
    let (child_count, child_done_count) = obj
        .get("childSummary")
        .and_then(Value::as_object)
        .map_or((0, 0), |summary| {
            (
                json_usize(summary.get("total")).unwrap_or(0),
                json_usize(summary.get("done")).unwrap_or(0),
            )
        });
    let lease_session_id = obj
        .get("lease")
        .and_then(Value::as_object)
        .and_then(|lease| optional_string(lease, "sessionId"));
    let how_to_experience = obj
        .get("latestDelivery")
        .and_then(Value::as_object)
        .and_then(|delivery| optional_non_empty_string(delivery, "howToExperience"));

    Ok(WorkItemSummary {
        id,
        space_id,
        kind,
        parent_id,
        batch_id,
        state,
        title,
        priority,
        review_policy,
        blocked_by,
        child_count,
        child_done_count,
        updated_at,
        lease_session_id,
        how_to_experience,
    })
}

/// Assemble a [`WorkSpaceSnapshot`] from `work/status`, `work/list`, `work/batch`,
/// and `work/space` JSON payloads.
pub(crate) fn parse_work_status_snapshot(
    status: &Value,
    list: &Value,
    batches_value: &Value,
    spaces_value: &Value,
) -> ClientResult<WorkSpaceSnapshot> {
    let status_obj = status.as_object().ok_or(ClientError::Protocol(
        "work/status response must be an object",
    ))?;

    let spaces = parse_spaces_list(spaces_value)?;
    let active_space = status_obj
        .get("space")
        .filter(|value| value.is_object())
        .map(parse_work_space_summary)
        .transpose()?;

    let recent_done = parse_items_array(status_obj.get("recentDone"))?;

    let mut items = if list.is_null() {
        parse_status_bucket_items(status_obj)?
    } else {
        parse_list_items(list)?
    };
    let mut seen_item_ids: HashSet<String> = items.iter().map(|item| item.id.clone()).collect();
    for done_item in &recent_done {
        if seen_item_ids.insert(done_item.id.clone()) {
            items.push(done_item.clone());
        }
    }

    let mut batches = parse_batches_list(batches_value)?;
    let mut seen_batch_ids: HashSet<String> =
        batches.iter().map(|batch| batch.id.clone()).collect();
    if let Some(suggested) = status_obj.get("suggestedBatches").and_then(Value::as_array) {
        for raw_batch in suggested {
            let parsed = parse_work_batch_summary(raw_batch)?;
            if seen_batch_ids.insert(parsed.id.clone()) {
                batches.push(parsed);
            }
        }
    }
    hydrate_batch_item_ids(&mut batches, &items);

    let counts = status_obj
        .get("counts")
        .and_then(Value::as_object)
        .map_or_else(|| derive_counts_from_items(&items), parse_work_counts);

    Ok(WorkSpaceSnapshot {
        spaces,
        active_space,
        items,
        recent_done,
        batches,
        counts,
        latest_seq: 0,
        selected_detail: None,
        connection_state: WorkConnectionState::Idle,
    })
}

/// Parse one full 4-part [`WorkItemDetail`] from a `work/show` JSON payload.
pub(crate) fn parse_work_item_detail(value: &Value) -> ClientResult<WorkItemDetail> {
    let obj = value.as_object().ok_or(ClientError::Protocol(
        "work/show response must be an object",
    ))?;
    let item_val = obj
        .get("item")
        .ok_or(ClientError::Protocol("work/show response omitted item"))?;
    let item_obj = item_val
        .as_object()
        .ok_or(ClientError::Protocol("work/show item must be an object"))?;

    let summary = parse_work_item_summary(item_val)?;
    let intent = item_obj.get("intent").and_then(Value::as_object);
    let why = intent
        .and_then(|map| optional_string(map, "why"))
        .unwrap_or_default();
    let goal = intent
        .and_then(|map| optional_string(map, "goal"))
        .unwrap_or_default();
    let refs = intent
        .and_then(|map| map.get("refs"))
        .and_then(Value::as_array)
        .map_or_default(|entries| entries.iter().filter_map(parse_item_ref).collect());

    let depends_on = string_array(item_obj.get("dependsOn"));
    let related_to = string_array(item_obj.get("relatedTo"));
    let state_reason = optional_non_empty_string(item_obj, "stateReason");

    let item_verification = item_obj.get("verification");
    let plan = item_obj
        .get("plan")
        .filter(|plan_val| plan_val.is_object())
        .map(|plan_val| parse_work_plan(plan_val, item_verification))
        .transpose()?;

    let handoffs = obj
        .get("handoffs")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .map(parse_work_handoff)
                .collect::<ClientResult<Vec<_>>>()
        })
        .transpose()?
        .unwrap_or_default();

    let (artifacts_by_id, artifacts_by_delivery) = parse_artifact_index(obj.get("artifacts"))?;
    let deliveries = obj
        .get("deliveries")
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .map(|entry| parse_work_delivery(entry, &artifacts_by_id, &artifacts_by_delivery))
                .collect::<ClientResult<Vec<_>>>()
        })
        .transpose()?
        .unwrap_or_default();

    let children = parse_items_array(obj.get("children"))?;

    Ok(WorkItemDetail {
        summary,
        why,
        goal,
        refs,
        depends_on,
        related_to,
        state_reason,
        plan,
        handoffs,
        deliveries,
        children,
    })
}

/// Build the two-level `Goal -> Task` tree for the Work sidebar/panel.
///
/// - When `show_done` is `false`, terminal/archived items (`done`, `deferred`,
///   `dropped`) are excluded.
/// - When `batch_filter` is `Some(batch_id)`, only items assigned to `batch_id`
///   are included.
/// - Tasks whose parent goal is absent or filtered out are promoted to
///   top-level orphan nodes so visible work is never silently dropped.
/// - Active nodes are ordered ahead of terminal/archived nodes while preserving
///   relative input order within each group.
#[must_use]
pub(crate) fn build_work_tree(
    items: &[WorkItemSummary],
    batch_filter: Option<&str>,
    show_done: bool,
) -> Vec<WorkTreeNode> {
    let visible: Vec<&WorkItemSummary> = items
        .iter()
        .filter(|item| show_done || !item.is_terminal_state())
        .filter(|item| batch_filter.is_none_or(|bid| item.batch_id.as_deref() == Some(bid)))
        .collect();

    let visible_goal_ids: HashSet<&str> = visible
        .iter()
        .filter(|item| item.is_goal())
        .map(|item| item.id.as_str())
        .collect();

    let mut children_by_goal: HashMap<&str, Vec<WorkItemSummary>> = HashMap::new();
    let mut top_level: Vec<&WorkItemSummary> = Vec::new();

    for &item in &visible {
        if item.is_goal() {
            top_level.push(item);
        } else if let Some(parent_id) = item.parent_id.as_deref()
            && visible_goal_ids.contains(parent_id)
        {
            children_by_goal
                .entry(parent_id)
                .or_default()
                .push(item.clone());
        } else {
            top_level.push(item);
        }
    }

    let mut active_nodes = Vec::new();
    let mut terminal_nodes = Vec::new();

    for item in top_level {
        let mut children = if item.is_goal() {
            children_by_goal
                .remove(item.id.as_str())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        partition_active_first(&mut children);

        let node = WorkTreeNode {
            item: item.clone(),
            children,
        };
        if item.is_terminal_state() {
            terminal_nodes.push(node);
        } else {
            active_nodes.push(node);
        }
    }

    active_nodes.extend(terminal_nodes);
    active_nodes
}

/// Select Work items requiring owner attention for the Needs You list:
/// `"review"` items strictly ahead of `"inbox"` items, ordered by priority,
/// newest `updated_at`, and `id`.
#[must_use]
pub(crate) fn work_decisions_for_needs_you(snapshot: &WorkSpaceSnapshot) -> Vec<WorkItemSummary> {
    let mut decisions: Vec<WorkItemSummary> = snapshot
        .items
        .iter()
        .filter(|item| matches!(item.state.as_str(), "review" | "inbox"))
        .cloned()
        .collect();

    decisions.sort_by(|left, right| {
        needs_you_state_rank(&left.state)
            .cmp(&needs_you_state_rank(&right.state))
            .then_with(|| {
                priority_rank(left.priority.as_deref())
                    .cmp(&priority_rank(right.priority.as_deref()))
            })
            .then_with(|| right.updated_at.cmp(&left.updated_at))
            .then_with(|| left.id.cmp(&right.id))
    });

    decisions
}

/// Find the active `"in_progress"` Work item currently leased by `session_id`
/// for the Session header pill.
#[must_use]
pub(crate) fn bound_work_for_session<'a>(
    snapshot: &'a WorkSpaceSnapshot,
    session_id: &str,
) -> Option<&'a WorkItemSummary> {
    if session_id.is_empty() {
        return None;
    }
    snapshot
        .items
        .iter()
        .filter(|item| {
            item.state == "in_progress" && item.lease_session_id.as_deref() == Some(session_id)
        })
        .max_by(|left, right| {
            left.updated_at
                .cmp(&right.updated_at)
                .then_with(|| left.id.cmp(&right.id))
        })
}

/// Fetch a full [`WorkSpaceSnapshot`] from Metis Host via `work/status`,
/// `work/list`, `work/batch`, and `work/space`.
pub(crate) async fn fetch_space_snapshot(
    client: &DshClient,
    cwd: Option<&str>,
    space_id: Option<&str>,
    global: bool,
) -> Result<WorkSpaceSnapshot, ClientError> {
    let mut status_req = build_space_selector_map(cwd, space_id, global);
    status_req.insert(
        "recentDoneLimit".to_owned(),
        json!(DEFAULT_RECENT_DONE_LIMIT),
    );
    let status = client.work_status(Value::Object(status_req)).await?;

    // Reuse the resolved spaceId for sibling queries so Host does not re-run
    // git-root discovery and `work/space` includes any freshly created space.
    let resolved_space_id = status
        .get("space")
        .and_then(Value::as_object)
        .and_then(|space| optional_string(space, "id"));
    let list_selector =
        build_space_selector_map(cwd, resolved_space_id.as_deref().or(space_id), global);
    let mut batch_req = list_selector.clone();
    batch_req.insert("action".to_owned(), json!("list"));

    let (list, batches, spaces) = tokio::try_join!(
        client.work_list(Value::Object(list_selector)),
        client.work_batch(Value::Object(batch_req)),
        client.work_space(json!({ "action": "list" })),
    )?;

    let mut snapshot = parse_work_status_snapshot(&status, &list, &batches, &spaces)?;
    snapshot.connection_state = WorkConnectionState::Live;
    Ok(snapshot)
}

/// Fetch full 4-part [`WorkItemDetail`] for one Work item via `work/show`.
pub(crate) async fn fetch_item_detail(
    client: &DshClient,
    item_id: &str,
) -> Result<WorkItemDetail, ClientError> {
    let trimmed = non_empty_trimmed(Some(item_id)).ok_or(ClientError::Protocol(
        "work/show requires a non-empty itemId",
    ))?;
    let payload = client.work_show(json!({ "itemId": trimmed })).await?;
    parse_work_item_detail(&payload)
}

/// Dispatch one owner-only [`WorkOwnerAction`] to the matching `work/*` Host RPC.
pub(crate) async fn execute_owner_action(
    client: &DshClient,
    action: &WorkOwnerAction,
) -> Result<Value, ClientError> {
    let (method, payload) = owner_action_request_payload(action)?;
    match method {
        "work/approve" => client.work_approve(payload).await,
        "work/defer" => client.work_defer(payload).await,
        "work/drop" => client.work_drop(payload).await,
        "work/reopen" => client.work_reopen(payload).await,
        "work/review" => client.work_review(payload).await,
        "work/batch" => client.work_batch(payload).await,
        "work/add" => client.work_add(payload).await,
        "work/artifact" => client.work_artifact(payload).await,
        _ => Err(ClientError::Protocol(
            "unsupported work owner action method",
        )),
    }
}

/// Pure wire-payload builder for [`WorkOwnerAction`] (shared by RPC dispatch and unit tests).
pub(crate) fn owner_action_request_payload(
    action: &WorkOwnerAction,
) -> ClientResult<(&'static str, Value)> {
    match action {
        WorkOwnerAction::Approve { item_id, reason } => Ok((
            "work/approve",
            item_reason_payload("work/approve", item_id, reason.as_deref())?,
        )),
        WorkOwnerAction::Defer { item_id, reason } => Ok((
            "work/defer",
            item_reason_payload("work/defer", item_id, reason.as_deref())?,
        )),
        WorkOwnerAction::Drop { item_id, reason } => Ok((
            "work/drop",
            item_reason_payload("work/drop", item_id, reason.as_deref())?,
        )),
        WorkOwnerAction::Reopen { item_id, reason } => {
            let id = non_empty_trimmed(Some(item_id)).ok_or(ClientError::Protocol(
                "work/reopen requires a non-empty itemId",
            ))?;
            let reason = non_empty_trimmed(Some(reason)).ok_or(ClientError::Protocol(
                "work/reopen requires a non-empty reason",
            ))?;
            Ok(("work/reopen", json!({ "itemId": id, "reason": reason })))
        }
        WorkOwnerAction::Review {
            item_id,
            approve,
            note,
        } => review_action_payload(item_id, *approve, note.as_deref()),
        WorkOwnerAction::AcceptBatch { batch_id } => batch_decide_payload(batch_id, "accept"),
        WorkOwnerAction::DismissBatch { batch_id } => batch_decide_payload(batch_id, "dismiss"),
        WorkOwnerAction::ReadArtifact {
            item_id: _,
            artifact_id,
        } => {
            let id = non_empty_trimmed(Some(artifact_id)).ok_or(ClientError::Protocol(
                "work/artifact read requires a non-empty artifactId",
            ))?;
            Ok((
                "work/artifact",
                json!({ "action": "read", "artifactId": id }),
            ))
        }
    }
}

fn review_action_payload(
    item_id: &str,
    approve: bool,
    note: Option<&str>,
) -> ClientResult<(&'static str, Value)> {
    let id = non_empty_trimmed(Some(item_id)).ok_or(ClientError::Protocol(
        "work/review requires a non-empty itemId",
    ))?;
    let mut map = Map::new();
    map.insert("itemId".to_owned(), json!(id));
    map.insert(
        "decision".to_owned(),
        json!(if approve {
            "approve"
        } else {
            "request_changes"
        }),
    );
    if let Some(note) = non_empty_trimmed(note) {
        map.insert("note".to_owned(), json!(note));
    }
    Ok(("work/review", Value::Object(map)))
}

fn batch_decide_payload(batch_id: &str, decision: &str) -> ClientResult<(&'static str, Value)> {
    let id = non_empty_trimmed(Some(batch_id)).ok_or(ClientError::Protocol(
        "work/batch requires a non-empty batchId",
    ))?;
    Ok((
        "work/batch",
        json!({
            "action": "decide",
            "batchId": id,
            "decision": decision,
        }),
    ))
}

// ---------------------------------------------------------------------------
// Background Work sync loop
// ---------------------------------------------------------------------------

enum WorkCycleOutcome {
    Shutdown,
    Disconnected(Option<ClientError>),
}

struct WorkSyncContext {
    driver: WorkFollowDriver,
    selected_item_id: Option<String>,
    commands: mpsc::Receiver<WorkSyncCommand>,
    events: mpsc::Sender<WorkSyncEvent>,
    wake: mpsc::Sender<()>,
    shutdown: watch::Receiver<bool>,
}

impl WorkSyncContext {
    async fn send_event(&mut self, event: WorkSyncEvent) -> bool {
        send_work_event(&self.events, &self.wake, &mut self.shutdown, event).await
    }
}

async fn run_work_sync_loop(
    client: LocalProjectClient,
    initial_target: WorkSpaceTarget,
    commands: mpsc::Receiver<WorkSyncCommand>,
    events: mpsc::Sender<WorkSyncEvent>,
    wake: mpsc::Sender<()>,
    shutdown: watch::Receiver<bool>,
) {
    let mut ctx = WorkSyncContext {
        driver: WorkFollowDriver::new(initial_target),
        selected_item_id: None,
        commands,
        events,
        wake,
        shutdown,
    };
    let mut attempt = 0u32;

    loop {
        if *ctx.shutdown.borrow() {
            return;
        }
        let observed_revision = client.endpoint_revision();
        let error = match run_work_connection_cycle(&client, &mut ctx, &mut attempt).await {
            WorkCycleOutcome::Shutdown => return,
            WorkCycleOutcome::Disconnected(error) => error,
        };

        if let Some(ref err) = error {
            let next_state = connection_state_for_error(err);
            if !ctx
                .send_event(WorkSyncEvent::ConnectionState(next_state))
                .await
            {
                return;
            }
            if matches!(err.classify(), TransportErrorDisposition::RediscoverHost) {
                let rediscover_client = client.clone();
                let rediscovered = tokio::select! {
                    biased;
                    _ = ctx.shutdown.changed() => return,
                    result = tokio::task::spawn_blocking(move || {
                        rediscover_client.rediscover_if_stale(observed_revision)
                    }) => result,
                };
                match rediscovered {
                    Ok(Ok(outcome)) if outcome.endpoint_changed => {
                        attempt = 0;
                        continue;
                    }
                    Ok(Err(err)) if err.is_terminal() => {
                        let _ = ctx
                            .send_event(WorkSyncEvent::ConnectionState(
                                WorkConnectionState::Offline(err.user_message()),
                            ))
                            .await;
                        return;
                    }
                    Ok(Ok(_) | Err(_)) | Err(_) => {}
                }
            } else if matches!(err.classify(), TransportErrorDisposition::Terminal(_)) {
                return;
            }
        }

        if !sleep_or_shutdown(work_backoff(attempt), &mut ctx.shutdown).await {
            return;
        }
        attempt = attempt.saturating_add(1);
    }
}

async fn run_work_connection_cycle(
    client: &LocalProjectClient,
    ctx: &mut WorkSyncContext,
    attempt: &mut u32,
) -> WorkCycleOutcome {
    let connecting = if ctx.driver.has_connected_once {
        WorkConnectionState::Reconnecting
    } else {
        WorkConnectionState::Connecting
    };
    if !ctx
        .send_event(WorkSyncEvent::ConnectionState(connecting))
        .await
    {
        return WorkCycleOutcome::Shutdown;
    }

    let dsh_client = match tokio::select! {
        biased;
        _ = ctx.shutdown.changed() => return WorkCycleOutcome::Shutdown,
        result = client.connect_client() => result,
    } {
        Ok(connected) => connected,
        Err(error) => return WorkCycleOutcome::Disconnected(Some(error)),
    };

    let mut stream = match open_and_sync_work(&dsh_client, ctx).await {
        Ok(Some(stream)) => stream,
        Ok(None) => {
            let _ = dsh_client.close().await;
            return WorkCycleOutcome::Shutdown;
        }
        Err(error) => {
            let _ = dsh_client.close().await;
            return WorkCycleOutcome::Disconnected(Some(error));
        }
    };

    *attempt = 0;

    let outcome = pump_work_session(&dsh_client, &mut stream, ctx).await;

    stream.cancel();
    let _ = dsh_client.close().await;
    outcome
}

async fn open_and_sync_work(
    client: &DshClient,
    ctx: &mut WorkSyncContext,
) -> ClientResult<Option<WorkFollowStream>> {
    let stream_result = tokio::select! {
        biased;
        _ = ctx.shutdown.changed() => return Ok(None),
        result = ctx.driver.subscribe(client) => result,
    };
    let stream = stream_result?;

    let target = ctx.driver.target().clone();
    let latest_seq = ctx.driver.last_seq();
    let selected = ctx.selected_item_id.clone();

    let snapshot_result = tokio::select! {
        biased;
        _ = ctx.shutdown.changed() => return Ok(None),
        result = fetch_target_snapshot(client, &target, latest_seq, selected.as_deref()) => result,
    };
    let snapshot = snapshot_result?;

    if !ctx
        .send_event(WorkSyncEvent::ConnectionState(WorkConnectionState::Live))
        .await
    {
        return Ok(None);
    }
    if !ctx
        .send_event(WorkSyncEvent::Snapshot(Box::new(snapshot)))
        .await
    {
        return Ok(None);
    }

    Ok(Some(stream))
}

async fn pump_work_session(
    client: &DshClient,
    stream: &mut WorkFollowStream,
    ctx: &mut WorkSyncContext,
) -> WorkCycleOutcome {
    loop {
        if *ctx.shutdown.borrow() {
            return WorkCycleOutcome::Shutdown;
        }
        tokio::select! {
            biased;
            _ = ctx.shutdown.changed() => return WorkCycleOutcome::Shutdown,
            frame = stream.next_event() => match frame {
                Ok(Some(event)) => {
                    if ctx.driver.observe_event(&event).is_some() {
                        let target = ctx.driver.target().clone();
                        let latest_seq = ctx.driver.last_seq();
                        let selected = ctx.selected_item_id.clone();
                        let snapshot_result = tokio::select! {
                            biased;
                            _ = ctx.shutdown.changed() => return WorkCycleOutcome::Shutdown,
                            result = fetch_target_snapshot(
                                client,
                                &target,
                                latest_seq,
                                selected.as_deref(),
                            ) => result,
                        };
                        match snapshot_result {
                            Ok(snapshot) => {
                                if !ctx
                                    .send_event(WorkSyncEvent::Snapshot(Box::new(snapshot)))
                                    .await
                                {
                                    return WorkCycleOutcome::Shutdown;
                                }
                            }
                            Err(error) => return WorkCycleOutcome::Disconnected(Some(error)),
                        }
                    }
                }
                Ok(None) => return WorkCycleOutcome::Disconnected(None),
                Err(error) => return WorkCycleOutcome::Disconnected(Some(error)),
            },
            maybe_command = ctx.commands.recv() => {
                let Some(command) = maybe_command else {
                    return WorkCycleOutcome::Shutdown;
                };
                let mut shutdown = ctx.shutdown.clone();
                let command_result = tokio::select! {
                    biased;
                    _ = shutdown.changed() => return WorkCycleOutcome::Shutdown,
                    result = handle_work_command(client, stream, ctx, command) => result,
                };
                match command_result {
                    Ok(true) => {}
                    Ok(false) => return WorkCycleOutcome::Shutdown,
                    Err(error) => return WorkCycleOutcome::Disconnected(Some(error)),
                }
            }
        }
    }
}

async fn handle_work_command(
    client: &DshClient,
    stream: &mut WorkFollowStream,
    ctx: &mut WorkSyncContext,
    command: WorkSyncCommand,
) -> ClientResult<bool> {
    match command {
        WorkSyncCommand::Refresh => {
            let snapshot = fetch_target_snapshot(
                client,
                ctx.driver.target(),
                ctx.driver.last_seq(),
                ctx.selected_item_id.as_deref(),
            )
            .await?;
            Ok(ctx
                .send_event(WorkSyncEvent::Snapshot(Box::new(snapshot)))
                .await)
        }
        WorkSyncCommand::SelectSpace(target) => {
            ctx.driver.set_target(target);
            ctx.selected_item_id = None;
            stream.cancel();
            let next_stream = ctx.driver.subscribe(client).await?;
            *stream = next_stream;
            let snapshot =
                fetch_target_snapshot(client, ctx.driver.target(), ctx.driver.last_seq(), None)
                    .await?;
            Ok(ctx
                .send_event(WorkSyncEvent::Snapshot(Box::new(snapshot)))
                .await)
        }
        WorkSyncCommand::SelectDetail(item_id) => {
            ctx.selected_item_id.clone_from(&item_id);
            let Some(item_id) = item_id else {
                return Ok(true);
            };
            let detail = match fetch_item_detail(client, &item_id).await {
                Ok(detail) => Ok(Box::new(detail)),
                Err(error) => Err(error.to_string()),
            };
            Ok(ctx
                .send_event(WorkSyncEvent::Detail { item_id, detail })
                .await)
        }
        WorkSyncCommand::OwnerAction { request_id, action } => {
            let result = execute_owner_action(client, &action)
                .await
                .map_err(|error| error.to_string());
            let succeeded = result.is_ok();
            if !ctx
                .send_event(WorkSyncEvent::ActionResult { request_id, result })
                .await
            {
                return Ok(false);
            }
            if succeeded && !matches!(action, WorkOwnerAction::ReadArtifact { .. }) {
                let snapshot = fetch_target_snapshot(
                    client,
                    ctx.driver.target(),
                    ctx.driver.last_seq(),
                    ctx.selected_item_id.as_deref(),
                )
                .await?;
                return Ok(ctx
                    .send_event(WorkSyncEvent::Snapshot(Box::new(snapshot)))
                    .await);
            }
            Ok(true)
        }
    }
}

async fn fetch_target_snapshot(
    client: &DshClient,
    target: &WorkSpaceTarget,
    latest_seq: u64,
    selected_item_id: Option<&str>,
) -> ClientResult<WorkSpaceSnapshot> {
    let mut snapshot = fetch_space_snapshot(
        client,
        target.cwd.as_deref(),
        target.space_id.as_deref(),
        target.global,
    )
    .await?;
    snapshot.latest_seq = latest_seq;
    if let Some(item_id) = selected_item_id
        && snapshot.items.iter().any(|item| item.id == item_id)
    {
        snapshot.selected_detail = fetch_item_detail(client, item_id).await.ok();
    }
    Ok(snapshot)
}

/// Parse a `work/artifact` `action: "read"` response into an inline text preview
/// or a concise MIME/size summary for binary artifacts.
pub(crate) fn parse_artifact_read_response(
    value: &Value,
    fallback_mime: &str,
) -> Result<WorkArtifactReadPreview, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "work/artifact read response must be a JSON object".to_owned())?;
    let artifact = obj.get("artifact").and_then(Value::as_object);
    let name = artifact.and_then(|meta| optional_non_empty_string(meta, "name"));
    let mime_type = artifact.and_then(|meta| optional_non_empty_string(meta, "mimeType"));
    let declared_bytes = artifact
        .and_then(|meta| meta.get("bytes"))
        .and_then(Value::as_u64);
    let effective_mime = mime_type.as_deref().unwrap_or(fallback_mime);

    let decoded = if let Some(b64) = obj.get("contentBase64").and_then(Value::as_str) {
        decode_base64_bytes(b64)?
    } else if let Some(text) = obj.get("contentText").and_then(Value::as_str) {
        text.as_bytes().to_vec()
    } else {
        return Err("work/artifact read response omitted artifact content".to_owned());
    };

    let byte_len = declared_bytes.unwrap_or(decoded.len() as u64);
    let content = if is_text_previewable(effective_mime, &decoded) {
        let preview_bytes = if decoded.len() > MAX_ARTIFACT_PREVIEW_BYTES {
            &decoded[..MAX_ARTIFACT_PREVIEW_BYTES]
        } else {
            &decoded
        };
        let mut text = String::from_utf8_lossy(preview_bytes).into_owned();
        if decoded.len() > MAX_ARTIFACT_PREVIEW_BYTES {
            text.push_str("\n... (truncated)");
        }
        text
    } else {
        format!(
            "Binary artifact ({effective_mime}, {}) — inline text preview unavailable.",
            format_artifact_bytes(byte_len)
        )
    };

    Ok(WorkArtifactReadPreview {
        name,
        mime_type,
        content,
    })
}

fn is_text_previewable(mime_type: &str, bytes: &[u8]) -> bool {
    if bytes.contains(&0) {
        return false;
    }
    let normalized = mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let explicitly_binary = normalized.starts_with("image/")
        || normalized.starts_with("audio/")
        || normalized.starts_with("video/")
        || matches!(
            normalized.as_str(),
            "application/pdf" | "application/zip" | "application/gzip" | "application/octet-stream"
        );
    if explicitly_binary {
        return false;
    }
    std::str::from_utf8(bytes).is_ok()
}

fn format_artifact_bytes(bytes: u64) -> String {
    if bytes >= ARTIFACT_MIB {
        let whole = bytes / ARTIFACT_MIB;
        let tenths = ((bytes % ARTIFACT_MIB) * 10) / ARTIFACT_MIB;
        format!("{whole}.{tenths} MiB")
    } else if bytes >= ARTIFACT_KIB {
        let whole = bytes / ARTIFACT_KIB;
        let tenths = ((bytes % ARTIFACT_KIB) * 10) / ARTIFACT_KIB;
        format!("{whole}.{tenths} KiB")
    } else {
        format!("{bytes} B")
    }
}

fn decode_base64_bytes(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    if !cleaned.len().is_multiple_of(4) {
        return Err("artifact base64 payload has invalid length".to_owned());
    }
    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for chunk in cleaned.as_chunks::<4>().0 {
        let a = b64_decode_digit(chunk[0])?;
        let b = b64_decode_digit(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = b64_decode_digit(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = b64_decode_digit(chunk[3])?;
                out.push((c << 6) | d);
            }
        } else if chunk[3] != b'=' {
            return Err("artifact base64 payload has invalid padding".to_owned());
        }
    }
    Ok(out)
}

fn b64_decode_digit(byte: u8) -> Result<u8, String> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok(byte - b'a' + 26),
        b'0'..=b'9' => Ok(byte - b'0' + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => Err("artifact base64 payload contains invalid characters".to_owned()),
    }
}

async fn send_work_event(
    events: &mpsc::Sender<WorkSyncEvent>,
    wake: &mpsc::Sender<()>,
    shutdown: &mut watch::Receiver<bool>,
    event: WorkSyncEvent,
) -> bool {
    let sent = tokio::select! {
        biased;
        _ = shutdown.changed() => false,
        result = events.send(event) => result.is_ok(),
    };
    if sent {
        let _ = wake.try_send(());
    }
    sent
}

async fn sleep_or_shutdown(delay: Duration, shutdown: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        biased;
        _ = shutdown.changed() => false,
        () = tokio::time::sleep(delay) => !*shutdown.borrow(),
    }
}

fn work_backoff(attempt: u32) -> Duration {
    let multiplier = 1u32.checked_shl(attempt.min(5)).unwrap_or(u32::MAX);
    WORK_STREAM_MIN_BACKOFF
        .saturating_mul(multiplier)
        .min(WORK_STREAM_MAX_BACKOFF)
}

fn connection_state_for_error(error: &ClientError) -> WorkConnectionState {
    match error.classify() {
        TransportErrorDisposition::RetryTransient | TransportErrorDisposition::RediscoverHost => {
            WorkConnectionState::Reconnecting
        }
        TransportErrorDisposition::Terminal(_) => WorkConnectionState::Offline(error.to_string()),
    }
}

// ---------------------------------------------------------------------------
// Parsing & projection helpers
// ---------------------------------------------------------------------------

fn build_space_selector_map(
    cwd: Option<&str>,
    space_id: Option<&str>,
    global: bool,
) -> Map<String, Value> {
    let mut map = Map::new();
    if let Some(id) = non_empty_trimmed(space_id) {
        map.insert("spaceId".to_owned(), json!(id));
    } else if global {
        map.insert("global".to_owned(), json!(true));
    } else if let Some(path) = non_empty_trimmed(cwd) {
        map.insert("cwd".to_owned(), json!(path));
    } else {
        map.insert("global".to_owned(), json!(true));
    }
    map
}

fn item_reason_payload(label: &str, item_id: &str, reason: Option<&str>) -> ClientResult<Value> {
    let id = non_empty_trimmed(Some(item_id)).ok_or(match label {
        "work/approve" => ClientError::Protocol("work/approve requires a non-empty itemId"),
        "work/defer" => ClientError::Protocol("work/defer requires a non-empty itemId"),
        _ => ClientError::Protocol("work/drop requires a non-empty itemId"),
    })?;
    let mut map = Map::new();
    map.insert("itemId".to_owned(), json!(id));
    if let Some(reason) = non_empty_trimmed(reason) {
        map.insert("reason".to_owned(), json!(reason));
    }
    Ok(Value::Object(map))
}

fn parse_spaces_list(value: &Value) -> ClientResult<Vec<WorkSpaceSummary>> {
    let array = if let Some(arr) = value.as_array() {
        arr
    } else if let Some(arr) = value.get("spaces").and_then(Value::as_array) {
        arr
    } else if value.is_null() {
        return Ok(Vec::new());
    } else {
        return Err(ClientError::Protocol(
            "work/space list response must be an array or { spaces }",
        ));
    };
    array.iter().map(parse_work_space_summary).collect()
}

fn parse_list_items(value: &Value) -> ClientResult<Vec<WorkItemSummary>> {
    let array = if let Some(arr) = value.as_array() {
        arr
    } else if let Some(arr) = value.get("items").and_then(Value::as_array) {
        arr
    } else {
        return Err(ClientError::Protocol(
            "work/list response must be an array or { items }",
        ));
    };
    array.iter().map(parse_work_item_summary).collect()
}

fn parse_items_array(value: Option<&Value>) -> ClientResult<Vec<WorkItemSummary>> {
    let Some(value) = value.filter(|val| !val.is_null()) else {
        return Ok(Vec::new());
    };
    let array = value
        .as_array()
        .ok_or(ClientError::Protocol("expected JSON array of work items"))?;
    array.iter().map(parse_work_item_summary).collect()
}

fn parse_status_bucket_items(
    status_obj: &Map<String, Value>,
) -> ClientResult<Vec<WorkItemSummary>> {
    const BUCKETS: [&str; 5] = [
        "needsReview",
        "inbox",
        "inProgress",
        "readyTodo",
        "blockedTodo",
    ];
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for bucket in BUCKETS {
        for item in parse_items_array(status_obj.get(bucket))? {
            if seen.insert(item.id.clone()) {
                out.push(item);
            }
        }
    }
    Ok(out)
}

fn parse_batches_list(value: &Value) -> ClientResult<Vec<WorkBatchSummary>> {
    let array = if let Some(arr) = value.as_array() {
        arr
    } else if let Some(arr) = value.get("batches").and_then(Value::as_array) {
        arr
    } else if value.is_null() {
        return Ok(Vec::new());
    } else {
        return Err(ClientError::Protocol(
            "work/batch list response must be an array or { batches }",
        ));
    };
    array.iter().map(parse_work_batch_summary).collect()
}

fn parse_work_batch_summary(value: &Value) -> ClientResult<WorkBatchSummary> {
    let obj = value
        .as_object()
        .ok_or(ClientError::Protocol("work batch must be a JSON object"))?;
    let id = required_non_empty_string(obj, "id", "work batch omitted id")?;
    let space_id = required_non_empty_string(obj, "spaceId", "work batch omitted spaceId")?;
    let state = required_non_empty_string(obj, "state", "work batch omitted state")?;
    let title = required_non_empty_string(obj, "title", "work batch omitted title")?;
    let rationale = optional_string(obj, "rationale").unwrap_or_default();
    let shared_approach = optional_string(obj, "sharedApproach").unwrap_or_default();
    let item_ids = string_array(obj.get("itemIds"));
    let suggested_item_ids = string_array(obj.get("suggestedItemIds"));

    Ok(WorkBatchSummary {
        id,
        space_id,
        state,
        title,
        rationale,
        shared_approach,
        item_ids,
        suggested_item_ids,
    })
}

fn hydrate_batch_item_ids(batches: &mut [WorkBatchSummary], items: &[WorkItemSummary]) {
    let mut items_by_batch: HashMap<&str, Vec<&str>> = HashMap::new();
    for item in items {
        if let Some(batch_id) = item.batch_id.as_deref() {
            items_by_batch
                .entry(batch_id)
                .or_default()
                .push(item.id.as_str());
        }
    }
    for batch in batches {
        let Some(assigned) = items_by_batch.get(batch.id.as_str()) else {
            continue;
        };
        let mut seen: HashSet<String> = batch.item_ids.iter().cloned().collect();
        for &item_id in assigned {
            if seen.insert(item_id.to_owned()) {
                batch.item_ids.push(item_id.to_owned());
            }
        }
    }
}

fn parse_work_counts(obj: &Map<String, Value>) -> WorkCounts {
    WorkCounts {
        review: json_usize(obj.get("review")).unwrap_or(0),
        inbox: json_usize(obj.get("inbox")).unwrap_or(0),
        in_progress: json_usize(obj.get("inProgress")).unwrap_or(0),
        todo_ready: json_usize(obj.get("readyTodo")).unwrap_or(0),
        todo_blocked: json_usize(obj.get("blockedTodo")).unwrap_or(0),
        done: json_usize(obj.get("done")).unwrap_or(0),
        deferred: json_usize(obj.get("deferred")).unwrap_or(0),
        dropped: json_usize(obj.get("dropped")).unwrap_or(0),
    }
}

fn derive_counts_from_items(items: &[WorkItemSummary]) -> WorkCounts {
    let mut counts = WorkCounts::default();
    for item in items {
        match item.state.as_str() {
            "review" => counts.review += 1,
            "inbox" => counts.inbox += 1,
            "in_progress" => counts.in_progress += 1,
            "todo" => {
                if item.blocked_by.is_empty() {
                    counts.todo_ready += 1;
                } else {
                    counts.todo_blocked += 1;
                }
            }
            "done" => counts.done += 1,
            "deferred" => counts.deferred += 1,
            "dropped" => counts.dropped += 1,
            _ => {}
        }
    }
    counts
}

fn parse_item_ref(value: &Value) -> Option<WorkItemRef> {
    let obj = value.as_object()?;
    let kind = optional_non_empty_string(obj, "kind")?;
    let target = optional_non_empty_string(obj, "target")?;
    let label = optional_non_empty_string(obj, "label");
    Some(WorkItemRef {
        kind,
        target,
        label,
    })
}

fn parse_work_plan(
    value: &Value,
    fallback_verification: Option<&Value>,
) -> ClientResult<WorkPlanView> {
    let obj = value
        .as_object()
        .ok_or(ClientError::Protocol("work plan must be a JSON object"))?;
    let scope = obj
        .get("expectedScope")
        .or_else(|| obj.get("scope"))
        .map_or_else(Vec::new, |val| string_array(Some(val)));
    let estimated_scale =
        optional_string(obj, "estimatedSize").or_else(|| optional_string(obj, "estimatedScale"));
    let steps = obj
        .get("steps")
        .and_then(Value::as_array)
        .map_or_default(|entries| {
            entries
                .iter()
                .filter_map(|step| {
                    let step_obj = step.as_object()?;
                    let text = optional_string(step_obj, "text")?;
                    let done = step_obj
                        .get("done")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    Some((text, done))
                })
                .collect()
        });

    let verification = obj
        .get("verification")
        .filter(|val| val.is_object())
        .or_else(|| fallback_verification.filter(|val| val.is_object()));
    let (verification_kind, verification_summary) =
        verification.map_or((None, None), summarize_verification_spec);

    Ok(WorkPlanView {
        scope,
        estimated_scale,
        steps,
        verification_kind,
        verification_summary,
    })
}

fn summarize_verification_spec(value: &Value) -> (Option<String>, Option<String>) {
    let Some(obj) = value.as_object() else {
        return (None, None);
    };
    let Some(kind) = optional_non_empty_string(obj, "kind") else {
        return (None, None);
    };
    let summary = match kind.as_str() {
        "command" => optional_non_empty_string(obj, "run"),
        "git" => optional_non_empty_string(obj, "command").or_else(|| {
            let isolated = obj
                .get("isolated")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Some(if isolated {
                "git (isolated)".to_owned()
            } else {
                "git".to_owned()
            })
        }),
        "artifact" => {
            let required = string_array(obj.get("requiredNames"));
            if required.is_empty() {
                obj.get("minCount")
                    .and_then(Value::as_u64)
                    .map(|count| format!("min {count} artifact(s)"))
            } else {
                Some(required.join(", "))
            }
        }
        _ => None,
    };
    (Some(kind), summary)
}

fn parse_work_handoff(value: &Value) -> ClientResult<WorkHandoffView> {
    let obj = value
        .as_object()
        .ok_or(ClientError::Protocol("work handoff must be a JSON object"))?;
    let id = required_non_empty_string(obj, "id", "work handoff omitted id")?;
    let kind = optional_string(obj, "kind").unwrap_or_else(|| "handoff".to_owned());
    let actor = optional_string(obj, "actor").unwrap_or_default();
    let session_id = optional_string(obj, "sessionId");
    let summary = optional_string(obj, "summary").unwrap_or_default();
    let decisions = string_array(obj.get("decisions"));
    let pitfalls = string_array(obj.get("pitfalls"));
    let next_step = optional_non_empty_string(obj, "nextStep");
    let changed_paths = string_array(obj.get("changedPaths"));
    let created_at = optional_string(obj, "createdAt").unwrap_or_default();

    Ok(WorkHandoffView {
        id,
        kind,
        actor,
        session_id,
        summary,
        decisions,
        pitfalls,
        next_step,
        changed_paths,
        created_at,
    })
}

type ArtifactIndex = (
    HashMap<String, WorkArtifactView>,
    HashMap<String, Vec<WorkArtifactView>>,
);

fn parse_artifact_index(value: Option<&Value>) -> ClientResult<ArtifactIndex> {
    let mut by_id = HashMap::new();
    let mut by_delivery: HashMap<String, Vec<WorkArtifactView>> = HashMap::new();

    let Some(array) = value.and_then(Value::as_array) else {
        return Ok((by_id, by_delivery));
    };
    for raw in array {
        let artifact = parse_work_artifact(raw)?;
        if let Some(delivery_id) = raw
            .as_object()
            .and_then(|obj| optional_non_empty_string(obj, "deliveryId"))
        {
            by_delivery
                .entry(delivery_id)
                .or_default()
                .push(artifact.clone());
        }
        by_id.insert(artifact.id.clone(), artifact);
    }
    Ok((by_id, by_delivery))
}

fn parse_work_artifact(value: &Value) -> ClientResult<WorkArtifactView> {
    let obj = value
        .as_object()
        .ok_or(ClientError::Protocol("work artifact must be a JSON object"))?;
    let id = required_non_empty_string(obj, "id", "work artifact omitted id")?;
    let name = required_non_empty_string(obj, "name", "work artifact omitted name")?;
    let mime_type =
        optional_string(obj, "mimeType").unwrap_or_else(|| "application/octet-stream".to_owned());
    let bytes = obj
        .get("sizeBytes")
        .or_else(|| obj.get("bytes"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let sha256 = optional_string(obj, "sha256").unwrap_or_default();

    Ok(WorkArtifactView {
        id,
        name,
        mime_type,
        bytes,
        sha256,
    })
}

fn parse_work_delivery(
    value: &Value,
    artifacts_by_id: &HashMap<String, WorkArtifactView>,
    artifacts_by_delivery: &HashMap<String, Vec<WorkArtifactView>>,
) -> ClientResult<WorkDeliveryView> {
    let obj = value
        .as_object()
        .ok_or(ClientError::Protocol("work delivery must be a JSON object"))?;
    let id = required_non_empty_string(obj, "id", "work delivery omitted id")?;
    let status = required_non_empty_string(obj, "status", "work delivery omitted status")?;
    let summary = optional_string(obj, "summary").unwrap_or_default();
    let how_to_experience = optional_string(obj, "howToExperience").unwrap_or_default();
    let created_at = optional_string(obj, "createdAt").unwrap_or_default();
    let finalized_at = optional_non_empty_string(obj, "finalizedAt");

    let verification = obj.get("verification").and_then(Value::as_object);
    let verification_status = verification.and_then(|ver| optional_non_empty_string(ver, "status"));
    let verification_summary = verification.and_then(|ver| {
        optional_non_empty_string(ver, "outputSummary")
            .or_else(|| optional_non_empty_string(ver, "command"))
    });

    let mut artifacts = Vec::new();
    let mut seen_artifacts = HashSet::new();
    for artifact_id in string_array(obj.get("artifactIds")) {
        if let Some(artifact) = artifacts_by_id.get(&artifact_id)
            && seen_artifacts.insert(artifact.id.clone())
        {
            artifacts.push(artifact.clone());
        }
    }
    if let Some(linked) = artifacts_by_delivery.get(&id) {
        for artifact in linked {
            if seen_artifacts.insert(artifact.id.clone()) {
                artifacts.push(artifact.clone());
            }
        }
    }
    if let Some(inline_artifacts) = obj.get("artifacts").and_then(Value::as_array) {
        for raw in inline_artifacts {
            let artifact = parse_work_artifact(raw)?;
            if seen_artifacts.insert(artifact.id.clone()) {
                artifacts.push(artifact);
            }
        }
    }

    Ok(WorkDeliveryView {
        id,
        status,
        summary,
        how_to_experience,
        verification_status,
        verification_summary,
        artifacts,
        created_at,
        finalized_at,
    })
}

fn partition_active_first(items: &mut Vec<WorkItemSummary>) {
    let mut active = Vec::with_capacity(items.len());
    let mut terminal = Vec::new();
    for item in items.drain(..) {
        if item.is_terminal_state() {
            terminal.push(item);
        } else {
            active.push(item);
        }
    }
    active.extend(terminal);
    *items = active;
}

fn needs_you_state_rank(state: &str) -> u8 {
    match state {
        "review" => 0,
        "inbox" => 1,
        _ => 2,
    }
}

fn priority_rank(priority: Option<&str>) -> u8 {
    match priority {
        Some("p0") => 0,
        Some("p1") => 1,
        Some("p2") => 2,
        Some("p3") => 3,
        _ => 4,
    }
}

fn required_non_empty_string(
    obj: &Map<String, Value>,
    key: &str,
    err: &'static str,
) -> ClientResult<String> {
    optional_non_empty_string(obj, key).ok_or(ClientError::Protocol(err))
}

fn optional_string(obj: &Map<String, Value>, key: &str) -> Option<String> {
    obj.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn optional_non_empty_string(obj: &Map<String, Value>, key: &str) -> Option<String> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn non_empty_trimmed(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|trimmed| !trimmed.is_empty())
}

fn string_array(value: Option<&Value>) -> Vec<String> {
    value.and_then(Value::as_array).map_or_default(|entries| {
        entries
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()
    })
}

fn json_usize(value: Option<&Value>) -> Option<usize> {
    value
        .and_then(Value::as_u64)
        .map(|num| usize::try_from(num).unwrap_or(usize::MAX))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_space_json() -> Value {
        json!({
            "id": "sp-metis",
            "kind": "git",
            "name": "metis",
            "rootPath": "/home/dev/metis",
            "gitCommonDir": "/home/dev/metis/.git",
            "integrationBranch": "main",
            "createdAt": "2026-12-01T10:00:00.000Z",
            "updatedAt": "2026-12-08T10:00:00.000Z"
        })
    }

    fn sample_global_space_json() -> Value {
        json!({
            "id": "sp-global",
            "kind": "global",
            "name": "Global",
            "rootPath": null,
            "gitCommonDir": null,
            "integrationBranch": null,
            "createdAt": "2026-12-01T00:00:00.000Z",
            "updatedAt": "2026-12-01T00:00:00.000Z"
        })
    }

    fn sample_goal_item_json() -> Value {
        json!({
            "id": "w-1",
            "spaceId": "sp-metis",
            "kind": "goal",
            "parentId": null,
            "batchId": "b-1",
            "state": "in_progress",
            "intent": {
                "title": "Ship Workbench Work panel",
                "why": "Keep active work visible next to sessions",
                "goal": "Users inspect and triage Work items in Workbench",
                "reviewPolicy": "human",
                "refs": [
                    { "kind": "doc", "target": "docs/work/README.md", "label": "Work ledger guide" }
                ],
                "tags": ["workbench", "work"],
                "priority": "p0"
            },
            "verification": { "kind": "command", "run": "just ci" },
            "dependsOn": [],
            "relatedTo": [],
            "plan": null,
            "lease": null,
            "stateReason": null,
            "createdBy": "owner",
            "createdAt": "2026-12-05T09:00:00.000Z",
            "updatedAt": "2026-12-08T11:00:00.000Z",
            "completedAt": null,
            "blocked": false,
            "blockedBy": [],
            "childSummary": { "total": 2, "done": 1 },
            "latestHandoff": null,
            "latestDelivery": null
        })
    }

    fn sample_review_task_json() -> Value {
        json!({
            "id": "w-2",
            "spaceId": "sp-metis",
            "kind": "task",
            "parentId": "w-1",
            "batchId": "b-1",
            "state": "review",
            "intent": {
                "title": "Build work_bridge parser and driver",
                "why": "Decouple RPC projection from UI rendering",
                "goal": "Typed snapshot, detail, tree, and follow driver",
                "reviewPolicy": "human",
                "refs": [
                    { "kind": "file", "target": "crates/metis/src/client.rs" }
                ],
                "tags": ["rust"],
                "priority": "p1"
            },
            "verification": { "kind": "command", "run": "cargo nextest run -p metis work_bridge" },
            "dependsOn": [],
            "relatedTo": ["w-0"],
            "plan": {
                "summary": "Implement standalone bridge module",
                "steps": [
                    { "text": "Define typed projection structs", "done": true },
                    { "text": "Implement follow driver and unit tests", "done": false }
                ],
                "expectedScope": ["crates/metis/src/workbench/session/work_bridge.rs"],
                "estimatedSize": "medium",
                "verification": { "kind": "command", "run": "cargo nextest run -p metis work_bridge" },
                "updatedAt": "2026-12-08T11:30:00.000Z",
                "updatedBy": "agent-1"
            },
            "lease": {
                "actor": "agent-1",
                "sessionId": "sess-old",
                "acquiredAt": "2026-12-08T11:00:00.000Z",
                "heartbeatAt": "2026-12-08T11:45:00.000Z",
                "expiresAt": "2026-12-08T12:15:00.000Z"
            },
            "stateReason": null,
            "createdBy": "owner",
            "createdAt": "2026-12-06T09:00:00.000Z",
            "updatedAt": "2026-12-08T12:00:00.000Z",
            "completedAt": null,
            "blocked": false,
            "blockedBy": [],
            "childSummary": null,
            "latestHandoff": null,
            "latestDelivery": {
                "id": "del-1",
                "itemId": "w-2",
                "attempt": 1,
                "actor": "agent-1",
                "sessionId": "sess-old",
                "summary": "Implemented projection parsers and follow driver",
                "howToExperience": "Run cargo nextest run -p metis work_bridge",
                "artifactIds": ["art-1"],
                "verification": {
                    "status": "passed",
                    "kind": "command",
                    "command": "cargo nextest run -p metis work_bridge",
                    "exitCode": 0,
                    "durationMs": 420,
                    "outputSummary": "12 passed; 0 failed",
                    "outputSha256": "abc123",
                    "gitDiffSummary": null,
                    "startedAt": "2026-12-08T11:58:00.000Z",
                    "finishedAt": "2026-12-08T11:58:01.000Z"
                },
                "status": "needs_review",
                "reviewNote": null,
                "reviewedBy": null,
                "createdAt": "2026-12-08T11:58:00.000Z",
                "finalizedAt": null
            }
        })
    }

    fn sample_in_progress_task_json() -> Value {
        json!({
            "id": "w-3",
            "spaceId": "sp-metis",
            "kind": "task",
            "parentId": null,
            "batchId": "b-2",
            "state": "in_progress",
            "intent": {
                "title": "Wire session header pill",
                "why": "Show leased item in active session",
                "goal": "One-line pill bound to session lease",
                "reviewPolicy": "auto",
                "refs": [],
                "tags": [],
                "priority": "p2"
            },
            "verification": { "kind": "none" },
            "dependsOn": [],
            "relatedTo": [],
            "plan": null,
            "lease": {
                "actor": "agent-2",
                "sessionId": "sess-live-42",
                "acquiredAt": "2026-12-08T12:00:00.000Z",
                "heartbeatAt": "2026-12-08T12:10:00.000Z",
                "expiresAt": "2026-12-08T12:40:00.000Z"
            },
            "stateReason": null,
            "createdBy": "owner",
            "createdAt": "2026-12-07T09:00:00.000Z",
            "updatedAt": "2026-12-08T12:10:00.000Z",
            "completedAt": null,
            "blocked": false,
            "blockedBy": [],
            "childSummary": null,
            "latestHandoff": null,
            "latestDelivery": null
        })
    }

    fn sample_inbox_task_json() -> Value {
        json!({
            "id": "w-4",
            "spaceId": "sp-metis",
            "kind": "task",
            "parentId": null,
            "batchId": null,
            "state": "inbox",
            "intent": {
                "title": "Propose keyboard shortcuts for Work rail",
                "why": "Speed up triage",
                "goal": "Approve/defer from keyboard",
                "reviewPolicy": "human",
                "refs": [],
                "tags": [],
                "priority": "p0"
            },
            "verification": { "kind": "none" },
            "dependsOn": ["w-2"],
            "relatedTo": [],
            "plan": null,
            "lease": null,
            "stateReason": null,
            "createdBy": "agent-1",
            "createdAt": "2026-12-08T10:00:00.000Z",
            "updatedAt": "2026-12-08T12:30:00.000Z",
            "completedAt": null,
            "blocked": true,
            "blockedBy": ["w-2"],
            "childSummary": null,
            "latestHandoff": null,
            "latestDelivery": null
        })
    }

    fn sample_done_child_json() -> Value {
        json!({
            "id": "w-5",
            "spaceId": "sp-metis",
            "kind": "task",
            "parentId": "w-1",
            "batchId": "b-1",
            "state": "done",
            "intent": {
                "title": "Add DshClient work_* methods",
                "why": "Expose Host work RPCs in Rust client",
                "goal": "Unary work_* and follow_work methods",
                "reviewPolicy": "auto",
                "refs": [],
                "tags": [],
                "priority": "p1"
            },
            "verification": { "kind": "none" },
            "dependsOn": [],
            "relatedTo": [],
            "plan": null,
            "lease": null,
            "stateReason": null,
            "createdBy": "owner",
            "createdAt": "2026-12-04T09:00:00.000Z",
            "updatedAt": "2026-12-07T18:00:00.000Z",
            "completedAt": "2026-12-07T18:00:00.000Z",
            "blocked": false,
            "blockedBy": [],
            "childSummary": null,
            "latestHandoff": null,
            "latestDelivery": null
        })
    }

    fn sample_batch_list_json() -> Value {
        json!({
            "action": "list",
            "batches": [
                {
                    "id": "b-1",
                    "spaceId": "sp-metis",
                    "title": "Workbench Work Panel",
                    "rationale": "Deliver projection and panel together",
                    "sharedApproach": "Pure parser + GPUI view",
                    "state": "active",
                    "suggestedItemIds": ["w-1", "w-2"],
                    "proposedBy": "owner",
                    "createdAt": "2026-12-05T09:00:00.000Z",
                    "updatedAt": "2026-12-08T10:00:00.000Z"
                },
                {
                    "id": "b-2",
                    "spaceId": "sp-metis",
                    "title": "Session integration",
                    "rationale": "Bind active work to session header",
                    "sharedApproach": "Match lease_session_id",
                    "state": "suggested",
                    "suggestedItemIds": ["w-3", "w-4"],
                    "proposedBy": "agent-2",
                    "createdAt": "2026-12-07T09:00:00.000Z",
                    "updatedAt": "2026-12-08T10:00:00.000Z"
                }
            ]
        })
    }

    #[test]
    fn parses_work_space_from_raw_and_envelope() {
        let raw = sample_space_json();
        let envelope = json!({
            "action": "resolve",
            "space": raw,
        });

        let parsed_raw = parse_work_space_summary(&sample_space_json()).expect("parse raw space");
        let parsed_env = parse_work_space_summary(&envelope).expect("parse resolve envelope");

        assert_eq!(parsed_raw, parsed_env);
        assert_eq!(parsed_raw.id, "sp-metis");
        assert_eq!(parsed_raw.kind, "git");
        assert_eq!(parsed_raw.name, "metis");
        assert_eq!(parsed_raw.root_path.as_deref(), Some("/home/dev/metis"));
        assert_eq!(parsed_raw.git_branch.as_deref(), Some("main"));
    }

    #[test]
    fn parses_status_snapshot_items_batches_counts_and_spaces() {
        let status = json!({
            "space": sample_space_json(),
            "counts": {
                "inbox": 1,
                "todo": 2,
                "readyTodo": 1,
                "blockedTodo": 1,
                "inProgress": 2,
                "review": 1,
                "done": 1,
                "deferred": 0,
                "dropped": 0
            },
            "needsReview": [sample_review_task_json()],
            "inbox": [sample_inbox_task_json()],
            "inProgress": [sample_goal_item_json(), sample_in_progress_task_json()],
            "readyTodo": [],
            "blockedTodo": [],
            "recentDoneCount": 1,
            "recentDone": [sample_done_child_json()],
            "suggestedBatches": [],
            "nextActions": []
        });
        let list = json!([
            sample_goal_item_json(),
            sample_review_task_json(),
            sample_in_progress_task_json(),
            sample_inbox_task_json(),
        ]);
        let batches = sample_batch_list_json();
        let spaces = json!({
            "action": "list",
            "spaces": [sample_space_json(), sample_global_space_json()]
        });

        let snapshot = parse_work_status_snapshot(&status, &list, &batches, &spaces)
            .expect("parse work status snapshot");

        assert_eq!(snapshot.spaces.len(), 2);
        assert_eq!(
            snapshot
                .active_space
                .as_ref()
                .map(|space| space.id.as_str()),
            Some("sp-metis")
        );
        // 4 active items from `work/list` + 1 deduplicated `recentDone` item.
        assert_eq!(snapshot.items.len(), 5);
        assert_eq!(snapshot.recent_done.len(), 1);
        assert_eq!(snapshot.recent_done[0].id, "w-5");

        let goal = snapshot
            .items
            .iter()
            .find(|item| item.id == "w-1")
            .expect("goal item");
        assert_eq!(goal.child_count, 2);
        assert_eq!(goal.child_done_count, 1);

        let review = snapshot
            .items
            .iter()
            .find(|item| item.id == "w-2")
            .expect("review item");
        assert_eq!(
            review.how_to_experience.as_deref(),
            Some("Run cargo nextest run -p metis work_bridge")
        );
        assert_eq!(review.lease_session_id.as_deref(), Some("sess-old"));

        assert_eq!(snapshot.counts.review, 1);
        assert_eq!(snapshot.counts.inbox, 1);
        assert_eq!(snapshot.counts.in_progress, 2);
        assert_eq!(snapshot.counts.todo_ready, 1);
        assert_eq!(snapshot.counts.todo_blocked, 1);
        assert_eq!(snapshot.counts.done, 1);

        // Batch `item_ids` are hydrated from parsed items matching `batch_id`.
        let batch_1 = snapshot
            .batches
            .iter()
            .find(|batch| batch.id == "b-1")
            .expect("batch b-1");
        assert_eq!(batch_1.state, "active");
        assert_eq!(batch_1.item_ids, vec!["w-1", "w-2", "w-5"]);
        assert_eq!(batch_1.suggested_item_ids, vec!["w-1", "w-2"]);

        let batch_2 = snapshot
            .batches
            .iter()
            .find(|batch| batch.id == "b-2")
            .expect("batch b-2");
        assert_eq!(batch_2.state, "suggested");
        assert_eq!(batch_2.item_ids, vec!["w-3"]);
        assert_eq!(batch_2.suggested_item_ids, vec!["w-3", "w-4"]);
    }

    fn sample_show_detail_json() -> Value {
        json!({
            "item": sample_review_task_json(),
            "handoffs": [
                {
                    "id": "ho-1",
                    "itemId": "w-2",
                    "kind": "turn_trace",
                    "actor": "agent-1",
                    "sessionId": "sess-old",
                    "summary": "Parsed wire payloads",
                    "decisions": ["Reuse serde_json::Value helpers"],
                    "pitfalls": ["work/list omits space filter if selector empty"],
                    "nextStep": "Add unit tests for build_work_tree",
                    "changedPaths": ["crates/metis/src/workbench/session/work_bridge.rs"],
                    "createdAt": "2026-12-08T11:40:00.000Z"
                },
                {
                    "id": "ho-2",
                    "itemId": "w-2",
                    "kind": "handoff",
                    "actor": "agent-1",
                    "sessionId": "sess-old",
                    "summary": "Ready for review",
                    "decisions": [],
                    "pitfalls": [],
                    "nextStep": null,
                    "changedPaths": [],
                    "createdAt": "2026-12-08T11:55:00.000Z"
                }
            ],
            "deliveries": [
                sample_review_task_json()["latestDelivery"].clone()
            ],
            "artifacts": [
                {
                    "id": "art-1",
                    "itemId": "w-2",
                    "deliveryId": "del-1",
                    "name": "test-log.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 1024,
                    "sha256": "deadbeef",
                    "sourcePath": null,
                    "createdAt": "2026-12-08T11:58:00.000Z"
                }
            ],
            "children": [sample_done_child_json()],
            "batch": null
        })
    }

    #[test]
    fn parses_work_show_item_detail_with_plan_handoffs_deliveries_artifacts_and_children() {
        let detail =
            parse_work_item_detail(&sample_show_detail_json()).expect("parse work/show detail");

        assert_eq!(detail.summary.id, "w-2");
        assert_eq!(detail.why, "Decouple RPC projection from UI rendering");
        assert_eq!(
            detail.goal,
            "Typed snapshot, detail, tree, and follow driver"
        );
        assert_eq!(detail.refs.len(), 1);
        assert_eq!(detail.refs[0].kind, "file");
        assert_eq!(detail.refs[0].target, "crates/metis/src/client.rs");
        assert_eq!(detail.related_to, vec!["w-0"]);
        assert_eq!(detail.state_reason, None);

        let plan = detail.plan.expect("plan present");
        assert_eq!(
            plan.scope,
            vec!["crates/metis/src/workbench/session/work_bridge.rs"]
        );
        assert_eq!(plan.estimated_scale.as_deref(), Some("medium"));
        assert_eq!(
            plan.steps,
            vec![
                ("Define typed projection structs".to_owned(), true),
                ("Implement follow driver and unit tests".to_owned(), false),
            ]
        );
        assert_eq!(plan.verification_kind.as_deref(), Some("command"));
        assert_eq!(
            plan.verification_summary.as_deref(),
            Some("cargo nextest run -p metis work_bridge")
        );

        assert_eq!(detail.handoffs.len(), 2);
        assert_eq!(detail.handoffs[0].kind, "turn_trace");
        assert_eq!(detail.handoffs[0].decisions.len(), 1);
        assert_eq!(detail.handoffs[0].pitfalls.len(), 1);
        assert_eq!(
            detail.handoffs[0].next_step.as_deref(),
            Some("Add unit tests for build_work_tree")
        );
        assert_eq!(detail.handoffs[1].kind, "handoff");

        assert_eq!(detail.deliveries.len(), 1);
        let delivery = &detail.deliveries[0];
        assert_eq!(delivery.id, "del-1");
        assert_eq!(delivery.status, "needs_review");
        assert_eq!(delivery.verification_status.as_deref(), Some("passed"));
        assert_eq!(
            delivery.verification_summary.as_deref(),
            Some("12 passed; 0 failed")
        );
        assert_eq!(delivery.artifacts.len(), 1);
        assert_eq!(delivery.artifacts[0].id, "art-1");
        assert_eq!(delivery.artifacts[0].name, "test-log.txt");
        assert_eq!(delivery.artifacts[0].bytes, 1024);
        assert_eq!(delivery.artifacts[0].sha256, "deadbeef");

        assert_eq!(detail.children.len(), 1);
        assert_eq!(detail.children[0].id, "w-5");
    }

    #[test]
    fn build_work_tree_handles_two_level_goals_orphans_batch_filter_and_show_done() {
        let mut orphan_child =
            parse_work_item_summary(&sample_in_progress_task_json()).expect("task");
        orphan_child.id = "w-orphan".to_owned();
        orphan_child.parent_id = Some("w-missing-goal".to_owned());

        let items = vec![
            // Child appearing before its parent goal still attaches under the goal.
            parse_work_item_summary(&sample_review_task_json()).expect("review child"),
            parse_work_item_summary(&sample_done_child_json()).expect("done child"),
            parse_work_item_summary(&sample_goal_item_json()).expect("goal"),
            parse_work_item_summary(&sample_in_progress_task_json()).expect("standalone"),
            orphan_child,
        ];

        // show_done = false hides w-5, nests w-2 under w-1, keeps w-3 and w-orphan top-level.
        let active_tree = build_work_tree(&items, None, false);
        assert_eq!(active_tree.len(), 3);
        assert_eq!(active_tree[0].item.id, "w-1");
        assert_eq!(
            active_tree[0]
                .children
                .iter()
                .map(|c| c.id.as_str())
                .collect::<Vec<_>>(),
            vec!["w-2"]
        );
        assert_eq!(active_tree[1].item.id, "w-3");
        assert_eq!(active_tree[1].children, Vec::<WorkItemSummary>::new());
        assert_eq!(active_tree[2].item.id, "w-orphan");
        assert_eq!(active_tree[2].children, Vec::<WorkItemSummary>::new());

        // show_done = true includes w-5 under w-1 after active child w-2.
        let full_tree = build_work_tree(&items, None, true);
        assert_eq!(full_tree[0].item.id, "w-1");
        assert_eq!(
            full_tree[0]
                .children
                .iter()
                .map(|c| c.id.as_str())
                .collect::<Vec<_>>(),
            vec!["w-2", "w-5"]
        );

        // batch_filter = Some("b-1") keeps only b-1 goal + active child.
        let batch_1_tree = build_work_tree(&items, Some("b-1"), false);
        assert_eq!(batch_1_tree.len(), 1);
        assert_eq!(batch_1_tree[0].item.id, "w-1");
        assert_eq!(
            batch_1_tree[0]
                .children
                .iter()
                .map(|c| c.id.as_str())
                .collect::<Vec<_>>(),
            vec!["w-2"]
        );

        // Filtering to a batch whose goal is not in that batch promotes matching child cleanly.
        let mut child_in_b2 = parse_work_item_summary(&sample_review_task_json()).expect("child");
        child_in_b2.id = "w-b2-child".to_owned();
        child_in_b2.batch_id = Some("b-2".to_owned());
        let mut items_with_cross_batch = items;
        items_with_cross_batch.push(child_in_b2);
        let batch_2_tree = build_work_tree(&items_with_cross_batch, Some("b-2"), false);
        assert_eq!(
            batch_2_tree
                .iter()
                .map(|node| node.item.id.as_str())
                .collect::<Vec<_>>(),
            vec!["w-3", "w-orphan", "w-b2-child"]
        );
    }

    #[test]
    fn work_decisions_for_needs_you_ranks_review_ahead_of_inbox_and_excludes_others() {
        let mut review_p2 = parse_work_item_summary(&sample_review_task_json()).expect("review");
        review_p2.id = "w-rev-p2".to_owned();
        review_p2.priority = Some("p2".to_owned());
        review_p2.updated_at = "2026-12-08T13:00:00.000Z".to_owned();

        let review_p1 = parse_work_item_summary(&sample_review_task_json()).expect("review p1");
        let inbox_p0 = parse_work_item_summary(&sample_inbox_task_json()).expect("inbox p0");

        let mut todo_item = parse_work_item_summary(&sample_in_progress_task_json()).expect("todo");
        todo_item.id = "w-todo".to_owned();
        todo_item.state = "todo".to_owned();

        let done_item = parse_work_item_summary(&sample_done_child_json()).expect("done");

        let snapshot = WorkSpaceSnapshot {
            items: vec![
                inbox_p0,
                todo_item,
                review_p2,
                done_item,
                review_p1,
                parse_work_item_summary(&sample_in_progress_task_json()).expect("in_progress"),
            ],
            ..WorkSpaceSnapshot::default()
        };

        let decisions = work_decisions_for_needs_you(&snapshot);
        assert_eq!(
            decisions
                .iter()
                .map(|item| (item.id.as_str(), item.state.as_str()))
                .collect::<Vec<_>>(),
            vec![("w-2", "review"), ("w-rev-p2", "review"), ("w-4", "inbox"),]
        );
    }

    #[test]
    fn bound_work_for_session_matches_active_in_progress_lease_only() {
        let review_with_lease =
            parse_work_item_summary(&sample_review_task_json()).expect("review");
        let in_progress =
            parse_work_item_summary(&sample_in_progress_task_json()).expect("in_progress");

        let snapshot = WorkSpaceSnapshot {
            items: vec![review_with_lease, in_progress],
            ..WorkSpaceSnapshot::default()
        };

        // Matches in_progress item leased by sess-live-42.
        let bound = bound_work_for_session(&snapshot, "sess-live-42").expect("bound work");
        assert_eq!(bound.id, "w-3");

        // Does not match items in `review` even if lease_session_id is still set.
        assert_eq!(bound_work_for_session(&snapshot, "sess-old"), None);
        assert_eq!(bound_work_for_session(&snapshot, ""), None);
        assert_eq!(bound_work_for_session(&snapshot, "sess-unknown"), None);
    }

    #[test]
    fn follow_driver_tracks_seq_monotonically_and_builds_requests() {
        let mut driver = WorkFollowDriver::new(WorkSpaceTarget {
            cwd: Some("/home/dev/metis".to_owned()),
            space_id: Some("sp-metis".to_owned()),
            global: false,
        });
        assert_eq!(driver.last_seq(), 0);
        assert_eq!(*driver.connection_state(), WorkConnectionState::Idle);
        assert_eq!(
            driver.follow_request(),
            WorkFollowRequest {
                space_id: Some("sp-metis".to_owned()),
                project_id: None,
                cwd: None,
                global: None,
                after_seq: None,
            }
        );

        let event_5 = WorkChangeEvent {
            seq: 5,
            space_id: "sp-metis".to_owned(),
            event_type: "item.updated".to_owned(),
            item_id: Some("w-2".to_owned()),
            batch_id: None,
            at: "2026-12-08T12:00:00.000Z".to_owned(),
        };
        let signal = driver.observe_event(&event_5);
        assert_eq!(
            signal,
            Some(WorkFollowSignal::RefreshNeeded {
                event: event_5.clone(),
                latest_seq: 5,
            })
        );
        assert_eq!(driver.last_seq(), 5);
        assert_eq!(driver.follow_request().after_seq, Some(5));

        // Duplicate and older events are ignored without regressing last_seq.
        assert_eq!(driver.observe_event(&event_5), None);
        let stale = WorkChangeEvent {
            seq: 3,
            space_id: "sp-metis".to_owned(),
            event_type: "item.created".to_owned(),
            item_id: Some("w-1".to_owned()),
            batch_id: None,
            at: "2026-12-08T11:00:00.000Z".to_owned(),
        };
        assert_eq!(driver.observe_event(&stale), None);
        assert_eq!(driver.last_seq(), 5);

        driver.reset_cursor(0);
        assert_eq!(driver.last_seq(), 0);
        assert_eq!(driver.follow_request().after_seq, None);
    }

    #[test]
    fn owner_action_payloads_match_host_work_rpc_wire_contracts() {
        let (method, body) = owner_action_request_payload(&WorkOwnerAction::Approve {
            item_id: "w-4".to_owned(),
            reason: Some("Looks good".to_owned()),
        })
        .expect("approve payload");
        assert_eq!(method, "work/approve");
        assert_eq!(body, json!({ "itemId": "w-4", "reason": "Looks good" }));

        let (method, body) = owner_action_request_payload(&WorkOwnerAction::Review {
            item_id: "w-2".to_owned(),
            approve: false,
            note: Some("Add edge case test".to_owned()),
        })
        .expect("review request_changes payload");
        assert_eq!(method, "work/review");
        assert_eq!(
            body,
            json!({
                "itemId": "w-2",
                "decision": "request_changes",
                "note": "Add edge case test",
            })
        );

        let (method, body) = owner_action_request_payload(&WorkOwnerAction::AcceptBatch {
            batch_id: "b-2".to_owned(),
        })
        .expect("accept batch payload");
        assert_eq!(method, "work/batch");
        assert_eq!(
            body,
            json!({ "action": "decide", "batchId": "b-2", "decision": "accept" })
        );

        let (method, body) = owner_action_request_payload(&WorkOwnerAction::ReadArtifact {
            item_id: "w-2".to_owned(),
            artifact_id: "art-1".to_owned(),
        })
        .expect("read artifact payload");
        assert_eq!(method, "work/artifact");
        assert_eq!(body, json!({ "action": "read", "artifactId": "art-1" }));

        let (method, body) = owner_action_request_payload(&WorkOwnerAction::Defer {
            item_id: "w-4".to_owned(),
            reason: None,
        })
        .expect("defer payload");
        assert_eq!(method, "work/defer");
        assert_eq!(body, json!({ "itemId": "w-4" }));

        let (method, body) = owner_action_request_payload(&WorkOwnerAction::Drop {
            item_id: "w-4".to_owned(),
            reason: Some("Out of scope".to_owned()),
        })
        .expect("drop payload");
        assert_eq!(method, "work/drop");
        assert_eq!(body, json!({ "itemId": "w-4", "reason": "Out of scope" }));

        let (method, body) = owner_action_request_payload(&WorkOwnerAction::DismissBatch {
            batch_id: "b-2".to_owned(),
        })
        .expect("dismiss batch payload");
        assert_eq!(method, "work/batch");
        assert_eq!(
            body,
            json!({ "action": "decide", "batchId": "b-2", "decision": "dismiss" })
        );

        assert!(
            owner_action_request_payload(&WorkOwnerAction::Reopen {
                item_id: "w-5".to_owned(),
                reason: "   ".to_owned(),
            })
            .is_err()
        );
    }
}
