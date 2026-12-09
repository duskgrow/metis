//! Reusable Work ledger and unified Needs-You UI view components.
//!
//! Covers the Work sidebar view, 800px document-flow Work item detail pane,
//! single-line `session-header` bound Work pill, and the unified two-section
//! `Needs you (N)` aggregation across live sessions and Work decisions.
//!
//! Pure layout helpers and `NeedsYouSnapshot` aggregation stay free of GPUI IO
//! and hidden clocks so they are directly unit-testable. All visual surfaces
//! strictly follow Workbench design lint rules: semantic tokens only
//! (`TOK-01`/`TOK-02`), single vertical scroll owner per function (`LAY-01`),
//! flat hairline document flow without nested cards (`LAY-04`), surface-fill
//! selection without left accent bars (`STA-07`), and pure English UI copy
//! (`COPY-02`).

use std::{
    collections::{HashMap, HashSet},
    rc::Rc,
};

use gpui_kit::{
    AnyElement, App, BoxShadow, Hsla, IntoElement, Point, ScrollHandle, Window,
    base::{Button as BaseButton, Disableable as _, TestSupportExt as _},
    component::{
        button::{Button, ButtonVariants as _},
        label::Label,
    },
    div,
    prelude::*,
    px,
};
use metis::client::SessionPendingInput;

use super::{
    ApprovalDockItem, ExecutionState, SessionProjection,
    host_projection::{UserQuestionLifecycle, UserQuestionProjection},
    session_catalog::{CatalogSessionEntry, SessionCatalog},
    work_bridge::{
        WorkArtifactView, WorkBatchSummary, WorkConnectionState, WorkCounts, WorkDeliveryView,
        WorkHandoffView, WorkItemDetail, WorkItemRef, WorkItemSummary, WorkOwnerAction,
        WorkPlanView, WorkSpaceSnapshot, WorkSpaceTarget, WorkTreeNode, build_work_tree,
        work_decisions_for_needs_you,
    },
};
use crate::workbench::theme::ResolvedTokens;

const WORK_DETAIL_MAX_WIDTH: f32 = 800.;
const MIN_HIT_TARGET: f32 = 24.;
const ROW_MIN_HEIGHT: f32 = 28.;
const CHILD_INDENT_WIDTH: f32 = 16.;
const FOCUS_RING_BLUR: f32 = 0.;
const FOCUS_RING_SPREAD: f32 = 2.;
const KIB: u64 = 1024;
const MIB: u64 = 1024 * 1024;

/// Top-level left sidebar mode shared between `Sessions` and `Work`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum SidebarMode {
    #[default]
    Sessions,
    Work,
}

/// Immediate session-level attention category ordered strictly by urgency:
/// `Approval` > `Question` > `Failed`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ImmediateAttentionKind {
    Approval,
    Question,
    Failed,
}

impl ImmediateAttentionKind {
    const fn rank(self) -> u8 {
        match self {
            Self::Approval => 0,
            Self::Question => 1,
            Self::Failed => 2,
        }
    }

    /// Concise non-color status tag shown on each immediate attention row.
    #[must_use]
    pub const fn badge_label(self) -> &'static str {
        match self {
            Self::Approval => "Approval",
            Self::Question => "Question",
            Self::Failed => "Failed",
        }
    }
}

/// One live or catalog session entry requiring immediate user action.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ImmediateAttentionItem {
    pub session_id: String,
    pub title: String,
    pub subtitle: String,
    pub kind: ImmediateAttentionKind,
    pub active_session: bool,
}

/// One Work item requiring an owner decision (`review` or `inbox`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkDecisionItem {
    pub item_id: String,
    pub space_id: String,
    pub state: String,
    pub title: String,
    pub priority: Option<String>,
}

/// Unified two-section `Needs you` snapshot combining immediate session prompts
/// and Work ledger owner decisions.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct NeedsYouSnapshot {
    pub immediate: Vec<ImmediateAttentionItem>,
    pub work_decisions: Vec<WorkDecisionItem>,
}

impl NeedsYouSnapshot {
    /// Total number of unresolved items across both sections.
    #[must_use]
    pub fn total_count(&self) -> usize {
        self.immediate
            .len()
            .saturating_add(self.work_decisions.len())
    }

    /// Whether there are zero immediate session items and zero Work decisions.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.immediate.is_empty() && self.work_decisions.is_empty()
    }
}

/// Unified action callback payload emitted by Work and Needs-You views so
/// `Workbench` can dispatch navigation, Host RPCs, and session jumps cleanly.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WorkViewEvent {
    SelectSidebarMode(SidebarMode),
    ToggleNeedsYou,
    JumpToAttentionSession(String),
    OpenWorkItem(String),
    ReturnToSession,
    SelectSpace(WorkSpaceTarget),
    SelectBatchFilter(Option<String>),
    ToggleShowDone,
    RefreshWork,
    OwnerAction(WorkOwnerAction),
    OpenOrResumeSession {
        item_id: String,
        session_id: Option<String>,
        space_root: Option<String>,
    },
    StartInvestigation {
        item_id: String,
        title: String,
        space_root: Option<String>,
    },
    OpenArtifact {
        item_id: String,
        artifact_id: String,
    },
}

/// Callback handler invoked by interactive Work and Needs-You view controls.
pub type WorkEventHandler = Rc<dyn Fn(WorkViewEvent, &mut Window, &mut App)>;

/// Loaded text preview state for a selected delivery artifact in the detail view.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkArtifactPreview {
    pub item_id: String,
    pub artifact_id: String,
    pub name: String,
    pub mime_type: String,
    pub content: Option<String>,
    pub loading: bool,
    pub error: Option<String>,
}

/// Device-local view state passed into [`render_work_sidebar`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct WorkSidebarState {
    pub selected_item_id: Option<String>,
    pub active_batch_filter: Option<String>,
    pub show_done: bool,
    pub current_workspace_cwd: Option<String>,
    pub busy_action: bool,
    pub action_error: Option<String>,
}

/// Device-local view state passed into [`render_work_item_detail`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct WorkDetailState {
    pub item_id: String,
    pub loading: bool,
    pub error: Option<String>,
    pub busy_action: bool,
    pub writes_disabled: bool,
    pub artifact_preview: Option<WorkArtifactPreview>,
}

/// Attached-session attention facts extracted from live `SessionProjection`s so
/// `collect_needs_you` stays independent of GPUI runtime state.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttachedSessionAttention {
    pub session_id: String,
    pub title: String,
    pub subtitle: String,
    pub kind: ImmediateAttentionKind,
}

impl AttachedSessionAttention {
    /// Derive the highest-urgency immediate attention signal from one attached
    /// `SessionProjection` and its optional active `UserQuestionProjection`.
    #[must_use]
    pub(super) fn from_projection(
        session: &SessionProjection,
        question: Option<&UserQuestionProjection>,
    ) -> Option<Self> {
        let title = clean_title(&session.title, &session.key.session_id);
        if let Some(approval) = session.decision_surface() {
            let subtitle = match approval {
                ApprovalDockItem::ToolCall(call) => format!("Approve {}", call.title),
                ApprovalDockItem::Standalone(item) => format!("Approve {}", item.tool_name),
            };
            return Some(Self {
                session_id: session.key.session_id.clone(),
                title,
                subtitle,
                kind: ImmediateAttentionKind::Approval,
            });
        }
        if let Some(question) = question
            && matches!(
                question.lifecycle,
                UserQuestionLifecycle::Pending | UserQuestionLifecycle::Submitting
            )
        {
            let subtitle = question
                .questions
                .first()
                .and_then(|item| {
                    item.header
                        .as_deref()
                        .map(str::trim)
                        .filter(|header| !header.is_empty())
                        .or_else(|| {
                            let prompt = item.question.trim();
                            (!prompt.is_empty()).then_some(prompt)
                        })
                })
                .map_or_else(
                    || "Waiting for your answer".to_owned(),
                    |header| format!("Question: {header}"),
                );
            return Some(Self {
                session_id: session.key.session_id.clone(),
                title,
                subtitle,
                kind: ImmediateAttentionKind::Question,
            });
        }
        if session.execution == ExecutionState::Failed {
            return Some(Self {
                session_id: session.key.session_id.clone(),
                title,
                subtitle: "Execution failed".to_owned(),
                kind: ImmediateAttentionKind::Failed,
            });
        }
        None
    }
}

/// Build the unified two-section [`NeedsYouSnapshot`] from attached-session
/// attention facts, the cross-session [`SessionCatalog`], and the active
/// [`WorkSpaceSnapshot`].
///
/// Deduplicates immediate session entries by `session_id` (keeping the higher
/// urgency signal and preferring attached-session detail on a tie), sorts
/// immediate items by `Approval` > `Question` > `Failed` then active-session
/// priority and `session_id`, and delegates Work decision ordering (`review` >
/// `inbox`) to [`work_decisions_for_needs_you`].
#[must_use]
pub(super) fn collect_needs_you(
    attached_attention: &[AttachedSessionAttention],
    catalog: &SessionCatalog,
    attached_session_ids: &HashSet<String>,
    active_session_id: Option<&str>,
    work_snapshot: Option<&WorkSpaceSnapshot>,
) -> NeedsYouSnapshot {
    let mut by_session: HashMap<String, ImmediateAttentionItem> = HashMap::new();

    for item in attached_attention {
        let entry = ImmediateAttentionItem {
            session_id: item.session_id.clone(),
            title: clean_title(&item.title, &item.session_id),
            subtitle: clean_subtitle(&item.subtitle, item.kind),
            kind: item.kind,
            active_session: active_session_id == Some(item.session_id.as_str()),
        };
        insert_immediate_entry(&mut by_session, entry, true);
    }

    for catalog_entry in catalog.sessions_needing_attention(attached_session_ids) {
        if let Some(entry) = immediate_from_catalog(&catalog_entry, active_session_id) {
            insert_immediate_entry(&mut by_session, entry, false);
        }
    }

    let mut immediate: Vec<ImmediateAttentionItem> = by_session.into_values().collect();
    immediate.sort_by(|left, right| {
        left.kind
            .rank()
            .cmp(&right.kind.rank())
            .then_with(|| right.active_session.cmp(&left.active_session))
            .then_with(|| left.title.cmp(&right.title))
            .then_with(|| left.session_id.cmp(&right.session_id))
    });

    let work_decisions = work_snapshot
        .map_or_default(work_decisions_for_needs_you)
        .into_iter()
        .map(|item| WorkDecisionItem {
            item_id: item.id,
            space_id: item.space_id,
            state: item.state,
            title: item.title,
            priority: item.priority,
        })
        .collect();

    NeedsYouSnapshot {
        immediate,
        work_decisions,
    }
}

fn insert_immediate_entry(
    map: &mut HashMap<String, ImmediateAttentionItem>,
    candidate: ImmediateAttentionItem,
    prefer_on_tie: bool,
) {
    match map.get_mut(&candidate.session_id) {
        Some(existing) => {
            let candidate_rank = candidate.kind.rank();
            let existing_rank = existing.kind.rank();
            if candidate_rank < existing_rank || (candidate_rank == existing_rank && prefer_on_tie)
            {
                *existing = candidate;
            }
        }
        None => {
            map.insert(candidate.session_id.clone(), candidate);
        }
    }
}

fn immediate_from_catalog(
    entry: &CatalogSessionEntry,
    active_session_id: Option<&str>,
) -> Option<ImmediateAttentionItem> {
    let kind = match entry.pending_attention_kind()? {
        SessionPendingInput::Approval => ImmediateAttentionKind::Approval,
        SessionPendingInput::Question | SessionPendingInput::Other => {
            ImmediateAttentionKind::Question
        }
    };
    let subtitle = match kind {
        ImmediateAttentionKind::Approval => "Waiting for approval".to_owned(),
        ImmediateAttentionKind::Question => entry
            .pending_question_title()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .map_or_else(
                || "Waiting for input".to_owned(),
                |title| format!("Question: {title}"),
            ),
        ImmediateAttentionKind::Failed => "Execution failed".to_owned(),
    };
    Some(ImmediateAttentionItem {
        session_id: entry.session_id.clone(),
        title: clean_title(&entry.title, &entry.session_id),
        subtitle,
        kind,
        active_session: active_session_id == Some(entry.session_id.as_str()),
    })
}

/// Render the compact collapsible `Needs you (N)` section pinned above the
/// sidebar list, split cleanly into `Immediate` and `Work decisions`.
#[must_use]
pub(super) fn render_needs_you_section(
    snapshot: &NeedsYouSnapshot,
    expanded: bool,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let total = snapshot.total_count();
    let is_empty = snapshot.is_empty();
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let header_label = if is_empty {
        "Needs you (0)".to_owned()
    } else {
        format!("Needs you ({total})")
    };
    let chevron = if expanded && !is_empty { "▾" } else { "▸" };
    let toggle_handler = Rc::clone(on_event);

    let header = BaseButton::new("needs-you-toggle")
        .accessibility_label(header_label.clone())
        .aria_expanded(expanded && !is_empty)
        .cursor_pointer()
        .w_full()
        .min_h(px(ROW_MIN_HEIGHT))
        .px_3()
        .py_1()
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| focus_ring_style(style, selection, ring))
        .on_click(move |_, window, cx| {
            toggle_handler(WorkViewEvent::ToggleNeedsYou, window, cx);
        })
        .child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_1()
                        .text_size(tokens.metis.metadata_font_size)
                        .child(Label::new(chevron).text_color(tokens.metis.foreground_secondary))
                        .child(Label::new(header_label).text_color(if is_empty {
                            tokens.projected.muted_foreground
                        } else {
                            tokens.projected.foreground
                        })),
                )
                .when(is_empty, |row| {
                    row.child(
                        div()
                            .id("needs-you-all-clear")
                            .test_support()
                            .text_size(tokens.metis.metadata_font_size)
                            .child(
                                Label::new("All clear")
                                    .text_color(tokens.projected.muted_foreground),
                            ),
                    )
                }),
        );

    let mut container = div()
        .id("needs-you-section")
        .test_support()
        .flex()
        .flex_col()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .bg(tokens.metis.navigation_surface)
        .child(header);

    if expanded && !is_empty {
        let mut body = div()
            .id("needs-you-body")
            .test_support()
            .flex()
            .flex_col()
            .pb_2()
            .gap_1();

        if !snapshot.immediate.is_empty() {
            body = body.child(render_needs_you_immediate_group(
                &snapshot.immediate,
                tokens,
                on_event,
            ));
        }

        if !snapshot.work_decisions.is_empty() {
            body = body.child(render_needs_you_work_group(
                &snapshot.work_decisions,
                tokens,
                on_event,
            ));
        }

        container = container.child(body);
    }

    container.into_any_element()
}

fn render_needs_you_immediate_group(
    items: &[ImmediateAttentionItem],
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let heading = format!("Immediate ({})", items.len());
    div()
        .id("needs-you-immediate-group")
        .test_support()
        .flex()
        .flex_col()
        .child(
            div()
                .px_3()
                .py_1()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(heading).text_color(tokens.projected.muted_foreground)),
        )
        .children(
            items
                .iter()
                .map(|item| render_immediate_attention_row(item, tokens, on_event)),
        )
        .into_any_element()
}

fn render_immediate_attention_row(
    item: &ImmediateAttentionItem,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let session_id = item.session_id.clone();
    let handler = Rc::clone(on_event);
    let badge_text = item.kind.badge_label();
    let a11y_label = format!("{} — {}: {}", badge_text, item.title, item.subtitle);

    BaseButton::new(format!("needs-you-immediate-{}", item.session_id))
        .accessibility_label(a11y_label)
        .selected(item.active_session)
        .cursor_pointer()
        .w_full()
        .min_h(px(ROW_MIN_HEIGHT))
        .px_3()
        .py_1()
        .when(item.active_session, |row| row.bg(selection))
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| focus_ring_style(style, selection, ring))
        .on_click(move |_, window, cx| {
            handler(
                WorkViewEvent::JumpToAttentionSession(session_id.clone()),
                window,
                cx,
            );
        })
        .child(
            div()
                .flex()
                .flex_col()
                .w_full()
                .min_w_0()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(div().flex_1().min_w_0().child(
                            Label::new(item.title.clone()).text_color(tokens.projected.foreground),
                        ))
                        .child(render_inline_tag(
                            badge_text,
                            tokens.metis.status_info,
                            tokens,
                        )),
                )
                .child(div().text_size(tokens.metis.metadata_font_size).child(
                    Label::new(item.subtitle.clone()).text_color(tokens.metis.foreground_secondary),
                )),
        )
        .into_any_element()
}

fn render_needs_you_work_group(
    items: &[WorkDecisionItem],
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let heading = format!("Work decisions ({})", items.len());
    div()
        .id("needs-you-work-group")
        .test_support()
        .flex()
        .flex_col()
        .child(
            div()
                .px_3()
                .py_1()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(heading).text_color(tokens.projected.muted_foreground)),
        )
        .children(
            items
                .iter()
                .map(|item| render_work_decision_row(item, tokens, on_event)),
        )
        .into_any_element()
}

fn render_work_decision_row(
    item: &WorkDecisionItem,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let item_id = item.item_id.clone();
    let handler = Rc::clone(on_event);
    let state_label = work_state_label(&item.state);
    let meta = item.priority.as_deref().map_or_else(
        || item.item_id.clone(),
        |priority| format!("{} · {}", item.item_id, priority.to_ascii_uppercase()),
    );
    let a11y_label = format!("{state_label} — {} ({})", item.title, item.item_id);

    BaseButton::new(format!("needs-you-work-{}", item.item_id))
        .accessibility_label(a11y_label)
        .cursor_pointer()
        .w_full()
        .min_h(px(ROW_MIN_HEIGHT))
        .px_3()
        .py_1()
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| focus_ring_style(style, selection, ring))
        .on_click(move |_, window, cx| {
            handler(WorkViewEvent::OpenWorkItem(item_id.clone()), window, cx);
        })
        .child(
            div()
                .flex()
                .flex_col()
                .w_full()
                .min_w_0()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(div().flex_1().min_w_0().child(
                            Label::new(item.title.clone()).text_color(tokens.projected.foreground),
                        ))
                        .child(render_inline_tag(
                            state_label,
                            work_state_color(&item.state, tokens),
                            tokens,
                        )),
                )
                .child(
                    div()
                        .text_size(tokens.metis.metadata_font_size)
                        .child(Label::new(meta).text_color(tokens.projected.muted_foreground)),
                ),
        )
        .into_any_element()
}

/// Render the compact `Sessions | Work` segmented switch pinned right below
/// the `Needs you` section in the left sidebar.
#[must_use]
pub(super) fn render_sidebar_mode_switch(
    active_mode: SidebarMode,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    div()
        .id("sidebar-mode-switch")
        .test_support()
        .flex()
        .items_center()
        .gap_1()
        .px_2()
        .py_1()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .bg(tokens.metis.navigation_surface)
        .child(render_sidebar_mode_tab(
            "sidebar-mode-sessions",
            "Sessions",
            "Switch sidebar to Sessions",
            SidebarMode::Sessions,
            active_mode == SidebarMode::Sessions,
            tokens,
            on_event,
        ))
        .child(render_sidebar_mode_tab(
            "sidebar-mode-work",
            "Work",
            "Switch sidebar to Work",
            SidebarMode::Work,
            active_mode == SidebarMode::Work,
            tokens,
            on_event,
        ))
        .into_any_element()
}

fn render_sidebar_mode_tab(
    id: &'static str,
    label: &'static str,
    accessibility_label: &'static str,
    mode: SidebarMode,
    selected: bool,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let border = if selected {
        tokens.projected.border
    } else {
        tokens.metis.border_subtle
    };
    let handler = Rc::clone(on_event);

    BaseButton::new(id)
        .accessibility_label(accessibility_label)
        .selected(selected)
        .cursor_pointer()
        .flex_1()
        .min_h(px(MIN_HIT_TARGET))
        .px_2()
        .py_1()
        .rounded(tokens.projected.radius)
        .border_1()
        .border_color(border)
        .when(selected, |tab| tab.bg(selection))
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| focus_ring_style(style, selection, ring))
        .on_click(move |_, window, cx| {
            handler(WorkViewEvent::SelectSidebarMode(mode), window, cx);
        })
        .child(
            div()
                .w_full()
                .flex()
                .items_center()
                .justify_center()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(label).text_color(if selected {
                    tokens.projected.foreground
                } else {
                    tokens.metis.foreground_secondary
                })),
        )
        .into_any_element()
}

/// Render the left sidebar `Work` mode: space picker, status summary strip,
/// optional batches strip, two-level `Goal -> Task` tree, collapsible recent
/// done section, and honest loading/empty/offline states.
#[must_use]
pub(super) fn render_work_sidebar(
    snapshot: &WorkSpaceSnapshot,
    state: &WorkSidebarState,
    scroll_handle: &ScrollHandle,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let tree = build_work_tree(&snapshot.items, state.active_batch_filter.as_deref(), false);
    let visible_batches: Vec<&WorkBatchSummary> = snapshot
        .batches
        .iter()
        .filter(|batch| matches!(batch.state.as_str(), "suggested" | "active"))
        .collect();
    let recent_done: Vec<&WorkItemSummary> = snapshot
        .recent_done
        .iter()
        .filter(|item| {
            state
                .active_batch_filter
                .as_deref()
                .is_none_or(|batch_id| item.batch_id.as_deref() == Some(batch_id))
        })
        .collect();

    let header = render_work_sidebar_header(snapshot, state, tokens, on_event);
    let summary_strip = render_work_counts_strip(&snapshot.counts, tokens);
    let connection_banner = render_work_connection_banner(&snapshot.connection_state, tokens);
    let action_error_banner = state
        .action_error
        .as_deref()
        .filter(|error| !error.trim().is_empty())
        .map(|error| {
            div()
                .id("work-view-sidebar-error")
                .test_support()
                .px_3()
                .py_1()
                .border_b_1()
                .border_color(tokens.metis.border_subtle)
                .bg(tokens.metis.code_surface)
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(error.to_owned()).text_color(tokens.metis.status_info))
                .into_any_element()
        });

    let body_children = render_work_sidebar_body(
        snapshot,
        &tree,
        &visible_batches,
        &recent_done,
        state,
        tokens,
        on_event,
    );

    div()
        .id("work-view-sidebar")
        .test_support()
        .flex_1()
        .min_h_0()
        .flex()
        .flex_col()
        .bg(tokens.metis.navigation_surface)
        .child(header)
        .child(summary_strip)
        .children(connection_banner)
        .children(action_error_banner)
        .child(
            // Single vertical scroll owner for the Work sidebar list (`LAY-01`).
            div()
                .id("work-view-sidebar-list")
                .test_support()
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .track_scroll(scroll_handle)
                .flex()
                .flex_col()
                .children(body_children),
        )
        .into_any_element()
}

fn render_work_sidebar_body(
    snapshot: &WorkSpaceSnapshot,
    tree: &[WorkTreeNode],
    visible_batches: &[&WorkBatchSummary],
    recent_done: &[&WorkItemSummary],
    state: &WorkSidebarState,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> Vec<AnyElement> {
    let mut body_children: Vec<AnyElement> = Vec::new();
    if !visible_batches.is_empty() {
        let writes_disabled =
            state.busy_action || !matches!(snapshot.connection_state, WorkConnectionState::Live);
        body_children.push(render_work_batches_strip(
            visible_batches,
            state,
            writes_disabled,
            tokens,
            on_event,
        ));
    }

    if matches!(
        snapshot.connection_state,
        WorkConnectionState::Idle | WorkConnectionState::Connecting
    ) && snapshot.items.is_empty()
    {
        body_children.push(render_work_sidebar_message(
            "work-view-loading",
            "Loading Work ledger...",
            tokens.metis.foreground_secondary,
            tokens,
        ));
    } else if tree.is_empty() && recent_done.is_empty() {
        let empty_copy = if state.active_batch_filter.is_some() {
            "No active work items in this batch."
        } else if matches!(snapshot.connection_state, WorkConnectionState::Offline(_)) {
            "Work ledger is unavailable while Host is offline."
        } else {
            "No open work items in this space."
        };
        body_children.push(render_work_sidebar_message(
            "work-view-empty",
            empty_copy,
            tokens.projected.muted_foreground,
            tokens,
        ));
    } else {
        body_children.extend(
            tree.iter()
                .map(|node| render_work_tree_node(node, state, tokens, on_event)),
        );
        if !recent_done.is_empty() {
            body_children.push(render_recent_done_section(
                recent_done,
                state,
                tokens,
                on_event,
            ));
        }
    }
    body_children
}

fn render_work_sidebar_header(
    snapshot: &WorkSpaceSnapshot,
    state: &WorkSidebarState,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let refresh_handler = Rc::clone(on_event);
    let space_buttons = build_space_picker_chips(snapshot, state, tokens, on_event);
    let active_space_label = snapshot
        .active_space
        .as_ref()
        .map_or_else(|| "Work".to_owned(), |space| space.name.clone());

    div()
        .id("work-view-sidebar-header")
        .test_support()
        .flex()
        .flex_col()
        .gap_2()
        .px_3()
        .py_2()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .child(
                    div().flex_1().min_w_0().child(
                        Label::new(active_space_label).text_color(tokens.projected.foreground),
                    ),
                )
                .child(
                    Button::new("work-view-refresh")
                        .label("Refresh")
                        .min_h(px(MIN_HIT_TARGET))
                        .disabled(state.busy_action)
                        .on_click(move |_, window, cx| {
                            refresh_handler(WorkViewEvent::RefreshWork, window, cx);
                        }),
                ),
        )
        .child(
            div()
                .id("work-view-space-picker")
                .test_support()
                .flex()
                .flex_wrap()
                .gap_1()
                .children(space_buttons),
        )
        .into_any_element()
}

fn build_space_picker_chips(
    snapshot: &WorkSpaceSnapshot,
    state: &WorkSidebarState,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> Vec<AnyElement> {
    let active_space_id = snapshot
        .active_space
        .as_ref()
        .map(|space| space.id.as_str());
    let active_is_global = snapshot
        .active_space
        .as_ref()
        .is_some_and(|space| space.kind == "global");
    let mut chips = Vec::new();

    if let Some(cwd) = state
        .current_workspace_cwd
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    {
        let current_selected = snapshot
            .active_space
            .as_ref()
            .and_then(|space| space.root_path.as_deref())
            .is_some_and(|root| root == cwd);
        let cwd_owned = cwd.to_owned();
        let handler = Rc::clone(on_event);
        chips.push(render_space_chip(
            "work-view-space-current",
            "Current",
            current_selected,
            tokens,
            move |window, cx| {
                handler(
                    WorkViewEvent::SelectSpace(WorkSpaceTarget {
                        cwd: Some(cwd_owned.clone()),
                        space_id: None,
                        global: false,
                    }),
                    window,
                    cx,
                );
            },
        ));
    }

    for space in snapshot
        .spaces
        .iter()
        .filter(|space| space.kind != "global")
    {
        let selected = active_space_id == Some(space.id.as_str());
        let space_id = space.id.clone();
        let label = if space.name.trim().is_empty() {
            space.id.clone()
        } else {
            space.name.clone()
        };
        let handler = Rc::clone(on_event);
        chips.push(render_space_chip(
            format!("work-view-space-{}", space.id),
            label,
            selected,
            tokens,
            move |window, cx| {
                handler(
                    WorkViewEvent::SelectSpace(WorkSpaceTarget {
                        cwd: None,
                        space_id: Some(space_id.clone()),
                        global: false,
                    }),
                    window,
                    cx,
                );
            },
        ));
    }

    let global_handler = Rc::clone(on_event);
    chips.push(render_space_chip(
        "work-view-space-global",
        "Global",
        active_is_global,
        tokens,
        move |window, cx| {
            global_handler(
                WorkViewEvent::SelectSpace(WorkSpaceTarget {
                    cwd: None,
                    space_id: None,
                    global: true,
                }),
                window,
                cx,
            );
        },
    ));
    chips
}

fn render_space_chip(
    id: impl Into<gpui_kit::SharedString>,
    label: impl Into<String>,
    selected: bool,
    tokens: &ResolvedTokens,
    on_click: impl Fn(&mut Window, &mut App) + 'static,
) -> AnyElement {
    let label_text = label.into();
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let border = if selected {
        tokens.projected.border
    } else {
        tokens.metis.border_subtle
    };

    BaseButton::new(id.into())
        .accessibility_label(format!("Space {label_text}"))
        .selected(selected)
        .cursor_pointer()
        .min_h(px(MIN_HIT_TARGET))
        .px_2()
        .py_1()
        .rounded(tokens.projected.radius)
        .border_1()
        .border_color(border)
        .when(selected, |chip| chip.bg(selection))
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| focus_ring_style(style, selection, ring))
        .on_click(move |_, window, cx| on_click(window, cx))
        .child(div().text_size(tokens.metis.metadata_font_size).child(
            Label::new(label_text).text_color(if selected {
                tokens.projected.foreground
            } else {
                tokens.metis.foreground_secondary
            }),
        ))
        .into_any_element()
}

fn render_work_counts_strip(counts: &WorkCounts, tokens: &ResolvedTokens) -> AnyElement {
    let todo_total = counts.todo_ready.saturating_add(counts.todo_blocked);
    let summary = format!(
        "Review {} · Inbox {} · In progress {} · Todo {}",
        counts.review, counts.inbox, counts.in_progress, todo_total
    );
    div()
        .id("work-view-status-summary")
        .test_support()
        .px_3()
        .py_1()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .text_size(tokens.metis.metadata_font_size)
        .child(Label::new(summary).text_color(tokens.metis.foreground_secondary))
        .into_any_element()
}

fn render_work_connection_banner(
    connection_state: &WorkConnectionState,
    tokens: &ResolvedTokens,
) -> Option<AnyElement> {
    let (id, text) = match connection_state {
        WorkConnectionState::Idle | WorkConnectionState::Live => return None,
        WorkConnectionState::Connecting => (
            "work-view-connecting-banner",
            "Connecting to Work ledger...".to_owned(),
        ),
        WorkConnectionState::Reconnecting => (
            "work-view-reconnecting-banner",
            "Reconnecting to Work ledger...".to_owned(),
        ),
        WorkConnectionState::Offline(reason) => {
            let reason = reason.trim();
            let copy = if reason.is_empty() {
                "Work ledger offline — showing last cached snapshot.".to_owned()
            } else {
                format!("Work ledger offline — {reason}")
            };
            ("work-view-offline-banner", copy)
        }
    };
    Some(
        div()
            .id(id)
            .test_support()
            .px_3()
            .py_2()
            .border_b_1()
            .border_color(tokens.metis.border_subtle)
            .bg(tokens.metis.code_surface)
            .text_size(tokens.metis.metadata_font_size)
            .child(Label::new(text).text_color(tokens.metis.status_info))
            .into_any_element(),
    )
}

fn render_work_batches_strip(
    batches: &[&WorkBatchSummary],
    state: &WorkSidebarState,
    writes_disabled: bool,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let mut header = div()
        .flex()
        .items_center()
        .justify_between()
        .gap_2()
        .px_3()
        .py_1()
        .text_size(tokens.metis.metadata_font_size)
        .child(Label::new("Batches").text_color(tokens.projected.muted_foreground));

    if state.active_batch_filter.is_some() {
        let clear_handler = Rc::clone(on_event);
        header = header.child(
            Button::new("work-view-batch-clear")
                .label("All items")
                .min_h(px(MIN_HIT_TARGET))
                .on_click(move |_, window, cx| {
                    clear_handler(WorkViewEvent::SelectBatchFilter(None), window, cx);
                }),
        );
    }

    div()
        .id("work-view-batches")
        .test_support()
        .flex()
        .flex_col()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .child(header)
        .children(
            batches.iter().map(|batch| {
                render_work_batch_row(batch, state, writes_disabled, tokens, on_event)
            }),
        )
        .into_any_element()
}

fn render_work_batch_row(
    batch: &WorkBatchSummary,
    state: &WorkSidebarState,
    writes_disabled: bool,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    if batch.state == "suggested" {
        return render_suggested_batch_row(batch, writes_disabled, tokens, on_event);
    }
    render_active_batch_row(batch, state, tokens, on_event)
}

fn render_suggested_batch_row(
    batch: &WorkBatchSummary,
    writes_disabled: bool,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let item_count = if batch.suggested_item_ids.is_empty() {
        batch.item_ids.len()
    } else {
        batch.suggested_item_ids.len()
    };
    let subtitle = format!(
        "{} · {} item(s)",
        work_batch_label(&batch.state),
        item_count
    );
    let accept_id = batch.id.clone();
    let dismiss_id = batch.id.clone();
    let accept_handler = Rc::clone(on_event);
    let dismiss_handler = Rc::clone(on_event);

    div()
        .id(format!("work-view-batch-{}", batch.id))
        .test_support()
        .flex()
        .flex_col()
        .gap_1()
        .px_3()
        .py_2()
        .border_t_1()
        .border_color(tokens.metis.border_subtle)
        .child(Label::new(batch.title.clone()).text_color(tokens.projected.foreground))
        .child(
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(subtitle).text_color(tokens.metis.foreground_secondary)),
        )
        .child(
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(
                    Button::new(format!("work-view-batch-accept-{}", batch.id))
                        .label("Accept")
                        .primary()
                        .min_h(px(MIN_HIT_TARGET))
                        .disabled(writes_disabled)
                        .on_click(move |_, window, cx| {
                            accept_handler(
                                WorkViewEvent::OwnerAction(WorkOwnerAction::AcceptBatch {
                                    batch_id: accept_id.clone(),
                                }),
                                window,
                                cx,
                            );
                        }),
                )
                .child(
                    Button::new(format!("work-view-batch-dismiss-{}", batch.id))
                        .label("Dismiss")
                        .min_h(px(MIN_HIT_TARGET))
                        .disabled(writes_disabled)
                        .on_click(move |_, window, cx| {
                            dismiss_handler(
                                WorkViewEvent::OwnerAction(WorkOwnerAction::DismissBatch {
                                    batch_id: dismiss_id.clone(),
                                }),
                                window,
                                cx,
                            );
                        }),
                ),
        )
        .into_any_element()
}

fn render_active_batch_row(
    batch: &WorkBatchSummary,
    state: &WorkSidebarState,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let is_filtered = state.active_batch_filter.as_deref() == Some(batch.id.as_str());
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let toggle_filter = (!is_filtered).then(|| batch.id.clone());
    let filter_handler = Rc::clone(on_event);

    BaseButton::new(format!("work-view-batch-{}", batch.id))
        .accessibility_label(format!("Filter by batch {}", batch.title))
        .selected(is_filtered)
        .cursor_pointer()
        .w_full()
        .min_h(px(ROW_MIN_HEIGHT))
        .px_3()
        .py_1()
        .when(is_filtered, |row| row.bg(selection))
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| focus_ring_style(style, selection, ring))
        .on_click(move |_, window, cx| {
            filter_handler(
                WorkViewEvent::SelectBatchFilter(toggle_filter.clone()),
                window,
                cx,
            );
        })
        .child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .child(
                    div().flex_1().min_w_0().child(
                        Label::new(batch.title.clone()).text_color(tokens.projected.foreground),
                    ),
                )
                .child(
                    div().text_size(tokens.metis.metadata_font_size).child(
                        Label::new(if is_filtered { "Filtered" } else { "Active" })
                            .text_color(tokens.metis.status_info),
                    ),
                ),
        )
        .into_any_element()
}

fn render_work_tree_node(
    node: &WorkTreeNode,
    state: &WorkSidebarState,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let mut rows = vec![render_work_item_row(
        &node.item, false, state, tokens, on_event,
    )];
    for child in &node.children {
        rows.push(render_work_item_row(child, true, state, tokens, on_event));
    }
    div()
        .id(format!("work-view-node-{}", node.item.id))
        .test_support()
        .flex()
        .flex_col()
        .children(rows)
        .into_any_element()
}

fn render_work_item_row(
    item: &WorkItemSummary,
    indented: bool,
    state: &WorkSidebarState,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let selected = state.selected_item_id.as_deref() == Some(item.id.as_str());
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let item_id = item.id.clone();
    let handler = Rc::clone(on_event);
    let status_tag = work_item_status_tag(item);
    let mut meta_parts = vec![item.id.clone()];
    if item.is_goal() && item.child_count > 0 {
        meta_parts.push(format!(
            "{}/{} done",
            item.child_done_count, item.child_count
        ));
    }
    if let Some(priority) = item.priority.as_deref().filter(|p| !p.trim().is_empty()) {
        meta_parts.push(priority.to_ascii_uppercase());
    }
    if !item.blocked_by.is_empty() && item.state == "todo" {
        meta_parts.push(format!("Blocked ({})", item.blocked_by.len()));
    }
    let meta = meta_parts.join(" · ");
    let a11y_label = format!("{status_tag} — {} ({})", item.title, item.id);

    BaseButton::new(format!("work-view-item-{}", item.id))
        .accessibility_label(a11y_label)
        .selected(selected)
        .cursor_pointer()
        .w_full()
        .min_h(px(ROW_MIN_HEIGHT))
        .px_3()
        .py_1()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .when(selected, |row| row.bg(selection))
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| focus_ring_style(style, selection, ring))
        .on_click(move |_, window, cx| {
            handler(WorkViewEvent::OpenWorkItem(item_id.clone()), window, cx);
        })
        .child(
            div()
                .flex()
                .items_start()
                .gap_2()
                .w_full()
                .min_w_0()
                .when(indented, |inner| inner.pl(px(CHILD_INDENT_WIDTH)))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap_2()
                                .child(div().flex_1().min_w_0().child(
                                    Label::new(item.title.clone()).text_color(
                                        if item.is_terminal_state() {
                                            tokens.metis.foreground_secondary
                                        } else {
                                            tokens.projected.foreground
                                        },
                                    ),
                                ))
                                .child(render_inline_tag(
                                    status_tag,
                                    work_state_color(&item.state, tokens),
                                    tokens,
                                )),
                        )
                        .child(
                            div().text_size(tokens.metis.metadata_font_size).child(
                                Label::new(meta).text_color(tokens.projected.muted_foreground),
                            ),
                        ),
                ),
        )
        .into_any_element()
}

fn render_recent_done_section(
    items: &[&WorkItemSummary],
    state: &WorkSidebarState,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let chevron = if state.show_done { "▾" } else { "▸" };
    let heading = format!("Recent done ({})", items.len());
    let toggle_handler = Rc::clone(on_event);

    let toggle = BaseButton::new("work-view-recent-done-toggle")
        .accessibility_label(heading.clone())
        .aria_expanded(state.show_done)
        .cursor_pointer()
        .w_full()
        .min_h(px(ROW_MIN_HEIGHT))
        .px_3()
        .py_1()
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| focus_ring_style(style, selection, ring))
        .on_click(move |_, window, cx| {
            toggle_handler(WorkViewEvent::ToggleShowDone, window, cx);
        })
        .child(
            div()
                .flex()
                .items_center()
                .gap_1()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(chevron).text_color(tokens.projected.muted_foreground))
                .child(Label::new(heading).text_color(tokens.projected.muted_foreground)),
        );

    let mut container = div()
        .id("work-view-recent-done")
        .test_support()
        .flex()
        .flex_col()
        .child(toggle);

    if state.show_done {
        container = container.children(
            items
                .iter()
                .map(|item| render_work_item_row(item, false, state, tokens, on_event)),
        );
    }

    container.into_any_element()
}

fn render_work_sidebar_message(
    id: &'static str,
    copy: &str,
    color: Hsla,
    tokens: &ResolvedTokens,
) -> AnyElement {
    div()
        .id(id)
        .test_support()
        .px_3()
        .py_4()
        .text_size(tokens.metis.metadata_font_size)
        .child(Label::new(copy.to_owned()).text_color(color))
        .into_any_element()
}

/// Render the 800px document-flow Main Pane for `MainView::WorkItem`:
/// back-to-session navigation, header badges, contextual Owner action bar,
/// and the four flat document sections (`Intent`, `Plan`, `Handoff`, `Delivery`).
#[must_use]
pub(super) fn render_work_item_detail(
    detail: Option<&WorkItemDetail>,
    space_root: Option<&str>,
    state: &WorkDetailState,
    scroll_handle: &ScrollHandle,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let back_handler = Rc::clone(on_event);
    let top_bar = div()
        .id("work-view-detail-header")
        .test_support()
        .flex()
        .items_center()
        .justify_between()
        .gap_2()
        .px_4()
        .py_2()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .bg(tokens.projected.background)
        .child(
            Button::new("work-view-back-to-session")
                .label("Back to session")
                .min_h(px(MIN_HIT_TARGET))
                .on_click(move |_, window, cx| {
                    back_handler(WorkViewEvent::ReturnToSession, window, cx);
                }),
        )
        .child(div().text_size(tokens.metis.metadata_font_size).child(
            Label::new(state.item_id.clone()).text_color(tokens.projected.muted_foreground),
        ));

    let content = match detail {
        Some(detail) => render_work_detail_document(detail, space_root, state, tokens, on_event),
        None if state.loading => div()
            .id("work-view-detail-loading")
            .test_support()
            .py_6()
            .child(
                Label::new(format!("Loading work item {}...", state.item_id))
                    .text_color(tokens.metis.foreground_secondary),
            )
            .into_any_element(),
        None => {
            let message = state.error.as_deref().map_or_else(
                || format!("Work item {} is not loaded.", state.item_id),
                |error| format!("Could not load {}: {error}", state.item_id),
            );
            div()
                .id("work-view-detail-error")
                .test_support()
                .py_6()
                .child(Label::new(message).text_color(tokens.metis.status_info))
                .into_any_element()
        }
    };

    div()
        .id("work-view-detail")
        .test_support()
        .flex_1()
        .min_h_0()
        .min_w_0()
        .flex()
        .flex_col()
        .bg(tokens.projected.background)
        .child(top_bar)
        .child(
            // Single vertical scroll owner for the Work detail document (`LAY-01`).
            div()
                .id("work-view-detail-scroll")
                .test_support()
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .track_scroll(scroll_handle)
                .flex()
                .justify_center()
                .px_4()
                .py_4()
                .child(
                    div()
                        .id("work-view-detail-track")
                        .test_support()
                        .w_full()
                        .max_w(px(WORK_DETAIL_MAX_WIDTH))
                        .flex()
                        .flex_col()
                        .gap_4()
                        .child(content),
                ),
        )
        .into_any_element()
}

fn render_work_detail_document(
    detail: &WorkItemDetail,
    space_root: Option<&str>,
    state: &WorkDetailState,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let mut document = div()
        .id("work-view-detail-document")
        .test_support()
        .flex()
        .flex_col()
        .gap_4()
        .child(render_work_detail_header(
            detail, space_root, state, tokens, on_event,
        ))
        .child(render_intent_section(detail, tokens, on_event))
        .child(render_plan_section(detail.plan.as_ref(), tokens))
        .child(render_handoff_section(&detail.handoffs, tokens))
        .child(render_delivery_section(
            &detail.summary.id,
            &detail.deliveries,
            state.artifact_preview.as_ref(),
            tokens,
            on_event,
        ));

    if !detail.children.is_empty() {
        document = document.child(render_goal_children_section(
            &detail.children,
            tokens,
            on_event,
        ));
    }

    document.into_any_element()
}

fn build_work_detail_badges(summary: &WorkItemSummary, tokens: &ResolvedTokens) -> Vec<AnyElement> {
    let mut badges: Vec<AnyElement> = vec![
        render_inline_tag(&summary.id, tokens.projected.muted_foreground, tokens),
        render_inline_tag(
            work_item_status_tag(summary),
            work_state_color(&summary.state, tokens),
            tokens,
        ),
        render_inline_tag(
            work_kind_label(&summary.kind),
            tokens.metis.foreground_secondary,
            tokens,
        ),
    ];
    if let Some(priority) = summary.priority.as_deref().filter(|p| !p.trim().is_empty()) {
        badges.push(render_inline_tag(
            priority.to_ascii_uppercase(),
            tokens.metis.status_info,
            tokens,
        ));
    }
    if !summary.review_policy.trim().is_empty() {
        badges.push(render_inline_tag(
            format!("Review: {}", summary.review_policy),
            tokens.metis.foreground_secondary,
            tokens,
        ));
    }
    if let Some(batch_id) = summary.batch_id.as_deref().filter(|b| !b.trim().is_empty()) {
        badges.push(render_inline_tag(
            format!("Batch: {batch_id}"),
            tokens.metis.foreground_secondary,
            tokens,
        ));
    }
    badges
}

fn render_work_detail_header(
    detail: &WorkItemDetail,
    space_root: Option<&str>,
    state: &WorkDetailState,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let summary = &detail.summary;
    let badges = build_work_detail_badges(summary, tokens);
    let action_bar = render_work_detail_actions(detail, space_root, state, tokens, on_event);

    div()
        .flex()
        .flex_col()
        .gap_2()
        .pb_3()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .child(
            div()
                .id("work-view-detail-title")
                .test_support()
                .child(Label::new(summary.title.clone()).text_color(tokens.projected.foreground)),
        )
        .child(
            div()
                .id("work-view-detail-badges")
                .test_support()
                .flex()
                .flex_wrap()
                .items_center()
                .gap_2()
                .children(badges),
        )
        .children(
            detail
                .state_reason
                .as_deref()
                .filter(|r| !r.trim().is_empty())
                .map(|reason| {
                    div().text_size(tokens.metis.metadata_font_size).child(
                        Label::new(format!("State note: {reason}"))
                            .text_color(tokens.metis.foreground_secondary),
                    )
                }),
        )
        .child(action_bar)
        .children(
            state
                .error
                .as_deref()
                .filter(|error| !error.trim().is_empty())
                .map(|error| {
                    div()
                        .id("work-view-action-error")
                        .test_support()
                        .px_3()
                        .py_2()
                        .rounded(tokens.projected.radius)
                        .border_1()
                        .border_color(tokens.metis.border_subtle)
                        .bg(tokens.metis.code_surface)
                        .text_size(tokens.metis.metadata_font_size)
                        .child(Label::new(error.to_owned()).text_color(tokens.metis.status_info))
                }),
        )
        .into_any_element()
}

fn render_work_detail_actions(
    detail: &WorkItemDetail,
    space_root: Option<&str>,
    state: &WorkDetailState,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let mut actions = build_state_owner_actions(
        &detail.summary,
        state.busy_action || state.writes_disabled,
        on_event,
    );
    actions.extend(build_session_launch_actions(detail, space_root, on_event));

    div()
        .id("work-view-detail-actions")
        .test_support()
        .flex()
        .flex_wrap()
        .items_center()
        .gap_2()
        .pt_1()
        .children(actions)
        .when(state.busy_action, |bar| {
            bar.child(
                div()
                    .text_size(tokens.metis.metadata_font_size)
                    .child(Label::new("Updating...").text_color(tokens.projected.muted_foreground)),
            )
        })
        .into_any_element()
}

fn build_state_owner_actions(
    summary: &WorkItemSummary,
    busy_action: bool,
    on_event: &WorkEventHandler,
) -> Vec<AnyElement> {
    let item_id = &summary.id;
    match summary.state.as_str() {
        "inbox" => vec![
            owner_action_button(
                "work-view-action-approve",
                "Approve",
                true,
                busy_action,
                WorkOwnerAction::Approve {
                    item_id: item_id.clone(),
                    reason: None,
                },
                on_event,
            ),
            owner_action_button(
                "work-view-action-defer",
                "Defer",
                false,
                busy_action,
                WorkOwnerAction::Defer {
                    item_id: item_id.clone(),
                    reason: None,
                },
                on_event,
            ),
            owner_action_button(
                "work-view-action-drop",
                "Drop",
                false,
                busy_action,
                WorkOwnerAction::Drop {
                    item_id: item_id.clone(),
                    reason: None,
                },
                on_event,
            ),
        ],
        "review" => vec![
            owner_action_button(
                "work-view-action-review-approve",
                "Review approve",
                true,
                busy_action,
                WorkOwnerAction::Review {
                    item_id: item_id.clone(),
                    approve: true,
                    note: None,
                },
                on_event,
            ),
            owner_action_button(
                "work-view-action-request-changes",
                "Request changes",
                false,
                busy_action,
                WorkOwnerAction::Review {
                    item_id: item_id.clone(),
                    approve: false,
                    note: Some("Requested changes from Workbench".to_owned()),
                },
                on_event,
            ),
        ],
        "done" | "deferred" | "dropped" => vec![owner_action_button(
            "work-view-action-reopen",
            "Reopen",
            false,
            busy_action,
            WorkOwnerAction::Reopen {
                item_id: item_id.clone(),
                reason: "Reopened from Workbench".to_owned(),
            },
            on_event,
        )],
        _ => Vec::new(),
    }
}

fn owner_action_button(
    id: &'static str,
    label: &'static str,
    primary: bool,
    busy_action: bool,
    action: WorkOwnerAction,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let handler = Rc::clone(on_event);
    let mut button = Button::new(id)
        .label(label)
        .min_h(px(MIN_HIT_TARGET))
        .disabled(busy_action)
        .on_click(move |_, window, cx| {
            handler(WorkViewEvent::OwnerAction(action.clone()), window, cx);
        });
    if primary {
        button = button.primary();
    }
    button.into_any_element()
}

fn build_session_launch_actions(
    detail: &WorkItemDetail,
    space_root: Option<&str>,
    on_event: &WorkEventHandler,
) -> Vec<AnyElement> {
    let summary = &detail.summary;
    let bound_session = summary.lease_session_id.clone().or_else(|| {
        detail
            .handoffs
            .iter()
            .rev()
            .find_map(|handoff| handoff.session_id.clone())
    });
    let session_label = if bound_session.is_some() {
        "Resume session"
    } else {
        "Open session"
    };
    let open_item_id = summary.id.clone();
    let open_space_root = space_root.map(str::to_owned);
    let open_handler = Rc::clone(on_event);

    let investigate_id = summary.id.clone();
    let investigate_title = summary.title.clone();
    let investigate_root = space_root.map(str::to_owned);
    let investigate_handler = Rc::clone(on_event);

    vec![
        Button::new("work-view-action-session")
            .label(session_label)
            .min_h(px(MIN_HIT_TARGET))
            .on_click(move |_, window, cx| {
                open_handler(
                    WorkViewEvent::OpenOrResumeSession {
                        item_id: open_item_id.clone(),
                        session_id: bound_session.clone(),
                        space_root: open_space_root.clone(),
                    },
                    window,
                    cx,
                );
            })
            .into_any_element(),
        Button::new("work-view-action-investigate")
            .label("Start investigation")
            .min_h(px(MIN_HIT_TARGET))
            .on_click(move |_, window, cx| {
                investigate_handler(
                    WorkViewEvent::StartInvestigation {
                        item_id: investigate_id.clone(),
                        title: investigate_title.clone(),
                        space_root: investigate_root.clone(),
                    },
                    window,
                    cx,
                );
            })
            .into_any_element(),
    ]
}

fn render_intent_section(
    detail: &WorkItemDetail,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let mut rows: Vec<AnyElement> = Vec::new();
    if !detail.why.trim().is_empty() {
        rows.push(render_labeled_paragraph("Why", &detail.why, tokens));
    }
    if !detail.goal.trim().is_empty() {
        rows.push(render_labeled_paragraph("Goal", &detail.goal, tokens));
    }
    if !detail.refs.is_empty() {
        rows.push(render_refs_list(&detail.refs, tokens));
    }
    if !detail.depends_on.is_empty() {
        rows.push(render_item_link_row(
            "Depends on",
            &detail.depends_on,
            tokens,
            on_event,
        ));
    }
    if !detail.related_to.is_empty() {
        rows.push(render_item_link_row(
            "Related to",
            &detail.related_to,
            tokens,
            on_event,
        ));
    }
    if rows.is_empty() {
        rows.push(
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(
                    Label::new("No intent details recorded.")
                        .text_color(tokens.projected.muted_foreground),
                )
                .into_any_element(),
        );
    }

    render_document_section("work-view-section-intent", "Intent", rows, tokens)
}

fn render_plan_section(plan: Option<&WorkPlanView>, tokens: &ResolvedTokens) -> AnyElement {
    let Some(plan) = plan else {
        return render_document_section(
            "work-view-section-plan",
            "Plan",
            vec![
                div()
                    .text_size(tokens.metis.metadata_font_size)
                    .child(
                        Label::new("No execution plan recorded yet.")
                            .text_color(tokens.projected.muted_foreground),
                    )
                    .into_any_element(),
            ],
            tokens,
        );
    };

    let mut rows: Vec<AnyElement> = Vec::new();
    if let Some(scale) = plan
        .estimated_scale
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    {
        rows.push(render_labeled_paragraph("Estimated scale", scale, tokens));
    }
    if !plan.scope.is_empty() {
        rows.push(render_labeled_paragraph(
            "Expected scope",
            &plan.scope.join(", "),
            tokens,
        ));
    }
    if !plan.steps.is_empty() {
        let step_rows = plan.steps.iter().map(|(text, done)| {
            let marker = if *done { "[x]" } else { "[ ]" };
            div()
                .flex()
                .items_start()
                .gap_2()
                .child(div().text_size(tokens.metis.metadata_font_size).child(
                    Label::new(marker).text_color(if *done {
                        tokens.metis.status_info
                    } else {
                        tokens.projected.muted_foreground
                    }),
                ))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(Label::new(text.clone()).text_color(tokens.projected.foreground)),
                )
                .into_any_element()
        });
        rows.push(
            div()
                .flex()
                .flex_col()
                .gap_1()
                .children(step_rows)
                .into_any_element(),
        );
    }
    if let Some(verification) = plan
        .verification_summary
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    {
        let label = plan
            .verification_kind
            .as_deref()
            .filter(|kind| !kind.trim().is_empty())
            .map_or_else(
                || "Verification".to_owned(),
                |kind| format!("Verification ({kind})"),
            );
        rows.push(render_labeled_paragraph(&label, verification, tokens));
    }

    render_document_section("work-view-section-plan", "Plan", rows, tokens)
}

fn render_handoff_section(handoffs: &[WorkHandoffView], tokens: &ResolvedTokens) -> AnyElement {
    let rows: Vec<AnyElement> = if handoffs.is_empty() {
        vec![
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(
                    Label::new("No handoffs recorded yet.")
                        .text_color(tokens.projected.muted_foreground),
                )
                .into_any_element(),
        ]
    } else {
        handoffs
            .iter()
            .rev()
            .map(|handoff| render_handoff_entry(handoff, tokens))
            .collect()
    };

    render_document_section("work-view-section-handoff", "Handoff", rows, tokens)
}

fn render_handoff_entry(handoff: &WorkHandoffView, tokens: &ResolvedTokens) -> AnyElement {
    let kind_label = if handoff.kind == "turn_trace" {
        "Turn trace"
    } else {
        "Handoff"
    };
    let mut meta = vec![kind_label.to_owned(), handoff.actor.clone()];
    if !handoff.created_at.trim().is_empty() {
        meta.push(handoff.created_at.clone());
    }
    let mut entry = div()
        .id(format!("work-view-handoff-{}", handoff.id))
        .test_support()
        .flex()
        .flex_col()
        .gap_1()
        .py_2()
        .border_t_1()
        .border_color(tokens.metis.border_subtle)
        .child(
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(meta.join(" · ")).text_color(tokens.projected.muted_foreground)),
        )
        .child(Label::new(handoff.summary.clone()).text_color(tokens.projected.foreground));

    if !handoff.decisions.is_empty() {
        entry = entry.child(render_labeled_paragraph(
            "Decisions",
            &handoff.decisions.join("; "),
            tokens,
        ));
    }
    if !handoff.pitfalls.is_empty() {
        entry = entry.child(render_labeled_paragraph(
            "Pitfalls",
            &handoff.pitfalls.join("; "),
            tokens,
        ));
    }
    if let Some(next_step) = handoff
        .next_step
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    {
        entry = entry.child(render_labeled_paragraph("Next step", next_step, tokens));
    }
    if !handoff.changed_paths.is_empty() {
        entry = entry.child(render_labeled_paragraph(
            "Changed paths",
            &handoff.changed_paths.join(", "),
            tokens,
        ));
    }
    entry.into_any_element()
}

fn render_delivery_section(
    item_id: &str,
    deliveries: &[WorkDeliveryView],
    artifact_preview: Option<&WorkArtifactPreview>,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let mut rows: Vec<AnyElement> = if deliveries.is_empty() {
        vec![
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(
                    Label::new("No deliveries submitted yet.")
                        .text_color(tokens.projected.muted_foreground),
                )
                .into_any_element(),
        ]
    } else {
        deliveries
            .iter()
            .rev()
            .map(|delivery| render_delivery_entry(item_id, delivery, tokens, on_event))
            .collect()
    };

    if let Some(preview) = artifact_preview
        && preview.item_id == item_id
    {
        rows.push(render_artifact_preview(preview, tokens));
    }

    render_document_section("work-view-section-delivery", "Delivery", rows, tokens)
}

fn render_delivery_entry(
    item_id: &str,
    delivery: &WorkDeliveryView,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let mut meta = vec![delivery.status.clone()];
    if let Some(status) = delivery
        .verification_status
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    {
        meta.push(format!("Verification: {status}"));
    }
    if !delivery.created_at.trim().is_empty() {
        meta.push(delivery.created_at.clone());
    }

    let mut entry = div()
        .id(format!("work-view-delivery-{}", delivery.id))
        .test_support()
        .flex()
        .flex_col()
        .gap_2()
        .py_2()
        .border_t_1()
        .border_color(tokens.metis.border_subtle)
        .child(
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(meta.join(" · ")).text_color(tokens.projected.muted_foreground)),
        )
        .child(Label::new(delivery.summary.clone()).text_color(tokens.projected.foreground));

    if !delivery.how_to_experience.trim().is_empty() {
        entry =
            entry.child(
                div()
                    .id(format!("work-view-how-to-experience-{}", delivery.id))
                    .test_support()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .px_3()
                    .py_2()
                    .rounded(tokens.projected.radius)
                    .bg(tokens.metis.diff_addition_surface)
                    .border_1()
                    .border_color(tokens.metis.border_subtle)
                    .child(div().text_size(tokens.metis.metadata_font_size).child(
                        Label::new("How to experience").text_color(tokens.metis.status_info),
                    ))
                    .child(
                        Label::new(delivery.how_to_experience.clone())
                            .text_color(tokens.projected.foreground),
                    ),
            );
    }

    if let Some(summary) = delivery
        .verification_summary
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    {
        entry = entry.child(render_labeled_paragraph("Verification", summary, tokens));
    }

    if !delivery.artifacts.is_empty() {
        entry = entry.child(render_artifact_list(
            item_id,
            &delivery.artifacts,
            tokens,
            on_event,
        ));
    }

    entry.into_any_element()
}

fn render_artifact_list(
    item_id: &str,
    artifacts: &[WorkArtifactView],
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;

    div()
        .flex()
        .flex_col()
        .gap_1()
        .child(
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new("Artifacts").text_color(tokens.projected.muted_foreground)),
        )
        .children(artifacts.iter().map(|artifact| {
            let open_item_id = item_id.to_owned();
            let open_artifact_id = artifact.id.clone();
            let handler = Rc::clone(on_event);
            let meta = format!(
                "{} · {}",
                artifact.mime_type,
                format_byte_size(artifact.bytes)
            );
            BaseButton::new(format!("work-view-artifact-{}", artifact.id))
                .accessibility_label(format!("Open artifact {}", artifact.name))
                .cursor_pointer()
                .w_full()
                .min_h(px(MIN_HIT_TARGET))
                .px_2()
                .py_1()
                .rounded(tokens.projected.radius)
                .hover(move |style| style.bg(selection))
                .focus_visible(move |style| focus_ring_style(style, selection, ring))
                .on_click(move |_, window, cx| {
                    handler(
                        WorkViewEvent::OpenArtifact {
                            item_id: open_item_id.clone(),
                            artifact_id: open_artifact_id.clone(),
                        },
                        window,
                        cx,
                    );
                })
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            Label::new(artifact.name.clone())
                                .text_color(tokens.projected.foreground),
                        )
                        .child(
                            div().text_size(tokens.metis.metadata_font_size).child(
                                Label::new(meta).text_color(tokens.projected.muted_foreground),
                            ),
                        ),
                )
                .into_any_element()
        }))
        .into_any_element()
}

fn render_artifact_preview(preview: &WorkArtifactPreview, tokens: &ResolvedTokens) -> AnyElement {
    let header = format!(
        "Artifact preview · {} ({})",
        preview.name, preview.mime_type
    );
    let body = if preview.loading {
        Label::new("Loading artifact...").text_color(tokens.metis.foreground_secondary)
    } else if let Some(error) = preview.error.as_deref() {
        Label::new(format!("Could not read artifact: {error}")).text_color(tokens.metis.status_info)
    } else if let Some(content) = preview.content.as_deref() {
        Label::new(content.to_owned()).text_color(tokens.projected.foreground)
    } else {
        Label::new("No text preview available for this artifact.")
            .text_color(tokens.projected.muted_foreground)
    };

    div()
        .id(format!(
            "work-view-artifact-preview-{}",
            preview.artifact_id
        ))
        .test_support()
        .flex()
        .flex_col()
        .gap_1()
        .px_3()
        .py_2()
        .rounded(tokens.projected.radius)
        .bg(tokens.metis.code_surface)
        .border_1()
        .border_color(tokens.metis.border_subtle)
        .child(
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(header).text_color(tokens.projected.muted_foreground)),
        )
        .child(
            div()
                .id(format!(
                    "work-view-artifact-preview-body-{}",
                    preview.artifact_id
                ))
                .text_size(tokens.projected.mono_font_size)
                .child(body),
        )
        .into_any_element()
}

fn render_goal_children_section(
    children: &[WorkItemSummary],
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let rows = children
        .iter()
        .map(|child| {
            let child_id = child.id.clone();
            let handler = Rc::clone(on_event);
            let status_tag = work_item_status_tag(child);
            BaseButton::new(format!("work-view-child-{}", child.id))
                .accessibility_label(format!("{status_tag} — {}", child.title))
                .cursor_pointer()
                .w_full()
                .min_h(px(ROW_MIN_HEIGHT))
                .px_2()
                .py_1()
                .rounded(tokens.projected.radius)
                .hover(move |style| style.bg(selection))
                .focus_visible(move |style| focus_ring_style(style, selection, ring))
                .on_click(move |_, window, cx| {
                    handler(WorkViewEvent::OpenWorkItem(child_id.clone()), window, cx);
                })
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .child(
                            Label::new(format!("{} · {}", child.id, child.title))
                                .text_color(tokens.projected.foreground),
                        )
                        .child(render_inline_tag(
                            status_tag,
                            work_state_color(&child.state, tokens),
                            tokens,
                        )),
                )
                .into_any_element()
        })
        .collect();

    render_document_section("work-view-section-children", "Tasks", rows, tokens)
}

fn render_document_section(
    id: &'static str,
    title: &'static str,
    children: Vec<AnyElement>,
    tokens: &ResolvedTokens,
) -> AnyElement {
    div()
        .id(id)
        .test_support()
        .flex()
        .flex_col()
        .gap_2()
        .pb_3()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .child(
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(title).text_color(tokens.projected.muted_foreground)),
        )
        .children(children)
        .into_any_element()
}

fn render_labeled_paragraph(label: &str, body: &str, tokens: &ResolvedTokens) -> AnyElement {
    div()
        .flex()
        .flex_col()
        .gap_1()
        .child(
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(label.to_owned()).text_color(tokens.projected.muted_foreground)),
        )
        .child(Label::new(body.to_owned()).text_color(tokens.projected.foreground))
        .into_any_element()
}

fn render_refs_list(refs: &[WorkItemRef], tokens: &ResolvedTokens) -> AnyElement {
    let rows = refs.iter().map(|reference| {
        let text = reference.label.as_deref().map_or_else(
            || format!("{}: {}", reference.kind, reference.target),
            |label| format!("{}: {} ({label})", reference.kind, reference.target),
        );
        div()
            .text_size(tokens.metis.metadata_font_size)
            .child(Label::new(text).text_color(tokens.metis.foreground_secondary))
            .into_any_element()
    });
    div()
        .flex()
        .flex_col()
        .gap_1()
        .child(
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new("References").text_color(tokens.projected.muted_foreground)),
        )
        .children(rows)
        .into_any_element()
}

fn render_item_link_row(
    label: &str,
    ids: &[String],
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    div()
        .flex()
        .flex_col()
        .gap_1()
        .child(
            div()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(label.to_owned()).text_color(tokens.projected.muted_foreground)),
        )
        .child(
            div()
                .flex()
                .flex_wrap()
                .gap_1()
                .children(ids.iter().map(|target_id| {
                    let item_id = target_id.clone();
                    let handler = Rc::clone(on_event);
                    BaseButton::new(format!("work-view-link-{label}-{target_id}"))
                        .accessibility_label(format!("Open work item {target_id}"))
                        .cursor_pointer()
                        .min_h(px(MIN_HIT_TARGET))
                        .px_2()
                        .py_1()
                        .rounded(tokens.projected.radius)
                        .border_1()
                        .border_color(tokens.metis.border_subtle)
                        .hover(move |style| style.bg(selection))
                        .focus_visible(move |style| focus_ring_style(style, selection, ring))
                        .on_click(move |_, window, cx| {
                            handler(WorkViewEvent::OpenWorkItem(item_id.clone()), window, cx);
                        })
                        .child(div().text_size(tokens.metis.metadata_font_size).child(
                            Label::new(target_id.clone()).text_color(tokens.metis.status_info),
                        ))
                        .into_any_element()
                })),
        )
        .into_any_element()
}

/// Render a single-line pill for `session-header` when the active session is
/// bound to an `in_progress` Work item. Clicking opens `MainView::WorkItem`.
#[must_use]
pub(super) fn render_bound_work_pill(
    item: &WorkItemSummary,
    tokens: &ResolvedTokens,
    on_event: &WorkEventHandler,
) -> AnyElement {
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let item_id = item.id.clone();
    let handler = Rc::clone(on_event);
    let label = format!("Work · {} · {}", item.id, item.title);

    BaseButton::new(format!("work-view-bound-pill-{}", item.id))
        .accessibility_label(format!("Open bound work item {} {}", item.id, item.title))
        .cursor_pointer()
        .min_h(px(MIN_HIT_TARGET))
        .px_2()
        .py_1()
        .rounded(tokens.projected.radius)
        .border_1()
        .border_color(tokens.metis.border_subtle)
        .bg(tokens.metis.code_surface)
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| focus_ring_style(style, selection, ring))
        .on_click(move |_, window, cx| {
            handler(WorkViewEvent::OpenWorkItem(item_id.clone()), window, cx);
        })
        .child(
            div()
                .flex()
                .items_center()
                .gap_1()
                .text_size(tokens.metis.metadata_font_size)
                .child(Label::new(label).text_color(tokens.metis.status_info)),
        )
        .into_any_element()
}

fn render_inline_tag(text: impl Into<String>, color: Hsla, tokens: &ResolvedTokens) -> AnyElement {
    div()
        .px_1()
        .rounded(tokens.projected.radius)
        .border_1()
        .border_color(tokens.metis.border_subtle)
        .text_size(tokens.metis.metadata_font_size)
        .child(Label::new(text.into()).text_color(color))
        .into_any_element()
}

fn focus_ring_style(
    style: gpui_kit::StyleRefinement,
    selection: Hsla,
    ring: Hsla,
) -> gpui_kit::StyleRefinement {
    let mut style = style.bg(selection);
    style.box_shadow.get_or_insert_default().push(BoxShadow {
        color: ring,
        offset: Point::default(),
        blur_radius: px(FOCUS_RING_BLUR),
        spread_radius: px(FOCUS_RING_SPREAD),
        inset: false,
    });
    style
}

fn work_item_status_tag(item: &WorkItemSummary) -> &'static str {
    if item.state == "todo" && !item.blocked_by.is_empty() {
        return "Blocked";
    }
    work_state_label(&item.state)
}

fn work_state_label(state: &str) -> &'static str {
    match state {
        "review" => "Review",
        "inbox" => "Inbox",
        "in_progress" => "In progress",
        "todo" => "Todo",
        "done" => "Done",
        "deferred" => "Deferred",
        "dropped" => "Dropped",
        _ => "Unknown",
    }
}

fn work_kind_label(kind: &str) -> &'static str {
    match kind {
        "goal" => "Goal",
        "task" => "Task",
        _ => "Item",
    }
}

fn work_batch_label(state: &str) -> &'static str {
    match state {
        "suggested" => "Suggested",
        "active" => "Active",
        "completed" => "Completed",
        "dismissed" => "Dismissed",
        _ => "Batch",
    }
}

fn work_state_color(state: &str, tokens: &ResolvedTokens) -> Hsla {
    match state {
        "review" | "inbox" | "in_progress" => tokens.metis.status_info,
        _ => tokens.metis.foreground_secondary,
    }
}

fn clean_title(title: &str, session_id: &str) -> String {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        format!("Session {session_id}")
    } else {
        trimmed.to_owned()
    }
}

fn clean_subtitle(subtitle: &str, kind: ImmediateAttentionKind) -> String {
    let trimmed = subtitle.trim();
    if !trimmed.is_empty() {
        return trimmed.to_owned();
    }
    match kind {
        ImmediateAttentionKind::Approval => "Waiting for approval".to_owned(),
        ImmediateAttentionKind::Question => "Waiting for your answer".to_owned(),
        ImmediateAttentionKind::Failed => "Execution failed".to_owned(),
    }
}

fn format_byte_size(bytes: u64) -> String {
    if bytes >= MIB {
        let mib = bytes / MIB;
        format!("{mib} MiB")
    } else if bytes >= KIB {
        let kib = bytes / KIB;
        format!("{kib} KiB")
    } else {
        format!("{bytes} B")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use metis::client::SessionSummary;

    fn catalog_summary(
        session_id: &str,
        title: &str,
        updated_at: u64,
        pending_input: Vec<SessionPendingInput>,
    ) -> SessionSummary {
        SessionSummary {
            session_id: session_id.to_owned(),
            title: Some(title.to_owned()),
            updated_at,
            running: true,
            blank: false,
            cwd: Some("/workspace/metis".to_owned()),
            parent_session_id: None,
            origin: None,
            format_status: None,
            agent_available: true,
            pending_input,
            projections: None,
        }
    }

    fn work_item(id: &str, state: &str, title: &str, priority: Option<&str>) -> WorkItemSummary {
        WorkItemSummary {
            id: id.to_owned(),
            space_id: "space-1".to_owned(),
            kind: "task".to_owned(),
            state: state.to_owned(),
            title: title.to_owned(),
            priority: priority.map(str::to_owned),
            updated_at: "2026-12-08T12:00:00Z".to_owned(),
            ..WorkItemSummary::default()
        }
    }

    #[test]
    fn collect_needs_you_deduplicates_attached_and_catalog_entries_by_session_id() {
        let mut catalog = SessionCatalog::new(Some("local".to_owned()));
        catalog.apply_session_list(vec![
            catalog_summary(
                "s-dup",
                "Deploy Session",
                200,
                vec![SessionPendingInput::Approval],
            ),
            catalog_summary(
                "s-catalog-q",
                "Design Q&A",
                150,
                vec![SessionPendingInput::Question],
            ),
        ]);
        let attached = vec![AttachedSessionAttention {
            session_id: "s-dup".to_owned(),
            title: "Deploy Session".to_owned(),
            subtitle: "Approve bash: deploy".to_owned(),
            kind: ImmediateAttentionKind::Approval,
        }];
        let attached_ids = HashSet::from(["s-dup".to_owned()]);

        let snapshot = collect_needs_you(&attached, &catalog, &attached_ids, Some("s-dup"), None);

        assert_eq!(snapshot.immediate.len(), 2);
        assert_eq!(snapshot.immediate[0].session_id, "s-dup");
        assert_eq!(snapshot.immediate[0].subtitle, "Approve bash: deploy");
        assert!(snapshot.immediate[0].active_session);
        assert_eq!(snapshot.immediate[1].session_id, "s-catalog-q");
        assert_eq!(snapshot.immediate[1].kind, ImmediateAttentionKind::Question);
        assert_eq!(snapshot.total_count(), 2);
        assert!(!snapshot.is_empty());
    }

    #[test]
    fn collect_needs_you_sorts_by_urgency_for_immediate_and_work_decisions() {
        let mut catalog = SessionCatalog::new(Some("local".to_owned()));
        catalog.apply_session_list(vec![catalog_summary(
            "s-question",
            "Plan Session",
            100,
            vec![SessionPendingInput::Question],
        )]);
        let attached = vec![
            AttachedSessionAttention {
                session_id: "s-failed".to_owned(),
                title: "Build Session".to_owned(),
                subtitle: "Execution failed".to_owned(),
                kind: ImmediateAttentionKind::Failed,
            },
            AttachedSessionAttention {
                session_id: "s-approval".to_owned(),
                title: "Release Session".to_owned(),
                subtitle: "Approve git push".to_owned(),
                kind: ImmediateAttentionKind::Approval,
            },
        ];
        let attached_ids = HashSet::from(["s-failed".to_owned(), "s-approval".to_owned()]);
        let work_snapshot = WorkSpaceSnapshot {
            items: vec![
                work_item("w-inbox", "inbox", "Investigate flaky test", Some("p0")),
                work_item("w-todo", "todo", "Unrelated todo", Some("p0")),
                work_item("w-review", "review", "Verify work view", Some("p2")),
            ],
            ..WorkSpaceSnapshot::default()
        };

        let snapshot = collect_needs_you(
            &attached,
            &catalog,
            &attached_ids,
            None,
            Some(&work_snapshot),
        );

        let immediate_order: Vec<(&str, ImmediateAttentionKind)> = snapshot
            .immediate
            .iter()
            .map(|entry| (entry.session_id.as_str(), entry.kind))
            .collect();
        assert_eq!(
            immediate_order,
            vec![
                ("s-approval", ImmediateAttentionKind::Approval),
                ("s-question", ImmediateAttentionKind::Question),
                ("s-failed", ImmediateAttentionKind::Failed),
            ]
        );

        let decision_order: Vec<(&str, &str)> = snapshot
            .work_decisions
            .iter()
            .map(|entry| (entry.item_id.as_str(), entry.state.as_str()))
            .collect();
        assert_eq!(
            decision_order,
            vec![("w-review", "review"), ("w-inbox", "inbox")]
        );
        assert_eq!(snapshot.total_count(), 5);
    }

    #[test]
    fn collect_needs_you_reports_empty_when_nothing_needs_attention() {
        let catalog = SessionCatalog::new(Some("local".to_owned()));
        let work_snapshot = WorkSpaceSnapshot {
            items: vec![work_item("w-1", "in_progress", "Active task", None)],
            ..WorkSpaceSnapshot::default()
        };

        let snapshot =
            collect_needs_you(&[], &catalog, &HashSet::new(), None, Some(&work_snapshot));

        assert!(snapshot.is_empty());
        assert_eq!(snapshot.total_count(), 0);
    }
}
