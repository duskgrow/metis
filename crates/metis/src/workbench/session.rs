//! Native Workbench shell for Sessions and Worktree review.

mod approval_dock;
mod composer;
mod diff_review;
mod host_bridge;
mod host_projection;
mod jobs_rail;
mod local_host;
mod models_settings;
mod navigation;
mod permission_dialog;
mod question_dock;
mod restore_state;
mod session_catalog;
mod timeline;
mod tool_call;
pub(crate) mod work_bridge;
pub(crate) mod work_view;

use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, BTreeSet, HashSet, VecDeque, hash_map::RandomState},
    fmt::Write as _,
    fs,
    hash::{BuildHasher as _, Hasher as _},
    path::Path,
    rc::Rc,
    sync::Arc,
    time::Duration,
};

use gpui_kit::{
    AnyWindowHandle, App, AppContext as _, BoxShadow, Context, Decorations, Entity, FocusHandle,
    Image, ImageFormat, ImageSource, ObjectFit, Point, Render, ScrollHandle, SharedString,
    Subscription, Task, WeakEntity, Window,
    base::{Button as BaseButton, Disableable as _, StyledExt as _, TestSupportExt as _},
    component::{
        Icon, IconName, Placement, Sizable as _, ThemeMode, WindowExt as _,
        button::{Button, ButtonVariants as _},
        dialog::{Dialog, DialogEntrance, DialogFooter},
        label::Label,
        spinner::Spinner,
        tree::TreeState,
    },
    div, img,
    prelude::*,
    px,
};

use super::{
    focus::{ApprovalFocus, FocusIntent, FocusReducer, FocusScope, FocusTarget, FocusTopology},
    history::{
        ApprovalDecision, DIFF_ENTRY_ITEM_ID, FocusAnchor, MainView, NavigationSnapshot,
        NavigationState, Region,
    },
    identity::{SessionKey, SubagentKey, ToolCallKey},
    stats::StatsInput,
    theme::{ResolvedTokens, ThemeController},
};
use composer::{Composer, sanitize_single_line};
use diff_review::{
    BudgetFallbackMeta, DiffReview, DiffReviewCallbacks, FileDiffLoadState, LoadedFileDiff,
    ReviewFileEntry, format_diff_byte_size,
};
use host_bridge::{
    GitDiffResult, HistoryPaginationView, HostPermissionState, text_budget_error_copy,
};
pub(super) use host_bridge::{
    HostCommandCatalogState as CommandCatalogState, HostCommandCompletion as CommandCompletion,
    HostCommandOutcome as CommandOutcome,
};
use host_projection::{
    HostCommandEntry, HostCommandStatus, HostCompactionEntry, HostCompactionStatus,
    HostUserAttachment, JobOutputProjection, SessionJobsProjection, UserQuestionProjection,
};
#[cfg(test)]
use host_projection::{JobProjectionStatus, UserQuestionLifecycle};
use jobs_rail::{JobsRailState, JobsReturnFocus};
pub(super) use local_host::PermissionCatalogState;
use local_host::{
    ActiveHost, ColdStartTarget, ProjectOpen, SessionRecoveryState, StartupRecoveryState,
    format_attachment_fetch_error,
};
use metis::{
    client::{
        CatalogModel, CatalogProviderFailure, CommandDescriptor, CommandSubmitAttachment,
        DiscoveredModel, FileAttachmentRef, GitDiffFileResponse, ImageAttachmentData,
        ImageAttachmentRef, ImageLimitsProjection, ModelCatalog, ModelDiscoveryRequest, ModelRoute,
        ModelSelection, PERMISSION_PRESET_AUTO, PERMISSION_PRESET_CUSTOM,
        PERMISSION_PRESET_DANGER_FULL_ACCESS, PermissionPresetOption, PermissionSelection,
        PromptMode, PromptPart, QueuePlacement, SessionQueuedItem, SettingsNamespaceView,
        SettingsPathOp, UserQuestionOutcome, validate_permission_preset,
    },
    headless::HostMode,
    session_transport::{HostConfigError, LocalHostOwnership, WorkspaceDiffOverview},
};
use models_settings::{
    CloseRequestCallback, HostBannerState, ModelsSettingsBackend, ModelsSettingsPanel,
    ModelsSettingsSnapshot, TokensProvider, collect_credential_refs, sheet_width_for_viewport,
};
use navigation::SessionNavigation;
use restore_state::{
    BoundedSessionCache, LOCAL_HOST_ID, MAX_PERSISTED_ATTACHED_SESSIONS, MAX_PRESERVED_DRAFTS,
    MAX_PRESERVED_SCROLL_POSITIONS, RestoreStateStore, SavedScrollPosition, WorkbenchRestoreState,
    plan_startup_restore,
};
use session_catalog::{
    ActiveSessionLru, CatalogFilter, CatalogWorkspaceGroup, DEFAULT_MAX_ACTIVE_SESSIONS,
    SessionCatalog, SessionSearchOverlay,
};
use timeline::SessionTimeline;
use work_bridge::{
    WorkItemDetail, WorkOwnerAction, WorkSpaceSnapshot, WorkSpaceTarget, WorkSyncCommand,
    WorkSyncEvent, bound_work_for_session, parse_artifact_read_response,
};
use work_view::{
    AttachedSessionAttention, NeedsYouSnapshot, SidebarMode, WorkArtifactPreview, WorkDetailState,
    WorkEventHandler, WorkSidebarState, WorkViewEvent, collect_needs_you, render_bound_work_pill,
    render_needs_you_section, render_sidebar_mode_switch, render_work_item_detail,
    render_work_sidebar,
};

const RESTORE_SAVE_DEBOUNCE: Duration = Duration::from_millis(300);

const SIDEBAR_WIDTH: f32 = 268.;
const SIDEBAR_COMPACT_WIDTH: f32 = 240.;
const SESSION_HEADER_HEIGHT: f32 = 86.;
const SESSION_CONTENT_WIDTH: f32 = 800.;
const SESSION_HEADER_WIDTH: f32 = 820.;
const REVIEW_RAIL_WIDTH: f32 = 380.;
const REVIEW_RAIL_COMPACT_WIDTH: f32 = 360.;
const REVIEW_RAIL_GUTTER: f32 = 16.;
const REVIEW_RAIL_FILES_MAX_HEIGHT: f32 = 180.;
const REVIEW_RAIL_FILE_LIST_MAX: usize = 100;
const REVIEW_FILE_STATUS_WIDTH: f32 = 16.;
const REVIEW_FILE_ROW_MIN_HEIGHT: f32 = 24.;
const REVIEW_FOCUS_RING_BLUR: f32 = 0.;
const REVIEW_FOCUS_RING_SPREAD: f32 = 2.;
const MAX_REVIEW_ERROR_BYTES: usize = 512;
const SESSION_CHAT_MIN_WIDTH: f32 = 480.;

#[cfg(feature = "design-probe")]
const DESIGN_REVIEW_PATCH: &str = r"diff --git a/src/session.rs b/src/session.rs
index 1111111..2222222 100644
--- a/src/session.rs
+++ b/src/session.rs
@@ -1,3 +1,4 @@
 fn render() {
-    old();
+    new();
+    rail();
 }
diff --git a/src/theme.rs b/src/theme.rs
index 3333333..4444444 100644
--- a/src/theme.rs
+++ b/src/theme.rs
@@ -1,2 +1,3 @@
 pub struct Theme {
+    pub rail: bool,
 }
";
/// The composer body's hard cap; a longer queue scrolls inside it.
const COMPOSER_BODY_MAX_HEIGHT: f32 = 384.;
/// Height the composer keeps outside its scrolling body with an approval dock.
const COMPOSER_CHROME_HEIGHT: f32 = 180.;
/// The same chrome when no dock is present: stats and pacing only.
const COMPOSER_CHROME_COMPACT: f32 = 100.;
/// Fixed vertical chrome for the Question Dock header, footer, and spacing.
const QUESTION_DOCK_CHROME_HEIGHT: f32 = 104.;
/// Minimum scrollable height for the Question Dock body at narrow/scaled sizes.
const QUESTION_BODY_MIN_HEIGHT: f32 = 64.;
/// Maximum scrollable height for the Question Dock body on tall viewports.
const QUESTION_BODY_MAX_HEIGHT: f32 = 240.;
/// Minimum Composer body cap when the Question Dock is also visible.
const COMPOSER_BODY_MIN_WITH_QUESTION: f32 = 76.;
/// Unscaled padding/border/gap chrome shared when `ApprovalDock` and `QuestionDock` coexist.
const COEXIST_FIXED_CHROME: f32 = 112.;
/// Scaled text chrome (approval rows + question header/footer + stats) during coexistence.
const COEXIST_SCALED_CHROME: f32 = 174.;
/// The timeline keeps at least this much height above the composer.
const MIN_TIMELINE_HEIGHT: f32 = 240.;
const STATUS_NOTICE_BYTES: usize = 4 * 1024;
const JOBS_ENTRY_ITEM_ID: &str = "jobs-rail-entry";
const MODELS_ENTRY_ITEM_ID: &str = "models-settings-entry";
const MODELS_OVERLAY_ID: &str = "models-settings";
const PERMISSION_MENU_OVERLAY_ID: &str = "permission-preset";
const PERMISSION_CONFIRM_OVERLAY_ID: &str = "permission-confirm-dialog";
const IMAGE_PREVIEW_OVERLAY_ID: &str = "image-preview-dialog";
const IMAGE_PREVIEW_DIALOG_WIDTH: f32 = 640.;
const IMAGE_PREVIEW_DIALOG_MIN_WIDTH: f32 = 320.;
const IMAGE_PREVIEW_DIALOG_MAX_WIDTH_MARGIN: f32 = 64.;
const IMAGE_PREVIEW_MEDIA_MAX_HEIGHT: f32 = 420.;
const IMAGE_PREVIEW_MEDIA_MIN_HEIGHT: f32 = 160.;
const IMAGE_PREVIEW_MEDIA_VIEWPORT_CHROME: f32 = 260.;
const IMAGE_PREVIEW_MEDIA_HORIZONTAL_CHROME: f32 = 64.;
const IMAGE_PREVIEW_FALLBACK_WIDTH: f32 = 360.;
const IMAGE_PREVIEW_FALLBACK_HEIGHT: f32 = 240.;
const IMAGE_PREVIEW_ACTION_MIN_HIT_TARGET: f32 = 24.;
const IMAGE_PREVIEW_MAX_NAME_BYTES: usize = 64;
const IMAGE_PREVIEW_MAX_ERROR_BYTES: usize = 200;
const MAX_CACHED_ATTACHMENT_IMAGES: usize = 64;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(super) enum ConnectionState {
    Online,
    #[default]
    Offline,
}

/// This window's access to the Host, not the Host process lifecycle.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum HostAccessState {
    Starting,
    Connected(HostMode),
    ConnectedRemote(String),
    Offline(Option<HostMode>),
    OfflineRemote(String),
}

impl HostAccessState {
    fn connected(ownership: &LocalHostOwnership) -> Self {
        match ownership {
            LocalHostOwnership::Attached(mode) => Self::Connected(*mode),
            LocalHostOwnership::DesktopPrivate => Self::Connected(HostMode::Private),
            LocalHostOwnership::Remote { target, .. } => Self::ConnectedRemote(target.clone()),
        }
    }

    fn with_ownership(ownership: &LocalHostOwnership, connection: ConnectionState) -> Self {
        match (ownership, connection) {
            (LocalHostOwnership::Attached(mode), ConnectionState::Online) => Self::Connected(*mode),
            (LocalHostOwnership::Attached(mode), ConnectionState::Offline) => {
                Self::Offline(Some(*mode))
            }
            (LocalHostOwnership::DesktopPrivate, ConnectionState::Online) => {
                Self::Connected(HostMode::Private)
            }
            (LocalHostOwnership::DesktopPrivate, ConnectionState::Offline) => {
                Self::Offline(Some(HostMode::Private))
            }
            (LocalHostOwnership::Remote { target, .. }, ConnectionState::Online) => {
                Self::ConnectedRemote(target.clone())
            }
            (LocalHostOwnership::Remote { target, .. }, ConnectionState::Offline) => {
                Self::OfflineRemote(target.clone())
            }
        }
    }

    fn with_connection(&self, connection: ConnectionState) -> Self {
        match (self, connection) {
            (Self::Connected(mode) | Self::Offline(Some(mode)), ConnectionState::Online) => {
                Self::Connected(*mode)
            }
            (Self::Connected(mode) | Self::Offline(Some(mode)), ConnectionState::Offline) => {
                Self::Offline(Some(*mode))
            }
            (
                Self::ConnectedRemote(target) | Self::OfflineRemote(target),
                ConnectionState::Online,
            ) => Self::ConnectedRemote(target.clone()),
            (
                Self::ConnectedRemote(target) | Self::OfflineRemote(target),
                ConnectionState::Offline,
            ) => Self::OfflineRemote(target.clone()),
            (Self::Starting, ConnectionState::Online) => Self::Starting,
            (Self::Offline(None), ConnectionState::Online)
            | (Self::Starting | Self::Offline(None), ConnectionState::Offline) => {
                Self::Offline(None)
            }
        }
    }

    #[allow(dead_code)] // Queried by Host configuration callers to check connectivity.
    pub(super) const fn is_connected(&self) -> bool {
        matches!(self, Self::Connected(_) | Self::ConnectedRemote(_))
    }

    pub(super) const fn is_offline(&self) -> bool {
        matches!(self, Self::Offline(_) | Self::OfflineRemote(_))
    }

    fn description(&self) -> String {
        fn mode_name(mode: HostMode) -> &'static str {
            match mode {
                HostMode::Private => "private",
                HostMode::Service => "service",
            }
        }

        match self {
            Self::Starting => "Starting · Discovering or starting the Host".to_owned(),
            Self::Connected(mode) => format!("Connected · Host mode: {}", mode_name(*mode)),
            Self::ConnectedRemote(target) => format!("Connected · Remote: {target}"),
            Self::Offline(Some(mode)) => format!(
                "Offline · Host mode: {} · Host actions unavailable",
                mode_name(*mode)
            ),
            Self::Offline(None) => "Offline · Host actions unavailable".to_owned(),
            Self::OfflineRemote(target) => {
                format!("Offline · Remote: {target} · Host actions unavailable")
            }
        }
    }
}

/// Values are supplied by Host or deterministic test projections rather than
/// constructed optimistically by the renderer.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(super) enum ExecutionState {
    #[default]
    NotExecuted,
    Running,
    #[allow(dead_code)] // Host projection state; not synthesized by this slice.
    Succeeded,
    #[allow(dead_code)] // Host projection state; not synthesized by this slice.
    Failed,
    #[allow(dead_code)] // Host projection state; not synthesized by this slice.
    Stopped,
    #[allow(dead_code)] // Host projection state; not synthesized by this slice.
    Unknown,
}

impl ExecutionState {
    fn is_idle(self) -> bool {
        matches!(
            self,
            Self::NotExecuted | Self::Succeeded | Self::Failed | Self::Stopped
        )
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(super) enum ApprovalState {
    #[default]
    NotRequested,
    #[allow(dead_code)] // Supplied by Host projections.
    Pending,
    #[allow(dead_code)] // Supplied by Host projections.
    Submitting,
    #[allow(dead_code)] // Supplied by Host projections.
    Decided(ApprovalDecision),
    #[allow(dead_code)] // Supplied by Host projections.
    Stale,
}

/// Explicit reason why a standalone (callId-less) Host approval cannot be
/// answered; surfaced so the dock never communicates unanswerability by gray alone.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum UnanswerableApprovalReason {
    /// Connection is offline; answering is blocked and reconnect turns it stale.
    Offline,
    /// Host withdrew the live approval (`HostEvent::Cancelled`).
    Cancelled,
    /// Generation changed, session reconnected, or durable `approval/asked`
    /// has no active live `$events` handle in this generation.
    Stale,
    /// Live approval tracking reached `LIVE_APPROVAL_LIMIT` and failed closed.
    CapacityExceeded,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum StandaloneApprovalState {
    Pending,
    Submitting { decision: ApprovalDecision },
    Unanswerable { reason: UnanswerableApprovalReason },
}

impl StandaloneApprovalState {
    pub(super) const fn is_answerable(self) -> bool {
        matches!(self, Self::Pending)
    }

    /// True while the active turn is awaiting or submitting a live standalone approval.
    pub(super) const fn is_active_blocking(self) -> bool {
        matches!(self, Self::Pending | Self::Submitting { .. })
    }

    /// True when the entry is unanswerable and may be dismissed locally.
    pub(super) const fn is_dismissible(self) -> bool {
        matches!(self, Self::Unanswerable { .. })
    }
}

/// Host approval without a `callId`, modeled independently so the Workbench
/// never fabricates a `TimelineItem::Tool` card.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct StandaloneApprovalProjection {
    /// Gateway `event_id` for live `$events` requests, or `audit:<asked_id>`
    /// for durable history-only `approval/asked` records.
    pub(super) approval_id: String,
    /// Live `$events` correlation id ONLY while answerable/in-flight in the
    /// current generation; `None` for durable-only, overflowed, or terminal entries.
    #[allow(dead_code)] // Inspected by reducer/bridge tests and protocol assertions.
    pub(super) live_event_id: Option<String>,
    /// Live connection generation (`0` for durable history-only records).
    pub(super) generation: u64,
    pub(super) tool_name: SharedText,
    pub(super) reason: Option<SharedText>,
    pub(super) state: StandaloneApprovalState,
    pub(super) last_error: Option<String>,
}

/// Unified unresolved approval item surfaced by `SessionProjection::decision_surface()`,
/// keeping `ToolCallProjection` untouched while modeling standalone approvals cleanly.
#[derive(Clone, Debug, PartialEq)]
pub(super) enum ApprovalDockItem {
    ToolCall(ToolCallProjection),
    Standalone(StandaloneApprovalProjection),
}

impl ApprovalDockItem {
    pub(super) fn focus_target(&self) -> ApprovalFocus {
        match self {
            Self::ToolCall(call) => ApprovalFocus::ToolCall(call.key.call_id.clone()),
            Self::Standalone(approval) => ApprovalFocus::Standalone(approval.approval_id.clone()),
        }
    }

    /// Stable focus/region item id for `FocusTopology` and `FocusAnchor`.
    pub(super) fn focus_item_id(&self) -> String {
        self.focus_target().item_id()
    }

    pub(super) fn blocks_composer(&self) -> bool {
        match self {
            Self::ToolCall(_) => true,
            Self::Standalone(approval) => approval.state.is_active_blocking(),
        }
    }
}

pub(super) type SharedText = Rc<str>;

#[derive(Clone, Debug, PartialEq)]
pub(super) struct ToolCallProjection {
    pub(super) key: ToolCallKey,
    pub(super) title: SharedText,
    pub(super) arguments: SharedText,
    pub(super) cwd: Option<SharedText>,
    pub(super) reason: Option<SharedText>,
    pub(super) execution: ExecutionState,
    pub(super) approval: ApprovalState,
    pub(super) output: Option<SharedText>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum CommandStatus {
    Running,
    Success { text: Option<SharedText> },
    Error { text: SharedText },
}

/// Durable slash-command execution projected onto the Session timeline outside
/// conversation [`TurnSpan`] boundaries.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct CommandProjection {
    pub(super) command_id: String,
    pub(super) name: String,
    pub(super) args: Option<String>,
    pub(super) status: CommandStatus,
    pub(super) source_event_seq: Option<i64>,
    pub(super) anchor_seq: i64,
}

impl CommandProjection {
    pub(in crate::workbench::session) fn from_host_entry(entry: &HostCommandEntry) -> Self {
        let (status, source_event_seq) = match &entry.status {
            HostCommandStatus::Running => (CommandStatus::Running, None),
            HostCommandStatus::Success {
                text,
                source_event_seq,
            } => (
                CommandStatus::Success {
                    text: text.as_deref().map(SharedText::from),
                },
                *source_event_seq,
            ),
            HostCommandStatus::Error { text } => (
                CommandStatus::Error {
                    text: SharedText::from(text.as_str()),
                },
                None,
            ),
        };
        Self {
            command_id: entry.command_id.clone(),
            name: entry.name.clone(),
            args: entry.args.clone(),
            status,
            source_event_seq,
            anchor_seq: entry.anchor_seq,
        }
    }

    /// Formatted `/name args` headline (falling back to `"Command"` when an older
    /// window-split `command/done` arrived without its preceding `command/run`).
    pub(super) fn command_line(&self) -> String {
        if self.name.is_empty() {
            return "Command".to_owned();
        }
        match self.args.as_deref() {
            Some(args) if !args.is_empty() => format!("/{} {args}", self.name),
            _ => format!("/{}", self.name),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum CompactionStatus {
    Running,
    Completed,
    Failed { error: String },
}

/// Durable context-compaction marker projected onto the Session timeline outside
/// conversation [`TurnSpan`] boundaries without deleting pre-compaction history.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct CompactionProjection {
    pub(super) compaction_id: String,
    pub(super) source_command_id: Option<String>,
    pub(super) is_manual: bool,
    pub(super) status: CompactionStatus,
    pub(super) summary: Option<SharedText>,
    pub(super) shadowed_item_count: Option<usize>,
    pub(super) shadowed_token_count: Option<i64>,
    pub(super) anchor_seq: i64,
}

impl CompactionProjection {
    pub(in crate::workbench::session) fn from_host_entry(entry: &HostCompactionEntry) -> Self {
        let status = match &entry.status {
            HostCompactionStatus::Running => CompactionStatus::Running,
            HostCompactionStatus::Completed => CompactionStatus::Completed,
            HostCompactionStatus::Failed { error } => CompactionStatus::Failed {
                error: error.clone(),
            },
        };
        Self {
            compaction_id: entry.compaction_id.clone(),
            source_command_id: entry.source_command_id.clone(),
            is_manual: entry.source_command_id.is_some(),
            status,
            summary: entry.summary.as_deref().map(SharedText::from),
            shadowed_item_count: entry.shadowed_item_count,
            shadowed_token_count: entry.shadowed_token_count,
            anchor_seq: entry.anchor_seq,
        }
    }
}

/// UI-facing durable attachment carried by one `TimelineItem::User`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum UserAttachmentProjection {
    Image {
        attachment: ImageAttachmentRef,
        image_index: usize,
        offloaded: bool,
    },
    File(FileAttachmentRef),
}

impl From<HostUserAttachment> for UserAttachmentProjection {
    fn from(value: HostUserAttachment) -> Self {
        match value {
            HostUserAttachment::Image {
                attachment,
                image_index,
                offloaded,
            } => Self::Image {
                attachment,
                image_index,
                offloaded,
            },
            HostUserAttachment::File(file) => Self::File(file),
        }
    }
}

impl From<&HostUserAttachment> for UserAttachmentProjection {
    fn from(value: &HostUserAttachment) -> Self {
        match value {
            HostUserAttachment::Image {
                attachment,
                image_index,
                offloaded,
            } => Self::Image {
                attachment: attachment.clone(),
                image_index: *image_index,
                offloaded: *offloaded,
            },
            HostUserAttachment::File(file) => Self::File(file.clone()),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum TimelineItem {
    #[allow(dead_code)] // Supplied by Host projections.
    User {
        id: String,
        text: SharedText,
        attachments: Vec<UserAttachmentProjection>,
    },
    #[allow(dead_code)] // Supplied by Host projections.
    Model { id: String, markdown: SharedText },
    #[allow(dead_code)] // Supplied by Host projections.
    Tool(ToolCallProjection),
    #[allow(dead_code)] // Supplied by Host projections.
    Command(CommandProjection),
    #[allow(dead_code)] // Supplied by Host projections.
    Compaction(CompactionProjection),
}

impl TimelineItem {
    pub(super) fn stable_id(&self) -> String {
        match self {
            Self::User { id, .. } => format!("user:{id}"),
            Self::Model { id, .. } => format!("model:{id}"),
            Self::Tool(call) => format!("tool:{}", call.key.call_id),
            Self::Command(command) => format!("command:{}", command.command_id),
            Self::Compaction(compaction) => format!("compaction:{}", compaction.compaction_id),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct QueueItemProjection {
    pub(super) id: String,
    pub(super) text: String,
    pub(super) has_attachments: bool,
    pub(super) attachment_count: usize,
}

/// Host-observed queue metadata carried alongside `SessionProjection.queue` so
/// Composer can display placement (`Queued` vs `Steering`), origin tagging
/// (`metis:<deviceId>:` vs other devices), and paused-queue status without
/// changing `SessionProjection` fixture layouts outside `session/`.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct HostQueueSnapshot {
    pub(super) observed: bool,
    pub(super) items: Vec<SessionQueuedItem>,
    pub(super) paused: bool,
}

impl HostQueueSnapshot {
    pub(super) fn from_projection_queue(queue: &[QueueItemProjection]) -> Self {
        Self {
            observed: false,
            items: queue
                .iter()
                .map(|item| {
                    let non_text_count = if item.has_attachments {
                        item.attachment_count.max(1)
                    } else {
                        item.attachment_count
                    };
                    let mut content = Vec::with_capacity(1 + non_text_count);
                    if !item.text.is_empty() || non_text_count == 0 {
                        content.push(serde_json::json!({ "type": "text", "text": item.text }));
                    }
                    for idx in 0..non_text_count {
                        content.push(serde_json::json!({
                            "type": "file",
                            "attachment": { "attachmentId": format!("preview:{}:{idx}", item.id) }
                        }));
                    }
                    SessionQueuedItem {
                        id: item.id.clone(),
                        placement: QueuePlacement::Queued,
                        rpc_id: None,
                        content,
                    }
                })
                .collect(),
            paused: false,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct SubagentProjection {
    pub(super) key: SubagentKey,
    pub(super) title: String,
    pub(super) continuable: bool,
}

/// Host-projected permission preset state for one Session, combining the
/// authoritative `permissions` projection, the Host-level
/// `permissionPresets/catalog`, and in-flight `/permission <preset>` switch/error state.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct SessionPermissionState {
    /// Authoritative Host `permissions` projection for this Session.
    /// `None` means the Host did not expose a `permissions` projection (or it
    /// has not arrived yet / was malformed), so the selector stays hidden.
    pub(super) selection: Option<PermissionSelection>,
    /// Host-level `permissionPresets/catalog` state (`Loading`, `Ready`, `Unsupported`, `Failed`).
    pub(super) catalog: PermissionCatalogState,
    /// Target preset of an in-flight `/permission <preset>` switch awaiting Host confirmation.
    pub(super) pending_preset: Option<String>,
    /// Bounded user-facing error from the most recent failed switch attempt.
    pub(super) last_error: Option<String>,
}

impl Default for SessionPermissionState {
    fn default() -> Self {
        Self {
            selection: None,
            catalog: PermissionCatalogState::Unsupported,
            pending_preset: None,
            last_error: None,
        }
    }
}

impl SessionPermissionState {
    pub(super) fn from_selection(selection: Option<PermissionSelection>) -> Self {
        Self {
            selection,
            catalog: PermissionCatalogState::Loading,
            pending_preset: None,
            last_error: None,
        }
    }

    pub(in crate::workbench::session) fn from_host_state(
        host: HostPermissionState,
        catalog: PermissionCatalogState,
    ) -> Self {
        Self {
            selection: host.selection,
            catalog,
            pending_preset: host.pending_preset,
            last_error: host.last_error,
        }
    }

    /// High-risk presets that weaken or bypass per-tool manual approval and
    /// therefore require an explicit confirmation Dialog before switching.
    pub(super) fn requires_confirmation(preset: &str) -> bool {
        matches!(
            preset,
            PERMISSION_PRESET_DANGER_FULL_ACCESS | PERMISSION_PRESET_AUTO
        )
    }

    pub(super) fn current_value(&self) -> Option<&str> {
        self.selection
            .as_ref()
            .map(|selection| selection.current_value.as_str())
    }

    pub(super) fn is_custom(&self) -> bool {
        self.selection
            .as_ref()
            .is_some_and(PermissionSelection::is_custom)
    }

    /// Visible only when the Session carries a Host `permissions` projection
    /// and the Host has not reported `permissionPresets/catalog` as unsupported.
    pub(super) fn is_visible(&self) -> bool {
        self.selection.is_some() && !matches!(self.catalog, PermissionCatalogState::Unsupported)
    }

    pub(super) fn is_switching(&self) -> bool {
        self.pending_preset.is_some()
    }

    /// True when the Host projects a non-`custom` preset that is absent from
    /// the ready catalog (forward-compatible fallback display).
    pub(super) fn is_unknown_preset(&self) -> bool {
        let Some(current) = self.current_value() else {
            return false;
        };
        if current == PERMISSION_PRESET_CUSTOM {
            return false;
        }
        matches!(
            &self.catalog,
            PermissionCatalogState::Ready(catalog) if catalog.option(current).is_none()
        )
    }

    pub(super) fn selectable_options(&self) -> &[PermissionPresetOption] {
        match &self.catalog {
            PermissionCatalogState::Ready(catalog) => &catalog.options,
            PermissionCatalogState::Loading
            | PermissionCatalogState::Unsupported
            | PermissionCatalogState::Failed(_) => &[],
        }
    }

    pub(super) fn is_selectable(&self, value: &str) -> bool {
        match &self.catalog {
            PermissionCatalogState::Ready(catalog) => catalog.is_selectable(value),
            PermissionCatalogState::Loading
            | PermissionCatalogState::Unsupported
            | PermissionCatalogState::Failed(_) => false,
        }
    }

    pub(super) fn display_name(&self) -> Option<String> {
        self.current_value()
            .map(|value| self.display_name_for(value))
    }

    pub(super) fn display_name_for(&self, value: &str) -> String {
        if value == PERMISSION_PRESET_CUSTOM {
            return "Custom".to_owned();
        }
        if let PermissionCatalogState::Ready(catalog) = &self.catalog
            && let Some(option) = catalog.option(value)
        {
            return option.name.clone();
        }
        value.to_owned()
    }

    pub(super) fn description_for(&self, value: &str) -> Option<&str> {
        match &self.catalog {
            PermissionCatalogState::Ready(catalog) => catalog
                .option(value)
                .and_then(|option| option.description.as_deref()),
            PermissionCatalogState::Loading
            | PermissionCatalogState::Unsupported
            | PermissionCatalogState::Failed(_) => None,
        }
    }

    pub(super) fn can_switch(&self, connection: ConnectionState) -> bool {
        connection == ConnectionState::Online
            && self.is_visible()
            && !self.is_switching()
            && self
                .selectable_options()
                .iter()
                .any(|option| option.value != PERMISSION_PRESET_CUSTOM)
    }

    pub(super) fn error_message(&self) -> Option<&str> {
        if let Some(error) = self.last_error.as_deref() {
            return Some(error);
        }
        match &self.catalog {
            PermissionCatalogState::Failed(error) => Some(error.as_str()),
            PermissionCatalogState::Loading
            | PermissionCatalogState::Ready(_)
            | PermissionCatalogState::Unsupported => None,
        }
    }
}

/// Pending high-risk permission preset switch awaiting explicit Dialog confirmation
/// before dispatching `/permission <preset>` (`danger-full-access` and live `auto`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct PendingPermissionConfirmation {
    pub(super) session: SessionKey,
    pub(super) generation: u64,
    pub(super) preset: String,
    pub(super) display_name: String,
    pub(super) description: Option<String>,
    pub(super) return_focus: Option<FocusHandle>,
    /// Original Composer slash line when this confirmation originated from
    /// `/permission <preset>` so confirming clears only that unmodified draft.
    pub(super) submitted_slash_line: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct TurnSpan {
    pub(super) number: u32,
    pub(super) start: usize,
    pub(super) len: usize,
}

/// The Turn the Host has opened and not yet closed. Steps are the highest step
/// number seen for it, so a snapshot window that starts mid-turn still reports
/// the real count.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct ActiveTurn {
    pub(super) number: u32,
    pub(super) steps: u32,
}

/// The active Turn card header as the Timeline should render it. `status`
/// already carries the step count; `None` means the Turn is no longer current.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct ActiveTurnHeader {
    pub(super) number: u32,
    pub(super) status: SharedString,
}

/// Per-Session slash-command catalog and in-flight execution state carried on
/// [`SessionProjection`] for Composer discovery, submission, and cancellation.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(super) struct SessionCommandState {
    /// Current per-Session `commands/list` catalog state (`Cold`, `Loading`, `Ready`,
    /// `Unsupported`, or `Failed` with optional cached descriptors).
    pub(super) catalog: CommandCatalogState,
    /// Currently in-flight local slash-command invocations ordered by `request_id`.
    pub(super) in_flight: Vec<(u64, String)>,
}

impl SessionCommandState {
    #[cfg(test)]
    pub(super) fn in_flight_count(&self) -> usize {
        self.in_flight.len()
    }

    pub(super) fn descriptors(&self) -> &[CommandDescriptor] {
        match &self.catalog {
            CommandCatalogState::Ready(list)
            | CommandCatalogState::Loading { cached: Some(list) }
            | CommandCatalogState::Failed {
                cached: Some(list), ..
            } => list.as_slice(),
            CommandCatalogState::Cold
            | CommandCatalogState::Loading { cached: None }
            | CommandCatalogState::Unsupported
            | CommandCatalogState::Failed { cached: None, .. } => &[],
        }
    }
}

/// If `line` invokes `/permission <preset>` with a preset requiring explicit
/// high-risk confirmation (`danger-full-access` or live `auto`), return that preset key.
pub(super) fn parse_risky_permission_slash_command(line: &str) -> Option<String> {
    let rest = line.trim().strip_prefix('/')?;
    let mut parts = rest.split_whitespace();
    let name = parts.next()?;
    if !name.eq_ignore_ascii_case("permission") {
        return None;
    }
    let preset = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let normalized = preset.to_ascii_lowercase();
    SessionPermissionState::requires_confirmation(&normalized).then_some(normalized)
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct SessionProjection {
    pub(super) key: SessionKey,
    pub(super) connection: ConnectionState,
    pub(super) project_title: String,
    pub(super) title: String,
    pub(super) generation: u64,
    pub(super) execution: ExecutionState,
    pub(super) items: Rc<Vec<TimelineItem>>,
    /// Contiguous item ranges by Host Turn. Empty when the visible window has
    /// no Turn metadata; those items stay in the document flow without a
    /// Turn heading.
    pub(super) turns: Rc<Vec<TurnSpan>>,
    pub(super) active_turn: Option<ActiveTurn>,
    /// Standalone (callId-less) Host approvals tracked independently of `items`.
    pub(super) standalone_approvals: Vec<StandaloneApprovalProjection>,
    pub(super) queue: Vec<QueueItemProjection>,
    pub(super) permission: SessionPermissionState,
    pub(super) commands: SessionCommandState,
    pub(super) image_limits: Option<ImageLimitsProjection>,
    pub(super) models: Rc<Vec<CatalogModel>>,
    pub(super) initial_selection: Option<ModelSelection>,
    pub(super) loading_models: bool,
    pub(super) prompt_pending: bool,
    pub(super) stats: StatsInput,
    pub(super) subagents: Vec<SubagentProjection>,
}

impl SessionProjection {
    /// The unresolved decision surface: active tool-call or standalone approvals
    /// first, then any stale/unanswerable approval so the dock can explain why it
    /// is disabled or let the user dismiss it.
    pub(super) fn decision_surface(&self) -> Option<ApprovalDockItem> {
        if let Some(call) = self.items.iter().find_map(|item| match item {
            TimelineItem::Tool(call)
                if matches!(
                    call.approval,
                    ApprovalState::Pending | ApprovalState::Submitting
                ) =>
            {
                Some(call)
            }
            _ => None,
        }) {
            return Some(ApprovalDockItem::ToolCall(call.clone()));
        }
        if let Some(standalone) = self
            .standalone_approvals
            .iter()
            .find(|approval| approval.state.is_active_blocking())
        {
            return Some(ApprovalDockItem::Standalone(standalone.clone()));
        }
        if let Some(call) = self.items.iter().find_map(|item| match item {
            TimelineItem::Tool(call) if matches!(call.approval, ApprovalState::Stale) => Some(call),
            _ => None,
        }) {
            return Some(ApprovalDockItem::ToolCall(call.clone()));
        }
        self.standalone_approvals
            .first()
            .cloned()
            .map(ApprovalDockItem::Standalone)
    }

    fn active_turn_items(&self) -> Option<&[TimelineItem]> {
        let active = self.active_turn.as_ref()?;
        let span = self
            .turns
            .iter()
            .find(|span| span.number == active.number)?;
        let end = span.start.saturating_add(span.len);
        self.items.get(span.start..end)
    }

    /// The active Turn's unresolved decision surface. A stale call from an
    /// older Turn belongs to the approval dock, not this card's header.
    fn active_turn_decision(&self) -> Option<&ToolCallProjection> {
        self.active_turn_items()?
            .iter()
            .find_map(|item| match item {
                TimelineItem::Tool(call)
                    if matches!(
                        call.approval,
                        ApprovalState::Pending | ApprovalState::Submitting | ApprovalState::Stale
                    ) =>
                {
                    Some(call)
                }
                _ => None,
            })
    }

    /// True while any projected compaction marker on this Session's timeline is
    /// still `Running` (before `compaction/end` closes the maintenance phase).
    pub(super) fn has_active_compaction(&self) -> bool {
        self.items.iter().any(|item| {
            matches!(
                item,
                TimelineItem::Compaction(compaction)
                    if matches!(compaction.status, CompactionStatus::Running)
            )
        })
    }

    /// Why the active Turn stays open as a bounded card, if it still is. The
    /// card only exists while the Host turn is running, blocked on a decision,
    /// or unreachable; a finished Turn returns to the document flow.
    pub(super) fn active_turn_header(&self) -> Option<ActiveTurnHeader> {
        let active = self.active_turn.as_ref()?;
        let status = if self.connection == ConnectionState::Offline {
            "Host offline"
        } else if let Some(call) = self.active_turn_decision() {
            match call.approval {
                ApprovalState::Stale => "Approval expired",
                ApprovalState::Submitting => "Submitting decision",
                ApprovalState::Pending => "Waiting for approval",
                _ => return None,
            }
        } else if let Some(standalone) = self
            .standalone_approvals
            .iter()
            .find(|approval| approval.state.is_active_blocking())
        {
            match standalone.state {
                StandaloneApprovalState::Submitting { .. } => "Submitting decision",
                StandaloneApprovalState::Pending => "Waiting for approval",
                StandaloneApprovalState::Unanswerable { .. } => return None,
            }
        } else if self.has_active_compaction() {
            "Compacting context"
        } else if self.execution == ExecutionState::Running
            || self.active_turn_items().is_some_and(|items| {
                items.iter().any(|item| {
                    matches!(item, TimelineItem::Tool(call) if call.execution == ExecutionState::Running)
                })
            })
        {
            "Working"
        } else {
            return None;
        };
        let status = match active.steps {
            0 => status.to_owned(),
            1 => format!("{status} · 1 step"),
            steps => format!("{status} · {steps} steps"),
        };
        Some(ActiveTurnHeader {
            number: active.number,
            status: status.into(),
        })
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct WorkbenchProjection {
    pub(super) sessions: Vec<SessionProjection>,
}

impl WorkbenchProjection {
    fn session(&self, key: &SessionKey) -> Option<&SessionProjection> {
        self.sessions.iter().find(|session| &session.key == key)
    }

    fn same_navigation(&self, other: &Self) -> bool {
        self.sessions.len() == other.sessions.len()
            && self.sessions.iter().zip(&other.sessions).all(|(a, b)| {
                a.key == b.key
                    && a.title == b.title
                    && a.project_title == b.project_title
                    && a.subagents == b.subagents
            })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum SessionIntent {
    GitDiff {
        request_id: u64,
        origin: SessionKey,
    },
    /// Update the Session's shared model and optional reasoning effort via
    /// `session/selectModel` (ADR 0023).
    SelectModel {
        session: SessionKey,
        generation: u64,
        selection: ModelSelection,
    },
    /// Switch the Session's active permission preset via `/permission <preset>`.
    SelectPermissionPreset {
        session: SessionKey,
        generation: u64,
        preset: String,
    },
    /// Submit a prompt directly to the Host via native `session/prompt`
    /// (`PromptMode::Queue` or `PromptMode::Steer`) with a caller-owned `request_id`.
    Send {
        session: SessionKey,
        generation: u64,
        request_id: String,
        text: String,
        mode: PromptMode,
    },
    /// Submit a multi-part prompt (text, staged file receipts, and/or inline images)
    /// directly to the Host via native `session/prompt` with a caller-owned `request_id`.
    #[allow(dead_code)] // Dispatched by Composer attachment submission and host bridge tests.
    SendParts {
        session: SessionKey,
        generation: u64,
        request_id: String,
        parts: Vec<PromptPart>,
        mode: PromptMode,
    },
    /// Edit a still-pending Host queue item via `session/updateQueue`.
    EditQueued {
        session: SessionKey,
        generation: u64,
        item_id: String,
        text: String,
    },
    /// Remove a still-pending Host queue item via `session/updateQueue`.
    RemoveQueued {
        session: SessionKey,
        generation: u64,
        item_id: String,
    },
    /// Promote a `Queued` Host queue item to `Steering` via `session/updateQueue`.
    SteerQueued {
        session: SessionKey,
        generation: u64,
        item_id: String,
    },
    Approval {
        call: ToolCallKey,
        decision: ApprovalDecision,
        generation: u64,
    },
    /// Answer a live standalone (callId-less) Host approval via `$events/result`.
    StandaloneApproval {
        session: SessionKey,
        approval_id: String,
        decision: ApprovalDecision,
        generation: u64,
    },
    /// Dismiss a terminal/unanswerable standalone Host approval locally.
    DismissStandaloneApproval {
        session: SessionKey,
        approval_id: String,
    },
    /// Request cancellation of the Session's active turn (`keepInbox: true`).
    /// `Recorded` only means the command was queued; the Host's `TurnEnd` owns
    /// the execution state.
    Cancel {
        session: SessionKey,
        generation: u64,
    },
    /// Stop the active turn and remove every listed pending Host queue item.
    CancelAndClearQueue {
        session: SessionKey,
        generation: u64,
        item_ids: Vec<String>,
    },
    /// Execute a slash command line via `commands/execute` independently of
    /// model selection or model catalog readiness.
    ExecuteSlashCommand {
        session: SessionKey,
        line: String,
        attachments: Vec<CommandSubmitAttachment>,
    },
    /// Request cancellation of an in-flight slash command by `request_id`.
    CancelSlashCommand {
        session: SessionKey,
        request_id: u64,
    },
    /// Request a fresh per-Session `commands/list` snapshot on the existing connection.
    RefreshSlashCommands {
        session: SessionKey,
    },
}

/// An effect reports local delivery. Host acceptance arrives separately.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum EffectResult {
    Recorded,
    /// A prompt command was recorded by the live transport and will settle separately.
    PromptSubmitted,
    Unavailable,
}

pub(super) type EffectHandler = Rc<RefCell<dyn FnMut(SessionIntent) -> EffectResult>>;

#[cfg(test)]
pub(super) type UserQuestionHandler =
    Rc<RefCell<dyn FnMut(SessionKey, String, UserQuestionOutcome) -> EffectResult>>;

#[cfg(test)]
#[derive(Clone, Debug, Eq, PartialEq)]
pub(in crate::workbench::session) enum TestJobCommand {
    Follow { session: SessionKey, job_id: String },
    Unfollow { session: SessionKey, job_id: String },
    Kill { session: SessionKey, job_id: String },
}

#[cfg(test)]
pub(in crate::workbench::session) type TestJobCommandHandler =
    Rc<RefCell<dyn FnMut(TestJobCommand) -> EffectResult>>;

#[cfg(test)]
#[derive(Clone, Debug, Eq, PartialEq)]
pub(in crate::workbench::session) enum TestCatalogAction {
    SetQuery(String),
    ToggleArchived,
    OpenOrAttach {
        session_id: String,
        workspace_id: Option<String>,
    },
    CreateSession {
        workspace_id: String,
    },
    Archive {
        session_id: String,
        stop_activity: bool,
    },
    Unarchive {
        session_id: String,
    },
    TogglePin {
        session_id: String,
    },
    Fork {
        session_id: String,
        at_seq: Option<i64>,
    },
}

#[cfg(test)]
pub(in crate::workbench::session) type TestCatalogActionHandler =
    Rc<RefCell<dyn FnMut(TestCatalogAction) -> bool>>;

/// Owns only local navigation and focus. It never stores or rolls back Host
/// facts; the current projection is supplied separately to each native view.
pub(super) struct MainViewController {
    navigation: NavigationState,
    snapshot: NavigationSnapshot,
    focus: FocusReducer,
    pending_focus: Option<FocusIntent>,
}

impl MainViewController {
    fn new(
        session: &SessionProjection,
        question: Option<&UserQuestionProjection>,
        snapshot: NavigationSnapshot,
    ) -> Self {
        let mut navigation = NavigationState::new(session.key.clone());
        let topology = Self::topology_for(navigation.current_view(), Some(session), question);
        let mut focus = FocusReducer::new(topology.clone());
        let initial_anchor = session.decision_surface().map_or_else(
            || navigation.focus().clone(),
            |item| {
                FocusAnchor::new(MainView::Session(session.key.clone()), Region::Approval)
                    .with_item(item.focus_item_id())
            },
        );
        let pending_focus = Some(focus.restore(topology, initial_anchor.clone()));
        navigation.set_focus_anchor(initial_anchor);
        Self {
            navigation,
            snapshot,
            focus,
            pending_focus,
        }
    }

    fn topology_for(
        view: &MainView,
        session: Option<&SessionProjection>,
        question: Option<&UserQuestionProjection>,
    ) -> FocusTopology {
        let approval =
            session.and_then(|session| session.decision_surface().map(|item| item.focus_target()));
        let question_id = question.map(|question| question.event_id.clone());
        let has_queue = session.is_some_and(|session| !session.queue.is_empty());
        FocusTopology::new(view.clone(), approval, question_id, has_queue)
    }

    pub(super) fn current_session(&self) -> Option<&SessionKey> {
        match self.navigation.current_view() {
            MainView::Session(session) => Some(session),
            MainView::Subagent { .. } | MainView::WorkItem { .. } => None,
        }
    }

    fn sync_topology(
        &mut self,
        session: Option<&SessionProjection>,
        question: Option<&UserQuestionProjection>,
    ) {
        let topology = Self::topology_for(self.navigation.current_view(), session, question);
        debug_assert_eq!(topology.view(), self.navigation.current_view());
        debug_assert_ne!(topology.regions(), &[]);
        let intent = self.focus.rebuild(topology);
        if intent != FocusIntent::Noop {
            self.pending_focus = Some(intent);
        }
    }

    fn replace_projection(
        &mut self,
        projection: &WorkbenchProjection,
        snapshot: NavigationSnapshot,
        question_for: impl FnOnce(&SessionKey) -> Option<UserQuestionProjection>,
        keep_cold: impl Fn(&str) -> bool,
    ) {
        self.snapshot = snapshot;
        let current = self.navigation.current_view().clone();
        self.navigation.restore(current.clone(), &self.snapshot);
        self.navigation.prune(&self.snapshot, keep_cold);
        let session = self
            .current_session()
            .and_then(|key| projection.session(key));
        let question = self.current_session().and_then(question_for);
        let topology =
            Self::topology_for(self.navigation.current_view(), session, question.as_ref());
        // Refreshing Host facts must not move focus in an unchanged view.
        let intent = if &current == self.navigation.current_view()
            || self.focus.current().scope != FocusScope::Shell
        {
            self.focus.rebuild(topology)
        } else {
            self.focus
                .restore(topology, self.navigation.focus().clone())
        };
        if intent != FocusIntent::Noop {
            self.pending_focus = Some(intent);
        }
    }

    fn open_session(
        &mut self,
        session: SessionKey,
        projection: &SessionProjection,
        question: Option<&UserQuestionProjection>,
    ) -> bool {
        if !self.navigation.open_session(session, &self.snapshot) {
            return false;
        }
        let topology =
            Self::topology_for(self.navigation.current_view(), Some(projection), question);
        self.pending_focus = Some(
            self.focus
                .restore(topology, self.navigation.focus().clone()),
        );
        true
    }

    fn open_work_item(&mut self, item_id: String) -> bool {
        if !self.navigation.open_work_item(item_id, &self.snapshot) {
            return false;
        }
        let topology = Self::topology_for(self.navigation.current_view(), None, None);
        self.pending_focus = Some(
            self.focus
                .restore(topology, self.navigation.focus().clone()),
        );
        true
    }

    fn return_to_origin(
        &mut self,
        projection: &WorkbenchProjection,
        question_for: impl FnOnce(&SessionKey) -> Option<UserQuestionProjection>,
    ) -> bool {
        if !self.navigation.return_to_origin(&self.snapshot) {
            return false;
        }
        self.finish_history_transition(projection, question_for);
        true
    }

    #[cfg(test)]
    fn back(
        &mut self,
        projection: &WorkbenchProjection,
        question_for: impl FnOnce(&SessionKey) -> Option<UserQuestionProjection>,
    ) -> bool {
        if !self.navigation.back(&self.snapshot) {
            return false;
        }
        self.finish_history_transition(projection, question_for);
        true
    }

    #[cfg(test)]
    fn forward(
        &mut self,
        projection: &WorkbenchProjection,
        question_for: impl FnOnce(&SessionKey) -> Option<UserQuestionProjection>,
    ) -> bool {
        if !self.navigation.forward(&self.snapshot) {
            return false;
        }
        self.finish_history_transition(projection, question_for);
        true
    }

    fn finish_history_transition(
        &mut self,
        projection: &WorkbenchProjection,
        question_for: impl FnOnce(&SessionKey) -> Option<UserQuestionProjection>,
    ) {
        let session = self
            .current_session()
            .and_then(|key| projection.session(key));
        let question = self.current_session().and_then(question_for);
        let topology =
            Self::topology_for(self.navigation.current_view(), session, question.as_ref());
        self.pending_focus = Some(
            self.focus
                .restore(topology, self.navigation.focus().clone()),
        );
    }

    fn note_focus(
        &mut self,
        anchor: FocusAnchor,
        session: Option<&SessionProjection>,
        question: Option<&UserQuestionProjection>,
    ) {
        if !self.navigation.set_focus_anchor(anchor.clone()) {
            return;
        }
        let topology = Self::topology_for(self.navigation.current_view(), session, question);
        // The native control already has focus; only synchronize the logical
        // reducer and deliberately discard its resolution intent.
        let _ = self.focus.restore(topology, anchor);
    }

    fn model_menu_changed(
        &mut self,
        open: bool,
        session: Option<&SessionProjection>,
        question: Option<&UserQuestionProjection>,
    ) {
        let intent = if open {
            let trigger =
                FocusAnchor::new(self.navigation.current_view().clone(), Region::Composer)
                    .with_item("model-effort");
            self.note_focus(trigger, session, question);
            self.focus
                .open_overlay("model-effort", Some("model-effort".to_owned()))
        } else {
            self.focus.escape()
        };
        if intent != FocusIntent::Noop {
            self.pending_focus = Some(intent);
        }
        self.sync_topology(session, question);
    }

    fn host_filter_changed(
        &mut self,
        open: bool,
        session: Option<&SessionProjection>,
        question: Option<&UserQuestionProjection>,
    ) {
        let intent = if open {
            let trigger =
                FocusAnchor::new(self.navigation.current_view().clone(), Region::Navigation)
                    .with_item("host-filter");
            self.note_focus(trigger, session, question);
            self.focus
                .open_overlay("host-filter", Some("host-filter".to_owned()))
        } else {
            self.focus.escape()
        };
        if intent != FocusIntent::Noop {
            self.pending_focus = Some(intent);
        }
        self.sync_topology(session, question);
    }

    fn models_settings_changed(
        &mut self,
        open: bool,
        trigger: Option<FocusAnchor>,
        session: Option<&SessionProjection>,
        question: Option<&UserQuestionProjection>,
    ) {
        let intent = if open {
            // Unwind any transient popup menu (e.g. Composer's model-effort menu) before
            // pushing the Models Settings sheet so Escape restores the shell trigger directly.
            while matches!(self.focus.current().scope, FocusScope::Overlay(ref id) if id != MODELS_OVERLAY_ID)
            {
                let _ = self.focus.escape();
            }
            if let Some(anchor) = trigger {
                self.note_focus(anchor, session, question);
            }
            if matches!(
                self.focus.current().scope,
                FocusScope::Overlay(ref id) if id == MODELS_OVERLAY_ID
            ) {
                FocusIntent::Noop
            } else {
                self.focus
                    .open_overlay(MODELS_OVERLAY_ID, Some(MODELS_OVERLAY_ID.to_owned()))
            }
        } else if matches!(
            self.focus.current().scope,
            FocusScope::Overlay(ref id) if id == MODELS_OVERLAY_ID
        ) {
            self.focus.escape()
        } else {
            FocusIntent::Noop
        };
        if intent != FocusIntent::Noop {
            self.pending_focus = Some(intent);
        }
        self.sync_topology(session, question);
    }

    fn permission_menu_changed(
        &mut self,
        open: bool,
        session: Option<&SessionProjection>,
        question: Option<&UserQuestionProjection>,
    ) {
        let intent = if open {
            let trigger =
                FocusAnchor::new(self.navigation.current_view().clone(), Region::Composer)
                    .with_item(PERMISSION_MENU_OVERLAY_ID);
            self.note_focus(trigger, session, question);
            self.focus.open_overlay(
                PERMISSION_MENU_OVERLAY_ID,
                Some(PERMISSION_MENU_OVERLAY_ID.to_owned()),
            )
        } else if matches!(
            self.focus.current().scope,
            FocusScope::Overlay(ref id) if id == PERMISSION_MENU_OVERLAY_ID
        ) {
            self.focus.escape()
        } else {
            FocusIntent::Noop
        };
        if intent != FocusIntent::Noop {
            self.pending_focus = Some(intent);
        }
        self.sync_topology(session, question);
    }

    fn permission_confirm_changed(
        &mut self,
        open: bool,
        trigger: Option<FocusAnchor>,
        session: Option<&SessionProjection>,
        question: Option<&UserQuestionProjection>,
    ) {
        let intent = if open {
            while matches!(self.focus.current().scope, FocusScope::Overlay(ref id) if id != PERMISSION_CONFIRM_OVERLAY_ID)
            {
                let _ = self.focus.escape();
            }
            if let Some(anchor) = trigger {
                self.note_focus(anchor, session, question);
            }
            if matches!(
                self.focus.current().scope,
                FocusScope::Overlay(ref id) if id == PERMISSION_CONFIRM_OVERLAY_ID
            ) {
                FocusIntent::Noop
            } else {
                self.focus.open_overlay(
                    PERMISSION_CONFIRM_OVERLAY_ID,
                    Some(PERMISSION_CONFIRM_OVERLAY_ID.to_owned()),
                )
            }
        } else if matches!(
            self.focus.current().scope,
            FocusScope::Overlay(ref id) if id == PERMISSION_CONFIRM_OVERLAY_ID
        ) {
            self.focus.escape()
        } else {
            FocusIntent::Noop
        };
        if intent != FocusIntent::Noop {
            self.pending_focus = Some(intent);
        }
        self.sync_topology(session, question);
    }

    fn image_preview_changed(
        &mut self,
        open: bool,
        session: Option<&SessionProjection>,
        question: Option<&UserQuestionProjection>,
    ) {
        let intent = if open {
            while matches!(self.focus.current().scope, FocusScope::Overlay(ref id) if id != IMAGE_PREVIEW_OVERLAY_ID)
            {
                let _ = self.focus.escape();
            }
            if matches!(
                self.focus.current().scope,
                FocusScope::Overlay(ref id) if id == IMAGE_PREVIEW_OVERLAY_ID
            ) {
                FocusIntent::Noop
            } else {
                self.focus.open_overlay(
                    IMAGE_PREVIEW_OVERLAY_ID,
                    Some(IMAGE_PREVIEW_OVERLAY_ID.to_owned()),
                )
            }
        } else if matches!(
            self.focus.current().scope,
            FocusScope::Overlay(ref id) if id == IMAGE_PREVIEW_OVERLAY_ID
        ) {
            self.focus.escape()
        } else {
            FocusIntent::Noop
        };
        if intent != FocusIntent::Noop {
            self.pending_focus = Some(intent);
        }
        self.sync_topology(session, question);
    }

    fn has_pending_overlay_close(&self, overlay_id: &str) -> bool {
        matches!(
            &self.pending_focus,
            Some(FocusIntent::CloseOverlay { overlay_id: id, .. }) if id == overlay_id
        )
    }

    fn clear_pending_overlay_close(&mut self, overlay_id: &str) {
        if self.has_pending_overlay_close(overlay_id) {
            self.pending_focus = None;
        }
    }

    fn restore_current_focus(&mut self) {
        self.pending_focus = Some(FocusIntent::Focus(self.focus.current()));
    }

    fn take_focus_intent(&mut self) -> Option<FocusIntent> {
        self.pending_focus.take()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RailLayout {
    Closed,
    SideBySide,
    Overlay,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct ShellLayout {
    sidebar_width: f32,
    rail_width: f32,
    rail_gutter: f32,
    rail_layout: RailLayout,
}

impl ShellLayout {
    fn for_window(window: &Window, rail_open: bool) -> Self {
        let viewport_width = window.viewport_size().width.as_f32();
        if !rail_open {
            return Self {
                sidebar_width: SIDEBAR_WIDTH,
                rail_width: REVIEW_RAIL_WIDTH,
                rail_gutter: 0.,
                rail_layout: RailLayout::Closed,
            };
        }
        if viewport_width - SIDEBAR_WIDTH
            >= SESSION_CHAT_MIN_WIDTH + REVIEW_RAIL_GUTTER + REVIEW_RAIL_WIDTH
        {
            return Self {
                sidebar_width: SIDEBAR_WIDTH,
                rail_width: REVIEW_RAIL_WIDTH,
                rail_gutter: REVIEW_RAIL_GUTTER,
                rail_layout: RailLayout::SideBySide,
            };
        }
        if viewport_width - SIDEBAR_COMPACT_WIDTH
            >= SESSION_CHAT_MIN_WIDTH + REVIEW_RAIL_GUTTER + REVIEW_RAIL_COMPACT_WIDTH
        {
            return Self {
                sidebar_width: SIDEBAR_COMPACT_WIDTH,
                rail_width: REVIEW_RAIL_COMPACT_WIDTH,
                rail_gutter: REVIEW_RAIL_GUTTER,
                rail_layout: RailLayout::SideBySide,
            };
        }
        Self {
            sidebar_width: SIDEBAR_WIDTH,
            rail_width: REVIEW_RAIL_WIDTH,
            rail_gutter: 0.,
            rail_layout: RailLayout::Overlay,
        }
    }
}

enum ResolvedFocus {
    Handle(FocusHandle),
    Tree(Entity<TreeState>),
}

struct ReviewRail {
    source: SessionKey,
    overview_generation: u64,
    review: Entity<DiffReview>,
    overview_task: Option<Task<()>>,
    file_diff_tasks: BTreeMap<String, Task<()>>,
}

/// Cache key isolating stored attachment images by Session and `attachment_id`.
pub(super) type AttachmentCacheKey = (SessionKey, String);

/// Load lifecycle for one authenticated `session/attachment` image preview.
#[derive(Clone, PartialEq)]
pub(super) enum AttachmentLoadState {
    Loading,
    Ready(Arc<Image>),
    Failed(String),
}

impl std::fmt::Debug for AttachmentLoadState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Loading => f.write_str("AttachmentLoadState::Loading"),
            Self::Ready(image) => f
                .debug_struct("AttachmentLoadState::Ready")
                .field("format", &image.format())
                .field("bytes", &image.bytes().len())
                .finish(),
            Self::Failed(message) => f
                .debug_tuple("AttachmentLoadState::Failed")
                .field(message)
                .finish(),
        }
    }
}

/// Strictly allowlist normalized raster formats for authenticated user image attachments.
/// SVG and arbitrary image codecs are intentionally excluded.
pub(super) fn attachment_image_format(media_type: &str) -> Option<ImageFormat> {
    match media_type.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some(ImageFormat::Png),
        "image/jpeg" | "image/jpg" => Some(ImageFormat::Jpeg),
        "image/webp" => Some(ImageFormat::Webp),
        "image/gif" => Some(ImageFormat::Gif),
        _ => None,
    }
}

/// Wrap verified `session/attachment` bytes in a renderable `gpui_kit::Image`.
pub(super) fn decode_attachment_image(data: ImageAttachmentData) -> Result<Arc<Image>, String> {
    if data.bytes.is_empty() {
        return Err("Stored image attachment was empty.".to_owned());
    }
    let Some(format) = attachment_image_format(&data.attachment.media_type) else {
        return Err(format!(
            "Unsupported image attachment format ({}).",
            bounded_status(data.attachment.media_type)
        ));
    };
    Ok(Arc::new(Image::from_bytes(format, data.bytes)))
}

/// Memory-bounded LRU cache and in-flight deduplicator for `session/attachment` images.
pub(super) struct AttachmentImageCache {
    max_ready: usize,
    next_generation: u64,
    entries: BTreeMap<AttachmentCacheKey, AttachmentLoadState>,
    in_flight: BTreeMap<AttachmentCacheKey, u64>,
    tasks: BTreeMap<AttachmentCacheKey, Task<()>>,
    ready_lru: VecDeque<AttachmentCacheKey>,
    failed_lru: VecDeque<AttachmentCacheKey>,
}

impl Default for AttachmentImageCache {
    fn default() -> Self {
        Self::new(MAX_CACHED_ATTACHMENT_IMAGES)
    }
}

impl AttachmentImageCache {
    pub(super) fn new(max_ready: usize) -> Self {
        Self {
            max_ready: max_ready.max(1),
            next_generation: 0,
            entries: BTreeMap::new(),
            in_flight: BTreeMap::new(),
            tasks: BTreeMap::new(),
            ready_lru: VecDeque::new(),
            failed_lru: VecDeque::new(),
        }
    }

    pub(super) fn get(
        &self,
        session: &SessionKey,
        attachment_id: &str,
    ) -> Option<&AttachmentLoadState> {
        self.entries
            .get(&(session.clone(), attachment_id.to_owned()))
    }

    #[cfg(test)]
    pub(super) fn ready_len(&self) -> usize {
        self.ready_lru.len()
    }

    /// Begin a fetch if not already `Loading`, `Ready`, or (when `!force_retry`) `Failed`.
    /// Returns a fresh generation token when the caller should dispatch `session/attachment`.
    pub(super) fn begin_request(
        &mut self,
        key: AttachmentCacheKey,
        force_retry: bool,
    ) -> Option<u64> {
        match self.entries.get(&key) {
            Some(AttachmentLoadState::Loading) => return None,
            Some(AttachmentLoadState::Ready(_)) => {
                Self::touch_deque(&mut self.ready_lru, &key);
                return None;
            }
            Some(AttachmentLoadState::Failed(_)) if !force_retry => return None,
            Some(AttachmentLoadState::Failed(_)) => {
                Self::remove_from_deque(&mut self.failed_lru, &key);
            }
            None => {}
        }
        self.next_generation = self.next_generation.wrapping_add(1).max(1);
        let generation = self.next_generation;
        self.in_flight.insert(key.clone(), generation);
        self.entries.insert(key, AttachmentLoadState::Loading);
        Some(generation)
    }

    pub(super) fn set_task(&mut self, key: AttachmentCacheKey, generation: u64, task: Task<()>) {
        if self.in_flight.get(&key) == Some(&generation) {
            self.tasks.insert(key, task);
        }
    }

    /// Settle one in-flight fetch if its `generation` is still current.
    pub(super) fn finish_load(
        &mut self,
        key: &AttachmentCacheKey,
        generation: u64,
        outcome: Result<Arc<Image>, String>,
    ) -> bool {
        if self.in_flight.get(key) != Some(&generation) {
            return false;
        }
        self.in_flight.remove(key);
        self.tasks.remove(key);
        match outcome {
            Ok(image) => {
                Self::remove_from_deque(&mut self.failed_lru, key);
                self.entries
                    .insert(key.clone(), AttachmentLoadState::Ready(image));
                Self::touch_deque(&mut self.ready_lru, key);
                self.evict_ready();
            }
            Err(error) => {
                Self::remove_from_deque(&mut self.ready_lru, key);
                self.entries.insert(
                    key.clone(),
                    AttachmentLoadState::Failed(bounded_status(error).to_string()),
                );
                Self::touch_deque(&mut self.failed_lru, key);
                self.evict_failed();
            }
        }
        true
    }

    /// Record an immediate failure without spawning a background fetch (e.g. Host offline).
    pub(super) fn set_failed_immediate(&mut self, key: AttachmentCacheKey, message: String) {
        self.in_flight.remove(&key);
        self.tasks.remove(&key);
        Self::remove_from_deque(&mut self.ready_lru, &key);
        Self::touch_deque(&mut self.failed_lru, &key);
        self.entries.insert(
            key,
            AttachmentLoadState::Failed(bounded_status(message).to_string()),
        );
        self.evict_failed();
    }

    #[cfg(any(test, feature = "design-probe"))]
    #[cfg_attr(feature = "design-probe", allow(dead_code))]
    pub(super) fn set_state_for_test(
        &mut self,
        key: AttachmentCacheKey,
        state: AttachmentLoadState,
    ) {
        self.in_flight.remove(&key);
        self.tasks.remove(&key);
        Self::remove_from_deque(&mut self.ready_lru, &key);
        Self::remove_from_deque(&mut self.failed_lru, &key);
        match &state {
            AttachmentLoadState::Loading => {}
            AttachmentLoadState::Ready(_) => {
                self.ready_lru.push_back(key.clone());
            }
            AttachmentLoadState::Failed(_) => {
                self.failed_lru.push_back(key.clone());
            }
        }
        self.entries.insert(key, state);
        self.evict_ready();
        self.evict_failed();
    }

    fn touch_deque(deque: &mut VecDeque<AttachmentCacheKey>, key: &AttachmentCacheKey) {
        Self::remove_from_deque(deque, key);
        deque.push_back(key.clone());
    }

    fn remove_from_deque(deque: &mut VecDeque<AttachmentCacheKey>, key: &AttachmentCacheKey) {
        if let Some(pos) = deque.iter().position(|existing| existing == key) {
            deque.remove(pos);
        }
    }

    fn evict_ready(&mut self) {
        while self.ready_lru.len() > self.max_ready {
            if let Some(evicted) = self.ready_lru.pop_front()
                && matches!(
                    self.entries.get(&evicted),
                    Some(AttachmentLoadState::Ready(_))
                )
            {
                self.entries.remove(&evicted);
            }
        }
    }

    /// Drop cached images, LRU bookkeeping, and in-flight fetch tasks for closed Sessions.
    pub(super) fn prune(&mut self, live: &std::collections::BTreeSet<SessionKey>) {
        self.entries
            .retain(|(session, _), _| live.contains(session));
        self.in_flight
            .retain(|(session, _), _| live.contains(session));
        self.tasks.retain(|(session, _), _| live.contains(session));
        self.ready_lru.retain(|(session, _)| live.contains(session));
        self.failed_lru
            .retain(|(session, _)| live.contains(session));
    }

    /// Drop all cached entries and in-flight fetch tasks when no Sessions remain.
    pub(super) fn clear(&mut self) {
        self.entries.clear();
        self.in_flight.clear();
        self.tasks.clear();
        self.ready_lru.clear();
        self.failed_lru.clear();
    }

    fn evict_failed(&mut self) {
        while self.failed_lru.len() > self.max_ready {
            if let Some(evicted) = self.failed_lru.pop_front()
                && matches!(
                    self.entries.get(&evicted),
                    Some(AttachmentLoadState::Failed(_))
                )
            {
                self.entries.remove(&evicted);
            }
        }
    }
}

/// Active Layer-4 centered image preview Dialog state.
#[derive(Clone)]
pub(super) struct ActiveImagePreview {
    pub(super) session: SessionKey,
    pub(super) attachment: ImageAttachmentRef,
    pub(super) offloaded: bool,
    pub(super) return_focus: Option<FocusHandle>,
}

#[cfg(test)]
pub(super) type TestAttachmentImageFetchHandler =
    Rc<dyn Fn(&SessionKey, &ImageAttachmentRef, bool) -> Option<AttachmentLoadState>>;

#[derive(Default)]
struct WorkUiState {
    detail_loading: bool,
    detail_error: Option<String>,
    action_busy: bool,
    action_error: Option<String>,
    batch_filter: Option<String>,
    show_done: bool,
    explicit_space: Option<WorkSpaceTarget>,
}

pub(crate) struct Workbench {
    theme: ThemeController,
    projection: WorkbenchProjection,
    controller: Option<MainViewController>,
    navigation: Entity<SessionNavigation>,
    timeline: Option<Entity<SessionTimeline>>,
    composer: Option<Entity<Composer>>,
    review_rail: Option<ReviewRail>,
    jobs_rail: Option<JobsRailState>,
    next_diff_request: u64,
    diff_entry_focus: FocusHandle,
    jobs_entry_focus: FocusHandle,
    models_entry_focus: FocusHandle,
    source_return_focus: FocusHandle,
    header_focus: FocusHandle,
    models_settings_panel: Option<Entity<ModelsSettingsPanel>>,
    models_settings_return_focus: Option<FocusHandle>,
    pending_permission_confirmation: Option<PendingPermissionConfirmation>,
    permission_confirm_acknowledged: bool,
    permission_confirm_dialog_seq: u64,
    active_permission_dialog_seq: Option<u64>,
    active_image_preview: Option<ActiveImagePreview>,
    image_preview_dialog_seq: u64,
    active_image_preview_dialog_seq: Option<u64>,
    #[cfg(any(test, feature = "design-probe"))]
    models_settings_backend_override: Option<Rc<dyn ModelsSettingsBackend>>,
    #[cfg(test)]
    attachment_image_fetch_override: Option<TestAttachmentImageFetchHandler>,
    #[cfg(test)]
    permission_catalog_retry_override: Option<Rc<dyn Fn()>>,
    #[cfg(test)]
    user_questions_override: BTreeMap<SessionKey, UserQuestionProjection>,
    #[cfg(test)]
    user_question_handler_override: Option<UserQuestionHandler>,
    #[cfg(test)]
    jobs_override: BTreeMap<SessionKey, SessionJobsProjection>,
    #[cfg(test)]
    job_outputs_override: BTreeMap<(SessionKey, String), JobOutputProjection>,
    #[cfg(test)]
    job_command_handler_override: Option<TestJobCommandHandler>,
    #[cfg(test)]
    history_pagination_override: BTreeMap<SessionKey, HistoryPaginationView>,
    #[cfg(test)]
    load_older_handler_override: Option<Rc<dyn Fn(SessionKey) -> bool>>,
    #[cfg(test)]
    host_queue_override: BTreeMap<SessionKey, HostQueueSnapshot>,
    #[cfg(test)]
    catalog_action_handler_override: Option<TestCatalogActionHandler>,
    #[cfg(test)]
    work_command_handler_override: Option<Rc<dyn Fn(WorkSyncCommand)>>,
    sidebar_mode: SidebarMode,
    needs_you_expanded: bool,
    work_snapshot: WorkSpaceSnapshot,
    work_detail: Option<WorkItemDetail>,
    work_detail_item_id: Option<String>,
    work_ui: WorkUiState,
    work_active_target: WorkSpaceTarget,
    work_artifact_preview: Option<WorkArtifactPreview>,
    work_next_action_request: u64,
    pending_work_action_request: Option<u64>,
    pending_artifact_request: Option<(u64, String, String)>,
    pending_work_draft: Option<(String, String)>,
    pending_work_draft_workspace: Option<(String, String)>,
    work_sidebar_scroll: ScrollHandle,
    work_detail_scroll: ScrollHandle,
    /// Per-installation client device prefix used to tag `requestId` values
    /// (`metis:<deviceId>:<uuid>` per ADR 0023 Guardrail 5).
    device_id: String,
    /// Injected nonce generator for `requestId` suffixes; shared across
    /// `Composer` instances so LRU pruning never resets or repeats IDs.
    request_nonce: RequestNonceGenerator,
    effects: EffectHandler,
    host_id: String,
    host: Option<ActiveHost>,
    cold_start: Option<ColdStartTarget>,
    cold_start_attempt: u64,
    startup_recovery: Option<StartupRecoveryState>,
    startup_retry_in_flight: bool,
    /// Deterministic previews have no Host attach and keep Session-only status.
    host_access: Option<HostAccessState>,
    project_open: ProjectOpen,
    status_notice: Option<SharedString>,
    window_handle: AnyWindowHandle,
    session_catalog: SessionCatalog,
    catalog_filter: CatalogFilter,
    active_session_lru: ActiveSessionLru,
    /// Attached session IDs ordered most-recently-used first, kept in lockstep
    /// with `active_session_lru` for deterministic restore-state persistence.
    attached_session_mru: VecDeque<String>,
    /// Session IDs evicted from the 16-session live window back to cold so
    /// projection pruning preserves their drafts/scroll anchors instead of
    /// treating them as deleted sessions.
    evicted_cold_sessions: BTreeSet<String>,
    /// Lightweight per-session composer drafts preserved across 16-session LRU
    /// eviction and desktop restarts (bounded to 64 entries).
    preserved_drafts: BoundedSessionCache<String>,
    /// Lightweight per-session timeline reading anchors preserved across
    /// 16-session LRU eviction and desktop restarts (bounded to 64 entries).
    preserved_scrolls: BoundedSessionCache<SavedScrollPosition>,
    restore_store: Option<RestoreStateStore>,
    pending_startup_restore: Option<WorkbenchRestoreState>,
    restore_save_task: Option<Task<()>>,
    last_persisted_restore_state: Option<WorkbenchRestoreState>,
    catalog_notice: Option<String>,
    catalog_search_task: Option<Task<()>>,
    catalog_search_generation: u64,
    pending_catalog_select: Option<String>,
    /// Sessions whose stop request was queued for the shown generation. The
    /// Host's `TurnEnd` (or a failed command) clears the entry.
    stopping: BTreeMap<SessionKey, u64>,
    /// Bounded buffer of recently settled slash-command completions already
    /// forwarded to `Composer` during bridge polling, retained so diagnostic
    /// callers using `take_session_slash_command_completions` never race with
    /// background bridge draining.
    recent_slash_command_completions: RefCell<BTreeMap<SessionKey, VecDeque<CommandCompletion>>>,
    /// Memory-bounded LRU cache and in-flight deduplicator for user-message image
    /// attachments fetched via authenticated `session/attachment`.
    attachment_images: AttachmentImageCache,
    quit_subscription: Option<Subscription>,
    close_subscription: Option<Subscription>,
}

impl Workbench {
    #[cfg_attr(not(any(test, feature = "design-probe")), allow(dead_code))]
    #[allow(clippy::too_many_lines)] // Single-pass initialization of Workbench entities, focus handles, and catalog state.
    pub(super) fn new(
        projection: WorkbenchProjection,
        effects: &EffectHandler,
        text_scale: f32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        Self::new_with_host_id(
            projection,
            LOCAL_HOST_ID.to_owned(),
            effects,
            text_scale,
            window,
            cx,
        )
    }

    #[allow(clippy::too_many_lines)] // Single-pass initialization of Workbench entities, focus handles, and catalog state.
    pub(super) fn new_with_host_id(
        projection: WorkbenchProjection,
        host_id: String,
        effects: &EffectHandler,
        text_scale: f32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let theme = ThemeController::new_scaled(ThemeMode::Light, text_scale, cx);
        let parent = cx.weak_entity();
        let first = projection.sessions.first();
        let controller = first.map(|session| {
            MainViewController::new(
                session,
                None,
                navigation_snapshot(&projection, session.key.clone()),
            )
        });
        let nav_host_id = host_id.clone();
        let navigation = cx.new(|cx| {
            SessionNavigation::new(
                &projection,
                first.map(|session| &session.key),
                nav_host_id,
                parent,
                window,
                cx,
            )
        });
        let parent = cx.weak_entity();
        let timeline = first.map(|session| {
            cx.new(|cx| {
                SessionTimeline::new(session, HistoryPaginationView::default(), None, parent, cx)
            })
        });
        let device_id = default_device_id();
        let request_nonce = default_request_nonce_generator();
        let parent = cx.weak_entity();
        let composer = first.map(|session| {
            let queue = HostQueueSnapshot::from_projection_queue(&session.queue);
            cx.new(|cx| {
                Composer::new(
                    session,
                    None,
                    &queue,
                    None,
                    device_id.clone(),
                    Rc::clone(&request_nonce),
                    parent,
                    Rc::clone(effects),
                    window,
                    cx,
                )
            })
        });
        let window_handle = window.window_handle();
        let mut active_session_lru = ActiveSessionLru::new(DEFAULT_MAX_ACTIVE_SESSIONS);
        let mut attached_session_mru = VecDeque::with_capacity(DEFAULT_MAX_ACTIVE_SESSIONS);
        for session in &projection.sessions {
            active_session_lru.touch(&session.key.session_id);
            if let Some(pos) = attached_session_mru
                .iter()
                .position(|id| id == &session.key.session_id)
            {
                attached_session_mru.remove(pos);
            }
            attached_session_mru.push_front(session.key.session_id.clone());
        }
        attached_session_mru.truncate(MAX_PERSISTED_ATTACHED_SESSIONS);
        Self {
            theme,
            projection,
            controller,
            navigation,
            timeline,
            composer,
            review_rail: None,
            jobs_rail: None,
            next_diff_request: 0,
            diff_entry_focus: cx.focus_handle(),
            jobs_entry_focus: cx.focus_handle(),
            models_entry_focus: cx.focus_handle(),
            source_return_focus: cx.focus_handle(),
            header_focus: cx.focus_handle(),
            models_settings_panel: None,
            models_settings_return_focus: None,
            pending_permission_confirmation: None,
            permission_confirm_acknowledged: false,
            permission_confirm_dialog_seq: 0,
            active_permission_dialog_seq: None,
            active_image_preview: None,
            image_preview_dialog_seq: 0,
            active_image_preview_dialog_seq: None,
            #[cfg(any(test, feature = "design-probe"))]
            models_settings_backend_override: None,
            #[cfg(test)]
            attachment_image_fetch_override: None,
            #[cfg(test)]
            permission_catalog_retry_override: None,
            #[cfg(test)]
            user_questions_override: BTreeMap::new(),
            #[cfg(test)]
            user_question_handler_override: None,
            #[cfg(test)]
            jobs_override: BTreeMap::new(),
            #[cfg(test)]
            job_outputs_override: BTreeMap::new(),
            #[cfg(test)]
            job_command_handler_override: None,
            #[cfg(test)]
            history_pagination_override: BTreeMap::new(),
            #[cfg(test)]
            load_older_handler_override: None,
            #[cfg(test)]
            host_queue_override: BTreeMap::new(),
            #[cfg(test)]
            catalog_action_handler_override: None,
            #[cfg(test)]
            work_command_handler_override: None,
            sidebar_mode: SidebarMode::Sessions,
            needs_you_expanded: true,
            work_snapshot: WorkSpaceSnapshot::default(),
            work_detail: None,
            work_detail_item_id: None,
            work_ui: WorkUiState::default(),
            work_active_target: WorkSpaceTarget::default(),
            work_artifact_preview: None,
            work_next_action_request: 0,
            pending_work_action_request: None,
            pending_artifact_request: None,
            pending_work_draft: None,
            pending_work_draft_workspace: None,
            work_sidebar_scroll: ScrollHandle::new(),
            work_detail_scroll: ScrollHandle::new(),
            device_id,
            request_nonce,
            effects: Rc::clone(effects),
            host_id: host_id.clone(),
            host: None,
            cold_start: None,
            cold_start_attempt: 0,
            startup_recovery: None,
            startup_retry_in_flight: false,
            host_access: None,
            project_open: ProjectOpen::default(),
            status_notice: None,
            window_handle,
            session_catalog: SessionCatalog::new(Some(host_id)),
            catalog_filter: CatalogFilter::default(),
            active_session_lru,
            attached_session_mru,
            evicted_cold_sessions: BTreeSet::new(),
            preserved_drafts: BoundedSessionCache::new(MAX_PRESERVED_DRAFTS),
            preserved_scrolls: BoundedSessionCache::new(MAX_PRESERVED_SCROLL_POSITIONS),
            restore_store: None,
            pending_startup_restore: None,
            restore_save_task: None,
            last_persisted_restore_state: None,
            catalog_notice: None,
            catalog_search_task: None,
            catalog_search_generation: 0,
            pending_catalog_select: None,
            stopping: BTreeMap::new(),
            recent_slash_command_completions: RefCell::new(BTreeMap::new()),
            attachment_images: AttachmentImageCache::default(),
            quit_subscription: None,
            close_subscription: None,
        }
    }

    /// Open every tool card for a design capture. This is probe-only: the
    /// product keeps cards collapsed until the user opens one. Unit tests use
    /// it to assert the collapsed record across states.
    #[cfg(any(test, feature = "design-probe"))]
    pub(crate) fn set_design_open_tools(&mut self, open: bool, cx: &mut Context<Self>) {
        if let Some(timeline) = &self.timeline {
            timeline.update(cx, |timeline, cx| timeline.set_design_open_tools(open, cx));
        }
    }

    /// Seed the probe-only `review` state with a representative Worktree
    /// patch. Production opens the same rail from the Diff entry.
    #[cfg(feature = "design-probe")]
    pub(super) fn set_design_review(&mut self, review_open: bool, cx: &mut Context<Self>) {
        if !review_open {
            self.review_rail = None;
            cx.notify();
            return;
        }
        if self.review_rail.is_some() {
            return;
        }
        let Some(session) = self.current_projection().cloned() else {
            return;
        };
        self.close_jobs_rail_silently(cx);
        let callbacks = Self::review_callbacks(&session.key, cx);
        let review = cx.new(|cx| DiffReview::new(Some((1, EffectResult::Recorded)), callbacks, cx));
        review.update(cx, |review, cx| {
            review.complete(
                GitDiffResult {
                    request_id: 1,
                    result: Ok(DESIGN_REVIEW_PATCH.to_owned()),
                },
                cx,
            );
        });
        self.review_rail = Some(ReviewRail {
            source: session.key,
            overview_generation: 1,
            review,
            overview_task: None,
            file_diff_tasks: BTreeMap::new(),
        });
        cx.notify();
    }

    fn has_companion_rail(&self) -> bool {
        self.review_rail.is_some() || self.jobs_rail.is_some()
    }

    #[allow(clippy::too_many_arguments)]
    fn session_view(
        &self,
        timeline: Option<Entity<SessionTimeline>>,
        composer: Option<Entity<Composer>>,
        recovery: Option<(&SessionKey, SessionRecoveryState)>,
        current_jobs: Option<(&SessionKey, &SessionJobsProjection)>,
        tokens: &ResolvedTokens,
        header_height: f32,
        layout: ShellLayout,
        cx: &mut Context<Self>,
    ) -> gpui_kit::AnyElement {
        let recovery_banner =
            recovery.map(|(key, state)| Self::session_recovery_banner(key, &state, tokens, cx));
        let chat = Self::session_chat_content(recovery_banner, timeline, composer);
        let rail = self
            .review_rail
            .as_ref()
            .map(|_| self.review_rail(tokens, layout.rail_width, cx));
        let rail = rail.or_else(|| {
            self.jobs_rail
                .as_ref()
                .map(|_| self.jobs_rail_view(current_jobs, tokens, layout.rail_width, cx))
        });
        let side_by_side = layout.rail_layout == RailLayout::SideBySide;

        let mut row = div()
            .id("session-with-review")
            .test_support()
            .relative()
            .flex()
            .w_full()
            .h_full();
        if side_by_side {
            row = row.gap(px(layout.rail_gutter));
        }
        row = row.child(
            div()
                .id("session-chat-region")
                .test_support()
                .flex_1()
                .min_w_0()
                .h_full()
                .child(chat),
        );
        if let Some(rail) = rail {
            row = if side_by_side {
                row.child(rail)
            } else {
                row.child(
                    div()
                        .absolute()
                        .right_0()
                        .top_0()
                        .bottom_0()
                        .flex()
                        .child(rail),
                )
            };
        }
        div()
            .absolute()
            .left_0()
            .right_0()
            .top(px(header_height))
            .bottom_0()
            .child(row)
            .into_any_element()
    }

    fn session_recovery_banner(
        key: &SessionKey,
        state: &SessionRecoveryState,
        tokens: &ResolvedTokens,
        cx: &mut Context<Self>,
    ) -> gpui_kit::AnyElement {
        let retry_key = key.clone();
        let busy = state.is_busy();
        let status_label = state.status_label();
        let action_label = state.action_label();
        let message = state.message().clone();
        div()
            .id("session-recovery-region")
            .test_support()
            .flex_shrink_0()
            .flex()
            .justify_center()
            .bg(tokens.metis.code_surface)
            .border_b_1()
            .border_color(tokens.metis.border_subtle)
            .child(
                div()
                    .id("session-recovery-banner")
                    .test_support()
                    .w_full()
                    .max_w(px(SESSION_CONTENT_WIDTH))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .px_4()
                    .py_2()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_size(tokens.metis.metadata_font_size)
                                    .text_color(tokens.metis.status_info)
                                    .child(Label::new(status_label)),
                            )
                            .child(
                                div()
                                    .text_size(tokens.metis.metadata_font_size)
                                    .text_color(tokens.metis.foreground_secondary)
                                    .child(Label::new(message)),
                            ),
                    )
                    .child(
                        div().flex_shrink_0().child(
                            Button::new("session-recovery-action")
                                .label(action_label)
                                .disabled(busy)
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.retry_session_recovery(&retry_key, window, cx);
                                })),
                        ),
                    ),
            )
            .into_any_element()
    }

    /// The chat column shared by the product and the design shell. The
    /// Timeline owns the active Turn card so focus and scroll identities stay
    /// stable while the Turn moves between the card and the document flow.
    fn session_chat_content(
        recovery_banner: Option<gpui_kit::AnyElement>,
        timeline: Option<Entity<SessionTimeline>>,
        composer: Option<Entity<Composer>>,
    ) -> gpui_kit::AnyElement {
        let timeline_region = timeline.map(|timeline| {
            div()
                .id("session-timeline-region")
                .test_support()
                .flex_1()
                .min_h_0()
                .flex()
                .justify_center()
                .child(
                    div()
                        .id("session-timeline-content")
                        .test_support()
                        .w_full()
                        .max_w(px(SESSION_CONTENT_WIDTH))
                        .h_full()
                        .child(timeline),
                )
        });
        let composer_region = composer.map(|composer| {
            div()
                .id("session-composer-region")
                .test_support()
                .flex_shrink_0()
                .overflow_hidden()
                .flex()
                .justify_center()
                .child(
                    div()
                        .id("session-composer-content")
                        .test_support()
                        .w_full()
                        .max_w(px(SESSION_CONTENT_WIDTH))
                        .child(composer),
                )
        });
        div()
            .flex()
            .flex_col()
            .size_full()
            .children(recovery_banner)
            .children(timeline_region)
            .children(composer_region)
            .into_any_element()
    }

    /// The rail derives its summary and unified file list (tracked + untracked)
    /// from `DiffReview`; per-file diffs load on demand when not preloaded.
    fn review_rail(
        &self,
        tokens: &ResolvedTokens,
        rail_width: f32,
        cx: &mut Context<Self>,
    ) -> gpui_kit::AnyElement {
        let Some(rail) = &self.review_rail else {
            return div().into_any_element();
        };
        let review = rail.review.clone();
        let (summary, budget_fallback, entries, selected_path, load_states) = {
            let view = review.read(cx);
            let entries = view.entries().to_vec();
            let load_states: Vec<FileDiffLoadState> = entries
                .iter()
                .map(|entry| view.file_load_state(&entry.path).clone())
                .collect();
            (
                view.rail_summary(),
                view.budget_fallback(),
                entries,
                view.selected_path().map(str::to_owned),
                load_states,
            )
        };
        let files_panel =
            render_review_files_panel(tokens, &entries, &load_states, selected_path.as_deref(), cx);
        div()
            .id("session-review-rail")
            .test_support()
            .w(px(rail_width))
            .h_full()
            .flex_none()
            .flex()
            .flex_col()
            .border_l_1()
            .border_color(tokens.projected.border)
            .bg(tokens.projected.background)
            .child(
                div()
                    .id("review-rail-header")
                    .test_support()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .px_3()
                    .py_2()
                    .border_b_1()
                    .border_color(tokens.metis.border_subtle)
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex_col()
                            .gap_1()
                            .child(Label::new("Review"))
                            .child(
                                div()
                                    .id("review-rail-summary")
                                    .test_support()
                                    .text_size(tokens.metis.metadata_font_size)
                                    .text_color(tokens.metis.foreground_secondary)
                                    .child(
                                        Label::new(summary)
                                            .text_color(tokens.metis.foreground_secondary),
                                    ),
                            ),
                    )
                    .child(
                        Button::new("review-rail-close")
                            .label("Close")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.close_review_rail(true, window, cx);
                            })),
                    ),
            )
            .children(budget_fallback.map(|meta| render_review_budget_banner(tokens, meta)))
            .children(files_panel)
            .child(
                div()
                    .id("review-rail-diff")
                    .test_support()
                    .flex_1()
                    .min_h_0()
                    .child(review),
            )
            .into_any_element()
    }

    fn jobs_rail_view(
        &self,
        current_jobs: Option<(&SessionKey, &SessionJobsProjection)>,
        tokens: &ResolvedTokens,
        rail_width: f32,
        cx: &mut Context<Self>,
    ) -> gpui_kit::AnyElement {
        let Some(state) = &self.jobs_rail else {
            return div().into_any_element();
        };
        let fallback_projection;
        let projection = match current_jobs {
            Some((key, jobs)) if key == &state.session => jobs,
            _ => {
                fallback_projection = self.jobs_projection_for(&state.session);
                &fallback_projection
            }
        };
        let expanded_output = state
            .expanded_job
            .as_deref()
            .and_then(|job_id| self.job_output_for(&state.session, job_id));
        jobs_rail::render(
            state,
            projection,
            expanded_output.as_ref(),
            tokens,
            rail_width,
            cx,
        )
    }

    fn jobs_projection_for(&self, session: &SessionKey) -> SessionJobsProjection {
        #[cfg(test)]
        if self.host.is_none() {
            return self.jobs_override.get(session).cloned().unwrap_or_default();
        }
        self.host
            .as_ref()
            .and_then(|host| {
                host.sessions
                    .try_borrow()
                    .ok()
                    .and_then(|sessions| Some(sessions.get(session)?.bridge.jobs_projection()))
            })
            .unwrap_or_default()
    }

    pub(in crate::workbench::session) fn history_pagination_for(
        &self,
        session: &SessionKey,
    ) -> HistoryPaginationView {
        #[cfg(test)]
        if self.host.is_none() {
            return self
                .history_pagination_override
                .get(session)
                .cloned()
                .unwrap_or_default();
        }
        self.host
            .as_ref()
            .and_then(|host| {
                host.sessions
                    .try_borrow()
                    .ok()
                    .and_then(|sessions| Some(sessions.get(session)?.bridge.history_pagination()))
            })
            .unwrap_or_default()
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_history_pagination_for_test(
        &mut self,
        session: &SessionKey,
        pagination: HistoryPaginationView,
        cx: &mut Context<Self>,
    ) {
        self.history_pagination_override
            .insert(session.clone(), pagination.clone());
        if let Some(timeline) = &self.timeline {
            timeline.update(cx, |timeline, cx| {
                timeline.set_pagination(session, pagination, cx);
            });
        }
        cx.notify();
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_load_older_handler_for_test(
        &mut self,
        handler: Rc<dyn Fn(SessionKey) -> bool>,
    ) {
        self.load_older_handler_override = Some(handler);
    }

    fn job_output_for(&self, session: &SessionKey, job_id: &str) -> Option<JobOutputProjection> {
        #[cfg(test)]
        if self.host.is_none() {
            return self
                .job_outputs_override
                .get(&(session.clone(), job_id.to_owned()))
                .cloned();
        }
        self.host.as_ref().and_then(|host| {
            host.sessions
                .try_borrow()
                .ok()
                .and_then(|sessions| sessions.get(session)?.bridge.job_output(job_id))
        })
    }

    fn follow_job_output(
        &mut self,
        session: &SessionKey,
        job_id: &str,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        if let Some(host) = &self.host {
            let result = {
                let mut sessions = host.sessions.borrow_mut();
                sessions
                    .get_mut(session)
                    .map_or(EffectResult::Unavailable, |active| {
                        active.bridge.follow_job_output(job_id)
                    })
            };
            self.show_current_host_notices(cx);
            cx.notify();
            return result;
        }
        #[cfg(test)]
        {
            let result = self.job_command_handler_override.as_ref().map_or(
                EffectResult::Recorded,
                |handler| {
                    (handler.borrow_mut())(TestJobCommand::Follow {
                        session: session.clone(),
                        job_id: job_id.to_owned(),
                    })
                },
            );
            if result != EffectResult::Unavailable {
                let key = (session.clone(), job_id.to_owned());
                let entry =
                    self.job_outputs_override
                        .entry(key)
                        .or_insert_with(|| JobOutputProjection {
                            job_id: job_id.to_owned(),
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
                            error: None,
                        });
                entry.following = true;
            }
            cx.notify();
            result
        }
        #[cfg(not(test))]
        {
            let _ = (session, job_id, cx);
            EffectResult::Unavailable
        }
    }

    fn unfollow_job_output(
        &mut self,
        session: &SessionKey,
        job_id: &str,
        cx: &mut Context<Self>,
    ) -> bool {
        if let Some(host) = &self.host {
            let cleared = {
                let mut sessions = host.sessions.borrow_mut();
                sessions
                    .get_mut(session)
                    .is_some_and(|active| active.bridge.unfollow_job_output(job_id))
            };
            self.show_current_host_notices(cx);
            cx.notify();
            return cleared;
        }
        #[cfg(test)]
        {
            if let Some(handler) = &self.job_command_handler_override {
                let _ = (handler.borrow_mut())(TestJobCommand::Unfollow {
                    session: session.clone(),
                    job_id: job_id.to_owned(),
                });
            }
            let cleared = self
                .job_outputs_override
                .remove(&(session.clone(), job_id.to_owned()))
                .is_some();
            cx.notify();
            cleared
        }
        #[cfg(not(test))]
        {
            let _ = (session, job_id, cx);
            false
        }
    }

    pub(super) fn kill_job(
        &mut self,
        session: &SessionKey,
        job_id: &str,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        if let Some(host) = &self.host {
            let result = {
                let mut sessions = host.sessions.borrow_mut();
                sessions
                    .get_mut(session)
                    .map_or(EffectResult::Unavailable, |active| {
                        active.bridge.kill_job(job_id)
                    })
            };
            self.sync_timeline_jobs(session, cx);
            self.show_current_host_notices(cx);
            cx.notify();
            return result;
        }
        #[cfg(test)]
        {
            let can_stop = self.jobs_override.get(session).is_some_and(|proj| {
                !proj.offline
                    && proj
                        .job(job_id)
                        .is_some_and(|job| job.status.is_stoppable())
            });
            if !can_stop {
                return EffectResult::Unavailable;
            }
            let result = self.job_command_handler_override.as_ref().map_or(
                EffectResult::Recorded,
                |handler| {
                    (handler.borrow_mut())(TestJobCommand::Kill {
                        session: session.clone(),
                        job_id: job_id.to_owned(),
                    })
                },
            );
            if result != EffectResult::Unavailable
                && let Some(proj) = self.jobs_override.get_mut(session)
                && let Some(job) = proj.jobs.iter_mut().find(|job| job.job_id == job_id)
            {
                job.status = JobProjectionStatus::Stopping;
            }
            self.sync_timeline_jobs(session, cx);
            cx.notify();
            result
        }
        #[cfg(not(test))]
        {
            let _ = (session, job_id, cx);
            EffectResult::Unavailable
        }
    }

    pub(super) fn kill_current_session_job(
        &mut self,
        job_id: &str,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        let Some(session) = self
            .jobs_rail
            .as_ref()
            .map(|rail| rail.session.clone())
            .or_else(|| self.current_projection().map(|s| s.key.clone()))
        else {
            return EffectResult::Unavailable;
        };
        self.kill_job(&session, job_id, cx)
    }

    fn reconcile_expanded_job_for_projection(
        &mut self,
        session: &SessionKey,
        projection: &SessionJobsProjection,
        cx: &mut Context<Self>,
    ) {
        if !projection.job_list_synced || projection.offline {
            return;
        }
        let stale_job_id = self
            .jobs_rail
            .as_ref()
            .filter(|rail| &rail.session == session)
            .and_then(|rail| rail.expanded_job.as_deref())
            .filter(|job_id| projection.job(job_id).is_none())
            .map(str::to_owned);
        if let Some(job_id) = stale_job_id {
            if let Some(rail) = &mut self.jobs_rail {
                rail.expanded_job = None;
            }
            self.unfollow_job_output(session, &job_id, cx);
        }
    }

    fn sync_timeline_jobs(&mut self, session: &SessionKey, cx: &mut Context<Self>) {
        let jobs = self.jobs_projection_for(session);
        self.reconcile_expanded_job_for_projection(session, &jobs, cx);
        if let Some(timeline) = &self.timeline {
            timeline.update(cx, |timeline, cx| {
                timeline.set_jobs(session, jobs, cx);
            });
        }
    }

    pub(super) fn resume_expanded_job_follow_if_needed(
        &mut self,
        session: &SessionKey,
        cx: &mut Context<Self>,
    ) {
        let Some(job_id) = self
            .jobs_rail
            .as_ref()
            .filter(|rail| &rail.session == session)
            .and_then(|rail| rail.expanded_job.clone())
        else {
            return;
        };
        let jobs = self.jobs_projection_for(session);
        if jobs.job_list_synced && jobs.job(&job_id).is_none() {
            return;
        }
        if self
            .job_output_for(session, &job_id)
            .is_none_or(|output| !output.following)
        {
            let _ = self.follow_job_output(session, &job_id, cx);
        }
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_jobs_for_test(
        &mut self,
        session: &SessionKey,
        jobs: SessionJobsProjection,
        cx: &mut Context<Self>,
    ) {
        self.jobs_override.insert(session.clone(), jobs);
        self.sync_timeline_jobs(session, cx);
        cx.notify();
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_job_output_for_test(
        &mut self,
        session: &SessionKey,
        job_id: &str,
        output: Option<JobOutputProjection>,
        cx: &mut Context<Self>,
    ) {
        let key = (session.clone(), job_id.to_owned());
        match output {
            Some(output) => {
                self.job_outputs_override.insert(key, output);
            }
            None => {
                self.job_outputs_override.remove(&key);
            }
        }
        cx.notify();
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_job_command_handler_for_test(
        &mut self,
        handler: Option<TestJobCommandHandler>,
    ) {
        self.job_command_handler_override = handler;
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn jobs_body_scroll(&self) -> Option<ScrollHandle> {
        self.jobs_rail.as_ref().map(|rail| rail.body_scroll.clone())
    }

    /// The composer body's scroll cap: the body never grows enough to squeeze
    /// the timeline below its readable minimum. The chrome estimate covers the
    /// dock, stats and pacing at the current text scale.
    pub(super) fn composer_body_cap(&self, viewport_height: f32, with_dock: bool) -> f32 {
        let scale = self.theme.text_scale();
        let chrome = if with_dock {
            COMPOSER_CHROME_HEIGHT
        } else {
            COMPOSER_CHROME_COMPACT
        };
        let available =
            viewport_height - SESSION_HEADER_HEIGHT * scale - MIN_TIMELINE_HEIGHT - chrome * scale;
        available.clamp(120. * scale, COMPOSER_BODY_MAX_HEIGHT * scale)
    }

    /// Bounded scroll caps for `(composer_body, question_body)` so `MIN_TIMELINE_HEIGHT`
    /// and the Stats footer remain preserved even when both docks coexist at 125%/150%.
    pub(super) fn composer_layout_caps(
        &self,
        viewport_height: f32,
        has_approval: bool,
        has_question: bool,
    ) -> (f32, f32) {
        let scale = self.theme.text_scale();
        if !has_question {
            return (
                self.composer_body_cap(viewport_height, has_approval),
                QUESTION_BODY_MAX_HEIGHT * scale,
            );
        }
        let budget =
            (viewport_height - SESSION_HEADER_HEIGHT * scale - MIN_TIMELINE_HEIGHT).max(0.);
        if has_approval {
            // When ApprovalDock and QuestionDock coexist, split fixed padding/gaps from
            // text-scaled rows and stay strictly inside `budget` so `MIN_TIMELINE_HEIGHT`
            // and `composer-stats` remain intact even at 1120×760 / 150%.
            let chrome = COEXIST_FIXED_CHROME + COEXIST_SCALED_CHROME * scale;
            let remaining = (budget - chrome).max(0.);
            let min_total = COMPOSER_BODY_MIN_WITH_QUESTION + QUESTION_BODY_MIN_HEIGHT;
            if remaining < min_total {
                let composer_body = (remaining * 0.42).max(0.);
                let question_body = (remaining - composer_body).max(0.);
                return (composer_body, question_body);
            }
            let composer_body = (remaining * 0.42).clamp(
                COMPOSER_BODY_MIN_WITH_QUESTION,
                COMPOSER_BODY_MAX_HEIGHT * scale,
            );
            let question_body = (remaining - composer_body)
                .clamp(QUESTION_BODY_MIN_HEIGHT, QUESTION_BODY_MAX_HEIGHT * scale);
            return (composer_body, question_body);
        }
        let remaining =
            (budget - (COMPOSER_CHROME_COMPACT + QUESTION_DOCK_CHROME_HEIGHT) * scale).max(0.);
        let composer_body = (remaining * 0.42).clamp(
            COMPOSER_BODY_MIN_WITH_QUESTION,
            COMPOSER_BODY_MAX_HEIGHT * scale,
        );
        let question_body = (remaining - composer_body)
            .clamp(QUESTION_BODY_MIN_HEIGHT, QUESTION_BODY_MAX_HEIGHT * scale);
        (composer_body, question_body)
    }

    fn active_user_question_for(&self, session: &SessionKey) -> Option<UserQuestionProjection> {
        #[cfg(test)]
        if self.host.is_none() {
            return self.user_questions_override.get(session).cloned();
        }
        self.host.as_ref().and_then(|host| {
            host.sessions
                .try_borrow()
                .ok()
                .and_then(|sessions| sessions.get(session)?.bridge.active_user_question())
        })
    }

    fn current_user_question(&self) -> Option<UserQuestionProjection> {
        let key = self
            .controller
            .as_ref()
            .and_then(MainViewController::current_session)?;
        self.active_user_question_for(key)
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(super) fn has_pending_user_question_for(&self, session: &SessionKey) -> bool {
        if self.host.is_none() {
            return self
                .user_questions_override
                .get(session)
                .is_some_and(|question| question.lifecycle.blocks_composer());
        }
        self.host.as_ref().is_some_and(|host| {
            host.sessions
                .try_borrow()
                .ok()
                .and_then(|sessions| {
                    sessions
                        .get(session)
                        .map(|active| active.bridge.has_pending_user_question())
                })
                .unwrap_or(false)
        })
    }

    pub(super) fn answer_user_question(
        &mut self,
        session: &SessionKey,
        event_id: &str,
        outcome: UserQuestionOutcome,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        if let Some(host) = &self.host {
            let result = {
                let mut sessions = host.sessions.borrow_mut();
                sessions
                    .get_mut(session)
                    .map_or(EffectResult::Unavailable, |active| {
                        active.bridge.answer_user_question(event_id, outcome)
                    })
            };
            self.sync_user_question_view(session, window, cx);
            self.show_current_host_notices(cx);
            return result;
        }
        #[cfg(test)]
        {
            let online = self
                .projection
                .session(session)
                .is_some_and(|proj| proj.connection == ConnectionState::Online);
            if !online {
                return EffectResult::Unavailable;
            }
            let Some(entry) = self.user_questions_override.get_mut(session) else {
                return EffectResult::Unavailable;
            };
            if entry.event_id != event_id || !entry.lifecycle.is_answerable() {
                return EffectResult::Unavailable;
            }
            entry.lifecycle = UserQuestionLifecycle::Submitting;
            let result = self
                .user_question_handler_override
                .as_ref()
                .map_or(EffectResult::Recorded, |handler| {
                    (handler.borrow_mut())(session.clone(), event_id.to_owned(), outcome)
                });
            self.sync_user_question_view(session, window, cx);
            result
        }
        #[cfg(not(test))]
        {
            let _ = (session, event_id, outcome, window, cx);
            EffectResult::Unavailable
        }
    }

    pub(super) fn dismiss_settled_user_question(
        &mut self,
        session: &SessionKey,
        event_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if let Some(host) = &self.host {
            let dismissed = {
                let mut sessions = host.sessions.borrow_mut();
                sessions
                    .get_mut(session)
                    .is_some_and(|active| active.bridge.dismiss_settled_user_question(event_id))
            };
            if dismissed {
                self.sync_user_question_view(session, window, cx);
            }
            return dismissed;
        }
        #[cfg(test)]
        {
            let dismissible = self
                .user_questions_override
                .get(session)
                .is_some_and(|q| q.event_id == event_id && q.lifecycle.is_terminal_dismissible());
            if !dismissible {
                return false;
            }
            self.user_questions_override.remove(session);
            self.sync_user_question_view(session, window, cx);
            true
        }
        #[cfg(not(test))]
        {
            let _ = (session, event_id, window, cx);
            false
        }
    }

    pub(super) fn sync_host_session_if_dirty(
        &mut self,
        session: &SessionKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.host.is_some() {
            self.drain_session(session, window, cx);
        }
    }

    pub(super) fn after_standalone_approval_dismissed(
        &mut self,
        session: &SessionKey,
        approval_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.host.is_some() {
            self.drain_session(session, window, cx);
            let awaiting_snapshot = self.host.as_ref().is_some_and(|host| {
                host.sessions
                    .borrow()
                    .get(session)
                    .is_some_and(|active| !active.bridge.has_snapshot())
            });
            if !awaiting_snapshot {
                return;
            }
        }
        // In preview/test mode (no Host) or during a pre-snapshot reconnect window
        // (where `drain_session` intentionally withholds un-snapshotted bridge
        // projections), remove the dismissed card from the cached projection now
        // so it leaves the dock immediately without waiting for snapshot arrival.
        let mut updated = self.projection.clone();
        let mut removed = false;
        if let Some(proj) = updated
            .sessions
            .iter_mut()
            .find(|item| &item.key == session)
            && let Some(pos) = proj
                .standalone_approvals
                .iter()
                .position(|entry| entry.approval_id == approval_id && entry.state.is_dismissible())
        {
            proj.standalone_approvals.remove(pos);
            removed = true;
        }
        if removed {
            self.replace_projection(updated, Some(session), window, cx);
        }
    }

    fn sync_user_question_view(
        &mut self,
        session: &SessionKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(current) = self.current_projection().cloned() else {
            return;
        };
        if &current.key != session {
            return;
        }
        let question = self.active_user_question_for(session);
        let question_had_focus = self
            .composer
            .as_ref()
            .is_some_and(|composer| composer.read(cx).question_owns_focus(window, cx));
        if let Some(controller) = &mut self.controller {
            controller.sync_topology(Some(&current), question.as_ref());
        }
        if let Some(composer) = &self.composer {
            composer.update(cx, |composer, cx| {
                composer.set_user_question(session, question.clone(), window, cx);
            });
        }
        let had_pending = self
            .controller
            .as_ref()
            .is_some_and(|controller| controller.pending_focus.is_some());
        self.apply_pending_focus(window, cx);
        // If native focus was still inside a disappearing QuestionDock before the
        // deferred focus-in notification landed, restore focus to Composer cleanly.
        if !had_pending
            && question.is_none()
            && question_had_focus
            && let Some(composer) = &self.composer
        {
            composer.read(cx).input_focus(cx).focus(window, cx);
        }
        cx.notify();
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_user_question_for_test(
        &mut self,
        session: &SessionKey,
        question: Option<UserQuestionProjection>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match question {
            Some(question) => {
                self.user_questions_override
                    .insert(session.clone(), question);
            }
            None => {
                self.user_questions_override.remove(session);
            }
        }
        self.sync_user_question_view(session, window, cx);
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_user_question_handler_for_test(
        &mut self,
        handler: Option<UserQuestionHandler>,
    ) {
        self.user_question_handler_override = handler;
    }

    fn tokens(&self) -> ResolvedTokens {
        self.theme.resolved().clone()
    }

    fn source_session(&self) -> Option<&SessionKey> {
        self.controller
            .as_ref()
            .and_then(|controller| controller.navigation.current_view().source_session())
    }

    fn current_projection(&self) -> Option<&SessionProjection> {
        self.controller
            .as_ref()
            .and_then(MainViewController::current_session)
            .and_then(|key| self.projection.session(key))
    }

    /// Current active Session projection with live Host permission and command
    /// state overlaid when attached to an `ActiveHost` (or deterministic fixture state otherwise).
    pub(super) fn active_session_projection(&self) -> Option<SessionProjection> {
        let mut session = self.current_projection()?.clone();
        self.overlay_live_permission(&mut session);
        self.overlay_live_commands(&mut session);
        Some(session)
    }

    fn overlay_live_permission(&self, session: &mut SessionProjection) {
        if let Some(host) = self.host.as_ref() {
            session.permission = SessionPermissionState::from_host_state(
                host.session_permission_state(&session.key),
                host.permission_catalog_state(),
            );
        }
    }

    fn overlay_live_commands(&self, session: &mut SessionProjection) {
        if let Some(host) = self.host.as_ref() {
            session.commands = SessionCommandState {
                catalog: host.session_command_catalog_state(&session.key),
                in_flight: host.session_in_flight_slash_commands(&session.key),
            };
        }
    }

    pub(super) fn sync_active_composer_commands(&self, cx: &mut Context<Self>) {
        let (Some(session), Some(composer)) = (self.active_session_projection(), &self.composer)
        else {
            return;
        };
        composer.update(cx, |composer, cx| {
            composer.set_command_state(&session.key, session.commands, cx);
        });
    }

    pub(super) fn sync_session_commands_from_host(
        &mut self,
        key: &SessionKey,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = self.host.as_ref() else {
            return;
        };
        let state = SessionCommandState {
            catalog: host.session_command_catalog_state(key),
            in_flight: host.session_in_flight_slash_commands(key),
        };
        if let Some(session) = self
            .projection
            .sessions
            .iter_mut()
            .find(|session| &session.key == key)
        {
            session.commands = state;
        }
        self.sync_active_composer_commands(cx);
    }

    /// UI entry point for submitting a slash command line from Composer.
    ///
    /// Routes `/permission <preset>` for high-risk presets (`danger-full-access`
    /// or live `auto`) through the shared confirmation Dialog path and fails
    /// closed when the permission catalog is unavailable so high-risk commands
    /// can never bypass explicit confirmation; all other slash commands dispatch
    /// via `SessionIntent::ExecuteSlashCommand` independently of model selection.
    #[cfg(test)]
    pub(super) fn dispatch_slash_command(
        &mut self,
        key: &SessionKey,
        line: String,
        return_focus: Option<FocusHandle>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        self.dispatch_slash_command_with_attachments(
            key,
            line,
            Vec::new(),
            return_focus,
            window,
            cx,
        )
    }

    /// UI entry point for submitting a slash command line with optional staged
    /// attachments via `SessionIntent::ExecuteSlashCommand`.
    pub(super) fn dispatch_slash_command_with_attachments(
        &mut self,
        key: &SessionKey,
        line: String,
        attachments: Vec<CommandSubmitAttachment>,
        return_focus: Option<FocusHandle>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        if line.trim().is_empty() {
            return EffectResult::Unavailable;
        }
        if let Some(preset) = parse_risky_permission_slash_command(&line) {
            if !attachments.is_empty() {
                return EffectResult::Unavailable;
            }
            let Some(mut session) = self.projection.session(key).cloned() else {
                return EffectResult::Unavailable;
            };
            self.overlay_live_permission(&mut session);
            if session.connection != ConnectionState::Online
                || !session.permission.is_visible()
                || !session.permission.is_selectable(&preset)
            {
                return EffectResult::Unavailable;
            }
            let result =
                self.request_session_permission_preset(key, preset, return_focus, window, cx);
            if let Some(pending) = self.pending_permission_confirmation.as_mut()
                && &pending.session == key
            {
                pending.submitted_slash_line = Some(line);
            } else if result == EffectResult::Recorded
                && let Some(composer) = &self.composer
            {
                composer.update(cx, |composer, cx| {
                    composer.clear_slash_draft_if_unmodified(key, &line, window, cx);
                });
            }
            return result;
        }
        if let Some(session) = self.projection.session(key)
            && session.connection != ConnectionState::Online
        {
            return EffectResult::Unavailable;
        }
        let result = (self.effects.borrow_mut())(SessionIntent::ExecuteSlashCommand {
            session: key.clone(),
            line,
            attachments,
        });
        if self.host.is_some() {
            self.sync_session_commands_from_host(key, cx);
        }
        if result == EffectResult::Recorded {
            cx.notify();
        }
        result
    }

    /// Submit a multi-part prompt (text, staged file receipts, and/or inline images)
    /// through the shared `SessionIntent::SendParts` effect boundary.
    #[allow(dead_code)] // Consumed by Composer attachment submission and tests.
    pub(super) fn dispatch_prompt_parts(
        &mut self,
        key: &SessionKey,
        generation: u64,
        request_id: String,
        parts: Vec<PromptPart>,
        mode: PromptMode,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        let result = (self.effects.borrow_mut())(SessionIntent::SendParts {
            session: key.clone(),
            generation,
            request_id,
            parts,
            mode,
        });
        if result == EffectResult::PromptSubmitted {
            cx.notify();
        }
        result
    }

    /// Look up the cached load state of one user-message image attachment.
    pub(super) fn attachment_image_state(
        &self,
        session: &SessionKey,
        attachment_id: &str,
    ) -> Option<AttachmentLoadState> {
        self.attachment_images.get(session, attachment_id).cloned()
    }

    /// Request one stored image attachment via authenticated `session/attachment`,
    /// deduplicating in-flight requests and reusing cached images.
    pub(super) fn request_attachment_image(
        &mut self,
        session: &SessionKey,
        attachment: ImageAttachmentRef,
        cx: &mut Context<Self>,
    ) {
        self.load_attachment_image(session, attachment, false, cx);
    }

    /// Retry loading a failed or uncached stored image attachment via `session/attachment`.
    pub(super) fn retry_attachment_image(
        &mut self,
        session: &SessionKey,
        attachment: ImageAttachmentRef,
        cx: &mut Context<Self>,
    ) {
        self.load_attachment_image(session, attachment, true, cx);
    }

    fn notify_attachment_image_changed(
        &self,
        session: &SessionKey,
        attachment_id: &str,
        cx: &mut Context<Self>,
    ) {
        if let Some(timeline) = &self.timeline {
            timeline.update(cx, |timeline, cx| {
                timeline.notify_attachment_image_changed(session, attachment_id, cx);
            });
        }
        cx.notify();
    }

    fn load_attachment_image(
        &mut self,
        session: &SessionKey,
        attachment: ImageAttachmentRef,
        force_retry: bool,
        cx: &mut Context<Self>,
    ) {
        let key = (session.clone(), attachment.attachment_id.clone());
        #[cfg(test)]
        if let Some(handler) = self.attachment_image_fetch_override.clone() {
            if let Some(next_state) = handler(session, &attachment, force_retry) {
                self.attachment_images.set_state_for_test(key, next_state);
                self.notify_attachment_image_changed(session, &attachment.attachment_id, cx);
            }
            return;
        }
        if self.host.is_none() {
            if force_retry
                || self
                    .attachment_images
                    .get(session, &attachment.attachment_id)
                    .is_none()
            {
                self.attachment_images.set_failed_immediate(
                    key,
                    "Could not load this image while the Host is offline. Reconnect and try again."
                        .to_owned(),
                );
                self.notify_attachment_image_changed(session, &attachment.attachment_id, cx);
            }
            return;
        }
        let Some(generation) = self
            .attachment_images
            .begin_request(key.clone(), force_retry)
        else {
            return;
        };
        let attachment_id = attachment.attachment_id.clone();
        self.notify_attachment_image_changed(session, &attachment_id, cx);
        let fetch_task = self.fetch_session_attachment(session.session_id.clone(), attachment, cx);
        let task_key = key.clone();
        let task = cx.spawn(async move |this, cx| {
            let outcome = match fetch_task.await {
                Ok(data) => decode_attachment_image(data),
                Err(error) => Err(format_attachment_fetch_error(&error)),
            };
            let _ = this.update(cx, |workbench, cx| {
                if workbench
                    .attachment_images
                    .finish_load(&task_key, generation, outcome)
                {
                    workbench.notify_attachment_image_changed(&task_key.0, &task_key.1, cx);
                    if workbench
                        .active_image_preview
                        .as_ref()
                        .is_some_and(|preview| {
                            preview.session == task_key.0
                                && preview.attachment.attachment_id == task_key.1
                        })
                    {
                        let _ = workbench.window_handle.update(cx, |_, window, _| {
                            window.refresh();
                        });
                    }
                }
            });
        });
        self.attachment_images.set_task(key, generation, task);
    }

    #[cfg(any(test, feature = "design-probe"))]
    #[cfg_attr(feature = "design-probe", allow(dead_code))]
    pub(in crate::workbench::session) fn set_attachment_image_state_for_test(
        &mut self,
        session: &SessionKey,
        attachment_id: impl Into<String>,
        state: AttachmentLoadState,
        cx: &mut Context<Self>,
    ) {
        let attachment_id = attachment_id.into();
        self.attachment_images
            .set_state_for_test((session.clone(), attachment_id.clone()), state);
        self.notify_attachment_image_changed(session, &attachment_id, cx);
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_attachment_image_fetch_for_test(
        &mut self,
        handler: Option<TestAttachmentImageFetchHandler>,
    ) {
        self.attachment_image_fetch_override = handler;
    }

    pub(super) fn active_image_preview(&self) -> Option<&ActiveImagePreview> {
        self.active_image_preview.as_ref()
    }

    pub(super) const fn active_image_preview_dialog_seq(&self) -> Option<u64> {
        self.active_image_preview_dialog_seq
    }

    pub(super) fn clear_active_image_preview_dialog_seq(&mut self, seq: u64) {
        if self.active_image_preview_dialog_seq == Some(seq) {
            self.active_image_preview_dialog_seq = None;
        }
    }

    const fn has_any_active_dialog(&self) -> bool {
        self.pending_permission_confirmation.is_some()
            || self.active_permission_dialog_seq.is_some()
            || self.active_image_preview.is_some()
            || self.active_image_preview_dialog_seq.is_some()
    }

    /// Open the centered Layer-4 image preview `Dialog` for a user message image attachment.
    pub(super) fn open_image_preview(
        &mut self,
        session: SessionKey,
        attachment: ImageAttachmentRef,
        offloaded: bool,
        return_focus: Option<FocusHandle>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(current) = self.active_session_projection() else {
            return;
        };
        if current.key != session {
            return;
        }
        if self
            .attachment_image_state(&session, &attachment.attachment_id)
            .is_none()
            && current.connection == ConnectionState::Online
        {
            self.request_attachment_image(&session, attachment.clone(), cx);
        }
        // Clear any pending permission confirmation cleanly before opening the
        // image preview Dialog so the two Layer-4 dialogs stay mutually exclusive.
        self.clear_pending_permission_confirmation(false, window, cx);
        if let Some(controller) = &mut self.controller {
            controller.clear_pending_overlay_close(PERMISSION_CONFIRM_OVERLAY_ID);
        }
        self.image_preview_dialog_seq = self.image_preview_dialog_seq.wrapping_add(1);
        let seq = self.image_preview_dialog_seq;
        // Replace any superseded or stale Dialog before opening the new one so
        // its `on_close` hook ignores the cleared sequence number.
        let _ = self.active_image_preview_dialog_seq.take();
        if window.has_active_dialog(cx) {
            window.close_dialog(cx);
        }
        if let Some(focus) = return_focus.as_ref() {
            focus.focus(window, cx);
        }
        self.active_image_preview = Some(ActiveImagePreview {
            session,
            attachment,
            offloaded,
            return_focus,
        });
        self.active_image_preview_dialog_seq = Some(seq);
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.image_preview_changed(true, Some(&current), question.as_ref());
        }
        let workbench = cx.weak_entity();
        window.open_dialog(cx, move |dialog, window, cx| {
            build_image_preview_dialog(dialog, workbench.clone(), seq, window, cx)
        });
        cx.notify();
    }

    /// Close the centered Layer-4 image preview `Dialog` and restore focus when requested.
    pub(super) fn close_image_preview(
        &mut self,
        restore_focus: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let preview = self.active_image_preview.take();
        self.close_image_preview_dialog_window(window, cx);
        let Some(preview) = preview else {
            return;
        };
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.image_preview_changed(false, current.as_ref(), question.as_ref());
        }
        if restore_focus && !self.has_any_active_dialog() {
            if let Some(focus) = preview.return_focus.as_ref() {
                if let Some(controller) = &mut self.controller {
                    controller.clear_pending_overlay_close(IMAGE_PREVIEW_OVERLAY_ID);
                }
                focus.focus(window, cx);
            } else {
                self.apply_pending_focus(window, cx);
            }
        }
        cx.notify();
    }

    fn close_image_preview_dialog_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.active_image_preview_dialog_seq.take().is_some()
            && !self.has_any_active_dialog()
            && window.has_active_dialog(cx)
        {
            window.close_dialog(cx);
        }
    }

    fn sync_image_preview_dialog_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.active_image_preview.is_none() {
            self.close_image_preview_dialog_window(window, cx);
        }
    }

    /// Fail-closed cleanup when switching Sessions or closing the Session that owns
    /// the open image preview Dialog.
    fn reconcile_active_image_preview(&mut self) -> bool {
        let Some(preview) = self.active_image_preview.as_ref() else {
            return false;
        };
        let still_valid = self
            .active_session_projection()
            .is_some_and(|session| session.key == preview.session);
        if still_valid {
            return false;
        }
        self.active_image_preview = None;
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.image_preview_changed(false, current.as_ref(), question.as_ref());
        }
        true
    }

    /// UI entry point for cancelling an in-flight slash command by `request_id`.
    pub(super) fn cancel_slash_command_intent(
        &mut self,
        key: &SessionKey,
        request_id: u64,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        let result = (self.effects.borrow_mut())(SessionIntent::CancelSlashCommand {
            session: key.clone(),
            request_id,
        });
        if self.host.is_some() {
            self.sync_session_commands_from_host(key, cx);
        }
        if result == EffectResult::Recorded {
            cx.notify();
        }
        result
    }

    /// UI entry point for refreshing a Session's `commands/list` catalog.
    pub(super) fn refresh_slash_commands_intent(
        &mut self,
        key: &SessionKey,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        let result = (self.effects.borrow_mut())(SessionIntent::RefreshSlashCommands {
            session: key.clone(),
        });
        if self.host.is_some() {
            self.sync_session_commands_from_host(key, cx);
        }
        if result == EffectResult::Recorded {
            cx.notify();
        }
        result
    }

    /// Deliver one settled `HostCommandCompletion` to `Composer` and retain a
    /// bounded diagnostic copy for `take_session_slash_command_completions`.
    pub(super) fn deliver_slash_command_completion(
        &mut self,
        key: &SessionKey,
        completion: CommandCompletion,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        const RECENT_COMPLETION_LIMIT: usize = 32;
        if let Some(composer) = &self.composer {
            composer.update(cx, |composer, cx| {
                composer.settle_slash_command(key, &completion, window, cx);
            });
        }
        let mut map = self.recent_slash_command_completions.borrow_mut();
        let queue = map.entry(key.clone()).or_default();
        while queue.len() >= RECENT_COMPLETION_LIMIT {
            queue.pop_front();
        }
        queue.push_back(completion);
    }

    pub(super) fn sync_active_composer_permission(&self, cx: &mut Context<Self>) {
        let (Some(session), Some(composer)) = (self.active_session_projection(), &self.composer)
        else {
            return;
        };
        composer.update(cx, |composer, cx| {
            composer.set_permission_state(&session.key, session.permission, cx);
        });
    }

    pub(super) fn sync_session_permission_from_host(
        &mut self,
        key: &SessionKey,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = self.host.as_ref() else {
            return;
        };
        let state = SessionPermissionState::from_host_state(
            host.session_permission_state(key),
            host.permission_catalog_state(),
        );
        if let Some(session) = self
            .projection
            .sessions
            .iter_mut()
            .find(|session| &session.key == key)
        {
            session.permission = state;
        }
        self.sync_active_composer_permission(cx);
        if self.reconcile_pending_permission_confirmation() {
            cx.notify();
        }
    }

    pub(super) fn sync_permission_catalog_to_sessions(&mut self, cx: &mut Context<Self>) {
        let catalog = self.permission_catalog_state();
        self.apply_permission_catalog_to_sessions(&catalog, cx);
    }

    pub(in crate::workbench::session) fn apply_permission_catalog_to_sessions(
        &mut self,
        catalog: &PermissionCatalogState,
        cx: &mut Context<Self>,
    ) {
        for session in &mut self.projection.sessions {
            session.permission.catalog = catalog.clone();
        }
        self.sync_active_composer_permission(cx);
        if self.reconcile_pending_permission_confirmation() {
            cx.notify();
        }
    }

    /// Pending high-risk permission switch awaiting explicit Dialog confirmation.
    pub(super) fn pending_permission_confirmation(&self) -> Option<&PendingPermissionConfirmation> {
        self.pending_permission_confirmation.as_ref()
    }

    pub(super) const fn permission_confirm_acknowledged(&self) -> bool {
        self.permission_confirm_acknowledged
    }

    pub(super) const fn active_permission_dialog_seq(&self) -> Option<u64> {
        self.active_permission_dialog_seq
    }

    pub(super) fn clear_active_permission_dialog_seq(&mut self, seq: u64) {
        if self.active_permission_dialog_seq == Some(seq) {
            self.active_permission_dialog_seq = None;
        }
    }

    pub(super) fn set_permission_confirm_acknowledged(
        &mut self,
        seq: u64,
        acknowledged: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.active_permission_dialog_seq != Some(seq)
            || self.pending_permission_confirmation.is_none()
        {
            return;
        }
        self.permission_confirm_acknowledged = acknowledged;
        window.refresh();
        cx.notify();
    }

    fn is_pending_permission_valid(
        session: &SessionProjection,
        pending: &PendingPermissionConfirmation,
    ) -> bool {
        session.key == pending.session
            && session.generation == pending.generation
            && session.connection == ConnectionState::Online
            && session.permission.is_visible()
            && !session.permission.is_switching()
            && session.permission.is_selectable(&pending.preset)
            && session.permission.current_value() != Some(pending.preset.as_str())
    }

    pub(super) fn can_confirm_pending_permission(&self) -> bool {
        let Some(pending) = self.pending_permission_confirmation.as_ref() else {
            return false;
        };
        self.active_session_projection()
            .is_some_and(|session| Self::is_pending_permission_valid(&session, pending))
    }

    fn open_permission_confirm_dialog(
        &mut self,
        return_focus: Option<&FocusHandle>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Clear any active image preview state cleanly before opening the permission
        // confirmation Dialog so its `on_close` hook ignores the cleared sequence number.
        let _ = self.active_image_preview_dialog_seq.take();
        if self.active_image_preview.take().is_some() {
            let current = self.current_projection().cloned();
            let question = self.current_user_question();
            if let Some(controller) = &mut self.controller {
                controller.image_preview_changed(false, current.as_ref(), question.as_ref());
                controller.clear_pending_overlay_close(IMAGE_PREVIEW_OVERLAY_ID);
            }
        }
        self.permission_confirm_acknowledged = false;
        self.permission_confirm_dialog_seq = self.permission_confirm_dialog_seq.wrapping_add(1);
        let seq = self.permission_confirm_dialog_seq;
        // Replace any superseded or stale Dialog before opening the new one so
        // its `on_close` hook does not cancel the newly recorded pending state.
        let _ = self.active_permission_dialog_seq.take();
        if window.has_active_dialog(cx) {
            window.close_dialog(cx);
        }
        self.active_permission_dialog_seq = Some(seq);
        if let Some(focus) = return_focus {
            focus.focus(window, cx);
        }
        let workbench = cx.weak_entity();
        window.open_dialog(cx, move |dialog, window, cx| {
            permission_dialog::build_confirmation_dialog(dialog, workbench.clone(), seq, window, cx)
        });
    }

    fn close_permission_confirm_dialog_window(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.active_permission_dialog_seq.take().is_some()
            && !self.has_any_active_dialog()
            && window.has_active_dialog(cx)
        {
            window.close_dialog(cx);
        }
    }

    fn sync_permission_confirm_dialog_window(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.pending_permission_confirmation.is_none() {
            self.close_permission_confirm_dialog_window(window, cx);
        }
    }

    pub(super) fn permission_menu_changed(
        &mut self,
        open: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !open && self.pending_permission_confirmation.is_some() {
            return;
        }
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.permission_menu_changed(open, current.as_ref(), question.as_ref());
        }
        self.apply_pending_focus(window, cx);
    }

    /// UI entry point for selecting a permission preset from Composer.
    ///
    /// Low-risk presets dispatch immediately through `set_session_permission_preset`;
    /// high-risk presets (`danger-full-access` and live `auto`) open a pending
    /// confirmation Dialog without dispatching until explicitly confirmed.
    pub(super) fn request_session_permission_preset(
        &mut self,
        key: &SessionKey,
        preset: String,
        return_focus: Option<FocusHandle>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        if validate_permission_preset(&preset).is_err() {
            return EffectResult::Unavailable;
        }
        let Some(mut session) = self.projection.session(key).cloned() else {
            return EffectResult::Unavailable;
        };
        self.overlay_live_permission(&mut session);
        if session.connection != ConnectionState::Online
            || !session.permission.is_visible()
            || session.permission.is_switching()
            || !session.permission.is_selectable(&preset)
        {
            return EffectResult::Unavailable;
        }
        if session.permission.current_value() == Some(preset.as_str()) {
            return EffectResult::Recorded;
        }
        if SessionPermissionState::requires_confirmation(&preset) {
            let display_name = session.permission.display_name_for(&preset);
            let description = session
                .permission
                .description_for(&preset)
                .map(str::to_owned);
            let focus_for_dialog = return_focus.clone();
            self.pending_permission_confirmation = Some(PendingPermissionConfirmation {
                session: session.key.clone(),
                generation: session.generation,
                preset,
                display_name,
                description,
                return_focus,
                submitted_slash_line: None,
            });
            let current = self.current_projection().cloned();
            let question = self.current_user_question();
            let trigger = self.controller.as_ref().map(|controller| {
                FocusAnchor::new(
                    controller.navigation.current_view().clone(),
                    Region::Composer,
                )
                .with_item(PERMISSION_MENU_OVERLAY_ID)
            });
            if let Some(controller) = &mut self.controller {
                controller.permission_confirm_changed(
                    true,
                    trigger,
                    current.as_ref(),
                    question.as_ref(),
                );
            }
            self.apply_pending_focus(window, cx);
            self.open_permission_confirm_dialog(focus_for_dialog.as_ref(), window, cx);
            cx.notify();
            return EffectResult::Recorded;
        }
        self.clear_pending_permission_confirmation(false, window, cx);
        self.set_session_permission_preset(key, preset, cx)
    }

    /// Confirm the pending high-risk permission preset switch and dispatch
    /// `/permission <preset>` if the Session, generation, connection, and catalog
    /// are still valid.
    pub(super) fn confirm_pending_permission_preset(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> EffectResult {
        let Some(pending) = self.pending_permission_confirmation.take() else {
            return EffectResult::Unavailable;
        };
        self.permission_confirm_acknowledged = false;
        self.close_permission_confirm_dialog_window(window, cx);
        let current = self.active_session_projection();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.permission_confirm_changed(false, None, current.as_ref(), question.as_ref());
        }
        if let Some(focus) = pending.return_focus.as_ref() {
            focus.focus(window, cx);
        } else {
            self.apply_pending_focus(window, cx);
        }
        let still_valid = current
            .as_ref()
            .is_some_and(|session| Self::is_pending_permission_valid(session, &pending));
        if !still_valid {
            if let Some(line) = pending.submitted_slash_line
                && let Some(composer) = &self.composer
            {
                composer.update(cx, |composer, _| {
                    composer.clear_pending_slash_draft(&pending.session, &line);
                });
            }
            cx.notify();
            return EffectResult::Unavailable;
        }
        let result = self.set_session_permission_preset(&pending.session, pending.preset, cx);
        if let Some(line) = pending.submitted_slash_line
            && let Some(composer) = &self.composer
        {
            if result == EffectResult::Unavailable {
                composer.update(cx, |composer, _| {
                    composer.clear_pending_slash_draft(&pending.session, &line);
                });
            } else {
                composer.update(cx, |composer, cx| {
                    composer.clear_slash_draft_if_unmodified(&pending.session, &line, window, cx);
                });
            }
        }
        result
    }

    /// Dismiss the pending high-risk confirmation Dialog without sending a command.
    pub(super) fn cancel_pending_permission_confirmation(
        &mut self,
        restore_focus: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.clear_pending_permission_confirmation(restore_focus, window, cx);
        cx.notify();
    }

    fn clear_pending_permission_confirmation(
        &mut self,
        restore_focus: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.permission_confirm_acknowledged = false;
        let pending = self.pending_permission_confirmation.take();
        self.close_permission_confirm_dialog_window(window, cx);
        let Some(pending) = pending else {
            return;
        };
        if let Some(line) = pending.submitted_slash_line
            && let Some(composer) = &self.composer
        {
            composer.update(cx, |composer, _| {
                composer.clear_pending_slash_draft(&pending.session, &line);
            });
        }
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.permission_confirm_changed(false, None, current.as_ref(), question.as_ref());
        }
        if restore_focus && !self.has_any_active_dialog() {
            if let Some(focus) = pending.return_focus.as_ref() {
                focus.focus(window, cx);
            } else {
                self.apply_pending_focus(window, cx);
            }
        }
    }

    /// Fail-closed cleanup when Session, generation, connection, or catalog state
    /// invalidates an open high-risk permission confirmation Dialog.
    fn reconcile_pending_permission_confirmation(&mut self) -> bool {
        let Some(pending) = self.pending_permission_confirmation.as_ref() else {
            return false;
        };
        let still_valid = self
            .active_session_projection()
            .is_some_and(|session| Self::is_pending_permission_valid(&session, pending));
        if still_valid {
            return false;
        }
        self.pending_permission_confirmation = None;
        self.permission_confirm_acknowledged = false;
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.permission_confirm_changed(false, None, current.as_ref(), question.as_ref());
        }
        true
    }

    /// Retry fetching `permissionPresets/catalog` after a catalog load failure.
    pub(super) fn retry_permission_catalog(&mut self, cx: &mut Context<Self>) {
        #[cfg(test)]
        if let Some(handler) = self.permission_catalog_retry_override.as_ref() {
            handler();
            return;
        }
        self.refresh_permission_catalog(cx);
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_permission_catalog_retry_for_test(
        &mut self,
        handler: Option<Rc<dyn Fn()>>,
    ) {
        self.permission_catalog_retry_override = handler;
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn host_access(&self) -> Option<&HostAccessState> {
        self.host_access.as_ref()
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn host_id(&self) -> &str {
        &self.host_id
    }

    pub(in crate::workbench::session) fn is_remote_host(&self) -> bool {
        self.host_id != LOCAL_HOST_ID
            || self
                .cold_start
                .as_ref()
                .is_some_and(|target| target.config.is_remote())
            || self.host.as_ref().is_some_and(|host| {
                matches!(host.local.ownership(), LocalHostOwnership::Remote { .. })
            })
    }

    pub(in crate::workbench::session) fn visible_catalog_groups(
        &self,
    ) -> Vec<CatalogWorkspaceGroup> {
        let attached = self.attached_session_ids();
        self.session_catalog
            .visible_workspaces_and_sessions(&self.catalog_filter, &attached)
    }

    pub(in crate::workbench::session) const fn catalog_filter(&self) -> &CatalogFilter {
        &self.catalog_filter
    }

    pub(in crate::workbench::session) fn catalog_search_overlay(&self) -> &SessionSearchOverlay {
        self.session_catalog.search_overlay()
    }

    pub(in crate::workbench::session) fn catalog_notice(&self) -> Option<&str> {
        self.catalog_notice.as_deref()
    }

    pub(super) fn is_catalog_session_archived(&self, session_id: &str) -> bool {
        self.session_catalog.is_archived(session_id)
    }

    pub(super) fn set_catalog_host_filter(
        &mut self,
        host_id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if self.catalog_filter.host_id == host_id {
            return;
        }
        self.catalog_filter.host_id = host_id;
        cx.notify();
    }

    pub(super) fn clear_catalog_notice(&mut self, cx: &mut Context<Self>) {
        self.set_catalog_notice(None, cx);
    }

    fn attached_session_ids(&self) -> HashSet<String> {
        if let Some(host) = self.host.as_ref() {
            host.sessions
                .borrow()
                .keys()
                .map(|key| key.session_id.clone())
                .collect()
        } else {
            self.projection
                .sessions
                .iter()
                .map(|session| session.key.session_id.clone())
                .collect()
        }
    }

    fn protected_active_session_ids(&self) -> HashSet<String> {
        let mut protected = HashSet::new();
        if let Some(current) = self.source_session() {
            protected.insert(current.session_id.clone());
        }
        for session in &self.projection.sessions {
            let is_running = session.execution == ExecutionState::Running
                || session.prompt_pending
                || session.active_turn_header().is_some();
            let has_approval = session
                .decision_surface()
                .is_some_and(|item| item.blocks_composer());
            let has_question = self
                .active_user_question_for(&session.key)
                .is_some_and(|question| question.lifecycle.blocks_composer());
            if is_running || has_approval || has_question {
                protected.insert(session.key.session_id.clone());
            }
        }
        protected
    }

    fn set_catalog_notice(&mut self, notice: Option<String>, cx: &mut Context<Self>) {
        self.catalog_notice = notice;
        self.navigation.update(cx, |_, cx| cx.notify());
        cx.notify();
    }

    #[cfg(test)]
    fn intercept_catalog_action_for_test(&self, action: TestCatalogAction) -> bool {
        self.catalog_action_handler_override
            .as_ref()
            .is_some_and(|handler| (handler.borrow_mut())(action))
    }

    pub(super) fn dispatch_catalog_query(&mut self, query: String, cx: &mut Context<Self>) {
        #[cfg(test)]
        if self.intercept_catalog_action_for_test(TestCatalogAction::SetQuery(query.clone())) {
            self.catalog_filter.query = query;
            self.navigation.update(cx, |_, cx| cx.notify());
            cx.notify();
            return;
        }
        self.set_catalog_query(query, cx);
    }

    pub(super) fn dispatch_catalog_toggle_archived(&mut self, cx: &mut Context<Self>) {
        #[cfg(test)]
        if self.intercept_catalog_action_for_test(TestCatalogAction::ToggleArchived) {
            self.toggle_catalog_archived(cx);
            return;
        }
        self.toggle_catalog_archived(cx);
    }

    pub(super) fn dispatch_catalog_open_session(
        &mut self,
        session_id: String,
        workspace_id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.pending_startup_restore = None;
        #[cfg(test)]
        if self.intercept_catalog_action_for_test(TestCatalogAction::OpenOrAttach {
            session_id: session_id.clone(),
            workspace_id: workspace_id.clone(),
        }) {
            return;
        }
        self.open_or_attach_catalog_session(session_id, workspace_id, cx);
    }

    pub(super) fn dispatch_catalog_create_session(
        &mut self,
        workspace_id: String,
        cx: &mut Context<Self>,
    ) {
        self.pending_startup_restore = None;
        #[cfg(test)]
        if self.intercept_catalog_action_for_test(TestCatalogAction::CreateSession {
            workspace_id: workspace_id.clone(),
        }) {
            return;
        }
        self.create_workspace_session(workspace_id, cx);
    }

    pub(super) fn dispatch_catalog_archive_session(
        &mut self,
        session_id: String,
        stop_activity: bool,
        cx: &mut Context<Self>,
    ) {
        #[cfg(test)]
        if self.intercept_catalog_action_for_test(TestCatalogAction::Archive {
            session_id: session_id.clone(),
            stop_activity,
        }) {
            return;
        }
        self.archive_catalog_session(session_id, stop_activity, cx);
    }

    pub(super) fn dispatch_catalog_unarchive_session(
        &mut self,
        session_id: String,
        cx: &mut Context<Self>,
    ) {
        #[cfg(test)]
        if self.intercept_catalog_action_for_test(TestCatalogAction::Unarchive {
            session_id: session_id.clone(),
        }) {
            return;
        }
        self.unarchive_catalog_session(session_id, cx);
    }

    pub(super) fn dispatch_catalog_toggle_pin(
        &mut self,
        session_id: String,
        cx: &mut Context<Self>,
    ) {
        #[cfg(test)]
        if self.intercept_catalog_action_for_test(TestCatalogAction::TogglePin {
            session_id: session_id.clone(),
        }) {
            return;
        }
        self.toggle_pin_catalog_session(session_id, cx);
    }

    pub(super) fn dispatch_catalog_fork(
        &mut self,
        session_id: String,
        at_seq: Option<i64>,
        cx: &mut Context<Self>,
    ) {
        #[cfg(test)]
        if self.intercept_catalog_action_for_test(TestCatalogAction::Fork {
            session_id: session_id.clone(),
            at_seq,
        }) {
            return;
        }
        self.fork_catalog_session(session_id, at_seq, cx);
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn update_catalog_for_test(
        &mut self,
        mutate: impl FnOnce(&mut SessionCatalog),
        cx: &mut Context<Self>,
    ) {
        mutate(&mut self.session_catalog);
        self.navigation.update(cx, |_, cx| cx.notify());
        cx.notify();
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_catalog_notice_for_test(
        &mut self,
        notice: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.set_catalog_notice(notice, cx);
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_catalog_action_handler_for_test(
        &mut self,
        handler: Option<TestCatalogActionHandler>,
    ) {
        self.catalog_action_handler_override = handler;
    }

    pub(super) fn set_theme(
        &mut self,
        mode: ThemeMode,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.theme.set_mode(mode, cx);
        if let Some(timeline) = &self.timeline {
            timeline.update(cx, SessionTimeline::remeasure);
        }
        if let Some(rail) = &self.review_rail {
            rail.review.update(cx, |_, cx| cx.notify());
        }
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.sync_topology(current.as_ref(), question.as_ref());
            controller.restore_current_focus();
        }
        self.apply_pending_focus(window, cx);
        cx.notify();
    }

    fn reveal_tool_call(
        &mut self,
        call: &ToolCallKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let valid = self.current_projection().is_some_and(|session| {
            session.key == call.session
                && session
                    .items
                    .iter()
                    .any(|item| matches!(item, TimelineItem::Tool(tool) if &tool.key == call))
        });
        if !valid {
            return;
        }
        let revealed = self.timeline.as_ref().is_some_and(|timeline| {
            timeline.update(cx, |timeline, cx| {
                timeline.reveal_tool(&call.call_id, window, cx)
            })
        });
        if !revealed {
            return;
        }
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.note_focus(
                FocusAnchor::new(MainView::Session(call.session.clone()), Region::Timeline)
                    .with_item(call.call_id.clone()),
                current.as_ref(),
                question.as_ref(),
            );
        }
    }

    fn host_queue_snapshot_for(&self, session: &SessionProjection) -> HostQueueSnapshot {
        #[cfg(test)]
        if self.host.is_none()
            && let Some(override_snapshot) = self.host_queue_override.get(&session.key)
        {
            return override_snapshot.clone();
        }
        if self.host.is_some() {
            let observed = self
                .host
                .as_ref()
                .and_then(|host| {
                    host.sessions.try_borrow().ok().and_then(|sessions| {
                        Some(
                            sessions
                                .get(&session.key)?
                                .bridge
                                .observed_state()
                                .is_some(),
                        )
                    })
                })
                .unwrap_or(false);
            if observed {
                return HostQueueSnapshot {
                    observed: true,
                    items: self.host_queue_for(&session.key),
                    paused: self.host_queue_paused_for(&session.key),
                };
            }
        }
        HostQueueSnapshot::from_projection_queue(&session.queue)
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_host_queue_for_test(
        &mut self,
        session: &SessionKey,
        snapshot: HostQueueSnapshot,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(proj) = self
            .projection
            .sessions
            .iter_mut()
            .find(|proj| &proj.key == session)
        {
            proj.queue = snapshot
                .items
                .iter()
                .map(|item| QueueItemProjection {
                    id: item.id.clone(),
                    text: item.text(),
                    has_attachments: item.has_non_text_parts(),
                    attachment_count: item.non_text_part_count(),
                })
                .collect();
        }
        self.host_queue_override.insert(session.clone(), snapshot);
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.sync_topology(current.as_ref(), question.as_ref());
        }
        self.refresh_session_view(window, cx);
        self.apply_pending_focus(window, cx);
        cx.notify();
    }

    fn open_session(&mut self, session: SessionKey, window: &mut Window, cx: &mut Context<Self>) {
        let Some(mut projection) = self.projection.session(&session).cloned() else {
            return;
        };
        self.overlay_live_permission(&mut projection);
        let question = self.active_user_question_for(&session);
        let Some(controller) = &mut self.controller else {
            return;
        };
        if !controller.open_session(session, &projection, question.as_ref()) {
            return;
        }
        let _ = self.reconcile_pending_permission_confirmation();
        self.sync_permission_confirm_dialog_window(window, cx);
        let _ = self.reconcile_active_image_preview();
        self.sync_image_preview_dialog_window(window, cx);
        self.touch_active_session(&projection.key.session_id);
        self.replace_review_rail_source(&projection, cx);
        self.retarget_jobs_rail(&projection.key, cx);
        self.cancel_project_auto_selection();
        self.navigation.update(cx, |navigation, cx| {
            navigation.select_session(&self.projection, &projection.key, cx);
        });
        let jobs = self.jobs_projection_for(&projection.key);
        let pagination = self.history_pagination_for(&projection.key);
        let host_queue = self.host_queue_snapshot_for(&projection);
        let initial_scroll = self
            .preserved_scrolls
            .get(&projection.key.session_id)
            .copied();
        let initial_draft = self
            .preserved_drafts
            .get(&projection.key.session_id)
            .cloned();
        self.reconcile_expanded_job_for_projection(&projection.key, &jobs, cx);
        if let Some(timeline) = &self.timeline {
            timeline.update(cx, |timeline, cx| {
                timeline.set_session(&projection, pagination, initial_scroll, cx);
                timeline.set_jobs(&projection.key, jobs, cx);
            });
        }
        if let Some(composer) = &self.composer {
            composer.update(cx, |composer, cx| {
                composer.set_session(
                    &projection,
                    question,
                    &host_queue,
                    initial_draft.as_deref(),
                    window,
                    cx,
                );
            });
        }
        self.persist_restore_state_now(cx);
        self.sync_work_space_target();
        self.show_current_host_notices(cx);
        self.apply_pending_focus(window, cx);
        if self
            .pending_work_draft
            .as_ref()
            .is_some_and(|(session_id, _)| session_id == &projection.key.session_id)
            && let Some((_, draft)) = self.pending_work_draft.take()
        {
            self.prefill_composer_draft_if_empty(&projection.key, &draft, window, cx);
        }
        cx.notify();
    }

    fn review_callbacks(source: &SessionKey, cx: &Context<Self>) -> DiffReviewCallbacks {
        let workbench_for_tokens = cx.weak_entity();
        let tokens: TokensProvider = Rc::new(move |cx| {
            workbench_for_tokens.upgrade().map_or_else(
                || crate::workbench::theme::theme_definition(ThemeMode::Light).resolved,
                |workbench| workbench.read(cx).tokens(),
            )
        });
        let workbench_for_file_retry = cx.weak_entity();
        let on_retry_file = Rc::new(move |path: String, _: &mut Window, cx: &mut App| {
            let _ = workbench_for_file_retry.update(cx, |workbench, cx| {
                workbench.request_review_file_diff(path, true, cx);
            });
        });
        let workbench_for_overview_retry = cx.weak_entity();
        let on_retry_overview = Rc::new(move |_: &mut Window, cx: &mut App| {
            let _ = workbench_for_overview_retry.update(cx, |workbench, cx| {
                workbench.refresh_worktree_diff(cx);
            });
        });
        let workbench_for_copy = cx.weak_entity();
        let copy_source = source.clone();
        let resolve_copy_path = Rc::new(move |relative_path: &str, cx: &App| {
            workbench_for_copy.upgrade().map_or_else(
                || relative_path.to_owned(),
                |workbench| {
                    workbench
                        .read(cx)
                        .resolve_review_copy_path(&copy_source, relative_path)
                },
            )
        });
        DiffReviewCallbacks {
            tokens,
            on_retry_file: Some(on_retry_file),
            on_retry_overview: Some(on_retry_overview),
            resolve_copy_path: Some(resolve_copy_path),
        }
    }

    fn resolve_review_copy_path(&self, source: &SessionKey, relative_path: &str) -> String {
        let project_id = &source.worktree.project.project_id;
        let workspace_root = self
            .session_catalog
            .workspace_metadata(project_id)
            .map(|(_, path)| path)
            .filter(|path| !path.is_empty())
            .or_else(|| {
                self.host
                    .as_ref()
                    .and_then(|host| host.local.project())
                    .filter(|project| project.project_id == *project_id)
                    .map(|project| project.path.as_str())
                    .filter(|path| !path.is_empty())
            });
        match workspace_root {
            Some(root) if self.is_remote_host() => join_posix_path(root, relative_path),
            Some(root) => Path::new(root).join(relative_path).display().to_string(),
            None => relative_path.to_owned(),
        }
    }

    fn start_review_rail(
        &mut self,
        source: SessionKey,
        connection: ConnectionState,
        cx: &mut Context<Self>,
    ) {
        let callbacks = Self::review_callbacks(&source, cx);
        if connection != ConnectionState::Online {
            let review = cx.new(|cx| DiffReview::new(None, callbacks, cx));
            self.review_rail = Some(ReviewRail {
                source,
                overview_generation: 0,
                review,
                overview_task: None,
                file_diff_tasks: BTreeMap::new(),
            });
            return;
        }
        if self.host.is_some() {
            self.next_diff_request += 1;
            let generation = self.next_diff_request;
            let review = cx.new(|cx| {
                DiffReview::new(Some((generation, EffectResult::Recorded)), callbacks, cx)
            });
            let project_id = source.worktree.project.project_id.clone();
            let task = self.spawn_workspace_diff_overview_task(project_id, generation, cx);
            self.review_rail = Some(ReviewRail {
                source,
                overview_generation: generation,
                review,
                overview_task: Some(task),
                file_diff_tasks: BTreeMap::new(),
            });
            return;
        }
        self.next_diff_request += 1;
        let request_id = self.next_diff_request;
        let effect = (self.effects.borrow_mut())(SessionIntent::GitDiff {
            request_id,
            origin: source.clone(),
        });
        let review = cx.new(|cx| DiffReview::new(Some((request_id, effect)), callbacks, cx));
        self.review_rail = Some(ReviewRail {
            source,
            overview_generation: request_id,
            review,
            overview_task: None,
            file_diff_tasks: BTreeMap::new(),
        });
    }

    fn spawn_workspace_diff_overview_task(
        &self,
        project_id: String,
        generation: u64,
        cx: &mut Context<Self>,
    ) -> Task<()> {
        let fetch_task = self.fetch_workspace_diff_overview(project_id.clone(), cx);
        cx.spawn(async move |this, cx| {
            let outcome = fetch_task.await;
            let _ = this.update(cx, |workbench, cx| {
                workbench.finish_workspace_diff_overview(&project_id, generation, outcome, cx);
            });
        })
    }

    fn refresh_worktree_diff(&mut self, cx: &mut Context<Self>) {
        let Some(source) = self.review_rail.as_ref().map(|rail| rail.source.clone()) else {
            return;
        };
        let connection = self
            .projection
            .session(&source)
            .map_or(ConnectionState::Offline, |session| session.connection);
        if connection != ConnectionState::Online {
            if let Some(rail) = &mut self.review_rail {
                rail.overview_task = None;
                rail.file_diff_tasks.clear();
                rail.review.update(cx, DiffReview::disconnect);
            }
            cx.notify();
            return;
        }
        if self.host.is_some() {
            self.next_diff_request += 1;
            let generation = self.next_diff_request;
            let project_id = source.worktree.project.project_id.clone();
            let task = self.spawn_workspace_diff_overview_task(project_id, generation, cx);
            if let Some(rail) = &mut self.review_rail {
                rail.overview_generation = generation;
                rail.overview_task = Some(task);
                rail.file_diff_tasks.clear();
                rail.review.update(cx, |review, cx| {
                    review.begin_overview_load(generation, cx);
                });
            }
            cx.notify();
            return;
        }
        self.start_review_rail(source, connection, cx);
        cx.notify();
    }

    fn finish_workspace_diff_overview(
        &mut self,
        project_id: &str,
        generation: u64,
        outcome: Result<WorkspaceDiffOverview, HostConfigError>,
        cx: &mut Context<Self>,
    ) {
        let mapped = outcome.map_err(|error| format_review_host_error(&error));
        let Some(rail) = &mut self.review_rail else {
            return;
        };
        if rail.overview_generation != generation
            || rail.source.worktree.project.project_id != project_id
        {
            return;
        }
        rail.overview_task = None;
        let auto_fetch = rail.review.update(cx, |review, cx| {
            review.complete_overview(generation, mapped, cx)
        });
        if let Some(path) = auto_fetch {
            self.request_review_file_diff(path, false, cx);
        }
        cx.notify();
    }

    fn select_review_file(&mut self, path: String, cx: &mut Context<Self>) {
        let Some(review) = self.review_rail.as_ref().map(|rail| rail.review.clone()) else {
            return;
        };
        let needs_fetch = review.update(cx, |review, cx| review.select_file(&path, cx));
        if needs_fetch {
            self.request_review_file_diff(path, false, cx);
        }
        cx.notify();
    }

    fn request_review_file_diff(
        &mut self,
        path: String,
        force_retry: bool,
        cx: &mut Context<Self>,
    ) {
        let Some((source, generation, review)) = self.review_rail.as_ref().map(|rail| {
            (
                rail.source.clone(),
                rail.overview_generation,
                rail.review.clone(),
            )
        }) else {
            return;
        };
        let online = self
            .projection
            .session(&source)
            .is_some_and(|session| session.connection == ConnectionState::Online);
        if !online {
            review.update(cx, |review, cx| {
                review.fail_file_diff_immediate(
                    generation,
                    &path,
                    "Host is offline. Reconnect and retry to load this file diff.",
                    cx,
                );
            });
            cx.notify();
            return;
        }
        if force_retry
            && !review.update(cx, |review, cx| {
                review.begin_file_diff_load(generation, &path, cx)
            })
        {
            return;
        }
        if self.host.is_none() {
            cx.notify();
            return;
        }
        let project_id = source.worktree.project.project_id.clone();
        let fetch_task = self.fetch_project_file_diff(project_id.clone(), path.clone(), true, cx);
        let task_path = path.clone();
        let task = cx.spawn(async move |this, cx| {
            let outcome = fetch_task.await;
            let _ = this.update(cx, |workbench, cx| {
                workbench.finish_project_file_diff(
                    &project_id,
                    generation,
                    &task_path,
                    outcome,
                    cx,
                );
            });
        });
        if let Some(rail) = &mut self.review_rail
            && rail.overview_generation == generation
        {
            rail.file_diff_tasks.insert(path, task);
        }
        cx.notify();
    }

    fn finish_project_file_diff(
        &mut self,
        project_id: &str,
        generation: u64,
        path: &str,
        outcome: Result<GitDiffFileResponse, HostConfigError>,
        cx: &mut Context<Self>,
    ) {
        let mapped = outcome.map_err(|error| format_review_host_error(&error));
        let Some(rail) = &mut self.review_rail else {
            return;
        };
        if rail.overview_generation != generation
            || rail.source.worktree.project.project_id != project_id
        {
            return;
        }
        rail.file_diff_tasks.remove(path);
        rail.review.update(cx, |review, cx| {
            review.complete_file_diff(generation, path, mapped, cx);
        });
        cx.notify();
    }

    /// A same-Worktree Session switch keeps the rail open but re-owns its
    /// request to the newly selected Session; a different Worktree closes it.
    fn replace_review_rail_source(&mut self, session: &SessionProjection, cx: &mut Context<Self>) {
        let Some(rail) = self.review_rail.as_ref() else {
            return;
        };
        if rail.source.worktree != session.key.worktree {
            self.review_rail = None;
            return;
        }
        if rail.source == session.key {
            return;
        }
        self.start_review_rail(session.key.clone(), session.connection, cx);
    }

    fn open_worktree_diff(&mut self, cx: &mut Context<Self>) {
        let Some(session) = self.current_projection().cloned() else {
            return;
        };
        // Companion rails are mutually exclusive in the Layer 2 right slot.
        self.close_jobs_rail_silently(cx);
        let worktree = session.key.worktree.clone();
        if self
            .review_rail
            .as_ref()
            .is_some_and(|rail| rail.source.worktree == worktree)
        {
            if let Some(rail) = &mut self.review_rail {
                rail.source = session.key.clone();
            }
            self.note_focus(
                FocusAnchor::new(MainView::Session(session.key), Region::Header)
                    .with_item(DIFF_ENTRY_ITEM_ID),
                cx,
            );
            cx.notify();
            return;
        }
        self.cancel_project_auto_selection();

        self.start_review_rail(session.key.clone(), session.connection, cx);
        self.note_focus(
            FocusAnchor::new(MainView::Session(session.key), Region::Header)
                .with_item(DIFF_ENTRY_ITEM_ID),
            cx,
        );
        cx.notify();
    }

    /// Close the rail and optionally restore the Diff entry focus. Rail
    /// visibility is a device-local layout preference; it never changes the
    /// selected Session. `Esc` keeps Composer-owned focus where it is.
    fn close_review_rail(
        &mut self,
        restore_entry_focus: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.review_rail.take().is_none() {
            return;
        }
        if restore_entry_focus && let Some(session) = self.current_projection().cloned() {
            self.note_focus(
                FocusAnchor::new(MainView::Session(session.key), Region::Header)
                    .with_item(DIFF_ENTRY_ITEM_ID),
                cx,
            );
            self.diff_entry_focus.focus(window, cx);
        }
        cx.notify();
    }

    fn toggle_jobs_rail_from_header(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.jobs_rail.is_some() {
            self.close_jobs_rail(true, window, cx);
            return;
        }
        let Some(session) = self.current_projection().cloned() else {
            return;
        };
        // Companion rails are mutually exclusive in the Layer 2 right slot.
        self.review_rail = None;
        self.cancel_project_auto_selection();
        self.jobs_rail = Some(JobsRailState::new(
            session.key.clone(),
            None,
            JobsReturnFocus::HeaderEntry,
        ));
        self.note_focus(
            FocusAnchor::new(MainView::Session(session.key), Region::Header)
                .with_item(JOBS_ENTRY_ITEM_ID),
            cx,
        );
        cx.notify();
    }

    pub(super) fn inspect_job_from_tool_call(
        &mut self,
        call: ToolCallKey,
        job_id: &str,
        cx: &mut Context<Self>,
    ) {
        let Some(session) = self.current_projection().cloned() else {
            return;
        };
        if session.key != call.session {
            return;
        }
        self.review_rail = None;
        self.cancel_project_auto_selection();

        let already_same = self.jobs_rail.as_ref().is_some_and(|rail| {
            rail.session == call.session && rail.expanded_job.as_deref() == Some(job_id)
        });
        if already_same {
            if let Some(rail) = &mut self.jobs_rail {
                rail.return_focus = JobsReturnFocus::ToolCall(call);
            }
            if self
                .job_output_for(&session.key, job_id)
                .is_none_or(|output| !output.following)
            {
                let _ = self.follow_job_output(&session.key, job_id, cx);
            }
            cx.notify();
            return;
        }

        if let Some(previous) = self.jobs_rail.take()
            && let Some(prev_job) = previous.expanded_job
        {
            self.unfollow_job_output(&previous.session, &prev_job, cx);
        }

        self.jobs_rail = Some(JobsRailState::new(
            session.key.clone(),
            Some(job_id.to_owned()),
            JobsReturnFocus::ToolCall(call),
        ));
        let _ = self.follow_job_output(&session.key, job_id, cx);
        cx.notify();
    }

    pub(super) fn toggle_job_expanded(&mut self, job_id: &str, cx: &mut Context<Self>) {
        let Some((session, previous)) = self
            .jobs_rail
            .as_ref()
            .map(|rail| (rail.session.clone(), rail.expanded_job.clone()))
        else {
            return;
        };
        if previous.as_deref() == Some(job_id) {
            if let Some(rail) = &mut self.jobs_rail {
                rail.expanded_job = None;
            }
            self.unfollow_job_output(&session, job_id, cx);
            cx.notify();
            return;
        }
        if let Some(prev_id) = previous {
            self.unfollow_job_output(&session, &prev_id, cx);
        }
        if let Some(rail) = &mut self.jobs_rail {
            rail.expanded_job = Some(job_id.to_owned());
        }
        let _ = self.follow_job_output(&session, job_id, cx);
        cx.notify();
    }

    pub(super) fn close_jobs_rail(
        &mut self,
        restore_focus: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(rail) = self.jobs_rail.take() else {
            return;
        };
        if let Some(job_id) = rail.expanded_job {
            self.unfollow_job_output(&rail.session, &job_id, cx);
        }
        if restore_focus && let Some(session) = self.current_projection().cloned() {
            match rail.return_focus {
                JobsReturnFocus::ToolCall(call) if call.session == session.key => {
                    let tool_handle = self
                        .timeline
                        .as_ref()
                        .and_then(|timeline| timeline.read(cx).tool_focus(&call.call_id));
                    if let Some(handle) = tool_handle {
                        self.note_focus(
                            FocusAnchor::new(MainView::Session(call.session), Region::Timeline)
                                .with_item(call.call_id),
                            cx,
                        );
                        handle.focus(window, cx);
                    } else {
                        self.note_focus(
                            FocusAnchor::new(MainView::Session(session.key), Region::Header)
                                .with_item(JOBS_ENTRY_ITEM_ID),
                            cx,
                        );
                        self.jobs_entry_focus.focus(window, cx);
                    }
                }
                JobsReturnFocus::HeaderEntry | JobsReturnFocus::ToolCall(_) => {
                    self.note_focus(
                        FocusAnchor::new(MainView::Session(session.key), Region::Header)
                            .with_item(JOBS_ENTRY_ITEM_ID),
                        cx,
                    );
                    self.jobs_entry_focus.focus(window, cx);
                }
            }
        }
        cx.notify();
    }

    fn close_jobs_rail_silently(&mut self, cx: &mut Context<Self>) {
        let Some(rail) = self.jobs_rail.take() else {
            return;
        };
        if let Some(job_id) = rail.expanded_job {
            self.unfollow_job_output(&rail.session, &job_id, cx);
        }
    }

    /// Session-scoped `Jobs Rail` stays open across Session switches, cancels
    /// any active `job/follow` stream on the previous Session, and resets its
    /// expanded output state for the newly selected Session.
    fn retarget_jobs_rail(&mut self, new_session: &SessionKey, cx: &mut Context<Self>) {
        let Some(rail) = &mut self.jobs_rail else {
            return;
        };
        if &rail.session == new_session {
            return;
        }
        let old_session = std::mem::replace(&mut rail.session, new_session.clone());
        let old_expanded = rail.expanded_job.take();
        rail.return_focus = JobsReturnFocus::HeaderEntry;
        rail.body_scroll = ScrollHandle::new();
        if let Some(job_id) = old_expanded {
            self.unfollow_job_output(&old_session, &job_id, cx);
        }
    }

    fn stop_active_turn(&mut self, cx: &mut Context<Self>) {
        let Some(session) = self.current_projection().cloned() else {
            return;
        };
        if session.connection != ConnectionState::Online
            || session.execution != ExecutionState::Running
            || self.stopping.contains_key(&session.key)
        {
            return;
        }
        let has_queue = !self.host_queue_snapshot_for(&session).items.is_empty();
        let generation = session.generation;
        let result = (self.effects.borrow_mut())(SessionIntent::Cancel {
            session: session.key.clone(),
            generation,
        });
        match result {
            EffectResult::Recorded | EffectResult::PromptSubmitted => {
                self.stopping.insert(session.key, generation);
                if has_queue && let Some(composer) = &self.composer {
                    composer.update(cx, |composer, cx| {
                        composer.show_notices(
                            &["Stopping current turn; queued messages will stay paused until you continue or clear them.".to_owned()],
                            cx,
                        );
                    });
                }
                cx.notify();
            }
            EffectResult::Unavailable => {
                if let Some(composer) = &self.composer {
                    composer.update(cx, |composer, cx| {
                        composer.show_notices(
                            &["Stop was not sent; the Host connection is unavailable.".to_owned()],
                            cx,
                        );
                    });
                }
            }
        }
    }

    fn stop_active_turn_and_clear_queue(&mut self, cx: &mut Context<Self>) {
        let Some(session) = self.current_projection().cloned() else {
            return;
        };
        if session.connection != ConnectionState::Online
            || session.execution != ExecutionState::Running
            || self.stopping.contains_key(&session.key)
        {
            return;
        }
        let queue_items = self.host_queue_snapshot_for(&session).items;
        let item_ids: Vec<String> = queue_items
            .iter()
            .filter(|item| item.placement == QueuePlacement::Steering)
            .chain(
                queue_items
                    .iter()
                    .filter(|item| item.placement != QueuePlacement::Steering),
            )
            .map(|item| item.id.clone())
            .collect();
        let generation = session.generation;
        let intent = if item_ids.is_empty() {
            SessionIntent::Cancel {
                session: session.key.clone(),
                generation,
            }
        } else {
            SessionIntent::CancelAndClearQueue {
                session: session.key.clone(),
                generation,
                item_ids: item_ids.clone(),
            }
        };
        let result = (self.effects.borrow_mut())(intent);
        match result {
            EffectResult::Recorded | EffectResult::PromptSubmitted => {
                if !item_ids.is_empty()
                    && let Some(composer) = &self.composer
                {
                    composer.update(cx, |composer, _| {
                        composer.mark_queue_items_removing(&session.key, &item_ids);
                    });
                }
                self.stopping.insert(session.key, generation);
                self.show_current_host_notices(cx);
                cx.notify();
            }
            EffectResult::Unavailable => {
                if let Some(composer) = &self.composer {
                    composer.update(cx, |composer, cx| {
                        composer.show_notices(
                            &["Stop was not sent; the Host connection is unavailable.".to_owned()],
                            cx,
                        );
                    });
                }
            }
        }
    }

    fn apply_git_diff_result(&self, result: GitDiffResult, cx: &mut Context<Self>) {
        if let Some(review) = self.review_rail.as_ref().map(|rail| &rail.review) {
            review.update(cx, |review, cx| review.complete(result, cx));
        }
    }

    fn return_to_origin(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(mut controller) = self.controller.take() else {
            return;
        };
        let transitioned =
            controller.return_to_origin(&self.projection, |key| self.active_user_question_for(key));
        self.controller = Some(controller);
        if !transitioned {
            return;
        }
        self.finish_history_view_transition(window, cx);
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn navigate_back(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(mut controller) = self.controller.take() else {
            return false;
        };
        let transitioned =
            controller.back(&self.projection, |key| self.active_user_question_for(key));
        self.controller = Some(controller);
        if !transitioned {
            return false;
        }
        self.finish_history_view_transition(window, cx);
        true
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn navigate_forward(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(mut controller) = self.controller.take() else {
            return false;
        };
        let transitioned =
            controller.forward(&self.projection, |key| self.active_user_question_for(key));
        self.controller = Some(controller);
        if !transitioned {
            return false;
        }
        self.finish_history_view_transition(window, cx);
        true
    }

    fn finish_history_view_transition(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.cancel_project_auto_selection();
        let _ = self.reconcile_pending_permission_confirmation();
        self.sync_permission_confirm_dialog_window(window, cx);
        let _ = self.reconcile_active_image_preview();
        self.sync_image_preview_dialog_window(window, cx);
        let current_work_item = self.controller.as_ref().and_then(|controller| {
            match controller.navigation.current_view() {
                MainView::WorkItem { item_id } => Some(item_id.clone()),
                MainView::Session(_) | MainView::Subagent { .. } => None,
            }
        });
        if let Some(item_id) = current_work_item {
            self.sync_work_detail_selection(item_id);
        } else if let Some(projection) = self.active_session_projection() {
            self.navigation.update(cx, |navigation, cx| {
                navigation.select_session(&self.projection, &projection.key, cx);
            });
            self.retarget_jobs_rail(&projection.key, cx);
            let question = self.active_user_question_for(&projection.key);
            let jobs = self.jobs_projection_for(&projection.key);
            let pagination = self.history_pagination_for(&projection.key);
            let host_queue = self.host_queue_snapshot_for(&projection);
            let initial_scroll = self
                .preserved_scrolls
                .get(&projection.key.session_id)
                .copied();
            let initial_draft = self
                .preserved_drafts
                .get(&projection.key.session_id)
                .cloned();
            self.reconcile_expanded_job_for_projection(&projection.key, &jobs, cx);
            if let Some(timeline) = &self.timeline {
                timeline.update(cx, |timeline, cx| {
                    timeline.set_session(&projection, pagination, initial_scroll, cx);
                    timeline.set_jobs(&projection.key, jobs, cx);
                });
            }
            if let Some(composer) = &self.composer {
                composer.update(cx, |composer, cx| {
                    composer.set_session(
                        &projection,
                        question,
                        &host_queue,
                        initial_draft.as_deref(),
                        window,
                        cx,
                    );
                });
            }
            self.sync_work_space_target();
        }
        self.show_current_host_notices(cx);
        self.apply_pending_focus(window, cx);
        cx.notify();
    }

    pub(super) fn promote_pending_work_draft_for_workspace(
        &mut self,
        workspace_id: &str,
        session_id: &str,
    ) {
        if self
            .pending_work_draft_workspace
            .as_ref()
            .is_some_and(|(ws_id, _)| ws_id == workspace_id)
            && let Some((_, draft)) = self.pending_work_draft_workspace.take()
        {
            self.pending_work_draft = Some((session_id.to_owned(), draft));
        }
    }

    fn active_workspace_cwd(&self) -> Option<String> {
        let key = self
            .source_session()
            .or_else(|| self.projection.sessions.first().map(|session| &session.key));
        if let Some(key) = key {
            if let Some((_, Some(cwd))) = self.session_catalog.session_metadata(&key.session_id)
                && !cwd.trim().is_empty()
            {
                return Some(cwd.to_owned());
            }
            if let Some((_, path)) = self
                .session_catalog
                .workspace_metadata(&key.worktree.project.project_id)
                && !path.trim().is_empty()
            {
                return Some(path.to_owned());
            }
            if is_absolute_host_path(&key.worktree.worktree_id, self.is_remote_host()) {
                return Some(key.worktree.worktree_id.clone());
            }
        }
        self.host
            .as_ref()
            .and_then(|host| host.local.project())
            .map(|project| project.path.clone())
    }

    pub(super) fn resolve_work_space_target(&self) -> WorkSpaceTarget {
        if let Some(explicit) = &self.work_ui.explicit_space {
            return explicit.clone();
        }
        if let Some(cwd) = self.active_workspace_cwd() {
            WorkSpaceTarget {
                cwd: Some(cwd),
                space_id: None,
                global: false,
            }
        } else {
            WorkSpaceTarget {
                cwd: None,
                space_id: None,
                global: true,
            }
        }
    }

    fn sync_work_space_target(&mut self) {
        let desired = self.resolve_work_space_target();
        if desired == self.work_active_target {
            return;
        }
        self.work_active_target = desired.clone();
        self.work_ui.batch_filter = None;
        self.send_work_command(WorkSyncCommand::SelectSpace(desired));
    }

    fn send_work_command(&self, command: WorkSyncCommand) -> bool {
        #[cfg(test)]
        if let Some(handler) = self.work_command_handler_override.as_ref() {
            handler(command);
            return true;
        }
        self.host
            .as_ref()
            .is_some_and(|host| host.send_work_command(command))
    }

    fn next_work_action_request_id(&mut self) -> u64 {
        self.work_next_action_request = self.work_next_action_request.wrapping_add(1);
        self.work_next_action_request
    }

    pub(super) fn apply_work_sync_event(&mut self, event: WorkSyncEvent) {
        match event {
            WorkSyncEvent::ConnectionState(state) => {
                self.work_snapshot.connection_state = state;
            }
            WorkSyncEvent::Snapshot(snapshot) => {
                let snapshot = *snapshot;
                if let Some(detail) = snapshot.selected_detail.as_ref()
                    && self.work_detail_item_id.as_deref() == Some(detail.summary.id.as_str())
                {
                    self.work_detail = Some(detail.clone());
                    self.work_ui.detail_loading = false;
                    self.work_ui.detail_error = None;
                }
                if let Some(active_batch) = self.work_ui.batch_filter.as_deref()
                    && !snapshot.batches.iter().any(|batch| {
                        batch.id == active_batch
                            && matches!(batch.state.as_str(), "suggested" | "active")
                    })
                {
                    self.work_ui.batch_filter = None;
                }
                self.work_snapshot = snapshot;
            }
            WorkSyncEvent::Detail { item_id, detail } => {
                if self.work_detail_item_id.as_deref() != Some(item_id.as_str()) {
                    return;
                }
                self.work_ui.detail_loading = false;
                match detail {
                    Ok(detail) => {
                        self.work_detail = Some(*detail);
                        self.work_ui.detail_error = None;
                    }
                    Err(error) => {
                        self.work_detail = None;
                        self.work_ui.detail_error = Some(error);
                    }
                }
            }
            WorkSyncEvent::ActionResult { request_id, result } => {
                if self
                    .pending_artifact_request
                    .as_ref()
                    .is_some_and(|(pending_id, _, _)| *pending_id == request_id)
                {
                    let (_, item_id, artifact_id) =
                        self.pending_artifact_request.take().expect("matched");
                    if let Some(preview) = self.work_artifact_preview.as_mut()
                        && preview.item_id == item_id
                        && preview.artifact_id == artifact_id
                    {
                        preview.loading = false;
                        match result {
                            Ok(value) => {
                                match parse_artifact_read_response(&value, &preview.mime_type) {
                                    Ok(parsed) => {
                                        if let Some(name) = parsed.name {
                                            preview.name = name;
                                        }
                                        if let Some(mime_type) = parsed.mime_type {
                                            preview.mime_type = mime_type;
                                        }
                                        preview.content = Some(parsed.content);
                                        preview.error = None;
                                    }
                                    Err(error) => {
                                        preview.content = None;
                                        preview.error = Some(error);
                                    }
                                }
                            }
                            Err(error) => {
                                preview.content = None;
                                preview.error = Some(error);
                            }
                        }
                    }
                    return;
                }
                if self.pending_work_action_request == Some(request_id) {
                    self.pending_work_action_request = None;
                    self.work_ui.action_busy = false;
                    match result {
                        Ok(_) => self.work_ui.action_error = None,
                        Err(error) => self.work_ui.action_error = Some(error),
                    }
                }
            }
        }
    }

    fn collect_needs_you_snapshot(&self) -> NeedsYouSnapshot {
        let attached_attention: Vec<AttachedSessionAttention> = self
            .projection
            .sessions
            .iter()
            .filter_map(|session| {
                let question = self.active_user_question_for(&session.key);
                AttachedSessionAttention::from_projection(session, question.as_ref())
            })
            .collect();
        let attached_ids = self.attached_session_ids();
        let active_session_id = self.source_session().map(|key| key.session_id.as_str());
        collect_needs_you(
            &attached_attention,
            &self.session_catalog,
            &attached_ids,
            active_session_id,
            Some(&self.work_snapshot),
        )
    }

    fn work_event_handler(cx: &Context<Self>) -> WorkEventHandler {
        let weak = cx.weak_entity();
        Rc::new(move |event, window, cx| {
            if let Some(workbench) = weak.upgrade() {
                workbench.update(cx, |this, cx| {
                    this.handle_work_view_event(event, window, cx);
                });
            }
        })
    }

    fn handle_work_view_event(
        &mut self,
        event: WorkViewEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match event {
            WorkViewEvent::SelectSidebarMode(mode) => {
                self.sidebar_mode = mode;
                if mode == SidebarMode::Work {
                    self.sync_work_space_target();
                }
                cx.notify();
            }
            WorkViewEvent::ToggleNeedsYou => {
                self.needs_you_expanded = !self.needs_you_expanded;
                cx.notify();
            }
            WorkViewEvent::JumpToAttentionSession(session_id) => {
                self.jump_to_attention_session(session_id, window, cx);
            }
            WorkViewEvent::OpenWorkItem(item_id) => {
                self.open_work_item(&item_id, window, cx);
            }
            WorkViewEvent::ReturnToSession => {
                self.return_to_origin(window, cx);
            }
            WorkViewEvent::SelectSpace(target) => {
                if target.space_id.is_none() && !target.global && target.cwd.is_some() {
                    self.work_ui.explicit_space = None;
                } else {
                    self.work_ui.explicit_space = Some(target.clone());
                }
                self.work_active_target = target.clone();
                self.work_ui.batch_filter = None;
                self.work_ui.action_error = None;
                self.send_work_command(WorkSyncCommand::SelectSpace(target));
                cx.notify();
            }
            WorkViewEvent::SelectBatchFilter(batch_id) => {
                self.work_ui.batch_filter = batch_id;
                cx.notify();
            }
            WorkViewEvent::ToggleShowDone => {
                self.work_ui.show_done = !self.work_ui.show_done;
                cx.notify();
            }
            WorkViewEvent::RefreshWork => {
                self.work_ui.action_error = None;
                self.send_work_command(WorkSyncCommand::Refresh);
                cx.notify();
            }
            WorkViewEvent::OwnerAction(action) => {
                self.handle_work_owner_action(action, cx);
            }
            WorkViewEvent::OpenOrResumeSession {
                item_id,
                session_id,
                space_root,
            } => {
                self.open_or_resume_work_session(
                    &item_id,
                    session_id.as_deref(),
                    space_root.as_deref(),
                    window,
                    cx,
                );
            }
            WorkViewEvent::StartInvestigation {
                item_id,
                title,
                space_root,
            } => {
                let clean_title = title.trim();
                let draft = if clean_title.is_empty() {
                    format!(
                        "Investigate work item {item_id}. Call work_search and work_get(\"{item_id}\") to inspect its deliveries and handoffs, then recommend whether to reopen it, create a related item, or keep it as working as intended (WAI)."
                    )
                } else {
                    format!(
                        "Investigate work item {item_id} (\"{clean_title}\"). Call work_search and work_get(\"{item_id}\") to inspect its deliveries and handoffs, then recommend whether to reopen it, create a related item, or keep it as working as intended (WAI)."
                    )
                };
                self.open_session_for_space_with_draft(space_root.as_deref(), draft, window, cx);
            }
            WorkViewEvent::OpenArtifact {
                item_id,
                artifact_id,
            } => {
                self.open_work_artifact(item_id, artifact_id, cx);
            }
        }
    }

    fn handle_work_owner_action(&mut self, action: WorkOwnerAction, cx: &mut Context<Self>) {
        if !matches!(action, WorkOwnerAction::ReadArtifact { .. })
            && !matches!(
                self.work_snapshot.connection_state,
                work_bridge::WorkConnectionState::Live
            )
        {
            self.work_ui.action_busy = false;
            self.work_ui.action_error =
                Some("Work actions require a live Host connection.".to_owned());
            cx.notify();
            return;
        }
        let request_id = self.next_work_action_request_id();
        self.work_ui.action_error = None;
        if self.send_work_command(WorkSyncCommand::OwnerAction { request_id, action }) {
            self.work_ui.action_busy = true;
            self.pending_work_action_request = Some(request_id);
        } else {
            self.work_ui.action_busy = false;
            self.work_ui.action_error =
                Some("Work ledger is offline. Reconnect Host to apply this action.".to_owned());
        }
        cx.notify();
    }

    fn open_work_item(&mut self, item_id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let trimmed = item_id.trim();
        if trimmed.is_empty() {
            return;
        }
        let item_id = trimmed.to_owned();
        if let Some(controller) = &mut self.controller
            && !controller.open_work_item(item_id.clone())
        {
            return;
        }
        self.work_ui.action_error = None;
        self.sync_work_detail_selection(item_id);
        self.apply_pending_focus(window, cx);
        cx.notify();
    }

    fn sync_work_detail_selection(&mut self, item_id: String) {
        let switching_item = self.work_detail_item_id.as_deref() != Some(item_id.as_str());
        if switching_item {
            self.work_artifact_preview = None;
            self.pending_artifact_request = None;
        }
        self.work_detail_item_id = Some(item_id.clone());
        self.work_ui.detail_error = None;

        if self
            .work_detail
            .as_ref()
            .is_some_and(|detail| detail.summary.id == item_id)
        {
            // Keep existing detail while refreshing in the background.
        } else if let Some(cached) = self
            .work_snapshot
            .selected_detail
            .as_ref()
            .filter(|detail| detail.summary.id == item_id)
        {
            self.work_detail = Some(cached.clone());
        } else {
            self.work_detail = None;
        }

        let dispatched = self.send_work_command(WorkSyncCommand::SelectDetail(Some(item_id)));
        self.work_ui.detail_loading = dispatched && self.work_detail.is_none();
    }

    fn open_work_artifact(&mut self, item_id: String, artifact_id: String, cx: &mut Context<Self>) {
        let (name, mime_type) = self
            .work_detail
            .as_ref()
            .filter(|detail| detail.summary.id == item_id)
            .and_then(|detail| {
                detail
                    .deliveries
                    .iter()
                    .flat_map(|delivery| delivery.artifacts.iter())
                    .find(|artifact| artifact.id == artifact_id)
            })
            .map_or_else(
                || (artifact_id.clone(), "application/octet-stream".to_owned()),
                |artifact| (artifact.name.clone(), artifact.mime_type.clone()),
            );

        self.work_artifact_preview = Some(WorkArtifactPreview {
            item_id: item_id.clone(),
            artifact_id: artifact_id.clone(),
            name,
            mime_type,
            content: None,
            loading: true,
            error: None,
        });

        let request_id = self.next_work_action_request_id();
        let action = WorkOwnerAction::ReadArtifact {
            item_id: item_id.clone(),
            artifact_id: artifact_id.clone(),
        };
        if self.send_work_command(WorkSyncCommand::OwnerAction { request_id, action }) {
            self.pending_artifact_request = Some((request_id, item_id, artifact_id));
        } else if let Some(preview) = self.work_artifact_preview.as_mut() {
            preview.loading = false;
            preview.error =
                Some("Work ledger is offline. Reconnect Host to read artifacts.".to_owned());
        }
        cx.notify();
    }

    fn jump_to_attention_session(
        &mut self,
        session_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.sidebar_mode = SidebarMode::Sessions;
        if let Some(live_key) = self
            .projection
            .sessions
            .iter()
            .find(|session| session.key.session_id == session_id)
            .map(|session| session.key.clone())
        {
            self.open_session(live_key, window, cx);
            return;
        }
        let workspace_id = self.session_catalog.workspace_id_for_session(&session_id);
        self.dispatch_catalog_open_session(session_id, workspace_id, cx);
        cx.notify();
    }

    fn open_or_resume_work_session(
        &mut self,
        item_id: &str,
        session_id: Option<&str>,
        space_root: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(sid) = session_id.map(str::trim).filter(|sid| !sid.is_empty()) {
            if let Some(live_key) = self
                .projection
                .sessions
                .iter()
                .find(|session| session.key.session_id == sid)
                .map(|session| session.key.clone())
            {
                self.sidebar_mode = SidebarMode::Sessions;
                self.open_session(live_key, window, cx);
                return;
            }
            if self.session_catalog.session_metadata(sid).is_some() {
                self.sidebar_mode = SidebarMode::Sessions;
                let workspace_id = self.session_catalog.workspace_id_for_session(sid);
                self.dispatch_catalog_open_session(sid.to_owned(), workspace_id, cx);
                cx.notify();
                return;
            }
        }

        let item_title = self
            .work_detail
            .as_ref()
            .filter(|detail| detail.summary.id == item_id)
            .map(|detail| detail.summary.title.as_str())
            .or_else(|| {
                self.work_snapshot
                    .items
                    .iter()
                    .find(|item| item.id == item_id)
                    .map(|item| item.title.as_str())
            })
            .map(str::trim)
            .filter(|title| !title.is_empty());
        let draft = match item_title {
            Some(title) => format!(
                "Continue work item {item_id} (\"{title}\"). Call work_get(\"{item_id}\") first to review its plan and handoffs."
            ),
            None => format!(
                "Continue work item {item_id}. Call work_get(\"{item_id}\") first to review its plan and handoffs."
            ),
        };
        self.open_session_for_space_with_draft(space_root, draft, window, cx);
    }

    fn open_session_for_space_with_draft(
        &mut self,
        space_root: Option<&str>,
        draft: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let normalized_root = space_root.map(str::trim).filter(|root| !root.is_empty());

        if let Some(live_key) = self.find_live_session_for_space(normalized_root) {
            self.sidebar_mode = SidebarMode::Sessions;
            self.open_session(live_key.clone(), window, cx);
            self.prefill_composer_draft_if_empty(&live_key, &draft, window, cx);
            return;
        }

        if let Some(root) = normalized_root {
            let attached = self.attached_session_ids();
            let groups = self
                .session_catalog
                .visible_workspaces_and_sessions(&CatalogFilter::default(), &attached);
            if let Some(group) = groups
                .iter()
                .find(|group| group.path.as_deref() == Some(root))
            {
                if let Some(entry) = group.sessions.first() {
                    self.sidebar_mode = SidebarMode::Sessions;
                    self.pending_work_draft = Some((entry.session_id.clone(), draft));
                    self.dispatch_catalog_open_session(
                        entry.session_id.clone(),
                        group.workspace_id.clone(),
                        cx,
                    );
                    cx.notify();
                    return;
                }
                if self.host.is_some()
                    && let Some(workspace_id) = group.workspace_id.clone()
                {
                    self.sidebar_mode = SidebarMode::Sessions;
                    self.pending_work_draft_workspace = Some((workspace_id.clone(), draft));
                    self.dispatch_catalog_create_session(workspace_id, cx);
                    cx.notify();
                    return;
                }
            }
        }

        self.sidebar_mode = SidebarMode::Sessions;
        if self.controller.as_ref().is_some_and(|controller| {
            matches!(
                controller.navigation.current_view(),
                MainView::WorkItem { .. }
            )
        }) {
            self.return_to_origin(window, cx);
        }
        if let Some(active_key) = self.source_session().cloned() {
            self.prefill_composer_draft_if_empty(&active_key, &draft, window, cx);
        } else if let Some(first_key) = self.projection.sessions.first().map(|s| s.key.clone()) {
            self.open_session(first_key.clone(), window, cx);
            self.prefill_composer_draft_if_empty(&first_key, &draft, window, cx);
        }
    }

    fn find_live_session_for_space(&self, space_root: Option<&str>) -> Option<SessionKey> {
        let root = space_root?;
        self.projection
            .sessions
            .iter()
            .find(|session| {
                session.key.worktree.worktree_id == root
                    || self
                        .session_catalog
                        .session_metadata(&session.key.session_id)
                        .and_then(|(_, cwd)| cwd)
                        == Some(root)
                    || self
                        .session_catalog
                        .workspace_metadata(&session.key.worktree.project.project_id)
                        .map(|(_, path)| path)
                        == Some(root)
            })
            .map(|session| session.key.clone())
    }

    fn prefill_composer_draft_if_empty(
        &mut self,
        session: &SessionKey,
        draft: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(composer) = &self.composer {
            composer.update(cx, |composer, cx| {
                composer.prefill_draft_if_empty(session, draft, window, cx);
            });
        }
    }

    fn space_root_for_item(
        &self,
        detail: Option<&WorkItemDetail>,
        item_id: &str,
    ) -> Option<String> {
        let space_id = detail
            .map(|detail| detail.summary.space_id.as_str())
            .or_else(|| {
                self.work_snapshot
                    .items
                    .iter()
                    .find(|item| item.id == item_id)
                    .map(|item| item.space_id.as_str())
            });
        if let Some(space_id) = space_id {
            if let Some(root) = self
                .work_snapshot
                .spaces
                .iter()
                .find(|space| space.id == space_id)
                .and_then(|space| space.root_path.clone())
            {
                return Some(root);
            }
            if let Some(root) = self
                .work_snapshot
                .active_space
                .as_ref()
                .filter(|space| space.id == space_id)
                .and_then(|space| space.root_path.clone())
            {
                return Some(root);
            }
        }
        self.work_snapshot
            .active_space
            .as_ref()
            .and_then(|space| space.root_path.clone())
            .or_else(|| self.active_workspace_cwd())
    }

    #[cfg(test)]
    pub(crate) fn set_work_snapshot_for_test(
        &mut self,
        snapshot: WorkSpaceSnapshot,
        cx: &mut Context<Self>,
    ) {
        self.apply_work_sync_event(WorkSyncEvent::Snapshot(Box::new(snapshot)));
        cx.notify();
    }

    #[cfg(test)]
    pub(crate) fn set_work_detail_for_test(
        &mut self,
        detail: Option<WorkItemDetail>,
        cx: &mut Context<Self>,
    ) {
        self.work_detail = detail;
        self.work_ui.detail_loading = false;
        self.work_ui.detail_error = None;
        cx.notify();
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn set_work_command_handler_for_test(
        &mut self,
        handler: Rc<dyn Fn(WorkSyncCommand)>,
    ) {
        self.work_command_handler_override = Some(handler);
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn apply_work_sync_event_for_test(
        &mut self,
        event: WorkSyncEvent,
        cx: &mut Context<Self>,
    ) {
        self.apply_work_sync_event(event);
        cx.notify();
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn handle_work_view_event_for_test(
        &mut self,
        event: WorkViewEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.handle_work_view_event(event, window, cx);
    }

    #[cfg(test)]
    pub(in crate::workbench::session) const fn sidebar_mode(&self) -> SidebarMode {
        self.sidebar_mode
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn current_main_view(&self) -> Option<MainView> {
        self.controller
            .as_ref()
            .map(|controller| controller.navigation.current_view().clone())
    }

    #[cfg(test)]
    pub(in crate::workbench::session) fn needs_you_snapshot(&self) -> NeedsYouSnapshot {
        self.collect_needs_you_snapshot()
    }

    fn model_menu_changed(&mut self, open: bool, window: &mut Window, cx: &mut Context<Self>) {
        // When opening Models Settings from Composer's menu, the menu closes after the
        // sheet has already taken focus; do not pop the models-settings overlay scope or
        // steal focus back to the trigger while the sheet is active.
        if !open && self.models_settings_panel.is_some() {
            return;
        }
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.model_menu_changed(open, current.as_ref(), question.as_ref());
        }
        self.apply_pending_focus(window, cx);
    }

    pub(super) fn open_models_settings_from_header(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let trigger = self.controller.as_ref().map(|controller| {
            FocusAnchor::new(controller.navigation.current_view().clone(), Region::Header)
                .with_item(MODELS_ENTRY_ITEM_ID)
        });
        let focus = self.models_entry_focus.clone();
        self.open_models_settings(trigger, focus, window, cx);
    }

    pub(super) fn open_models_settings_from_composer(
        &mut self,
        trigger_focus: FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let trigger = self.controller.as_ref().map(|controller| {
            FocusAnchor::new(
                controller.navigation.current_view().clone(),
                Region::Composer,
            )
            .with_item("model-effort")
        });
        self.open_models_settings(trigger, trigger_focus, window, cx);
    }

    #[cfg(any(test, feature = "design-probe"))]
    #[allow(dead_code)]
    pub(in crate::workbench::session) fn set_models_settings_backend_for_test(
        &mut self,
        backend: Option<Rc<dyn ModelsSettingsBackend>>,
    ) {
        self.models_settings_backend_override = backend;
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(in crate::workbench::session) fn models_settings_panel(
        &self,
    ) -> Option<Entity<ModelsSettingsPanel>> {
        self.models_settings_panel.clone()
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(in crate::workbench::session) fn models_entry_focus(&self) -> FocusHandle {
        self.models_entry_focus.clone()
    }

    #[allow(clippy::unused_self)] // Uses self.models_settings_backend_override under test/design-probe.
    fn models_settings_backend(&self, cx: &Context<Self>) -> Rc<dyn ModelsSettingsBackend> {
        #[cfg(any(test, feature = "design-probe"))]
        if let Some(override_backend) = self.models_settings_backend_override.as_ref() {
            return Rc::clone(override_backend);
        }
        Rc::new(WorkbenchModelsBackend {
            workbench: cx.weak_entity(),
        })
    }

    fn open_models_settings(
        &mut self,
        trigger_anchor: Option<FocusAnchor>,
        trigger_focus: FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // If already open, wipe any in-progress secret draft before replacing the Sheet
        // (open_sheet_at replaces the active sheet without invoking the prior on_close).
        if let Some(existing) = self.models_settings_panel.take() {
            existing.update(cx, |panel, cx| panel.clear_secret_draft(window, cx));
        }
        // Record the stable shell trigger handle before opening the Sheet so closing
        // restores focus deterministically even when no Session controller is active.
        self.models_settings_return_focus = Some(trigger_focus);
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.models_settings_changed(
                true,
                trigger_anchor,
                current.as_ref(),
                question.as_ref(),
            );
        }

        let backend = self.models_settings_backend(cx);
        let workbench_for_tokens = cx.weak_entity();
        let tokens_provider: TokensProvider = Rc::new(move |cx| {
            workbench_for_tokens.upgrade().map_or_else(
                || crate::workbench::theme::theme_definition(ThemeMode::Light).resolved,
                |wb| wb.read(cx).theme.resolved().clone(),
            )
        });
        let workbench_for_close_btn = cx.weak_entity();
        let on_request_close: CloseRequestCallback = Rc::new(move |window, cx| {
            window.close_sheet(cx);
            if let Some(wb) = workbench_for_close_btn.upgrade() {
                wb.update(cx, |this, cx| {
                    this.on_models_settings_closed(window, cx);
                });
            }
        });

        let panel = cx.new(|cx| {
            ModelsSettingsPanel::new(
                backend,
                Rc::clone(&tokens_provider),
                on_request_close,
                window,
                cx,
            )
            .embed_header(false)
        });
        self.models_settings_panel = Some(panel.clone());

        let workbench_for_sheet_close = cx.weak_entity();
        let tokens_for_title = Rc::clone(&tokens_provider);
        window.open_sheet_at(Placement::Right, cx, move |sheet, window, cx| {
            let viewport = window.viewport_size();
            let width = sheet_width_for_viewport(viewport.width.as_f32());
            // Sheet wraps children in an outer vertical scroll container and insets its
            // surface by `max(window_content_insets, window_safe_insets)`; supply the exact
            // visible body height so ModelsSettingsPanel owns both inner scroll regions and
            // keeps its sticky footer pinned even on Linux floating CSD windows.
            let vertical_inset = sheet_vertical_inset(window);
            let margin_top = f32::from(gpui_kit::component::Theme::global(cx).sheet.margin_top);
            // Sheet's built-in TitleBar uses py_2() (1.0rem) + Button::small() (h_6 = 1.5rem);
            // keeping the title row within h_6 ensures a deterministic 2.5rem bar height.
            let title_bar_reserve = (f32::from(window.rem_size()) * 2.5).ceil() + 2.;
            let body_height = sheet_body_height(
                viewport.height.as_f32(),
                vertical_inset,
                margin_top,
                title_bar_reserve,
            );
            let tokens = tokens_for_title(cx);
            let status_badge = panel.read(cx).status_badge_label(cx);
            let sheet_title = render_models_settings_sheet_title(&tokens, status_badge);
            let wb = workbench_for_sheet_close.clone();
            sheet
                .title(sheet_title)
                .size(px(width))
                .resizable(false)
                .overlay(true)
                .overlay_closable(true)
                .p_0()
                .on_close(move |_, window, cx| {
                    if let Some(workbench) = wb.upgrade() {
                        workbench.update(cx, |this, cx| {
                            this.on_models_settings_closed(window, cx);
                        });
                    }
                })
                .child(
                    div()
                        .id("models-settings-sheet-host")
                        .test_support()
                        .flex()
                        .flex_col()
                        .w_full()
                        .h(px(body_height))
                        .min_h_0()
                        .overflow_hidden()
                        .child(panel.clone()),
                )
        });
        cx.notify();
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(in crate::workbench::session) fn close_models_settings(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if window.has_active_sheet(cx) {
            window.close_sheet(cx);
        }
        self.on_models_settings_closed(window, cx);
    }

    fn on_models_settings_closed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(panel) = self.models_settings_panel.take() {
            panel.update(cx, |panel, cx| panel.clear_secret_draft(window, cx));
        }
        let fallback_focus = self.models_settings_return_focus.take();
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.models_settings_changed(false, None, current.as_ref(), question.as_ref());
            self.apply_pending_focus(window, cx);
        } else if let Some(handle) = fallback_focus {
            handle.focus(window, cx);
        }
        cx.notify();
    }

    fn host_filter_changed(&mut self, open: bool, window: &mut Window, cx: &mut Context<Self>) {
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.host_filter_changed(open, current.as_ref(), question.as_ref());
        }
        self.apply_pending_focus(window, cx);
    }

    fn host_filter_focused(&mut self, cx: &mut App) {
        let view = self
            .controller
            .as_ref()
            .map(|controller| controller.navigation.current_view().clone());
        if let Some(view) = view {
            self.note_focus(
                FocusAnchor::new(view, Region::Navigation).with_item("host-filter"),
                cx,
            );
        }
    }

    fn note_focus(&mut self, anchor: FocusAnchor, _cx: &mut App) {
        let current = self.current_projection().cloned();
        let question = self.current_user_question();
        if let Some(controller) = &mut self.controller {
            controller.note_focus(anchor, current.as_ref(), question.as_ref());
        }
    }

    fn sync_diff_connection(&mut self, cx: &mut Context<Self>) {
        let Some(source) = self.review_rail.as_ref().map(|rail| rail.source.clone()) else {
            return;
        };
        let Some(session) = self.projection.session(&source) else {
            let replacement = self.review_rail.as_ref().and_then(|rail| {
                self.projection
                    .sessions
                    .iter()
                    .find(|session| session.key.worktree == rail.source.worktree)
                    .cloned()
            });
            if let Some(replacement) = replacement {
                self.replace_review_rail_source(&replacement, cx);
            } else {
                self.review_rail = None;
            }
            return;
        };
        if session.key.worktree != source.worktree {
            self.review_rail = None;
            return;
        }
        if session.connection == ConnectionState::Offline
            && let Some(rail) = self.review_rail.as_mut()
        {
            rail.overview_task = None;
            rail.file_diff_tasks.clear();
            let review = rail.review.clone();
            review.update(cx, DiffReview::disconnect);
        }
    }

    pub(in crate::workbench::session) fn touch_active_session(&mut self, session_id: &str) {
        self.active_session_lru.touch(session_id);
        self.evicted_cold_sessions.remove(session_id);
        if let Some(pos) = self
            .attached_session_mru
            .iter()
            .position(|id| id == session_id)
        {
            self.attached_session_mru.remove(pos);
        }
        self.attached_session_mru.push_front(session_id.to_owned());
        self.attached_session_mru
            .truncate(MAX_PERSISTED_ATTACHED_SESSIONS);
    }

    pub(in crate::workbench::session) fn remove_active_session(
        &mut self,
        session_id: &str,
    ) -> bool {
        self.attached_session_mru.retain(|id| id != session_id);
        self.active_session_lru.remove(session_id)
    }

    fn is_known_cold_session(&self, session_id: &str) -> bool {
        self.evicted_cold_sessions.contains(session_id)
            || self.session_catalog.session_metadata(session_id).is_some()
    }

    pub(in crate::workbench::session) fn seed_restore_state(&mut self, store: RestoreStateStore) {
        let restored = store.load();
        for (session_id, draft) in &restored.drafts {
            self.preserved_drafts
                .insert(session_id.clone(), draft.clone());
        }
        for (session_id, position) in &restored.scroll_positions {
            self.preserved_scrolls.insert(
                session_id.clone(),
                SavedScrollPosition::from_persisted(*position),
            );
        }
        self.pending_startup_restore = restored.has_restore_target().then(|| restored.clone());
        self.last_persisted_restore_state = Some(restored);
        self.restore_store = Some(store);
    }

    pub(in crate::workbench::session) fn prune_preserved_cold_state(&mut self) {
        let live_ids: BTreeSet<&str> = self
            .projection
            .sessions
            .iter()
            .map(|session| session.key.session_id.as_str())
            .collect();
        let evicted_cold = &self.evicted_cold_sessions;
        let catalog = &self.session_catalog;
        self.preserved_drafts.retain_known(|id| {
            live_ids.contains(id)
                || evicted_cold.contains(id)
                || catalog.session_metadata(id).is_some()
        });
        self.preserved_scrolls.retain_known(|id| {
            live_ids.contains(id)
                || evicted_cold.contains(id)
                || catalog.session_metadata(id).is_some()
        });
    }

    pub(in crate::workbench::session) fn apply_pending_startup_restore(
        &mut self,
        cx: &mut Context<Self>,
    ) {
        let Some(restored) = self.pending_startup_restore.take() else {
            return;
        };
        let attached = self.attached_session_ids();
        let groups = self
            .session_catalog
            .visible_workspaces_and_sessions(&CatalogFilter::default(), &attached);
        if let Some(target) = plan_startup_restore(&restored, &groups) {
            let already_selected = self
                .source_session()
                .is_some_and(|key| key.session_id == target.session_id);
            if !already_selected {
                self.open_or_attach_catalog_session(target.session_id, target.workspace_id, cx);
            }
        }
        self.persist_restore_state_now(cx);
    }

    pub(in crate::workbench::session) fn note_draft_changed(
        &mut self,
        session_id: &str,
        text: &str,
        cx: &mut Context<Self>,
    ) {
        if text.trim().is_empty() {
            self.preserved_drafts.remove(session_id);
        } else {
            self.preserved_drafts
                .insert(session_id.to_owned(), text.to_owned());
        }
        self.schedule_restore_state_save(cx);
    }

    pub(in crate::workbench::session) fn note_scroll_changed(
        &mut self,
        session_id: &str,
        position: Option<SavedScrollPosition>,
        cx: &mut Context<Self>,
    ) {
        if let Some(saved) = position {
            self.preserved_scrolls.insert(session_id.to_owned(), saved);
        } else {
            self.preserved_scrolls.remove(session_id);
        }
        self.schedule_restore_state_save(cx);
    }

    fn snapshot_restore_state(&self, cx: Option<&App>) -> WorkbenchRestoreState {
        let current_projection = self.current_projection();
        let selected_session_id = current_projection
            .map(|session| session.key.session_id.clone())
            .or_else(|| self.source_session().map(|key| key.session_id.clone()));
        let selected_workspace_root = current_projection
            .map(|session| session.key.worktree.worktree_id.clone())
            .filter(|root| !root.is_empty())
            .or_else(|| {
                self.cold_start
                    .as_ref()
                    .and_then(|target| target.config.project_path.clone())
            });

        let mut attached_session_ids = Vec::with_capacity(MAX_PERSISTED_ATTACHED_SESSIONS);
        if let Some(selected) = selected_session_id.as_ref() {
            attached_session_ids.push(selected.clone());
        }
        for id in &self.attached_session_mru {
            if attached_session_ids.len() >= MAX_PERSISTED_ATTACHED_SESSIONS {
                break;
            }
            if !attached_session_ids.contains(id) {
                attached_session_ids.push(id.clone());
            }
        }
        for session in &self.projection.sessions {
            if attached_session_ids.len() >= MAX_PERSISTED_ATTACHED_SESSIONS {
                break;
            }
            if !attached_session_ids.contains(&session.key.session_id) {
                attached_session_ids.push(session.key.session_id.clone());
            }
        }

        let mut drafts: BTreeMap<String, String> = self
            .preserved_drafts
            .iter()
            .map(|(id, draft)| (id.clone(), draft.clone()))
            .collect();
        if let (Some(cx), Some(composer)) = (cx, &self.composer) {
            for (key, draft) in composer.read(cx).live_drafts(cx) {
                if draft.trim().is_empty() {
                    drafts.remove(&key.session_id);
                } else {
                    drafts.insert(key.session_id, draft);
                }
            }
        }

        let mut scroll_positions: BTreeMap<String, f32> = self
            .preserved_scrolls
            .iter()
            .map(|(id, saved)| (id.clone(), saved.to_persisted()))
            .collect();
        if let (Some(cx), Some(timeline)) = (cx, &self.timeline) {
            for (key, saved) in timeline.read(cx).live_scroll_positions(cx) {
                if let Some(saved) = saved {
                    scroll_positions.insert(key.session_id, saved.to_persisted());
                } else {
                    scroll_positions.remove(&key.session_id);
                }
            }
        }

        let mut state = WorkbenchRestoreState {
            selected_session_id,
            selected_workspace_root,
            attached_session_ids,
            drafts,
            scroll_positions,
            ..WorkbenchRestoreState::default()
        };
        state.normalize();
        state
    }

    pub(in crate::workbench::session) fn persist_restore_state_now(&mut self, cx: &App) {
        if self.pending_startup_restore.is_some() {
            return;
        }
        let Some(store) = self.restore_store.as_ref() else {
            return;
        };
        let state = self.snapshot_restore_state(Some(cx));
        if self
            .last_persisted_restore_state
            .as_ref()
            .is_some_and(|previous| previous.same_content(&state))
        {
            return;
        }
        if let Err(error) = store.save(&state) {
            tracing::warn!(%error, "failed to save workbench restore state");
        } else {
            self.last_persisted_restore_state = Some(state);
        }
    }

    fn persist_restore_state_without_cx(&mut self) {
        if self.pending_startup_restore.is_some() {
            return;
        }
        let Some(store) = self.restore_store.as_ref() else {
            return;
        };
        let state = self.snapshot_restore_state(None);
        if self
            .last_persisted_restore_state
            .as_ref()
            .is_some_and(|previous| previous.same_content(&state))
        {
            return;
        }
        if let Err(error) = store.save(&state) {
            tracing::warn!(%error, "failed to flush workbench restore state on drop");
        } else {
            self.last_persisted_restore_state = Some(state);
        }
    }

    fn schedule_restore_state_save(&mut self, cx: &mut Context<Self>) {
        if self.restore_store.is_none() || self.pending_startup_restore.is_some() {
            return;
        }
        self.restore_save_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(RESTORE_SAVE_DEBOUNCE).await;
            let _ = this.update(cx, |this, cx| {
                this.persist_restore_state_now(cx);
            });
        }));
    }

    /// Replace Host facts while preserving native per-Session UI state.
    #[allow(clippy::too_many_lines)] // Keeps projection replacement, topology sync, and focus restoration atomic.
    fn replace_projection(
        &mut self,
        projection: WorkbenchProjection,
        updated_session: Option<&SessionKey>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let focus_header_after_close = self.close_stale_host_menu(&projection, window, cx);
        let previous_session = self.source_session().cloned();
        let previous_approval = self
            .current_projection()
            .and_then(SessionProjection::decision_surface);
        let approval_had_focus = self
            .composer
            .as_ref()
            .is_some_and(|composer| composer.read(cx).approval_owns_focus(window, cx));
        let question_had_focus = self
            .composer
            .as_ref()
            .is_some_and(|composer| composer.read(cx).question_owns_focus(window, cx));
        let navigation_changed = !self.projection.same_navigation(&projection);

        let refresh_current =
            updated_session.is_none_or(|key| previous_session.as_ref() == Some(key));
        self.projection = projection;
        self.clear_settled_stops();
        let empty = self.projection.sessions.is_empty();
        if empty {
            self.controller = None;
            self.timeline = None;
            self.composer = None;
            self.review_rail = None;
            self.close_jobs_rail_silently(cx);
        } else {
            let first = self
                .projection
                .sessions
                .first()
                .expect("live Session")
                .clone();
            if let Some(mut controller) = self.controller.take() {
                if navigation_changed {
                    let snapshot = navigation_snapshot(&self.projection, first.key.clone());
                    controller.replace_projection(
                        &self.projection,
                        snapshot,
                        |key| self.active_user_question_for(key),
                        |session_id| self.is_known_cold_session(session_id),
                    );
                } else if refresh_current {
                    let current_question = controller
                        .current_session()
                        .and_then(|key| self.active_user_question_for(key));
                    let current = controller
                        .current_session()
                        .and_then(|key| self.projection.session(key));
                    controller.sync_topology(current, current_question.as_ref());
                }
                self.controller = Some(controller);
            } else {
                let first_question = self.active_user_question_for(&first.key);
                let snapshot = navigation_snapshot(&self.projection, first.key.clone());
                self.controller = Some(MainViewController::new(
                    &first,
                    first_question.as_ref(),
                    snapshot,
                ));
            }
            let selected = self.source_session().cloned();
            let reveal_selected = selected != previous_session;
            if reveal_selected && let Some(selected_key) = selected.as_ref() {
                self.retarget_jobs_rail(selected_key, cx);
            }
            if navigation_changed || reveal_selected {
                self.navigation.update(cx, |navigation, cx| {
                    navigation.replace_projection(
                        &self.projection,
                        selected.as_ref(),
                        reveal_selected,
                        cx,
                    );
                });
            }
            if refresh_current || reveal_selected {
                self.refresh_session_view(window, cx);
            }
        }
        let _ = self.reconcile_pending_permission_confirmation();
        self.sync_permission_confirm_dialog_window(window, cx);
        let _ = self.reconcile_active_image_preview();
        self.sync_image_preview_dialog_window(window, cx);
        if navigation_changed {
            if empty {
                self.attachment_images.clear();
                self.navigation.update(cx, |navigation, cx| {
                    navigation.replace_projection(&self.projection, None, false, cx);
                });
            } else {
                let live = self
                    .projection
                    .sessions
                    .iter()
                    .map(|session| session.key.clone())
                    .collect::<BTreeSet<_>>();
                self.attachment_images.prune(&live);
                if let Some(timeline) = &self.timeline {
                    let live_scrolls = timeline.read(cx).live_scroll_positions(cx);
                    for (key, saved) in live_scrolls {
                        if !live.contains(&key) && self.is_known_cold_session(&key.session_id) {
                            if let Some(saved) = saved {
                                self.preserved_scrolls.insert(key.session_id, saved);
                            } else {
                                self.preserved_scrolls.remove(&key.session_id);
                            }
                        }
                    }
                    timeline.update(cx, |timeline, _| timeline.prune(&live));
                }
                if let Some(composer) = &self.composer {
                    let live_drafts = composer.read(cx).live_drafts(cx);
                    for (key, draft) in live_drafts {
                        if !live.contains(&key) && self.is_known_cold_session(&key.session_id) {
                            if draft.trim().is_empty() {
                                self.preserved_drafts.remove(&key.session_id);
                            } else {
                                self.preserved_drafts.insert(key.session_id, draft);
                            }
                        }
                    }
                    composer.update(cx, |composer, _| composer.prune(&live));
                }
                if self.pending_startup_restore.is_none() && self.session_catalog.has_session_list()
                {
                    self.prune_preserved_cold_state();
                }
            }
        }
        if self.source_session() != previous_session.as_ref() {
            self.persist_restore_state_now(cx);
            self.sync_work_space_target();
        }
        self.sync_diff_connection(cx);
        if let Some(controller) = &mut self.controller {
            let navigation_input_focused = {
                let nav = self.navigation.read(cx);
                nav.project_path_focus(cx).is_focused(window)
                    || nav.search_focus(cx).is_focused(window)
            };
            if navigation_input_focused
                && previous_session.as_ref()
                    == controller.navigation.current_view().source_session()
            {
                controller.take_focus_intent();
            } else {
                let had_pending = controller.pending_focus.is_some();
                self.apply_pending_focus(window, cx);
                let standalone_approval_disappeared = match (
                    previous_approval.as_ref(),
                    self.current_projection()
                        .and_then(SessionProjection::decision_surface),
                ) {
                    (
                        Some(ApprovalDockItem::Standalone(prev)),
                        Some(ApprovalDockItem::Standalone(curr)),
                    ) => prev.approval_id != curr.approval_id,
                    (Some(ApprovalDockItem::Standalone(_)), _) => true,
                    _ => false,
                };
                // If native focus was still inside a disappearing QuestionDock or
                // standalone ApprovalDock before deferred focus-in landed, restore
                // focus to Composer cleanly.
                if !had_pending
                    && ((question_had_focus && self.current_user_question().is_none())
                        || (approval_had_focus && standalone_approval_disappeared))
                    && let Some(composer) = &self.composer
                {
                    composer.read(cx).input_focus(cx).focus(window, cx);
                }
            }
        } else if !focus_header_after_close {
            self.header_focus.clone().focus(window, cx);
        }
        cx.notify();
    }

    /// Drops local stop requests once the Host changed the generation, ended
    /// the turn, or went offline. A failed cancel is cleared by the bridge.
    fn clear_settled_stops(&mut self) {
        self.stopping.retain(|key, generation| {
            self.projection.session(key).is_some_and(|session| {
                session.connection == ConnectionState::Online
                    && session.execution == ExecutionState::Running
                    && session.generation == *generation
            })
        });
    }

    fn close_stale_host_menu(
        &self,
        projection: &WorkbenchProjection,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let host_menu_open = self.controller.as_ref().is_some_and(|controller| {
            matches!(controller.focus.current().scope, FocusScope::Overlay(id) if id == "host-filter")
        });
        if !host_menu_open || !self.navigation.read(cx).hosts_changed(projection) {
            return false;
        }
        // The dropdown builds its items once per opening. Dismiss it before
        // moving focus to the empty shell.
        let focus_header_after_close = projection.sessions.is_empty();
        let header_focus = self.header_focus.clone();
        window.defer(cx, move |window, cx| {
            window.dispatch_action(Box::new(gpui_kit::base::actions::Cancel), cx);
            if focus_header_after_close {
                header_focus.focus(window, cx);
            }
        });
        focus_header_after_close
    }

    fn refresh_session_view(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(projection) = self.active_session_projection() else {
            return;
        };
        let question = self.active_user_question_for(&projection.key);
        let jobs = self.jobs_projection_for(&projection.key);
        let pagination = self.history_pagination_for(&projection.key);
        let host_queue = self.host_queue_snapshot_for(&projection);
        let initial_scroll = self
            .preserved_scrolls
            .get(&projection.key.session_id)
            .copied();
        let initial_draft = self
            .preserved_drafts
            .get(&projection.key.session_id)
            .cloned();
        self.reconcile_expanded_job_for_projection(&projection.key, &jobs, cx);
        if let Some(timeline) = &self.timeline {
            timeline.update(cx, |timeline, cx| {
                timeline.set_session(&projection, pagination, initial_scroll, cx);
                timeline.set_jobs(&projection.key, jobs, cx);
            });
        } else {
            let parent = cx.weak_entity();
            let timeline = cx.new(|cx| {
                SessionTimeline::new(&projection, pagination, initial_scroll, parent, cx)
            });
            timeline.update(cx, |timeline, cx| {
                timeline.set_jobs(&projection.key, jobs, cx);
            });
            self.timeline = Some(timeline);
        }
        if let Some(composer) = &self.composer {
            composer.update(cx, |composer, cx| {
                composer.set_session(
                    &projection,
                    question,
                    &host_queue,
                    initial_draft.as_deref(),
                    window,
                    cx,
                );
            });
        } else {
            let parent = cx.weak_entity();
            let effects = Rc::clone(&self.effects);
            let device_id = self.device_id.clone();
            let request_nonce = Rc::clone(&self.request_nonce);
            self.composer = Some(cx.new(|cx| {
                Composer::new(
                    &projection,
                    question,
                    &host_queue,
                    initial_draft.as_deref(),
                    device_id,
                    request_nonce,
                    parent,
                    effects,
                    window,
                    cx,
                )
            }));
        }
    }

    fn shell_input_is_focused(&self, window: &Window, cx: &App) -> bool {
        let composer_input = self
            .composer
            .as_ref()
            .is_some_and(|composer| composer.read(cx).input_focus(cx).is_focused(window));
        let nav = self.navigation.read(cx);
        let nav_input = nav.project_path_focus(cx).is_focused(window)
            || nav.search_focus(cx).is_focused(window);
        composer_input || nav_input
    }

    pub(crate) fn mount(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.apply_pending_focus(window, cx);
    }

    fn apply_pending_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(intent) = self
            .controller
            .as_mut()
            .and_then(MainViewController::take_focus_intent)
        else {
            return;
        };
        let target = match intent {
            FocusIntent::Focus(target) => Some(target),
            FocusIntent::CloseOverlay { restore, .. } => Some(restore),
            FocusIntent::Noop => None,
        };
        let Some(target) = target else {
            return;
        };
        // Native PopupMenu owns overlay focus. The reducer records its scope;
        // only shell restoration needs a product FocusHandle here.
        if target.scope != FocusScope::Shell {
            return;
        }
        match self.resolve_focus(&target, cx) {
            Some(ResolvedFocus::Handle(handle)) => handle.focus(window, cx),
            Some(ResolvedFocus::Tree(tree)) => {
                tree.update(cx, |tree, cx| tree.focus(window, cx));
            }
            None => self.header_focus.clone().focus(window, cx),
        }
    }

    fn resolve_focus(&self, target: &FocusTarget, cx: &App) -> Option<ResolvedFocus> {
        match target.anchor.region {
            Region::Navigation if target.anchor.item_id.as_deref() == Some("host-filter") => Some(
                ResolvedFocus::Handle(self.navigation.read(cx).filter_focus()),
            ),
            Region::Navigation => {
                Some(ResolvedFocus::Tree(self.navigation.read(cx).tree_state(cx)))
            }
            Region::Header if target.anchor.item_id.as_deref() == Some(DIFF_ENTRY_ITEM_ID) => {
                Some(ResolvedFocus::Handle(self.diff_entry_focus.clone()))
            }
            Region::Header if target.anchor.item_id.as_deref() == Some(JOBS_ENTRY_ITEM_ID) => {
                Some(ResolvedFocus::Handle(self.jobs_entry_focus.clone()))
            }
            Region::Header if target.anchor.item_id.as_deref() == Some(MODELS_ENTRY_ITEM_ID) => {
                Some(ResolvedFocus::Handle(self.models_entry_focus.clone()))
            }
            Region::SourceHeader | Region::Transcript => {
                Some(ResolvedFocus::Handle(self.source_return_focus.clone()))
            }
            Region::Header => Some(ResolvedFocus::Handle(self.header_focus.clone())),
            Region::Timeline => self.timeline.as_ref().and_then(|timeline| {
                timeline
                    .read(cx)
                    .timeline_focus(target.anchor.item_id.as_deref(), cx)
                    .map(ResolvedFocus::Handle)
            }),
            Region::Approval => self
                .composer
                .as_ref()
                .map(|composer| ResolvedFocus::Handle(composer.read(cx).approval_focus(cx))),
            Region::Question => self
                .composer
                .as_ref()
                .map(|composer| ResolvedFocus::Handle(composer.read(cx).question_focus(cx))),
            Region::Queue => self.composer.as_ref().map(|composer| {
                ResolvedFocus::Handle(
                    composer
                        .read(cx)
                        .queue_focus(target.anchor.item_id.as_deref(), cx),
                )
            }),
            Region::Composer => self.composer.as_ref().map(|composer| {
                let composer = composer.read(cx);
                let handle = if target.anchor.item_id.as_deref() == Some("model-effort") {
                    composer.menu_focus(cx)
                } else if target.anchor.item_id.as_deref() == Some(PERMISSION_MENU_OVERLAY_ID) {
                    composer.permission_focus(cx)
                } else {
                    composer.input_focus(cx)
                };
                ResolvedFocus::Handle(handle)
            }),
        }
    }
}

impl Drop for Workbench {
    fn drop(&mut self) {
        self.persist_restore_state_without_cx();
    }
}

impl Render for Workbench {
    #[allow(clippy::too_many_lines)] // Stable shell geometry stays in one place.
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let close_stale_permission_dialog = self.pending_permission_confirmation.is_none()
            && self.active_permission_dialog_seq.take().is_some();
        let has_stale_permission_focus = self.pending_permission_confirmation.is_none()
            && self.controller.as_ref().is_some_and(|controller| {
                controller.has_pending_overlay_close(PERMISSION_CONFIRM_OVERLAY_ID)
            });
        if close_stale_permission_dialog || has_stale_permission_focus {
            cx.defer_in(window, move |this, window, cx| {
                if !this.has_any_active_dialog() {
                    let closed_dialog =
                        if close_stale_permission_dialog && window.has_active_dialog(cx) {
                            window.close_dialog(cx);
                            true
                        } else {
                            false
                        };
                    if closed_dialog && !this.shell_input_is_focused(window, cx) {
                        this.apply_pending_focus(window, cx);
                    } else if let Some(controller) = &mut this.controller {
                        controller.clear_pending_overlay_close(PERMISSION_CONFIRM_OVERLAY_ID);
                    }
                }
            });
        }
        let close_stale_image_preview_dialog = self.active_image_preview.is_none()
            && self.active_image_preview_dialog_seq.take().is_some();
        let has_stale_image_preview_focus = self.active_image_preview.is_none()
            && self.controller.as_ref().is_some_and(|controller| {
                controller.has_pending_overlay_close(IMAGE_PREVIEW_OVERLAY_ID)
            });
        if close_stale_image_preview_dialog || has_stale_image_preview_focus {
            cx.defer_in(window, move |this, window, cx| {
                if !this.has_any_active_dialog() {
                    let closed_dialog =
                        if close_stale_image_preview_dialog && window.has_active_dialog(cx) {
                            window.close_dialog(cx);
                            true
                        } else {
                            false
                        };
                    if closed_dialog && !this.shell_input_is_focused(window, cx) {
                        this.apply_pending_focus(window, cx);
                    } else if let Some(controller) = &mut this.controller {
                        controller.clear_pending_overlay_close(IMAGE_PREVIEW_OVERLAY_ID);
                    }
                }
            });
        }
        let tokens = self.tokens();
        let mode = tokens.mode;
        // The header is a fixed shell row; scale it with the text it holds so
        // the connection line cannot fall below its border at 125/150%.
        let header_height = SESSION_HEADER_HEIGHT * self.theme.text_scale();
        let current_view = self
            .controller
            .as_ref()
            .map(|controller| controller.navigation.current_view().clone());
        let rail_visible =
            matches!(current_view, Some(MainView::Session(_))) && self.has_companion_rail();
        let layout = ShellLayout::for_window(window, rail_visible);
        let current = current_view
            .as_ref()
            .and_then(MainView::source_session)
            .and_then(|key| self.projection.session(key))
            .cloned();
        let stopping = current
            .as_ref()
            .is_some_and(|session| self.stopping.get(&session.key) == Some(&session.generation));
        let can_stop = current.as_ref().is_some_and(|session| {
            session.connection == ConnectionState::Online
                && session.execution == ExecutionState::Running
        });
        let has_current_queue = current
            .as_ref()
            .is_some_and(|session| !self.host_queue_snapshot_for(session).items.is_empty());
        let current_recovery = current
            .as_ref()
            .and_then(|session| self.session_recovery_for(&session.key));
        let current_session_jobs = current
            .as_ref()
            .map(|session| self.jobs_projection_for(&session.key));
        let active_jobs = current_session_jobs
            .as_ref()
            .map_or(0, SessionJobsProjection::active_count);
        let jobs_label = if active_jobs > 0 {
            format!("Jobs ({active_jobs})")
        } else {
            "Jobs".to_owned()
        };
        let title = match current_view.as_ref() {
            Some(MainView::WorkItem { item_id }) => self
                .work_detail
                .as_ref()
                .filter(|detail| detail.summary.id == *item_id)
                .map(|detail| detail.summary.title.as_str())
                .or_else(|| {
                    self.work_snapshot
                        .items
                        .iter()
                        .find(|item| item.id == *item_id)
                        .map(|item| item.title.as_str())
                })
                .unwrap_or(item_id.as_str()),
            _ => current
                .as_ref()
                .map_or("No Session selected", |session| session.title.as_str()),
        };
        let context = match current_view.as_ref() {
            Some(MainView::WorkItem { item_id }) => {
                self.work_snapshot.active_space.as_ref().map_or_else(
                    || format!("Work · {item_id}"),
                    |space| format!("Work · {} · {item_id}", space.name),
                )
            }
            _ => current.as_ref().map_or_else(
                || "No Host or Worktree selected".to_owned(),
                |session| {
                    let key = &session.key;
                    format!(
                        "{} · {} · {}",
                        key.worktree.project.host_id,
                        session.project_title,
                        key.worktree.worktree_id
                    )
                },
            ),
        };
        let work_event_handler = Self::work_event_handler(cx);
        let needs_you = self.collect_needs_you_snapshot();
        let bound_work = if matches!(current_view.as_ref(), Some(MainView::Session(_))) {
            current.as_ref().and_then(|session| {
                bound_work_for_session(&self.work_snapshot, &session.key.session_id)
            })
        } else {
            None
        };
        let work_sidebar_state = WorkSidebarState {
            selected_item_id: match current_view.as_ref() {
                Some(MainView::WorkItem { item_id }) => Some(item_id.clone()),
                _ => self.work_detail_item_id.clone(),
            },
            active_batch_filter: self.work_ui.batch_filter.clone(),
            show_done: self.work_ui.show_done,
            current_workspace_cwd: self.active_workspace_cwd(),
            busy_action: self.work_ui.action_busy,
            action_error: self.work_ui.action_error.clone(),
        };
        let connection = self.host_access.as_ref().map_or_else(
            || match current
                .as_ref()
                .map_or(ConnectionState::Offline, |session| session.connection)
            {
                ConnectionState::Online => "Online · Host connected".to_owned(),
                ConnectionState::Offline => "Offline · Host actions unavailable".to_owned(),
            },
            |access| {
                let mut description = access.description();
                if access.is_connected()
                    && current
                        .as_ref()
                        .is_some_and(|session| session.connection == ConnectionState::Offline)
                {
                    description.push_str(" · Session offline");
                }
                description
            },
        );
        let connection_line = div()
            .text_color(tokens.projected.muted_foreground)
            .text_size(tokens.metis.metadata_font_size)
            .child(Label::new(connection));
        #[cfg(test)]
        let connection_line = connection_line.id("session-connection").test_support();

        let navigation = self.navigation.clone();

        div()
            .id("workbench-shell-root")
            .test_support()
            .flex()
            .size_full()
            .min_w_0()
            .bg(tokens.projected.background)
            .text_color(tokens.projected.foreground)
            .on_key_down(
                cx.listener(|this, event: &gpui_kit::KeyDownEvent, window, cx| {
                    let on_session_view = this.controller.as_ref().is_some_and(|controller| {
                        matches!(controller.navigation.current_view(), MainView::Session(_))
                    });
                    if event.keystroke.key != "escape"
                        || !on_session_view
                        || !this.has_companion_rail()
                        || this.models_settings_panel.is_some()
                        || this.pending_permission_confirmation.is_some()
                        || this.active_image_preview.is_some()
                    {
                        return;
                    }
                    let overlay_open = this.controller.as_ref().is_some_and(|controller| {
                        matches!(controller.focus.current().scope, FocusScope::Overlay(_))
                    });
                    if overlay_open {
                        return;
                    }
                    let composer_owns_focus = this
                        .composer
                        .as_ref()
                        .is_some_and(|composer| composer.read(cx).owns_focus(window, cx));
                    if this.review_rail.is_some() {
                        this.close_review_rail(!composer_owns_focus, window, cx);
                    } else if this.jobs_rail.is_some() {
                        this.close_jobs_rail(!composer_owns_focus, window, cx);
                    }
                    cx.stop_propagation();
                }),
            )
            .child(
                div()
                    .id("session-navigation")
                    .test_support()
                    .w(px(layout.sidebar_width))
                    .h_full()
                    .flex_none()
                    .flex()
                    .flex_col()
                    .min_h_0()
                    .bg(tokens.metis.navigation_surface)
                    .border_r_1()
                    .border_color(tokens.metis.border_subtle)
                    .child(render_needs_you_section(
                        &needs_you,
                        self.needs_you_expanded,
                        &tokens,
                        &work_event_handler,
                    ))
                    .child(render_sidebar_mode_switch(
                        self.sidebar_mode,
                        &tokens,
                        &work_event_handler,
                    ))
                    .child(match self.sidebar_mode {
                        SidebarMode::Sessions => div()
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .child(navigation)
                            .into_any_element(),
                        SidebarMode::Work => render_work_sidebar(
                            &self.work_snapshot,
                            &work_sidebar_state,
                            &self.work_sidebar_scroll,
                            &tokens,
                            &work_event_handler,
                        ),
                    }),
            )
            .child(
                div()
                    .id("session-main")
                    .test_support()
                    .relative()
                    .flex_1()
                    .min_w_0()
                    .w_full()
                    .h_full()
                    .child(
                        div()
                            .absolute()
                            .left_0()
                            .right_0()
                            .top_0()
                            .id("session-header")
                            .test_support()
                            .h(px(header_height))
                            .flex()
                            .justify_center()
                            .border_b_1()
                            .border_color(tokens.metis.border_subtle)
                            .track_focus(&self.header_focus)
                            .child(
                                div()
                                    .w_full()
                                    .max_w(px(SESSION_HEADER_WIDTH))
                                    .flex_col()
                                    .justify_center()
                                    .gap_1()
                                    .py_2()
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap_2()
                                            .child(
                                                div()
                                                    .flex_1()
                                                    .min_w_0()
                                                    .overflow_hidden()
                                                    .text_size(px(16.))
                                                    .child(title.to_owned()),
                                            )
                                            .children(bound_work.map(|item| {
                                                render_bound_work_pill(
                                                    item,
                                                    &tokens,
                                                    &work_event_handler,
                                                )
                                            }))
                                            .when(
                                                matches!(
                                                    current_view.as_ref(),
                                                    Some(MainView::Session(_))
                                                ) && current.is_some(),
                                                |row| {
                                                    row.child(
                                                        Button::new("worktree-diff")
                                                            .label("Review Diff")
                                                            .track_focus(&self.diff_entry_focus)
                                                            .on_click(cx.listener(
                                                                |this, _, _, cx| {
                                                                    this.open_worktree_diff(cx);
                                                                },
                                                            )),
                                                    )
                                                    .child(
                                                        Button::new(JOBS_ENTRY_ITEM_ID)
                                                            .label(jobs_label)
                                                            .track_focus(&self.jobs_entry_focus)
                                                            .on_click(cx.listener(
                                                                |this, _, window, cx| {
                                                                    this.toggle_jobs_rail_from_header(
                                                                        window, cx,
                                                                    );
                                                                },
                                                            )),
                                                    )
                                                },
                                            )
                                            .when(
                                                matches!(
                                                    current_view.as_ref(),
                                                    Some(MainView::Session(_))
                                                ) && can_stop,
                                                |row| {
                                                    row.child(
                                                        Button::new("session-stop")
                                                            .label(if stopping {
                                                                "Stopping…"
                                                            } else {
                                                                "Stop"
                                                            })
                                                            .disabled(stopping)
                                                            .on_click(cx.listener(
                                                                |this, _, _, cx| {
                                                                    this.stop_active_turn(cx);
                                                                },
                                                            )),
                                                    )
                                                    .when(has_current_queue, |row| {
                                                        row.child(
                                                            Button::new("session-stop-clear-queue")
                                                                .label("Stop & clear queue")
                                                                .disabled(stopping)
                                                                .on_click(cx.listener(
                                                                    |this, _, _, cx| {
                                                                        this.stop_active_turn_and_clear_queue(cx);
                                                                    },
                                                                )),
                                                        )
                                                    })
                                                },
                                            )
                                            .child(
                                                Button::new(MODELS_ENTRY_ITEM_ID)
                                                    .label("Models…")
                                                    .track_focus(&self.models_entry_focus)
                                                    .on_click(cx.listener(
                                                        |this, _, window, cx| {
                                                            this.open_models_settings_from_header(
                                                                window, cx,
                                                            );
                                                        },
                                                    )),
                                            )
                                            .child(
                                                Button::new("theme-toggle")
                                                    .label(if mode.is_dark() {
                                                        "Use Light"
                                                    } else {
                                                        "Use Dark"
                                                    })
                                                    .on_click(cx.listener(
                                                        move |this, _, window, cx| {
                                                            this.set_theme(
                                                                if mode.is_dark() {
                                                                    ThemeMode::Light
                                                                } else {
                                                                    ThemeMode::Dark
                                                                },
                                                                window,
                                                                cx,
                                                            );
                                                        },
                                                    )),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .text_color(tokens.projected.muted_foreground)
                                            .text_size(tokens.metis.metadata_font_size)
                                            .child(context),
                                    )
                                    .child(connection_line),
                            ),
                    )
                    .children(match current_view {
                        Some(MainView::Session(_)) => Some(self.session_view(
                            self.timeline.clone(),
                            self.composer.clone(),
                            current
                                .as_ref()
                                .zip(current_recovery)
                                .map(|(session, recovery)| (&session.key, recovery)),
                            current
                                .as_ref()
                                .zip(current_session_jobs.as_ref())
                                .map(|(session, jobs)| (&session.key, jobs)),
                            &tokens,
                            header_height,
                            layout,
                            cx,
                        )),
                        Some(MainView::Subagent { .. }) => Some(
                            div()
                                .absolute()
                                .left_0()
                                .right_0()
                                .top(px(header_height))
                                .bottom_0()
                                .p_4()
                                .child(
                                    "Subagent transcript is unavailable in this Host projection.",
                                )
                                .child(
                                    Button::new("return-to-session")
                                        .label("Return to Session")
                                        .track_focus(&self.source_return_focus)
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.return_to_origin(window, cx);
                                        })),
                                )
                                .into_any_element(),
                        ),
                        Some(MainView::WorkItem { item_id }) => {
                            let detail = self
                                .work_detail
                                .as_ref()
                                .filter(|detail| detail.summary.id == item_id)
                                .or_else(|| {
                                    self.work_snapshot
                                        .selected_detail
                                        .as_ref()
                                        .filter(|detail| detail.summary.id == item_id)
                                });
                            let space_root = self.space_root_for_item(detail, &item_id);
                            let detail_state = WorkDetailState {
                                item_id: item_id.clone(),
                                loading: self.work_ui.detail_loading,
                                error: self
                                    .work_ui
                                    .action_error
                                    .clone()
                                    .or_else(|| self.work_ui.detail_error.clone()),
                                busy_action: self.work_ui.action_busy,
                                writes_disabled: !matches!(
                                    self.work_snapshot.connection_state,
                                    work_bridge::WorkConnectionState::Live
                                ),
                                artifact_preview: self
                                    .work_artifact_preview
                                    .as_ref()
                                    .filter(|preview| preview.item_id == item_id)
                                    .cloned(),
                            };
                            Some(
                                div()
                                    .absolute()
                                    .left_0()
                                    .right_0()
                                    .top(px(header_height))
                                    .bottom_0()
                                    .flex()
                                    .flex_col()
                                    .child(render_work_item_detail(
                                        detail,
                                        space_root.as_deref(),
                                        &detail_state,
                                        &self.work_detail_scroll,
                                        &tokens,
                                        &work_event_handler,
                                    ))
                                    .into_any_element(),
                            )
                        }
                        None => Some(
                            div()
                                .absolute()
                                .left_0()
                                .right_0()
                                .top(px(header_height))
                                .bottom_0()
                                .flex()
                                .flex_col()
                                .items_center()
                                .justify_center()
                                .gap_3()
                                .p_8()
                                .children(self.startup_recovery.as_ref().map(|recovery| {
                                    div()
                                        .id("startup-recovery-status")
                                        .test_support()
                                        .text_size(tokens.metis.metadata_font_size)
                                        .text_color(tokens.metis.status_info)
                                        .child(Label::new(recovery.status_label()))
                                }))
                                .child(
                                    div()
                                        .w_full()
                                        .max_w(px(SESSION_CONTENT_WIDTH))
                                        .text_color(tokens.metis.foreground_secondary)
                                        .child(Label::new(
                                            self.status_notice
                                                .clone()
                                                .or_else(|| {
                                                    self.startup_recovery
                                                        .as_ref()
                                                        .map(|recovery| recovery.message.clone())
                                                })
                                                .unwrap_or_else(|| {
                                                    SharedString::new_static(
                                                        "No Session is available.",
                                                    )
                                                }),
                                        )),
                                )
                                .children(self.startup_recovery.as_ref().map(|recovery| {
                                    let busy = self.host_access == Some(HostAccessState::Starting)
                                        || self.startup_retry_in_flight;
                                    let label = if busy {
                                        "Reconnecting…"
                                    } else {
                                        recovery.action_label()
                                    };
                                    Button::new("startup-recovery-action")
                                        .label(label)
                                        .disabled(busy)
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.retry_startup_recovery(window, cx);
                                        }))
                                }))
                                .into_any_element(),
                        ),
                    }),
            )
    }
}

pub(super) fn format_byte_size(bytes: u64) -> String {
    const KIB: u64 = 1024;
    const MIB: u64 = 1024 * 1024;
    if bytes < KIB {
        format!("{bytes} B")
    } else if bytes < MIB {
        if bytes.is_multiple_of(KIB) {
            format!("{} KB", bytes / KIB)
        } else {
            let tenths = (bytes * 10 + KIB / 2) / KIB;
            format!("{}.{} KB", tenths / 10, tenths % 10)
        }
    } else if bytes.is_multiple_of(MIB) {
        format!("{} MB", bytes / MIB)
    } else {
        let tenths = bytes.saturating_mul(10).saturating_add(MIB / 2) / MIB;
        format!("{}.{} MB", tenths / 10, tenths % 10)
    }
}

pub(super) fn sanitize_attachment_display_text(raw: &str, max_bytes: usize) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|ch| !ch.is_control() && !is_bidi_or_format_control(*ch))
        .collect();
    composer::sanitize_single_line(&cleaned, max_bytes)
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

#[derive(Clone, Copy)]
pub(super) struct AspectBoxBounds {
    pub(super) max_width: f32,
    pub(super) max_height: f32,
    pub(super) min_width: f32,
    pub(super) min_height: f32,
    pub(super) fallback_width: f32,
    pub(super) fallback_height: f32,
}

#[allow(clippy::cast_possible_truncation)]
pub(super) fn fit_aspect_box(width: u32, height: u32, bounds: AspectBoxBounds) -> (f32, f32) {
    if width == 0 || height == 0 {
        return (
            bounds
                .fallback_width
                .min(bounds.max_width)
                .max(bounds.min_width.min(bounds.max_width)),
            bounds
                .fallback_height
                .min(bounds.max_height)
                .max(bounds.min_height.min(bounds.max_height)),
        );
    }
    let w = f64::from(width);
    let h = f64::from(height);
    let max_w = f64::from(bounds.max_width);
    let max_h = f64::from(bounds.max_height);
    let min_w = f64::from(bounds.min_width).min(max_w);
    let min_h = f64::from(bounds.min_height).min(max_h);
    let scale = (max_w / w).min(max_h / h).min(1.);
    let fitted_w = (w * scale).clamp(min_w, max_w) as f32;
    let fitted_h = (h * scale).clamp(min_h, max_h) as f32;
    (fitted_w, fitted_h)
}

fn format_image_meta_caption(attachment: &ImageAttachmentRef) -> Option<String> {
    let dims = (attachment.width > 0 && attachment.height > 0)
        .then(|| format!("{}×{}", attachment.width, attachment.height));
    let size = (attachment.bytes > 0).then(|| format_byte_size(attachment.bytes));
    match (dims, size) {
        (Some(dims), Some(size)) => Some(format!("{dims} · {size}")),
        (Some(dims), None) => Some(dims),
        (None, Some(size)) => Some(size),
        (None, None) => None,
    }
}

fn image_preview_display_name(attachment: &ImageAttachmentRef) -> String {
    let sanitized = attachment.name.as_deref().map_or_else(String::new, |name| {
        sanitize_attachment_display_text(name, IMAGE_PREVIEW_MAX_NAME_BYTES)
    });
    if sanitized.is_empty() {
        "Image attachment".to_owned()
    } else {
        sanitized
    }
}

fn render_image_preview_header(
    preview: &ActiveImagePreview,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let display_name = image_preview_display_name(&preview.attachment);
    let meta_caption = format_image_meta_caption(&preview.attachment);
    div()
        .id("image-preview-header")
        .test_support()
        .flex()
        .flex_col()
        .gap_1()
        .w_full()
        .min_w_0()
        .child(
            div()
                .id("image-preview-title")
                .test_support()
                .min_w_0()
                .truncate()
                .text_color(tokens.projected.foreground)
                .child(Label::new(display_name)),
        )
        .when(meta_caption.is_some() || preview.offloaded, |header| {
            header.child(
                div()
                    .id("image-preview-meta")
                    .test_support()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_2()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .children(meta_caption.map(Label::new))
                    .when(preview.offloaded, |row| {
                        row.child(
                            div()
                                .id("image-preview-offloaded")
                                .test_support()
                                .flex()
                                .items_center()
                                .gap_1()
                                .px_1p5()
                                .py_0p5()
                                .rounded_sm()
                                .bg(tokens.metis.code_surface)
                                .border_1()
                                .border_color(tokens.metis.border_subtle)
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.metis.foreground_secondary)
                                .child(Icon::new(IconName::Info).xsmall())
                                .child(Label::new("Offloaded from context")),
                        )
                    }),
            )
        })
        .into_any_element()
}

fn build_image_preview_dialog(
    dialog: Dialog,
    workbench: WeakEntity<Workbench>,
    seq: u64,
    window: &mut Window,
    cx: &mut App,
) -> Dialog {
    let viewport = window.viewport_size();
    let dialog_width = (f32::from(viewport.width) - IMAGE_PREVIEW_DIALOG_MAX_WIDTH_MARGIN)
        .clamp(IMAGE_PREVIEW_DIALOG_MIN_WIDTH, IMAGE_PREVIEW_DIALOG_WIDTH);
    let max_media_height = (f32::from(viewport.height) - IMAGE_PREVIEW_MEDIA_VIEWPORT_CHROME)
        .clamp(
            IMAGE_PREVIEW_MEDIA_MIN_HEIGHT,
            IMAGE_PREVIEW_MEDIA_MAX_HEIGHT,
        );
    let max_media_width =
        (dialog_width - IMAGE_PREVIEW_MEDIA_HORIZONTAL_CHROME).max(IMAGE_PREVIEW_MEDIA_MIN_HEIGHT);

    let snapshot = workbench.upgrade().and_then(|wb| {
        let view = wb.read(cx);
        if view.active_image_preview_dialog_seq() != Some(seq) {
            return None;
        }
        let preview = view.active_image_preview()?.clone();
        let load_state =
            view.attachment_image_state(&preview.session, &preview.attachment.attachment_id);
        let online = view
            .active_session_projection()
            .is_some_and(|session| session.connection == ConnectionState::Online);
        let tokens = view.tokens();
        Some((preview, load_state, online, tokens))
    });

    let Some((preview, load_state, online, tokens)) = snapshot else {
        return dialog
            .centered()
            .w(px(dialog_width))
            .entrance(DialogEntrance::None)
            .overlay(true)
            .overlay_closable(true)
            .keyboard(true);
    };

    let header = render_image_preview_header(&preview, &tokens);
    let body = render_image_preview_body(
        &preview,
        load_state,
        online,
        max_media_width,
        max_media_height,
        &tokens,
        workbench.clone(),
    );

    let wb_close_btn = workbench.clone();
    let footer = DialogFooter::new().child(
        Button::new("image-preview-close")
            .ghost()
            .label("Close")
            .min_h(px(IMAGE_PREVIEW_ACTION_MIN_HIT_TARGET))
            .min_w(px(IMAGE_PREVIEW_ACTION_MIN_HIT_TARGET))
            .on_click(move |_, window, cx| {
                if let Some(wb) = wb_close_btn.upgrade() {
                    wb.update(cx, |this, cx| {
                        if this.active_image_preview_dialog_seq() == Some(seq) {
                            this.close_image_preview(true, window, cx);
                        }
                    });
                }
            }),
    );

    let wb_on_close = workbench;
    dialog
        .centered()
        .w(px(dialog_width))
        .entrance(DialogEntrance::None)
        .overlay(true)
        .overlay_closable(true)
        .keyboard(true)
        .close_button(true)
        .title(header)
        .child(body)
        .footer(footer)
        .on_close(move |_, window, cx| {
            if let Some(wb) = wb_on_close.upgrade() {
                wb.update(cx, |this, cx| {
                    if this.active_image_preview_dialog_seq() == Some(seq) {
                        // Escape / backdrop / close icon already closes the Dialog; clear seq
                        // first so close_image_preview does not invoke `window.close_dialog` twice.
                        this.clear_active_image_preview_dialog_seq(seq);
                        this.close_image_preview(true, window, cx);
                    }
                });
            }
        })
}

fn render_image_preview_body(
    preview: &ActiveImagePreview,
    load_state: Option<AttachmentLoadState>,
    online: bool,
    max_media_width: f32,
    max_media_height: f32,
    tokens: &ResolvedTokens,
    workbench: WeakEntity<Workbench>,
) -> gpui_kit::AnyElement {
    let mut frame = div()
        .id("image-preview-body")
        .test_support()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap_2()
        .w_full()
        .min_w_0()
        .min_h(px(IMAGE_PREVIEW_MEDIA_MIN_HEIGHT))
        .max_h(px(max_media_height))
        .rounded_md()
        .bg(tokens.metis.code_surface)
        .overflow_hidden()
        .p_2();

    match load_state {
        Some(AttachmentLoadState::Ready(image)) => {
            let (fit_w, fit_h) = fit_aspect_box(
                preview.attachment.width,
                preview.attachment.height,
                AspectBoxBounds {
                    max_width: max_media_width,
                    max_height: max_media_height,
                    min_width: IMAGE_PREVIEW_MEDIA_MIN_HEIGHT,
                    min_height: IMAGE_PREVIEW_MEDIA_MIN_HEIGHT,
                    fallback_width: IMAGE_PREVIEW_FALLBACK_WIDTH,
                    fallback_height: IMAGE_PREVIEW_FALLBACK_HEIGHT,
                },
            );
            frame = frame.child(
                div()
                    .id("image-preview-image")
                    .test_support()
                    .w(px(fit_w))
                    .h(px(fit_h))
                    .max_w_full()
                    .max_h(px(max_media_height))
                    .overflow_hidden()
                    .child(
                        img(ImageSource::Image(image))
                            .w_full()
                            .h_full()
                            .object_fit(ObjectFit::Contain),
                    ),
            );
        }
        Some(AttachmentLoadState::Loading) => {
            frame = frame.child(render_image_preview_loading(tokens));
        }
        None if online => {
            frame = frame.child(render_image_preview_loading(tokens));
        }
        Some(AttachmentLoadState::Failed(error)) => {
            let sanitized = sanitize_attachment_display_text(&error, IMAGE_PREVIEW_MAX_ERROR_BYTES);
            let message = if sanitized.is_empty() {
                "Could not load this image.".to_owned()
            } else {
                sanitized
            };
            frame = frame.child(render_image_preview_failed(
                message,
                preview.session.clone(),
                preview.attachment.clone(),
                online,
                tokens,
                workbench,
            ));
        }
        None => {
            frame = frame.child(render_image_preview_failed(
                "Host offline. Reconnect to load this image.".to_owned(),
                preview.session.clone(),
                preview.attachment.clone(),
                false,
                tokens,
                workbench,
            ));
        }
    }

    frame.into_any_element()
}

fn render_image_preview_loading(tokens: &ResolvedTokens) -> gpui_kit::AnyElement {
    div()
        .id("image-preview-loading")
        .test_support()
        .flex()
        .items_center()
        .gap_2()
        .text_color(tokens.metis.foreground_secondary)
        .child(Spinner::new().small())
        .child(Label::new("Loading image…"))
        .into_any_element()
}

fn render_image_preview_failed(
    message: String,
    session: SessionKey,
    attachment: ImageAttachmentRef,
    online: bool,
    tokens: &ResolvedTokens,
    workbench: WeakEntity<Workbench>,
) -> gpui_kit::AnyElement {
    let display_name = image_preview_display_name(&attachment);
    div()
        .id("image-preview-failed")
        .test_support()
        .flex()
        .flex_col()
        .items_center()
        .gap_2()
        .max_w_full()
        .min_w_0()
        .px_3()
        .py_2()
        .child(
            div()
                .flex()
                .items_center()
                .gap_1p5()
                .max_w_full()
                .min_w_0()
                .text_color(tokens.metis.status_info)
                .child(Icon::new(IconName::TriangleAlert).small())
                .child(
                    div()
                        .min_w_0()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.projected.foreground)
                        .child(Label::new(message)),
                ),
        )
        .child(
            Button::new("image-preview-retry")
                .ghost()
                .small()
                .label("Retry")
                .accessibility_label(format!("Retry loading image: {display_name}"))
                .min_h(px(IMAGE_PREVIEW_ACTION_MIN_HIT_TARGET))
                .min_w(px(IMAGE_PREVIEW_ACTION_MIN_HIT_TARGET))
                .disabled(!online)
                .on_click(move |_, window, cx| {
                    if let Some(wb) = workbench.upgrade() {
                        wb.update(cx, |this, cx| {
                            this.retry_attachment_image(&session, attachment.clone(), cx);
                        });
                        window.refresh();
                    }
                }),
        )
        .into_any_element()
}

pub(super) type RequestNonceGenerator = Rc<dyn Fn() -> String>;

/// Generates an RFC 4122 `UUIDv4` string from OS-seeded `RandomState` entropy
/// mixed with a caller-owned monotonic salt so concurrent or rapid calls never collide.
#[cfg_attr(test, allow(dead_code))]
fn generate_uuid_v4(salt: u64) -> String {
    let mut high_hasher = RandomState::new().build_hasher();
    high_hasher.write_u64(salt);
    let mut high = high_hasher.finish().to_be_bytes();

    let mut low_hasher = RandomState::new().build_hasher();
    low_hasher.write_u64(salt.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    let mut low = low_hasher.finish().to_be_bytes();

    // RFC 4122 version 4 (0100xxxx) and variant (10xxxxxx).
    high[6] = (high[6] & 0x0f) | 0x40;
    low[0] = (low[0] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        high[0],
        high[1],
        high[2],
        high[3],
        high[4],
        high[5],
        high[6],
        high[7],
        low[0],
        low[1],
        low[2],
        low[3],
        low[4],
        low[5],
        low[6],
        low[7],
    )
}

fn is_valid_device_id(candidate: &str) -> bool {
    !candidate.is_empty()
        && candidate.len() <= 64
        && candidate
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Reads the persisted per-installation `device-id` file under `metis_home`,
/// creating it on first run with `generate()` if missing or invalid.
fn load_or_create_device_id(metis_home: &Path, generate: impl FnOnce() -> String) -> String {
    let path = metis_home.join("device-id");
    if let Ok(existing) = fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if is_valid_device_id(trimmed) {
            return trimmed.to_owned();
        }
    }
    let fresh = generate();
    if fs::create_dir_all(metis_home).is_ok() {
        let _ = fs::write(&path, format!("{fresh}\n"));
    }
    fresh
}

#[cfg(not(test))]
fn resolve_metis_home() -> Option<std::path::PathBuf> {
    match std::env::var_os("METIS_HOME") {
        Some(value) if !value.is_empty() => Some(std::path::PathBuf::from(value)),
        _ => std::env::home_dir().map(|home| home.join(".metis")),
    }
}

/// Per-installation client device identifier for `metis:<deviceId>:<uuid>`
/// request tagging (ADR 0023 Guardrail 5). Tests stay deterministic with
/// `"test-device"` and can override per-Composer via `Composer::set_device_id_for_test`.
fn default_device_id() -> String {
    #[cfg(test)]
    {
        "test-device".to_owned()
    }
    #[cfg(not(test))]
    {
        resolve_metis_home().map_or_else(
            || generate_uuid_v4(0),
            |home| load_or_create_device_id(&home, || generate_uuid_v4(0)),
        )
    }
}

/// Nonce generator for `requestId` suffixes. Production mints unique `UUIDv4`
/// values that survive restarts and 16-session LRU pruning; tests inject a
/// Workbench-scoped monotonic counter so assertions stay deterministic while
/// still never repeating IDs across `Composer::prune`.
fn default_request_nonce_generator() -> RequestNonceGenerator {
    let seq = Cell::new(0_u64);
    #[cfg(test)]
    {
        Rc::new(move || {
            let next = seq.get().wrapping_add(1);
            seq.set(next);
            next.to_string()
        })
    }
    #[cfg(not(test))]
    {
        Rc::new(move || {
            let next = seq.get().wrapping_add(1);
            seq.set(next);
            generate_uuid_v4(next)
        })
    }
}

fn navigation_snapshot(
    projection: &WorkbenchProjection,
    fallback: SessionKey,
) -> NavigationSnapshot {
    let mut snapshot = NavigationSnapshot::new(fallback);
    for session in &projection.sessions {
        snapshot.add_session(session.key.clone());
        for subagent in &session.subagents {
            snapshot.add_subagent(subagent.key.clone(), subagent.continuable);
        }
    }
    snapshot
}

fn format_review_host_error(error: &HostConfigError) -> String {
    if let Some(budget) = error.text_budget_error() {
        return text_budget_error_copy(&budget);
    }
    match error {
        HostConfigError::Offline { .. } => {
            "Host is offline. Reconnect and retry to load the diff.".to_owned()
        }
        HostConfigError::ReadOnly { message, .. } => {
            let bounded = sanitize_single_line(message, MAX_REVIEW_ERROR_BYTES);
            if bounded.is_empty() {
                "Host rejected the diff request in read-only mode.".to_owned()
            } else {
                bounded
            }
        }
        HostConfigError::Client { source, .. } => {
            let bounded = sanitize_single_line(&source.user_message(), MAX_REVIEW_ERROR_BYTES);
            if bounded.is_empty() {
                "Host git/diff request failed.".to_owned()
            } else {
                bounded
            }
        }
        other => {
            let bounded = sanitize_single_line(&other.to_string(), MAX_REVIEW_ERROR_BYTES);
            if bounded.is_empty() {
                "Host git/diff request failed.".to_owned()
            } else {
                bounded
            }
        }
    }
}

fn render_review_files_panel(
    tokens: &ResolvedTokens,
    entries: &[ReviewFileEntry],
    load_states: &[FileDiffLoadState],
    selected_path: Option<&str>,
    cx: &mut Context<Workbench>,
) -> Option<gpui_kit::AnyElement> {
    if entries.is_empty() {
        return None;
    }
    let visible_files = entries.len().min(REVIEW_RAIL_FILE_LIST_MAX);
    let hidden_files = entries.len().saturating_sub(visible_files);
    let file_rows: Vec<gpui_kit::AnyElement> = entries
        .iter()
        .zip(load_states.iter())
        .take(visible_files)
        .enumerate()
        .map(|(index, (entry, load_state))| {
            let selected = selected_path == Some(entry.path.as_str());
            rail_file_row(tokens, index, entry, load_state, selected, cx)
        })
        .collect();
    Some(
        div()
            .id("review-rail-files")
            .test_support()
            .flex_shrink_0()
            .max_h(px(REVIEW_RAIL_FILES_MAX_HEIGHT))
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .py_1()
            .border_b_1()
            .border_color(tokens.metis.border_subtle)
            .children(file_rows)
            .children((hidden_files > 0).then(|| {
                div()
                    .id("review-rail-files-more")
                    .test_support()
                    .px_3()
                    .py_1()
                    .child(
                        Label::new(format!("+{hidden_files} more files"))
                            .text_color(tokens.metis.foreground_secondary),
                    )
            }))
            .into_any_element(),
    )
}

fn render_review_budget_banner(
    tokens: &ResolvedTokens,
    meta: BudgetFallbackMeta,
) -> gpui_kit::AnyElement {
    let limit = format_diff_byte_size(meta.limit_bytes);
    let copy = format!(
        "Workspace diff exceeds {limit}. Select any file below to load its diff on demand."
    );
    div()
        .id("review-rail-budget-banner")
        .test_support()
        .flex()
        .items_start()
        .gap_2()
        .px_3()
        .py_2()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .bg(tokens.metis.code_surface)
        .text_size(tokens.metis.metadata_font_size)
        .text_color(tokens.metis.status_info)
        .child(
            div()
                .flex_none()
                .text_color(tokens.metis.status_info)
                .child(Icon::new(IconName::TriangleAlert).xsmall()),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .child(Label::new(copy).text_color(tokens.metis.status_info)),
        )
        .into_any_element()
}

fn rail_file_row(
    tokens: &ResolvedTokens,
    index: usize,
    entry: &ReviewFileEntry,
    load_state: &FileDiffLoadState,
    selected: bool,
    cx: &mut Context<Workbench>,
) -> gpui_kit::AnyElement {
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let raw_path = entry.path.clone();
    let status_word = entry.kind.status_label();
    let row_a11y = format!("Inspect diff for {} ({status_word})", entry.display_path);
    let trailing: gpui_kit::AnyElement = if entry.untracked {
        div()
            .id(format!("review-file-{index}-untracked"))
            .test_support()
            .flex_none()
            .px_1()
            .rounded(tokens.projected.radius)
            .bg(tokens.metis.code_surface)
            .text_size(tokens.metis.metadata_font_size)
            .text_color(tokens.metis.status_info)
            .child(Label::new("Untracked").text_color(tokens.metis.status_info))
            .into_any_element()
    } else if let Some((additions, deletions)) = entry.counts {
        div()
            .id(format!("review-file-{index}-counts"))
            .test_support()
            .flex_none()
            .text_color(tokens.metis.foreground_secondary)
            .child(
                Label::new(format!("+{additions} −{deletions}"))
                    .text_color(tokens.metis.foreground_secondary),
            )
            .into_any_element()
    } else {
        let cue = match load_state {
            FileDiffLoadState::Loaded(LoadedFileDiff::Binary { .. }) => "Binary",
            _ => status_word,
        };
        div()
            .id(format!("review-file-{index}-counts"))
            .test_support()
            .flex_none()
            .text_size(tokens.metis.metadata_font_size)
            .text_color(tokens.metis.foreground_secondary)
            .child(Label::new(cue).text_color(tokens.metis.foreground_secondary))
            .into_any_element()
    };

    BaseButton::new(format!("review-file-{index}"))
        .accessibility_label(row_a11y)
        .selected(selected)
        .cursor_pointer()
        .w_full()
        .min_h(px(REVIEW_FILE_ROW_MIN_HEIGHT))
        .px_3()
        .py_1()
        .when(selected, |row| row.bg(selection))
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| {
            let mut style = style.bg(selection);
            style.box_shadow.get_or_insert_default().push(BoxShadow {
                color: ring,
                offset: Point::default(),
                blur_radius: px(REVIEW_FOCUS_RING_BLUR),
                spread_radius: px(REVIEW_FOCUS_RING_SPREAD),
                inset: false,
            });
            style
        })
        .on_click(cx.listener(move |this, _, _, cx| {
            this.select_review_file(raw_path.clone(), cx);
        }))
        .child(
            div()
                .flex()
                .items_center()
                .gap_2()
                .w_full()
                .min_w_0()
                .text_size(tokens.projected.mono_font_size)
                .child(
                    div()
                        .id(format!("review-file-{index}-status"))
                        .test_support()
                        .w(px(REVIEW_FILE_STATUS_WIDTH))
                        .flex_none()
                        .text_color(tokens.metis.foreground_secondary)
                        .child(
                            Label::new(entry.kind.status_letter())
                                .text_color(tokens.metis.foreground_secondary),
                        ),
                )
                .child(
                    div()
                        .id(format!("review-file-{index}-path"))
                        .test_support()
                        .flex_1()
                        .min_w_0()
                        .overflow_hidden()
                        .child(Label::new(entry.display_path.clone())),
                )
                .child(trailing),
        )
        .into_any_element()
}

pub(super) fn is_absolute_host_path(path: &str, remote: bool) -> bool {
    if path.is_empty() || path.bytes().any(|byte| byte < 0x20 || byte == 0x7f) {
        return false;
    }
    if remote {
        path.starts_with('/')
    } else {
        Path::new(path).is_absolute()
    }
}

fn join_posix_path(root: &str, relative: &str) -> String {
    if relative.starts_with('/') {
        return collapse_posix_slashes(relative);
    }
    let trimmed_root = root.trim_end_matches('/');
    let trimmed_rel = relative.trim_start_matches('/');
    let joined = if trimmed_root.is_empty() {
        if root.starts_with('/') {
            format!("/{trimmed_rel}")
        } else {
            trimmed_rel.to_owned()
        }
    } else if trimmed_rel.is_empty() {
        trimmed_root.to_owned()
    } else {
        format!("{trimmed_root}/{trimmed_rel}")
    };
    collapse_posix_slashes(&joined)
}

fn collapse_posix_slashes(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut prev_slash = false;
    for ch in path.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
            }
            prev_slash = true;
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    out
}

fn bounded_status(mut notice: String) -> SharedString {
    if notice.len() > STATUS_NOTICE_BYTES {
        let mut boundary = STATUS_NOTICE_BYTES;
        while !notice.is_char_boundary(boundary) {
            boundary -= 1;
        }
        notice.truncate(boundary);
        notice.push('…');
    }
    notice.into()
}

pub(super) fn logical_id(kind: &str, parts: &[&str]) -> String {
    let mut id = String::from(kind);
    for part in parts {
        let _ = write!(id, ":{}:{part}", part.len());
    }
    id
}

pub(super) fn session_id(session: &SessionKey) -> String {
    logical_id(
        "session",
        &[
            &session.worktree.project.host_id,
            &session.worktree.project.project_id,
            &session.worktree.worktree_id,
            &session.session_id,
        ],
    )
}

/// Frame border drawn on each non-tiled edge by `gpui-component`'s client-decorated window border.
const CLIENT_WINDOW_BORDER_PX: f32 = 1.0;

/// Compute the combined top + bottom frame/safe inset that `gpui-component`'s `Sheet`
/// subtracts from `window.viewport_size()` before laying out its surface.
fn sheet_vertical_inset(window: &Window) -> f32 {
    let mut content = gpui_kit::component::window_paddings(window);
    if let Decorations::Client { tiling } = window.window_decorations() {
        let border = px(CLIENT_WINDOW_BORDER_PX);
        if !tiling.top {
            content.top += border;
        }
        if !tiling.bottom {
            content.bottom += border;
        }
    }
    let viewport = window.viewport_size();
    let visible = window.fully_visible_bounds();
    let safe_top = visible.top();
    let safe_bottom = viewport.height - visible.bottom();
    let top = content.top.max(safe_top);
    let bottom = content.bottom.max(safe_bottom);
    f32::from(top + bottom)
}

/// Compute the definite body height for a right-docked `Sheet` child without inflating
/// past the visible viewport height.
fn sheet_body_height(
    viewport_height: f32,
    vertical_inset: f32,
    margin_top: f32,
    title_bar_reserve: f32,
) -> f32 {
    (viewport_height - vertical_inset - margin_top - title_bar_reserve).max(0.)
}

fn render_models_settings_sheet_title(
    tokens: &ResolvedTokens,
    status_badge: &'static str,
) -> impl IntoElement {
    div()
        .id("models-settings-header")
        .test_support()
        .h_6()
        .flex()
        .items_center()
        .gap_2()
        .child(
            div()
                .font_semibold()
                .text_size(tokens.projected.font_size)
                .text_color(tokens.projected.foreground)
                .child("Models"),
        )
        .child(
            div()
                .id("models-settings-host-status")
                .test_support()
                .h_5()
                .px_2()
                .rounded(tokens.projected.radius)
                .bg(tokens.metis.code_surface)
                .flex()
                .items_center()
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.metis.foreground_secondary)
                .child(status_badge),
        )
}

struct WorkbenchModelsBackend {
    workbench: WeakEntity<Workbench>,
}

impl ModelsSettingsBackend for WorkbenchModelsBackend {
    fn host_state(&self, cx: &App) -> HostBannerState {
        let Some(wb) = self.workbench.upgrade() else {
            return HostBannerState::Offline("Workbench closed".to_owned());
        };
        let wb = wb.read(cx);
        if wb.host.is_some() {
            return HostBannerState::Connected;
        }
        match &wb.host_access {
            Some(HostAccessState::Starting) => HostBannerState::Starting,
            Some(HostAccessState::Connected(_) | HostAccessState::ConnectedRemote(_)) => {
                HostBannerState::Connected
            }
            Some(HostAccessState::Offline(_)) => {
                HostBannerState::Offline("local Host is offline".to_owned())
            }
            Some(HostAccessState::OfflineRemote(target)) => {
                HostBannerState::Offline(format!("remote Host ({target}) is offline"))
            }
            None => HostBannerState::Offline("no Host attached".to_owned()),
        }
    }

    fn load_snapshot(&self, cx: &mut App) -> Task<Result<ModelsSettingsSnapshot, HostConfigError>> {
        let Some(wb) = self.workbench.upgrade() else {
            return Task::ready(Err(HostConfigError::Offline {
                operation: "models/loadSnapshot",
                reason: "Workbench is closed".to_owned(),
            }));
        };
        let client_opt = wb.read(cx).host.as_ref().map(ActiveHost::client);
        let fallback_reason = match wb.read(cx).host_access.as_ref() {
            Some(HostAccessState::Starting) => "Host is still starting".to_owned(),
            Some(HostAccessState::Offline(_)) | None => "local Host is offline".to_owned(),
            Some(HostAccessState::OfflineRemote(target)) => {
                format!("remote Host ({target}) is offline")
            }
            Some(HostAccessState::Connected(_) | HostAccessState::ConnectedRemote(_)) => {
                "Host handle is unavailable".to_owned()
            }
        };
        let Some(client) = client_opt else {
            return Task::ready(Err(HostConfigError::Offline {
                operation: "settings/describe",
                reason: fallback_reason,
            }));
        };
        cx.background_executor().spawn(async move {
            let settings = client.describe_settings()?;
            let providers = client.list_configurable_providers()?;
            let cred_refs = collect_credential_refs(&settings, &providers);
            let credentials = if cred_refs.is_empty() {
                std::collections::HashMap::new()
            } else {
                let borrowed: Vec<&str> = cred_refs.iter().map(String::as_str).collect();
                client.describe_credentials(&borrowed)?
            };
            let catalog = match client.model_catalog() {
                Ok(catalog) => catalog,
                Err(error @ (HostConfigError::Offline { .. } | HostConfigError::Executor(_))) => {
                    return Err(error);
                }
                Err(error) => ModelCatalog {
                    default: ModelSelection {
                        route: ModelRoute {
                            provider: String::new(),
                            model: String::new(),
                        },
                        effort: None,
                    },
                    models: Vec::new(),
                    failures: vec![CatalogProviderFailure {
                        provider: "model-catalog".to_owned(),
                        provider_name: Some("Model Catalog".to_owned()),
                        reason: error.to_string(),
                    }],
                },
            };
            Ok(ModelsSettingsSnapshot {
                settings,
                providers,
                credentials,
                catalog,
            })
        })
    }

    fn update_settings(
        &self,
        ns: String,
        patch: serde_json::Value,
        expected_revision: Option<u64>,
        cx: &mut App,
    ) -> Task<Result<SettingsNamespaceView, HostConfigError>> {
        let Some(wb) = self.workbench.upgrade() else {
            return Task::ready(Err(HostConfigError::Offline {
                operation: "settings/update",
                reason: "Workbench is closed".to_owned(),
            }));
        };
        wb.update(cx, |this, cx| {
            this.update_host_settings(ns, patch, expected_revision, cx)
        })
    }

    fn mutate_settings(
        &self,
        ns: String,
        ops: Vec<SettingsPathOp>,
        expected_revision: Option<u64>,
        cx: &mut App,
    ) -> Task<Result<SettingsNamespaceView, HostConfigError>> {
        let Some(wb) = self.workbench.upgrade() else {
            return Task::ready(Err(HostConfigError::Offline {
                operation: "settings/mutate",
                reason: "Workbench is closed".to_owned(),
            }));
        };
        wb.update(cx, |this, cx| {
            this.mutate_host_settings(ns, ops, expected_revision, cx)
        })
    }

    fn set_credential(
        &self,
        reference: String,
        value: String,
        cx: &mut App,
    ) -> Task<Result<(), HostConfigError>> {
        let Some(wb) = self.workbench.upgrade() else {
            return Task::ready(Err(HostConfigError::Offline {
                operation: "credentials/set",
                reason: "Workbench is closed".to_owned(),
            }));
        };
        wb.update(cx, |this, cx| {
            this.set_host_credential(reference, value, cx)
        })
    }

    fn unset_credential(
        &self,
        reference: String,
        cx: &mut App,
    ) -> Task<Result<(), HostConfigError>> {
        let Some(wb) = self.workbench.upgrade() else {
            return Task::ready(Err(HostConfigError::Offline {
                operation: "credentials/unset",
                reason: "Workbench is closed".to_owned(),
            }));
        };
        wb.update(cx, |this, cx| this.unset_host_credential(reference, cx))
    }

    fn discover_models(
        &self,
        settings_ns: String,
        request: ModelDiscoveryRequest,
        cx: &mut App,
    ) -> Task<Result<Vec<DiscoveredModel>, HostConfigError>> {
        let Some(wb) = self.workbench.upgrade() else {
            return Task::ready(Err(HostConfigError::Offline {
                operation: "llm/discoverModels",
                reason: "Workbench is closed".to_owned(),
            }));
        };
        wb.update(cx, |this, cx| {
            this.discover_host_models(settings_ns, request, cx)
        })
    }
}

#[cfg(test)]
mod cold_start_tests;
#[cfg(test)]
mod tests;

#[cfg(test)]
mod host_access_tests {
    use super::{ConnectionState, HostAccessState};
    use metis::{headless::HostMode, session_transport::LocalHostOwnership};

    #[test]
    fn attach_ownership_is_the_only_source_of_host_mode() {
        let starting = HostAccessState::Starting.description();
        assert!(!starting.contains("private"));
        assert!(!starting.contains("service"));

        for (ownership, mode, name) in [
            (
                LocalHostOwnership::DesktopPrivate,
                HostMode::Private,
                "private",
            ),
            (
                LocalHostOwnership::Attached(HostMode::Private),
                HostMode::Private,
                "private",
            ),
            (
                LocalHostOwnership::Attached(HostMode::Service),
                HostMode::Service,
                "service",
            ),
        ] {
            let connected = HostAccessState::connected(&ownership);
            assert_eq!(
                connected.description(),
                format!("Connected · Host mode: {name}")
            );
            assert_eq!(
                connected.with_connection(ConnectionState::Offline),
                HostAccessState::Offline(Some(mode))
            );
            assert_eq!(
                connected
                    .with_connection(ConnectionState::Offline)
                    .with_connection(ConnectionState::Online),
                connected
            );
        }
    }

    #[test]
    fn failed_discovery_is_offline_without_a_mode() {
        let offline = HostAccessState::Starting.with_connection(ConnectionState::Offline);
        assert_eq!(offline, HostAccessState::Offline(None));
        assert_eq!(offline.description(), "Offline · Host actions unavailable");
    }

    #[test]
    fn remote_ownership_formats_pure_english_chrome_and_transitions_offline() {
        let ownership = LocalHostOwnership::Remote {
            target: "dev@linux".to_owned(),
            remote_home: None,
        };
        let connected = HostAccessState::connected(&ownership);
        assert_eq!(
            connected,
            HostAccessState::ConnectedRemote("dev@linux".to_owned())
        );
        assert!(connected.is_connected());
        assert!(!connected.is_offline());
        assert_eq!(connected.description(), "Connected · Remote: dev@linux");

        let offline = connected.with_connection(ConnectionState::Offline);
        assert_eq!(
            offline,
            HostAccessState::OfflineRemote("dev@linux".to_owned())
        );
        assert!(!offline.is_connected());
        assert!(offline.is_offline());
        assert_eq!(
            offline.description(),
            "Offline · Remote: dev@linux · Host actions unavailable"
        );
        assert_eq!(offline.with_connection(ConnectionState::Online), connected);
    }

    #[test]
    fn sheet_body_height_subtracts_linux_csd_insets_and_never_inflates_tiny_viewports() {
        // Floating Linux Wayland CSD adds 20px shadow + 1px border on both top and bottom (42px).
        assert!((super::sheet_body_height(760., 42., 0., 42.) - 676.).abs() < f32::EPSILON);
        assert!((super::sheet_body_height(760., 42., 34., 42.) - 642.).abs() < f32::EPSILON);
        // Tiny viewports must clamp at 0 instead of inflating upward past the visible Sheet body.
        assert!((super::sheet_body_height(200., 42., 0., 42.) - 116.).abs() < f32::EPSILON);
        assert!(super::sheet_body_height(80., 42., 16., 42.).abs() < f32::EPSILON);
    }

    #[test]
    fn standalone_approval_heading_differentiates_submitting_decisions_and_unanswerable_never_blocks_lru()
     {
        use super::{
            ApprovalDecision, ApprovalDockItem, StandaloneApprovalProjection,
            StandaloneApprovalState, UnanswerableApprovalReason, approval_dock,
        };

        assert_eq!(
            approval_dock::standalone_heading(StandaloneApprovalState::Submitting {
                decision: ApprovalDecision::AllowOnce,
            }),
            "Approval request · Allowing…"
        );
        assert_eq!(
            approval_dock::standalone_heading(StandaloneApprovalState::Submitting {
                decision: ApprovalDecision::Reject,
            }),
            "Approval request · Rejecting…"
        );
        let unanswerable = ApprovalDockItem::Standalone(StandaloneApprovalProjection {
            approval_id: "audit:ask-stale".to_owned(),
            live_event_id: None,
            generation: 0,
            tool_name: "bash".into(),
            reason: None,
            state: StandaloneApprovalState::Unanswerable {
                reason: UnanswerableApprovalReason::Stale,
            },
            last_error: None,
        });
        assert!(!unanswerable.blocks_composer());
        let pending = ApprovalDockItem::Standalone(StandaloneApprovalProjection {
            approval_id: "ev-live".to_owned(),
            live_event_id: Some("ev-live".to_owned()),
            generation: 1,
            tool_name: "bash".into(),
            reason: None,
            state: StandaloneApprovalState::Pending,
            last_error: None,
        });
        assert!(pending.blocks_composer());
    }

    struct OfflineReconnectStandaloneFixture {
        key: crate::workbench::identity::SessionKey,
        snapshot_frame: serde_json::Value,
        offline_session: super::SessionProjection,
        bridge_2: std::rc::Rc<std::cell::RefCell<super::host_bridge::HostSessionBridge>>,
        tx_2: tokio::sync::mpsc::Sender<metis::session_transport::TransportEvent>,
        _command_rx_2: tokio::sync::mpsc::Receiver<metis::session_transport::TransportCommand>,
    }

    fn reconnect_standalone_snapshot(session_id: &str) -> serde_json::Value {
        serde_json::json!({
            "type": "snapshot",
            "header": {
                "version": 4,
                "id": session_id,
                "createdAt": 0,
                "cwd": "/workspace",
                "isSeeded": false,
            },
            "cursor": 1,
            "hasMore": false,
            "records": [
                {
                    "type": "event",
                    "event": {
                        "seq": 0,
                        "type": "approval/asked",
                        "ts": 0,
                        "data": { "id": "ask-hist", "toolName": "bash", "reason": "History ask" }
                    }
                },
                {
                    "type": "event",
                    "event": {
                        "seq": 1,
                        "type": "approval/asked",
                        "ts": 1,
                        "data": { "id": "ask-live", "toolName": "mcp_admin", "reason": "Live ask" }
                    }
                }
            ],
            "projections": {
                "asOfSeq": 1,
                "values": {
                    "title": "Reconnect session",
                    "sessionListMetadata": { "blank": false, "lastPromptAt": null }
                }
            },
            "assistantStream": { "revision": 0 }
        })
    }

    fn seed_offline_standalone_reconnect_fixture() -> OfflineReconnectStandaloneFixture {
        use std::{cell::RefCell, rc::Rc};

        use metis::{
            client::{ApprovalRequest, HostEvent},
            session_transport::TransportEvent,
        };
        use serde_json::json;
        use tokio::sync::mpsc;

        use super::{
            StandaloneApprovalState, UnanswerableApprovalReason, host_bridge::HostSessionBridge,
            local_host::follow_bridge_from_previous,
        };
        use crate::workbench::identity::{ProjectKey, SessionKey, WorktreeKey};

        let key = SessionKey {
            worktree: WorktreeKey {
                project: ProjectKey {
                    host_id: "local".to_owned(),
                    project_id: "proj-1".to_owned(),
                },
                worktree_id: "/workspace".to_owned(),
            },
            session_id: "session-reconnect-dismiss".to_owned(),
        };
        let snapshot_frame = reconnect_standalone_snapshot(&key.session_id);
        let (commands_1, _rx_1) = mpsc::channel(4);
        let (tx_1, events_1) = mpsc::channel(8);
        let mut bridge_1 =
            HostSessionBridge::new(key.clone(), "Project".to_owned(), 0, commands_1, events_1);
        tx_1.try_send(TransportEvent::Connected {
            client_id: "client-1".to_owned(),
        })
        .unwrap();
        tx_1.try_send(TransportEvent::FollowFrame(snapshot_frame.clone()))
            .unwrap();
        tx_1.try_send(TransportEvent::Host(HostEvent::Approval(ApprovalRequest {
            client_id: "client-1".to_owned(),
            event_id: "ev-live".to_owned(),
            agent_id: key.session_id.clone(),
            request: json!({ "toolName": "mcp_admin", "reason": "Live ask" }),
        })))
        .unwrap();
        let _ = bridge_1.poll().expect("online projection");
        tx_1.try_send(TransportEvent::Closed { reason: None })
            .unwrap();
        let offline_session = bridge_1.poll().expect("offline cached projection");
        assert_eq!(offline_session.standalone_approvals.len(), 2);
        assert_eq!(
            offline_session.standalone_approvals[0].state,
            StandaloneApprovalState::Unanswerable {
                reason: UnanswerableApprovalReason::Offline,
            }
        );

        let (commands_2, command_rx_2) = mpsc::channel(4);
        let (tx_2, events_2) = mpsc::channel(8);
        let bridge_2 = Rc::new(RefCell::new(follow_bridge_from_previous(
            Some(&mut bridge_1),
            key.clone(),
            "Project".to_owned(),
            1,
            commands_2,
            events_2,
        )));
        assert!(!bridge_2.borrow().has_snapshot());

        OfflineReconnectStandaloneFixture {
            key,
            snapshot_frame,
            offline_session,
            bridge_2,
            tx_2,
            _command_rx_2: command_rx_2,
        }
    }

    fn settle_visual(cx: &mut gpui_kit::VisualTestContext) {
        use gpui_kit::test::TestWindowExt as _;

        cx.run_until_parked();
        cx.update(|window, cx| {
            window.render_frame(cx);
            window.render_frame(cx);
        });
        cx.run_until_parked();
    }

    #[gpui_kit::test]
    fn standalone_approval_reconnect_window_dismiss_clears_ui_immediately_and_survives_snapshot(
        cx: &mut gpui_kit::TestAppContext,
    ) {
        use std::{cell::RefCell, rc::Rc};

        use gpui_kit::{
            AppContext as _, Bounds, Point, VisualTestContext, WindowBounds, WindowOptions,
            base::Root, px, size, test::TestWindowExt as _,
        };
        use metis::session_transport::TransportEvent;

        use super::{ConnectionState, EffectHandler, Workbench, WorkbenchProjection};

        let fixture = seed_offline_standalone_reconnect_fixture();
        let effects_bridge = Rc::clone(&fixture.bridge_2);
        let effects: EffectHandler = Rc::new(RefCell::new(move |intent| {
            effects_bridge.borrow_mut().record(intent)
        }));
        let cached = WorkbenchProjection {
            sessions: vec![fixture.offline_session],
        };
        cx.update(gpui_kit::init);
        let (handle, view) = cx.update(|cx| {
            let (window, view) = gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds {
                        origin: Point::default(),
                        size: size(px(1200.), px(800.)),
                    })),
                    ..Default::default()
                },
                cx,
                |window, cx| {
                    let view = cx.new(|cx| Workbench::new(cached, &effects, 1.0, window, cx));
                    view.update(cx, |this, cx| this.mount(window, cx));
                    view
                },
            )
            .expect("open reconnect dismiss test window");
            (window.downcast::<Root>().expect("Base Root"), view)
        });
        let mut cx = VisualTestContext::from_window(handle.into(), cx);
        settle_visual(&mut cx);

        // Dismiss carried Offline entry and cached `audit:ask-hist` before snapshot.
        cx.update(|window, cx| window.click("approval-dismiss-standalone-ev-live", cx));
        settle_visual(&mut cx);
        view.read_with(&cx, |view, _| {
            let approvals = &view
                .projection
                .session(&fixture.key)
                .unwrap()
                .standalone_approvals;
            assert_eq!(approvals.len(), 1);
            assert_eq!(approvals[0].approval_id, "audit:ask-hist");
        });

        cx.update(|window, cx| window.click("approval-dismiss-standalone-audit:ask-hist", cx));
        settle_visual(&mut cx);
        view.read_with(&cx, |view, _| {
            assert_eq!(
                view.projection
                    .session(&fixture.key)
                    .unwrap()
                    .standalone_approvals,
                []
            );
        });

        // Reconnect snapshot replays unresolved durable audits; neither may resurrect.
        fixture
            .tx_2
            .try_send(TransportEvent::Connected {
                client_id: "client-2".to_owned(),
            })
            .unwrap();
        fixture
            .tx_2
            .try_send(TransportEvent::FollowFrame(fixture.snapshot_frame))
            .unwrap();
        let mut active_connection = ConnectionState::Offline;
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                let mut bridge = fixture.bridge_2.borrow_mut();
                view.drain_bridge_for_test(
                    &fixture.key,
                    &mut active_connection,
                    &mut bridge,
                    window,
                    cx,
                );
            });
        });
        settle_visual(&mut cx);
        assert!(fixture.bridge_2.borrow().has_snapshot());
        view.read_with(&cx, |view, _| {
            let session = view.projection.session(&fixture.key).unwrap();
            assert_eq!(session.connection, ConnectionState::Online);
            assert_eq!(session.standalone_approvals, []);
        });
    }

    #[test]
    fn attachment_image_format_and_decode_allowlist() {
        use gpui_kit::ImageFormat;
        use metis::client::{ImageAttachmentData, ImageAttachmentRef};

        use super::{attachment_image_format, decode_attachment_image};

        assert_eq!(attachment_image_format("image/png"), Some(ImageFormat::Png));
        assert_eq!(
            attachment_image_format("IMAGE/JPEG"),
            Some(ImageFormat::Jpeg)
        );
        assert_eq!(
            attachment_image_format("image/webp"),
            Some(ImageFormat::Webp)
        );
        assert_eq!(attachment_image_format("image/gif"), Some(ImageFormat::Gif));
        assert_eq!(attachment_image_format("image/svg+xml"), None);
        assert_eq!(attachment_image_format("application/octet-stream"), None);

        let sample_ref = |id: &str, media_type: &str| ImageAttachmentRef {
            attachment_id: id.to_owned(),
            media_type: media_type.to_owned(),
            bytes: 4,
            width: 1,
            height: 1,
            name: None,
            original_dimensions: None,
        };
        assert!(
            decode_attachment_image(ImageAttachmentData {
                attachment: sample_ref("sha256:svg", "image/svg+xml"),
                bytes: b"<svg/>".to_vec(),
            })
            .is_err()
        );
        assert!(
            decode_attachment_image(ImageAttachmentData {
                attachment: sample_ref("sha256:empty", "image/png"),
                bytes: Vec::new(),
            })
            .is_err()
        );
        let decoded = decode_attachment_image(ImageAttachmentData {
            attachment: sample_ref("sha256:png", "image/png"),
            bytes: vec![1, 2, 3, 4],
        })
        .expect("png decodes into gpui_kit::Image");
        assert_eq!(decoded.format(), ImageFormat::Png);
        assert_eq!(decoded.bytes(), &[1, 2, 3, 4]);
    }

    #[test]
    fn attachment_image_cache_enforces_lru_cap_deduplicates_and_guards_retries() {
        use std::sync::Arc;

        use gpui_kit::{Image, ImageFormat};

        use super::{AttachmentImageCache, AttachmentLoadState};
        use crate::workbench::identity::{ProjectKey, SessionKey, WorktreeKey};

        let session = SessionKey::new(
            WorktreeKey::new(ProjectKey::new("local", "proj"), "main"),
            "sess-cache",
        );
        let img1 = Arc::new(Image::from_bytes(ImageFormat::Png, vec![1, 2, 3, 4]));
        let img2 = Arc::new(Image::from_bytes(ImageFormat::Webp, vec![5, 6, 7, 8]));
        let img3 = Arc::new(Image::from_bytes(ImageFormat::Jpeg, vec![9, 10, 11, 12]));

        let mut cache = AttachmentImageCache::new(2);
        let k1 = (session.clone(), "sha256:1".to_owned());
        let k2 = (session.clone(), "sha256:2".to_owned());
        let k3 = (session.clone(), "sha256:3".to_owned());

        let gen1 = cache.begin_request(k1.clone(), false).expect("first load");
        assert_eq!(
            cache.get(&session, "sha256:1"),
            Some(&AttachmentLoadState::Loading)
        );
        assert_eq!(cache.begin_request(k1.clone(), false), None);
        assert_eq!(cache.begin_request(k1.clone(), true), None);

        assert!(!cache.finish_load(&k1, gen1 + 99, Ok(Arc::clone(&img1))));
        assert_eq!(
            cache.get(&session, "sha256:1"),
            Some(&AttachmentLoadState::Loading)
        );

        assert!(cache.finish_load(&k1, gen1, Err("network blip".to_owned())));
        assert_eq!(
            cache.get(&session, "sha256:1"),
            Some(&AttachmentLoadState::Failed("network blip".to_owned()))
        );
        assert_eq!(cache.begin_request(k1.clone(), false), None);
        let gen1_retry = cache
            .begin_request(k1.clone(), true)
            .expect("explicit retry starts");
        assert!(gen1_retry > gen1);
        assert!(cache.finish_load(&k1, gen1_retry, Ok(Arc::clone(&img1))));

        // LRU cap = 2: insert k2, touch k1 via cache hit, insert k3 -> evicts k2, keeps k1 & k3.
        let gen2 = cache.begin_request(k2.clone(), false).expect("load k2");
        assert!(cache.finish_load(&k2, gen2, Ok(img2)));
        assert_eq!(cache.ready_len(), 2);
        assert_eq!(cache.begin_request(k1.clone(), false), None);

        let gen3 = cache.begin_request(k3.clone(), false).expect("load k3");
        assert!(cache.finish_load(&k3, gen3, Ok(img3)));
        assert_eq!(cache.ready_len(), 2);
        assert!(cache.get(&session, "sha256:1").is_some());
        assert!(cache.get(&session, "sha256:2").is_none());
        assert!(cache.get(&session, "sha256:3").is_some());
    }

    #[test]
    fn attachment_queue_projection_preserves_has_attachments_round_trip() {
        use super::{HostQueueSnapshot, QueueItemProjection};

        let snapshot = HostQueueSnapshot::from_projection_queue(&[
            QueueItemProjection {
                id: "q-text".to_owned(),
                text: "plain follow-up".to_owned(),
                has_attachments: false,
                attachment_count: 0,
            },
            QueueItemProjection {
                id: "q-att".to_owned(),
                text: "[2 attachments]".to_owned(),
                has_attachments: true,
                attachment_count: 2,
            },
        ]);
        assert_eq!(snapshot.items.len(), 2);
        assert!(!snapshot.items[0].has_non_text_parts());
        assert_eq!(snapshot.items[0].non_text_part_count(), 0);
        assert!(snapshot.items[1].has_non_text_parts());
        assert_eq!(snapshot.items[1].non_text_part_count(), 2);
    }

    fn scrollable_session_projection(
        session_id: &str,
        message_count: usize,
    ) -> super::SessionProjection {
        use std::rc::Rc;

        use super::{
            ConnectionState, ExecutionState, SessionCommandState, SessionPermissionState,
            SessionProjection, TimelineItem, TurnSpan,
        };
        use crate::workbench::{
            identity::{ProjectKey, SessionKey, WorktreeKey},
            stats::StatsInput,
        };

        let key = SessionKey::new(
            WorktreeKey::new(ProjectKey::new("local", "proj-1"), "/workspace/proj-1"),
            session_id,
        );
        let items: Vec<TimelineItem> = (0..message_count)
            .map(|ix| TimelineItem::User {
                id: format!("{session_id}-msg-{ix}"),
                text: format!("Message {ix} in {session_id}\nLine two\nLine three").into(),
                attachments: Vec::new(),
            })
            .collect();
        SessionProjection {
            key,
            connection: ConnectionState::Online,
            project_title: "Project 1".to_owned(),
            title: format!("Session {session_id}"),
            generation: 1,
            execution: ExecutionState::NotExecuted,
            items: Rc::new(items),
            turns: Rc::new(vec![TurnSpan {
                number: 1,
                start: 0,
                len: message_count,
            }]),
            active_turn: None,
            standalone_approvals: Vec::new(),
            queue: Vec::new(),
            permission: SessionPermissionState::default(),
            commands: SessionCommandState::default(),
            image_limits: None,
            models: Rc::new(Vec::new()),
            initial_selection: None,
            loading_models: false,
            prompt_pending: false,
            stats: StatsInput::default(),
            subagents: Vec::new(),
        }
    }

    fn open_restore_test_workbench(
        cx: &mut gpui_kit::TestAppContext,
        projection: super::WorkbenchProjection,
    ) -> (
        gpui_kit::VisualTestContext,
        gpui_kit::Entity<super::Workbench>,
    ) {
        use std::{cell::RefCell, rc::Rc};

        use gpui_kit::{
            AppContext as _, Bounds, Point, VisualTestContext, WindowBounds, WindowOptions,
            base::Root, px, size,
        };

        use super::{EffectHandler, EffectResult, Workbench};

        let effects: EffectHandler = Rc::new(RefCell::new(|_| EffectResult::Unavailable));
        cx.update(gpui_kit::init);
        let (handle, view) = cx.update(|cx| {
            let (window, view) = gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds {
                        origin: Point::default(),
                        size: size(px(1200.), px(720.)),
                    })),
                    ..Default::default()
                },
                cx,
                |window, cx| {
                    let view = cx.new(|cx| Workbench::new(projection, &effects, 1.0, window, cx));
                    view.update(cx, |this, cx| this.mount(window, cx));
                    view
                },
            )
            .expect("open restore test window");
            (window.downcast::<Root>().expect("Base Root"), view)
        });
        let mut visual = VisualTestContext::from_window(handle.into(), cx);
        settle_visual(&mut visual);
        (visual, view)
    }

    fn catalog_summary(
        session_id: &str,
        title: &str,
        updated_at: u64,
    ) -> metis::client::SessionSummary {
        metis::client::SessionSummary {
            session_id: session_id.to_owned(),
            title: Some(title.to_owned()),
            updated_at,
            running: false,
            blank: false,
            agent_available: true,
            cwd: Some("/workspace/proj-1".to_owned()),
            parent_session_id: None,
            origin: None,
            format_status: None,
            pending_input: Vec::new(),
            projections: None,
        }
    }

    fn current_draft_and_scroll(
        cx: &gpui_kit::VisualTestContext,
        view: &gpui_kit::Entity<super::Workbench>,
    ) -> (String, gpui_kit::ListOffset, bool) {
        view.read_with(cx, |view, cx| {
            let draft = view
                .composer
                .as_ref()
                .expect("composer")
                .read(cx)
                .input_state(cx)
                .read(cx)
                .value()
                .to_string();
            let scroller = view
                .timeline
                .as_ref()
                .expect("timeline")
                .read(cx)
                .scroller_state(cx);
            let scroller = scroller.read(cx);
            (
                draft,
                scroller.logical_scroll_top(),
                scroller.is_following_tail(),
            )
        })
    }

    #[gpui_kit::test]
    fn restore_state_lru_eviction_past_16_preserves_draft_and_scroll_and_reselect_restores_both(
        cx: &mut gpui_kit::TestAppContext,
    ) {
        use gpui_kit::{ListOffset, px};

        use super::{WorkbenchProjection, session_catalog::DEFAULT_MAX_ACTIVE_SESSIONS};

        let sessions: Vec<_> = (1..=DEFAULT_MAX_ACTIVE_SESSIONS)
            .map(|ix| scrollable_session_projection(&format!("s-{ix:02}"), 24))
            .collect();
        let s01_key = sessions[0].key.clone();
        let s02_key = sessions[1].key.clone();
        let s01_projection = sessions[0].clone();
        let s17_projection = scrollable_session_projection("s-17", 24);
        let (mut cx, view) = open_restore_test_workbench(cx, WorkbenchProjection { sessions });

        let s01_input = view.read_with(&cx, |view, cx| {
            view.composer
                .as_ref()
                .expect("composer")
                .read(cx)
                .input_state(cx)
        });
        cx.update(|window, cx| {
            s01_input.update(cx, |input, cx| {
                input.set_value("evicted draft survives 16-session LRU", window, cx);
            });
        });
        let s01_scroller = view.read_with(&cx, |view, cx| {
            view.timeline
                .as_ref()
                .expect("timeline")
                .read(cx)
                .scroller_state(cx)
        });
        s01_scroller.update(&mut cx, |scroller, cx| {
            assert!(scroller.scroll_to_offset(
                ListOffset {
                    item_ix: 4,
                    offset_in_item: px(18.),
                },
                cx
            ));
        });
        settle_visual(&mut cx);

        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.open_session(s02_key.clone(), window, cx);
                for ix in 3..=DEFAULT_MAX_ACTIVE_SESSIONS {
                    view.touch_active_session(&format!("s-{ix:02}"));
                }
                view.touch_active_session("s-02");
                view.admit_active_session_capacity("s-17", window, cx)
                    .expect("LRU evicts oldest unprotected session s-01");
                let mut next = view.projection.clone();
                next.sessions.push(s17_projection.clone());
                view.touch_active_session("s-17");
                view.replace_projection(next, None, window, cx);
            });
        });
        settle_visual(&mut cx);

        view.read_with(&cx, |view, cx| {
            assert!(view.projection.session(&s01_key).is_none());
            assert_eq!(view.projection.sessions.len(), DEFAULT_MAX_ACTIVE_SESSIONS);
            assert_eq!(
                view.preserved_drafts.get("s-01").map(String::as_str),
                Some("evicted draft survives 16-session LRU")
            );
            assert!(view.preserved_scrolls.get("s-01").is_some());
            assert!(
                view.composer
                    .as_ref()
                    .expect("composer")
                    .read(cx)
                    .retained_session_count()
                    <= DEFAULT_MAX_ACTIVE_SESSIONS
            );
        });

        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.admit_active_session_capacity("s-01", window, cx)
                    .expect("re-admitting s-01 stays within 16 cap");
                let mut next = view.projection.clone();
                next.sessions.push(s01_projection.clone());
                view.touch_active_session("s-01");
                view.replace_projection(next, Some(&s01_key), window, cx);
                view.open_session(s01_key.clone(), window, cx);
            });
        });
        settle_visual(&mut cx);

        let (restored_draft, restored_top, restored_following_tail) =
            current_draft_and_scroll(&cx, &view);
        assert_eq!(restored_draft, "evicted draft survives 16-session LRU");
        assert!(!restored_following_tail);
        assert_eq!(restored_top.item_ix, 4);
        assert_eq!(restored_top.offset_in_item, px(18.));
    }

    #[gpui_kit::test]
    fn restore_state_startup_selects_saved_session_and_falls_back_when_missing(
        cx: &mut gpui_kit::TestAppContext,
    ) {
        use std::{
            collections::BTreeMap,
            fs,
            rc::Rc,
            time::{Duration, UNIX_EPOCH},
        };

        use super::{
            WorkbenchProjection,
            restore_state::{RestoreStateStore, WorkbenchRestoreState},
            session_catalog::DEFAULT_MAX_ACTIVE_SESSIONS,
        };

        let temp_dir =
            std::env::temp_dir().join(format!("metis-wb-startup-restore-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp_dir);
        fs::create_dir_all(&temp_dir).expect("create temp dir");
        let clock = Rc::new(|| UNIX_EPOCH + Duration::from_secs(1_700_000_000));
        let store = RestoreStateStore::from_state_root(&temp_dir, clock);

        store
            .save(&WorkbenchRestoreState {
                selected_session_id: Some("s-02".to_owned()),
                selected_workspace_root: Some("/workspace/proj-1".to_owned()),
                attached_session_ids: (1..=20).map(|ix| format!("s-{ix:02}")).collect(),
                drafts: BTreeMap::from([("s-02".to_owned(), "persisted startup draft".to_owned())]),
                scroll_positions: BTreeMap::from([("s-02".to_owned(), 6.0)]),
                ..WorkbenchRestoreState::default()
            })
            .expect("save restore state");

        let projection = WorkbenchProjection {
            sessions: vec![
                scrollable_session_projection("s-01", 24),
                scrollable_session_projection("s-02", 24),
                scrollable_session_projection("s-03", 24),
            ],
        };
        let (mut visual_a, view_a) = open_restore_test_workbench(cx, projection.clone());
        visual_a.update(|_, cx| {
            view_a.update(cx, |view, cx| {
                view.seed_restore_state(store.clone());
                view.update_catalog_for_test(
                    |catalog| {
                        catalog.apply_session_list(vec![
                            catalog_summary("s-01", "One", 100),
                            catalog_summary("s-02", "Two", 200),
                            catalog_summary("s-03", "Three", 300),
                        ]);
                    },
                    cx,
                );
                view.apply_pending_startup_restore(cx);
            });
        });
        settle_visual(&mut visual_a);

        view_a.read_with(&visual_a, |view, _| {
            assert_eq!(
                view.source_session().map(|key| key.session_id.as_str()),
                Some("s-02")
            );
            assert!(view.attached_session_mru.len() <= DEFAULT_MAX_ACTIVE_SESSIONS);
        });
        let (draft_a, top_a, following_a) = current_draft_and_scroll(&visual_a, &view_a);
        assert_eq!(draft_a, "persisted startup draft");
        assert!(!following_a);
        assert_eq!(top_a.item_ix, 6);

        store
            .save(&WorkbenchRestoreState {
                selected_session_id: Some("s-deleted".to_owned()),
                attached_session_ids: vec!["s-deleted".to_owned()],
                ..WorkbenchRestoreState::default()
            })
            .expect("save missing-session state");

        let (mut visual_b, view_b) = open_restore_test_workbench(cx, projection);
        visual_b.update(|_, cx| {
            view_b.update(cx, |view, cx| {
                view.seed_restore_state(store.clone());
                view.update_catalog_for_test(
                    |catalog| {
                        catalog.apply_session_list(vec![
                            catalog_summary("s-01", "One", 100),
                            catalog_summary("s-03", "Three", 500),
                        ]);
                    },
                    cx,
                );
                view.apply_pending_startup_restore(cx);
            });
        });
        settle_visual(&mut visual_b);

        view_b.read_with(&visual_b, |view, _| {
            assert_eq!(
                view.source_session().map(|key| key.session_id.as_str()),
                Some("s-03")
            );
            assert!(view.catalog_notice.is_none());
        });
        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[gpui_kit::test]
    #[allow(clippy::too_many_lines)]
    fn remote_host_navigation_and_posix_path_helpers_never_leak_local(
        cx: &mut gpui_kit::TestAppContext,
    ) {
        use std::{cell::RefCell, rc::Rc};

        use gpui_kit::{
            AppContext as _, Bounds, Point, SharedString, VisualTestContext, WindowBounds,
            WindowOptions, base::Root, px, size,
        };
        use metis::client::{
            SessionSummary, WorkspaceFollowEvent, WorkspaceRecord, WorkspaceSnapshot,
        };

        use super::{
            EffectHandler, EffectResult, Workbench, WorkbenchProjection, is_absolute_host_path,
            join_posix_path, logical_id,
        };
        use crate::workbench::identity::{ProjectKey, SessionKey, WorktreeKey};

        let remote_host = "ssh:dev@linux";
        cx.update(gpui_kit::init);
        let (handle, view) = cx.update(|cx| {
            let effects: EffectHandler = Rc::new(RefCell::new(|_| EffectResult::Recorded));
            let (window, view) = gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds {
                        origin: Point::default(),
                        size: size(px(1200.), px(760.)),
                    })),
                    ..Default::default()
                },
                cx,
                |window, cx| {
                    let view = cx.new(|cx| {
                        Workbench::new_with_host_id(
                            WorkbenchProjection::default(),
                            remote_host.to_owned(),
                            &effects,
                            1.0,
                            window,
                            cx,
                        )
                    });
                    view.update(cx, |this, cx| this.mount(window, cx));
                    view
                },
            )
            .expect("open remote workbench");
            (window.downcast::<Root>().expect("Root"), view)
        });
        let mut visual = VisualTestContext::from_window(handle.into(), cx);

        visual.update(|_, cx| {
            view.update(cx, |view, cx| {
                assert_eq!(view.host_id(), remote_host);
                assert!(view.is_remote_host());
                view.update_catalog_for_test(
                    |catalog| {
                        catalog.apply_session_list(vec![SessionSummary {
                            session_id: "s-remote".to_owned(),
                            title: Some("Remote Session".to_owned()),
                            updated_at: 100,
                            running: false,
                            blank: false,
                            agent_available: true,
                            cwd: Some("/srv/app".to_owned()),
                            parent_session_id: None,
                            origin: None,
                            format_status: None,
                            pending_input: Vec::new(),
                            projections: None,
                        }]);
                        catalog.apply_workspace_event(WorkspaceFollowEvent::Baseline(
                            WorkspaceSnapshot {
                                items: vec![WorkspaceRecord {
                                    id: "ws-remote".to_owned(),
                                    title: "Remote App".to_owned(),
                                    path: "/srv/app".to_owned(),
                                    session_ids: vec!["s-remote".to_owned()],
                                    created_at: "2026-12-09T00:00:00Z".to_owned(),
                                    updated_at: "2026-12-09T00:00:00Z".to_owned(),
                                }],
                                archived_session_ids: vec![],
                                pinned_session_ids: vec![],
                            },
                        ));
                    },
                    cx,
                );
            });
        });
        settle_visual(&mut visual);

        view.read_with(&visual, |view, cx| {
            let tree = view.navigation.read(cx).tree_state(cx);
            let tree_read = tree.read(cx);
            assert!(
                tree_read
                    .index_of(&SharedString::from(logical_id("host", &[remote_host])))
                    .is_some(),
                "sidebar tree must group catalog under remote host_id"
            );
            assert!(
                tree_read
                    .index_of(&SharedString::from(logical_id(
                        "project",
                        &[remote_host, "ws-remote"],
                    )))
                    .is_some(),
                "sidebar tree must key workspace under remote host_id"
            );
            assert!(
                tree_read
                    .index_of(&SharedString::from(logical_id("host", &["local"])))
                    .is_none(),
                "sidebar tree must not leak `local` host node"
            );
            assert!(
                tree_read
                    .index_of(&SharedString::from(logical_id(
                        "project",
                        &["local", "ws-remote"],
                    )))
                    .is_none(),
                "sidebar tree must not leak `local` project node"
            );

            let key = SessionKey::new(
                WorktreeKey::new(ProjectKey::new(remote_host, "ws-remote"), "/srv/app"),
                "s-remote",
            );
            assert_eq!(
                view.resolve_review_copy_path(&key, "src/main.rs"),
                "/srv/app/src/main.rs"
            );
            assert_eq!(
                view.resolve_review_copy_path(&key, "/etc/metis/config.toml"),
                "/etc/metis/config.toml"
            );
            assert!(
                !view
                    .resolve_review_copy_path(&key, "src/main.rs")
                    .contains('\\')
            );
        });

        assert_eq!(
            join_posix_path("/srv/app/", "src//main.rs"),
            "/srv/app/src/main.rs"
        );
        assert_eq!(join_posix_path("/srv/app///", ""), "/srv/app");
        assert_eq!(join_posix_path("/", "var/log"), "/var/log");
        assert_eq!(join_posix_path("", "src/main.rs"), "src/main.rs");
        assert_eq!(
            join_posix_path("/srv/app", "/opt//bin/metis"),
            "/opt/bin/metis"
        );
        assert!(!join_posix_path("/srv/app/", "a/b/c.rs").contains('\\'));

        assert!(is_absolute_host_path("/srv/app", true));
        assert!(!is_absolute_host_path("~/app", true));
        assert!(!is_absolute_host_path("relative/app", true));
        assert!(!is_absolute_host_path("C:\\srv\\app", true));
        assert!(!is_absolute_host_path("/srv/app\n", true));
    }
}
