use std::{
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
    sync::{Arc, Mutex},
};

use gpui_kit::{
    App, AppContext as _, Bounds, BoxShadow, Context, Entity, FocusHandle, ImageSource,
    InteractiveElement as _, ListOffset, ObjectFit, Pixels, Point, Render, RenderOnce, Role,
    StatefulInteractiveElement as _, StyleRefinement, Subscription, WeakEntity, Window,
    assets::IconName as AssetIconName,
    base::{Button as BaseButton, Disableable as _, TestSupportExt as _},
    component::{
        Icon, IconName, Sizable as _,
        button::{Button, ButtonVariants as _},
        label::Label,
        message_scroller::{MessageScroller, MessageScrollerState},
        spinner::Spinner,
        text::TextViewState,
    },
    div, img,
    prelude::*,
    px, relative, rems,
};
use metis::client::{FileAttachmentRef, ImageAttachmentRef};

use super::{
    ActiveTurnHeader, AspectBoxBounds, AttachmentLoadState, CommandProjection, CommandStatus,
    CompactionProjection, CompactionStatus, ConnectionState, FocusAnchor, MainView, Region,
    ResolvedTokens, SessionKey, SessionProjection, TimelineItem, ToolCallProjection, TurnSpan,
    UserAttachmentProjection, Workbench, fit_aspect_box, format_byte_size,
    host_bridge::HistoryPaginationView,
    host_projection::{JobSummary, SessionJobsProjection},
    restore_state::SavedScrollPosition,
    sanitize_attachment_display_text, session_id,
    tool_call::{self, ToolCardContext, ToolJobAction, ToolToggleHandler},
};
use crate::workbench::markdown::{AgentMarkdown, LinkConfirmation};

const JUMP_BUTTON_OFFSET: f32 = 12.;
const PAGINATION_BUTTON_MIN_HEIGHT: f32 = 24.;
const COMMAND_TOGGLE_MIN_HIT_TARGET: f32 = 24.;
const COMMAND_LINE_MAX_BYTES: usize = 160;
const COMMAND_PREVIEW_MAX_LINES: usize = 3;
const COMMAND_PREVIEW_MAX_BYTES: usize = 280;
const COMMAND_OUTPUT_MAX_BYTES: usize = 8192;
const COMPACTION_TOGGLE_MIN_HIT_TARGET: f32 = 24.;
const COMPACTION_DIVIDER_MIN_WIDTH: f32 = 12.;
const COMPACTION_SUMMARY_MAX_BYTES: usize = 8192;
const COMPACTION_ERROR_MAX_BYTES: usize = 2048;
const COMPACTION_ERROR_PREVIEW_MAX_LINES: usize = 3;
const COMPACTION_ERROR_PREVIEW_MAX_BYTES: usize = 280;
const ATTACHMENT_THUMB_MAX_WIDTH: f32 = 220.;
const ATTACHMENT_THUMB_MAX_HEIGHT: f32 = 160.;
const ATTACHMENT_THUMB_MIN_WIDTH: f32 = 120.;
const ATTACHMENT_THUMB_MIN_HEIGHT: f32 = 88.;
const ATTACHMENT_THUMB_DEFAULT_WIDTH: f32 = 180.;
const ATTACHMENT_THUMB_DEFAULT_HEIGHT: f32 = 120.;
const ATTACHMENT_TILE_WIDTH: f32 = 220.;
const ATTACHMENT_CARD_MAX_WIDTH: f32 = 260.;
const ATTACHMENT_ACTION_MIN_HIT_TARGET: f32 = 24.;
const ATTACHMENT_FOCUS_RING_BLUR: f32 = 0.;
const ATTACHMENT_FOCUS_RING_SPREAD: f32 = 2.;
const ATTACHMENT_THUMB_HOVER_OPACITY: f32 = 0.92;
const ATTACHMENT_NAME_MAX_BYTES: usize = 48;
const ATTACHMENT_ERROR_MAX_BYTES: usize = 160;
const MAX_USER_FILE_REF_CHIPS: usize = 64;
const USER_FILE_REF_PATH_MAX_BYTES: usize = 80;
const TOP_LOAD_THRESHOLD: f32 = 0.;

/// One virtual-list row. Completed Turns stay item-per-row so long histories
/// keep their virtualization; the active Turn is one bounded card row.
#[derive(Clone, Debug, Eq, PartialEq)]
enum TimelineRow {
    HistoryPagination(HistoryPaginationView),
    Item {
        index: usize,
    },
    TurnHeader {
        number: u32,
    },
    TurnCheckpoint {
        number: u32,
        checkpoint_seq: i64,
    },
    ActiveTurn {
        start: usize,
        len: usize,
        header: ActiveTurnHeader,
    },
}

#[cfg(test)]
fn timeline_rows(
    projection: &SessionProjection,
    items: &[TimelineItem],
    pagination: &HistoryPaginationView,
) -> Vec<TimelineRow> {
    let header = projection.active_turn_header();
    timeline_rows_with_checkpoints(
        &projection.turns,
        header.as_ref(),
        items,
        pagination,
        &BTreeMap::new(),
    )
}

fn timeline_rows_with_checkpoints(
    turns: &[TurnSpan],
    header: Option<&ActiveTurnHeader>,
    items: &[TimelineItem],
    pagination: &HistoryPaginationView,
    turn_checkpoints: &BTreeMap<u32, i64>,
) -> Vec<TimelineRow> {
    let active_number = header.map(|header| header.number);
    let first_span_number = turns.first().map(|span| span.number);
    let mut rows = Vec::new();
    if pagination.is_visible() {
        rows.push(TimelineRow::HistoryPagination(pagination.clone()));
    }
    let mut cursor = 0;
    let mut active_rendered = false;
    for span in turns {
        let start = span.start.min(items.len());
        while cursor < start {
            rows.push(TimelineRow::Item { index: cursor });
            cursor += 1;
        }
        let end = start.saturating_add(span.len).min(items.len());
        if Some(span.number) == active_number {
            active_rendered = true;
            rows.push(TimelineRow::ActiveTurn {
                start,
                len: end.saturating_sub(start),
                header: header.cloned().expect("active header for its Turn"),
            });
            cursor = end;
            continue;
        }
        // Turn 1 needs no heading at the top of a Session; every later Turn
        // and every window that starts above Turn 1 gets an explicit boundary.
        if Some(span.number) != first_span_number || span.number > 1 {
            rows.push(TimelineRow::TurnHeader {
                number: span.number,
            });
        }
        while cursor < end {
            rows.push(TimelineRow::Item { index: cursor });
            cursor += 1;
        }
        if let Some(&checkpoint_seq) = turn_checkpoints.get(&span.number) {
            rows.push(TimelineRow::TurnCheckpoint {
                number: span.number,
                checkpoint_seq,
            });
        }
    }
    while cursor < items.len() {
        rows.push(TimelineRow::Item { index: cursor });
        cursor += 1;
    }
    if !active_rendered && let Some(header) = header {
        rows.push(TimelineRow::ActiveTurn {
            start: items.len(),
            len: 0,
            header: header.clone(),
        });
    }
    rows
}

fn same_item_identity(previous: &TimelineItem, current: &TimelineItem) -> bool {
    match (previous, current) {
        (TimelineItem::User { id: previous, .. }, TimelineItem::User { id: current, .. })
        | (TimelineItem::Model { id: previous, .. }, TimelineItem::Model { id: current, .. }) => {
            previous == current
        }
        (TimelineItem::Tool(previous), TimelineItem::Tool(current)) => {
            previous.key.call_id == current.key.call_id
        }
        (TimelineItem::Command(previous), TimelineItem::Command(current)) => {
            previous.command_id == current.command_id
        }
        (TimelineItem::Compaction(previous), TimelineItem::Compaction(current)) => {
            previous.compaction_id == current.compaction_id
        }
        _ => false,
    }
}

fn same_row_identity(
    previous: &TimelineRow,
    previous_items: &[TimelineItem],
    current: &TimelineRow,
    items: &[TimelineItem],
) -> bool {
    match (previous, current) {
        (TimelineRow::HistoryPagination(_), TimelineRow::HistoryPagination(_)) => true,
        (TimelineRow::Item { index: previous }, TimelineRow::Item { index: current }) => {
            match (previous_items.get(*previous), items.get(*current)) {
                (Some(previous), Some(current)) => same_item_identity(previous, current),
                _ => false,
            }
        }
        (
            TimelineRow::TurnHeader { number: previous },
            TimelineRow::TurnHeader { number: current },
        )
        | (
            TimelineRow::TurnCheckpoint {
                number: previous, ..
            },
            TimelineRow::TurnCheckpoint {
                number: current, ..
            },
        ) => previous == current,
        (
            TimelineRow::ActiveTurn {
                header: previous, ..
            },
            TimelineRow::ActiveTurn {
                header: current, ..
            },
        ) => previous.number == current.number,
        _ => false,
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ScrollAnchorPlan {
    /// Row identities did not change (only row content or pagination copy changed).
    Unchanged,
    /// Keep `old_anchor_ix` mapped to `new_anchor_ix` via two-sided splice so its
    /// stable row identity and intra-row pixel offset survive verbatim.
    PreserveExactRow {
        old_anchor_ix: usize,
        new_anchor_ix: usize,
    },
    /// The previous scroll top was on a non-content row (such as `HistoryPagination`)
    /// or a row that disappeared; replace rows and scroll to the surviving content row.
    JumpToRow { new_anchor_ix: usize },
    /// Following the tail or no surviving anchor row exists.
    Reset,
}

fn plan_scroll_anchor(
    following_tail: bool,
    anchor_ix: usize,
    old_count: usize,
    previous_rows: &[TimelineRow],
    previous_items: &[TimelineItem],
    new_rows: &[TimelineRow],
    new_items: &[TimelineItem],
) -> ScrollAnchorPlan {
    let identities_stable = old_count == new_rows.len()
        && previous_rows.len() == new_rows.len()
        && previous_rows
            .iter()
            .zip(new_rows.iter())
            .all(|(previous, current)| {
                same_row_identity(previous, previous_items, current, new_items)
            });
    if identities_stable {
        return ScrollAnchorPlan::Unchanged;
    }
    if following_tail || old_count == 0 || previous_rows.is_empty() || new_rows.is_empty() {
        return ScrollAnchorPlan::Reset;
    }
    let Some(anchored_row) = previous_rows.get(anchor_ix) else {
        return ScrollAnchorPlan::Reset;
    };
    if matches!(anchored_row, TimelineRow::HistoryPagination(_)) {
        // When the viewport is parked on the top pagination row, resolve the
        // first surviving content row below it so prepending older messages
        // keeps the reader anchored to what they were reading.
        for (old_content_ix, previous) in previous_rows.iter().enumerate().skip(anchor_ix + 1) {
            if matches!(previous, TimelineRow::HistoryPagination(_)) {
                continue;
            }
            if let Some(new_content_ix) = new_rows
                .iter()
                .position(|current| same_row_identity(previous, previous_items, current, new_items))
            {
                let pagination_stays_in_place =
                    matches!(new_rows.first(), Some(TimelineRow::HistoryPagination(_)))
                        && old_content_ix == new_content_ix;
                if pagination_stays_in_place && anchor_ix < old_count {
                    return ScrollAnchorPlan::PreserveExactRow {
                        old_anchor_ix: anchor_ix,
                        new_anchor_ix: 0,
                    };
                }
                return ScrollAnchorPlan::JumpToRow {
                    new_anchor_ix: new_content_ix,
                };
            }
        }
        return ScrollAnchorPlan::Reset;
    }
    if anchor_ix < old_count
        && let Some(new_anchor_ix) = new_rows
            .iter()
            .position(|current| same_row_identity(anchored_row, previous_items, current, new_items))
    {
        return ScrollAnchorPlan::PreserveExactRow {
            old_anchor_ix: anchor_ix,
            new_anchor_ix,
        };
    }
    for previous in previous_rows.iter().skip(anchor_ix + 1) {
        if matches!(previous, TimelineRow::HistoryPagination(_)) {
            continue;
        }
        if let Some(new_anchor_ix) = new_rows
            .iter()
            .position(|current| same_row_identity(previous, previous_items, current, new_items))
        {
            return ScrollAnchorPlan::JumpToRow { new_anchor_ix };
        }
    }
    ScrollAnchorPlan::Reset
}

fn sync_scroller(
    state: &TimelineSession,
    previous_rows: &[TimelineRow],
    previous_items: &[TimelineItem],
    items: &[TimelineItem],
    cx: &mut Context<SessionTimeline>,
) {
    let (old_count, anchor, following_tail) = state.scroller.read_with(cx, |scroller, _| {
        (
            scroller.item_count(),
            scroller.logical_scroll_top(),
            scroller.is_following_tail(),
        )
    });
    let new_count = state.rows.len();
    match plan_scroll_anchor(
        following_tail,
        anchor.item_ix,
        old_count,
        previous_rows,
        previous_items,
        &state.rows,
        items,
    ) {
        ScrollAnchorPlan::Unchanged => {
            let mut changed = previous_rows
                .iter()
                .zip(state.rows.iter())
                .enumerate()
                .filter(|(_, (previous, current))| previous != current)
                .map(|(index, _)| index)
                .collect::<BTreeSet<_>>();
            if previous_items.len() == items.len() {
                for index in previous_items
                    .iter()
                    .zip(items.iter())
                    .enumerate()
                    .filter(|(_, (previous, current))| previous != current)
                    .map(|(index, _)| index)
                {
                    if let Some(row) = row_for_item(&state.rows, index) {
                        changed.insert(row);
                    }
                }
            }
            for row in changed {
                state.scroller.update(cx, |scroller, cx| {
                    scroller.remeasure_items(row..row + 1, cx);
                });
            }
        }
        ScrollAnchorPlan::PreserveExactRow {
            old_anchor_ix,
            new_anchor_ix,
        } => {
            state.scroller.update(cx, |scroller, cx| {
                // Keep the surviving anchor itself out of both splices so its
                // stable row identity and intra-row offset survive any rebuild.
                let old_after = old_count - old_anchor_ix - 1;
                let new_after = new_count - new_anchor_ix - 1;
                scroller.splice(0..old_anchor_ix, new_anchor_ix, cx);
                scroller.splice(
                    new_anchor_ix + 1..new_anchor_ix + 1 + old_after,
                    new_after,
                    cx,
                );
                scroller.remeasure_items(0..new_count, cx);
            });
        }
        ScrollAnchorPlan::JumpToRow { new_anchor_ix } => {
            state.scroller.update(cx, |scroller, cx| {
                scroller.splice(0..old_count, new_count, cx);
                scroller.remeasure_items(0..new_count, cx);
                scroller.scroll_to_item(new_anchor_ix, cx);
            });
        }
        ScrollAnchorPlan::Reset => {
            state.scroller.update(cx, |scroller, cx| {
                scroller.splice(0..old_count, new_count, cx);
                scroller.remeasure_items(0..new_count, cx);
            });
        }
    }
}

fn apply_pending_restore_scroll(state: &mut TimelineSession, cx: &mut Context<SessionTimeline>) {
    if state.rows.is_empty() {
        return;
    }
    let Some(saved) = state.pending_restore_scroll.take() else {
        return;
    };
    let clamped_ix = saved.item_ix.min(state.rows.len().saturating_sub(1));
    let offset_in_item = if clamped_ix == saved.item_ix
        && saved.offset_in_item.is_finite()
        && saved.offset_in_item > TOP_LOAD_THRESHOLD
    {
        px(saved.offset_in_item)
    } else {
        px(TOP_LOAD_THRESHOLD)
    };
    state.scroller.update(cx, |scroller, cx| {
        scroller.scroll_to_offset(
            ListOffset {
                item_ix: clamped_ix,
                offset_in_item,
            },
            cx,
        );
    });
}

fn row_for_item(rows: &[TimelineRow], item: usize) -> Option<usize> {
    rows.iter().position(|row| match row {
        TimelineRow::Item { index } => *index == item,
        TimelineRow::ActiveTurn { start, len, .. } => item >= *start && item < start + len,
        TimelineRow::HistoryPagination(_)
        | TimelineRow::TurnHeader { .. }
        | TimelineRow::TurnCheckpoint { .. } => false,
    })
}

fn item_at_row(rows: &[TimelineRow], row: usize) -> Option<usize> {
    match rows.get(row)? {
        TimelineRow::Item { index } => Some(*index),
        TimelineRow::ActiveTurn { start, len, .. } if *len > 0 => Some(*start),
        TimelineRow::HistoryPagination(_)
        | TimelineRow::TurnHeader { .. }
        | TimelineRow::TurnCheckpoint { .. }
        | TimelineRow::ActiveTurn { .. } => None,
    }
}

struct TimelineSession {
    items: Rc<Vec<TimelineItem>>,
    turns: Rc<Vec<TurnSpan>>,
    active_turn_header: Option<ActiveTurnHeader>,
    connection: ConnectionState,
    jobs: Rc<SessionJobsProjection>,
    pagination: HistoryPaginationView,
    auto_load_dispatched_for: Option<(usize, Option<String>)>,
    scroller: Entity<MessageScrollerState>,
    markdown: BTreeMap<String, Entity<TextViewState>>,
    item_ids: Vec<String>,
    rows: Rc<Vec<TimelineRow>>,
    tool_focus: BTreeMap<String, FocusHandle>,
    attachment_focus: BTreeMap<String, FocusHandle>,
    open_tools: BTreeSet<String>,
    /// Per-command disclosure overrides keyed by `command_id` (absent uses default:
    /// collapsed for `Success`, expanded for `Error`).
    open_commands: BTreeMap<String, bool>,
    /// Per-compaction disclosure overrides keyed by `compaction_id` (absent uses
    /// default: collapsed for `Completed` summaries, expanded for long `Failed` errors).
    open_compactions: BTreeMap<String, bool>,
    tool_bounds: Arc<Mutex<BTreeMap<String, Bounds<Pixels>>>>,
    active_card_bounds: Arc<Mutex<Option<Bounds<Pixels>>>>,
    pending_restore_scroll: Option<SavedScrollPosition>,
    _scroll_subscription: Subscription,
}

pub(super) struct SessionTimeline {
    session: SessionKey,
    items: Rc<Vec<TimelineItem>>,
    states: BTreeMap<SessionKey, TimelineSession>,
    focus: FocusHandle,
    pending_link: Arc<Mutex<Option<String>>>,
    parent: WeakEntity<Workbench>,
    #[cfg(test)]
    markdown_set_text_calls: usize,
}

impl SessionTimeline {
    pub(super) fn new(
        projection: &SessionProjection,
        pagination: HistoryPaginationView,
        initial_scroll: Option<SavedScrollPosition>,
        parent: WeakEntity<Workbench>,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut this = Self {
            session: projection.key.clone(),
            items: Rc::new(Vec::new()),
            states: BTreeMap::new(),
            focus: cx.focus_handle(),
            pending_link: Arc::new(Mutex::new(None)),
            parent,
            #[cfg(test)]
            markdown_set_text_calls: 0,
        };
        this.set_session(projection, pagination, initial_scroll, cx);
        this
    }

    pub(super) fn set_session(
        &mut self,
        projection: &SessionProjection,
        pagination: HistoryPaginationView,
        initial_scroll: Option<SavedScrollPosition>,
        cx: &mut Context<Self>,
    ) {
        self.session = projection.key.clone();
        self.items = Rc::clone(&projection.items);
        self.pending_link
            .lock()
            .expect("lock pending Markdown link")
            .take();
        self.ensure_state(projection, initial_scroll, cx);
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        state.connection = projection.connection;
        state.pagination = pagination;
        state.turns = Rc::clone(&projection.turns);
        state.active_turn_header = projection.active_turn_header();
        let window_sig = (
            self.items.len(),
            self.items.first().map(TimelineItem::stable_id),
        );
        if state.auto_load_dispatched_for.as_ref() != Some(&window_sig) {
            state.auto_load_dispatched_for = None;
        }
        let rows = Rc::new(timeline_rows_with_checkpoints(
            &state.turns,
            state.active_turn_header.as_ref(),
            &self.items,
            &state.pagination,
            &state.jobs.turn_checkpoints,
        ));
        let previous_rows = std::mem::replace(&mut state.rows, rows);
        let previous_items = std::mem::replace(&mut state.items, Rc::clone(&projection.items));
        let previous_markdown = previous_items
            .iter()
            .filter_map(|item| match item {
                TimelineItem::Model { id, markdown } => Some((id.as_str(), markdown)),
                _ => None,
            })
            .collect::<BTreeMap<_, _>>();
        let item_ids = self
            .items
            .iter()
            .map(TimelineItem::stable_id)
            .collect::<Vec<_>>();
        retain_visible_state(state, &self.items, &item_ids);
        state.item_ids = item_ids;
        for item in self.items.iter() {
            match item {
                TimelineItem::Model { id, markdown } => {
                    let key = format!("model:{id}");
                    if let Some(text) = state.markdown.get(&key) {
                        let changed = previous_markdown.get(id.as_str()).is_none_or(|previous| {
                            !Rc::ptr_eq(previous, markdown)
                                && previous.as_ref() != markdown.as_ref()
                        });
                        if changed {
                            #[cfg(test)]
                            {
                                self.markdown_set_text_calls += 1;
                            }
                            text.update(cx, |text, cx| text.set_text(markdown, cx));
                        }
                    } else {
                        let text = cx.new(|cx| TextViewState::markdown(markdown, cx));
                        state.markdown.insert(key, text);
                    }
                }
                TimelineItem::Tool(call) => {
                    state
                        .tool_focus
                        .entry(call.key.call_id.clone())
                        .or_insert_with(|| cx.focus_handle());
                }
                TimelineItem::User {
                    id, attachments, ..
                } => {
                    for (index, attachment) in attachments.iter().enumerate() {
                        if let UserAttachmentProjection::Image { attachment, .. } = attachment {
                            state
                                .attachment_focus
                                .entry(attachment_focus_key(id, index, &attachment.attachment_id))
                                .or_insert_with(|| cx.focus_handle());
                        }
                    }
                }
                TimelineItem::Command(_) | TimelineItem::Compaction(_) => {}
            }
        }
        sync_scroller(state, &previous_rows, &previous_items, &self.items, cx);
        apply_pending_restore_scroll(state, cx);
        cx.notify();
    }

    fn ensure_state(
        &mut self,
        projection: &SessionProjection,
        initial_scroll: Option<SavedScrollPosition>,
        cx: &mut Context<Self>,
    ) {
        if self.states.contains_key(&projection.key) {
            return;
        }
        let key = projection.key.clone();
        let scroller = cx.new(|cx| MessageScrollerState::new(projection.items.len(), cx));
        let parent = self.parent.clone();
        let session_id = key.session_id.clone();
        let scroll_subscription = cx.observe(&scroller, move |_, scroller, cx| {
            let saved = scroller.read_with(cx, |scroller, _| {
                (!scroller.is_following_tail()).then(|| {
                    let top = scroller.logical_scroll_top();
                    SavedScrollPosition {
                        item_ix: top.item_ix,
                        offset_in_item: f32::from(top.offset_in_item),
                    }
                })
            });
            let parent = parent.clone();
            let session_id = session_id.clone();
            cx.defer(move |cx| {
                if let Some(parent) = parent.upgrade() {
                    parent.update(cx, |parent, cx| {
                        parent.note_scroll_changed(&session_id, saved, cx);
                    });
                }
            });
            cx.notify();
        });
        self.states.insert(
            key,
            TimelineSession {
                items: Rc::new(Vec::new()),
                turns: Rc::default(),
                active_turn_header: None,
                connection: projection.connection,
                jobs: Rc::new(SessionJobsProjection::default()),
                pagination: HistoryPaginationView::default(),
                auto_load_dispatched_for: None,
                scroller,
                markdown: BTreeMap::new(),
                item_ids: Vec::new(),
                rows: Rc::new(Vec::new()),
                tool_focus: BTreeMap::new(),
                attachment_focus: BTreeMap::new(),
                open_tools: BTreeSet::new(),
                open_commands: BTreeMap::new(),
                open_compactions: BTreeMap::new(),
                tool_bounds: Arc::new(Mutex::new(BTreeMap::new())),
                active_card_bounds: Arc::new(Mutex::new(None)),
                pending_restore_scroll: initial_scroll,
                _scroll_subscription: scroll_subscription,
            },
        );
    }

    pub(super) fn notify_attachment_image_changed(
        &mut self,
        session: &SessionKey,
        attachment_id: &str,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(session) else {
            return;
        };
        let mut changed_rows = BTreeSet::new();
        for (index, item) in state.items.iter().enumerate() {
            if let TimelineItem::User { attachments, .. } = item
                && attachments.iter().any(|att| {
                    matches!(
                        att,
                        UserAttachmentProjection::Image { attachment, .. }
                            if attachment.attachment_id == attachment_id
                    )
                })
                && let Some(row) = row_for_item(&state.rows, index)
            {
                changed_rows.insert(row);
            }
        }
        for row in changed_rows {
            state.scroller.update(cx, |scroller, cx| {
                scroller.remeasure_items(row..row + 1, cx);
            });
        }
        if &self.session == session {
            cx.notify();
        }
    }

    #[cfg(test)]
    pub(super) fn attachment_focus(
        &self,
        message_id: &str,
        index: usize,
        attachment_id: &str,
    ) -> Option<FocusHandle> {
        self.states
            .get(&self.session)
            .and_then(|state| {
                state
                    .attachment_focus
                    .get(&attachment_focus_key(message_id, index, attachment_id))
            })
            .cloned()
    }

    pub(super) fn set_jobs(
        &mut self,
        session: &SessionKey,
        jobs: SessionJobsProjection,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(session) else {
            return;
        };
        if state.jobs.as_ref() == &jobs {
            return;
        }
        let previous = Rc::clone(&state.jobs);
        let offline_changed = previous.offline != jobs.offline;
        let checkpoints_changed = previous.turn_checkpoints != jobs.turn_checkpoints;
        let mut changed_rows = BTreeSet::new();
        for (index, item) in state.items.iter().enumerate() {
            if let TimelineItem::Tool(call) = item {
                let prev_summary = previous.summary_for_tool_call(&call.key);
                let next_summary = jobs.summary_for_tool_call(&call.key);
                if (prev_summary != next_summary
                    || (offline_changed && (prev_summary.is_some() || next_summary.is_some())))
                    && let Some(row) = row_for_item(&state.rows, index)
                {
                    changed_rows.insert(row);
                }
            }
        }
        state.jobs = Rc::new(jobs);
        if checkpoints_changed {
            let next_rows = Rc::new(timeline_rows_with_checkpoints(
                &state.turns,
                state.active_turn_header.as_ref(),
                &state.items,
                &state.pagination,
                &state.jobs.turn_checkpoints,
            ));
            let previous_rows = std::mem::replace(&mut state.rows, next_rows);
            let items = Rc::clone(&state.items);
            sync_scroller(state, &previous_rows, &items, &items, cx);
        } else {
            for row in changed_rows {
                state.scroller.update(cx, |scroller, cx| {
                    scroller.remeasure_items(row..row + 1, cx);
                });
            }
        }
        if &self.session == session {
            cx.notify();
        }
    }

    #[cfg(test)]
    pub(super) fn set_pagination(
        &mut self,
        session: &SessionKey,
        pagination: HistoryPaginationView,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(session) else {
            return;
        };
        if state.pagination == pagination {
            return;
        }
        state.pagination = pagination;
        let mut next_rows = state
            .rows
            .iter()
            .filter(|row| !matches!(row, TimelineRow::HistoryPagination(_)))
            .cloned()
            .collect::<Vec<_>>();
        if state.pagination.is_visible() {
            next_rows.insert(0, TimelineRow::HistoryPagination(state.pagination.clone()));
        }
        let previous_rows = std::mem::replace(&mut state.rows, Rc::new(next_rows));
        let items = Rc::clone(&state.items);
        sync_scroller(state, &previous_rows, &items, &items, cx);
        if &self.session == session {
            cx.notify();
        }
    }

    #[cfg(test)]
    pub(super) fn scroller_state(&self, _: &App) -> Entity<MessageScrollerState> {
        self.states
            .get(&self.session)
            .expect("current Timeline state")
            .scroller
            .clone()
    }

    pub(super) fn live_scroll_positions(
        &self,
        cx: &App,
    ) -> Vec<(SessionKey, Option<SavedScrollPosition>)> {
        self.states
            .iter()
            .map(|(key, state)| {
                let saved = state.scroller.read_with(cx, |scroller, _| {
                    (!scroller.is_following_tail()).then(|| {
                        let top = scroller.logical_scroll_top();
                        SavedScrollPosition {
                            item_ix: top.item_ix,
                            offset_in_item: f32::from(top.offset_in_item),
                        }
                    })
                });
                (key.clone(), saved)
            })
            .collect()
    }

    pub(super) fn prune(&mut self, live: &BTreeSet<SessionKey>) {
        self.states.retain(|key, _| live.contains(key));
        self.pending_link
            .lock()
            .expect("lock pending Markdown link")
            .take();
    }

    #[cfg(test)]
    pub(super) fn retained_session_count(&self) -> usize {
        self.states.len()
    }

    #[cfg(test)]
    pub(super) fn markdown_update_count(&self) -> usize {
        self.markdown_set_text_calls
    }

    #[cfg(test)]
    pub(super) fn markdown_source(&self, id: &str, cx: &App) -> String {
        self.states
            .get(&self.session)
            .and_then(|state| state.markdown.get(&format!("model:{id}")))
            .expect("current Markdown state")
            .read(cx)
            .rendered_text()
            .source()
            .to_string()
    }

    pub(super) fn remeasure(&mut self, cx: &mut Context<Self>) {
        for state in self.states.values() {
            state.scroller.update(cx, MessageScrollerState::remeasure);
        }
    }

    pub(super) fn timeline_focus(&self, item_id: Option<&str>, _: &App) -> Option<FocusHandle> {
        let state = self.states.get(&self.session)?;
        item_id
            .and_then(|id| {
                id.strip_prefix("tool:")
                    .or(Some(id))
                    .and_then(|id| state.tool_focus.get(id))
            })
            .cloned()
            .or_else(|| Some(self.focus.clone()))
    }

    pub(super) fn tool_focus(&self, call_id: &str) -> Option<FocusHandle> {
        self.states
            .get(&self.session)
            .and_then(|state| state.tool_focus.get(call_id))
            .cloned()
    }

    fn jump_to_latest(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(state) = self.states.get(&self.session) else {
            return;
        };
        let offset = state.scroller.read(cx).logical_scroll_top();
        let item_id = item_at_row(&state.rows, offset.item_ix)
            .and_then(|index| state.item_ids.get(index))
            .cloned();
        let tool_id = item_id
            .as_deref()
            .and_then(|id| id.strip_prefix("tool:"))
            .map(str::to_owned);
        let focus = tool_id
            .as_ref()
            .and_then(|id| state.tool_focus.get(id))
            .cloned()
            .unwrap_or_else(|| self.focus.clone());
        state.scroller.update(cx, |scroller, cx| {
            scroller.scroll_to_end(cx);
        });
        // The jump button may disappear after this update; move focus before
        // notifying the view so it never remains on a hidden control.
        focus.focus(window, cx);
        let mut anchor =
            FocusAnchor::new(MainView::Session(self.session.clone()), Region::Timeline);
        if let Some(tool_id) = tool_id {
            anchor = anchor.with_item(tool_id);
        }
        if let Some(parent) = self.parent.upgrade() {
            parent.update(cx, |parent, cx| parent.note_focus(anchor, cx));
        }
        cx.notify();
    }

    pub(super) fn reveal_tool(
        &mut self,
        call_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(state) = self.states.get_mut(&self.session) else {
            return false;
        };
        let stable_id = format!("tool:{call_id}");
        let Some(index) = state.item_ids.iter().position(|id| id == &stable_id) else {
            return false;
        };
        let Some(row) = row_for_item(&state.rows, index) else {
            return false;
        };
        let Some(focus) = state.tool_focus.get(call_id).cloned() else {
            return false;
        };
        let in_active_turn = matches!(state.rows.get(row), Some(TimelineRow::ActiveTurn { .. }));
        let active_offset = if in_active_turn {
            let tool = state
                .tool_bounds
                .lock()
                .expect("lock tool bounds")
                .get(call_id)
                .copied();
            let card = *state
                .active_card_bounds
                .lock()
                .expect("lock active card bounds");
            match (tool, card) {
                (Some(tool), Some(card)) => {
                    let rem = window.rem_size();
                    let card_margin = rems(0.5) * rem;
                    let row_padding = if row == 0 {
                        card_margin
                    } else {
                        rems(0.) * rem
                    };
                    Some(
                        (tool.origin.y - card.origin.y + card_margin + row_padding)
                            .max(rems(0.) * rem),
                    )
                }
                _ => None,
            }
        } else {
            None
        };
        state.open_tools.insert(call_id.to_owned());
        state.scroller.update(cx, |scroller, cx| {
            scroller.remeasure_items(row..row + 1, cx);
            if in_active_turn {
                if let Some(offset) = active_offset {
                    scroller.scroll_to_offset(
                        ListOffset {
                            item_ix: row,
                            offset_in_item: offset,
                        },
                        cx,
                    );
                } else {
                    scroller.scroll_to_end(cx);
                }
            } else {
                scroller.scroll_to_item(row, cx);
            }
        });
        focus.focus(window, cx);
        cx.notify();
        true
    }

    #[cfg(any(test, feature = "design-probe"))]
    pub(super) fn set_design_open_tools(&mut self, open: bool, cx: &mut Context<Self>) {
        if let Some(state) = self.states.get_mut(&self.session) {
            if open {
                let calls = state
                    .items
                    .iter()
                    .filter_map(|item| match item {
                        TimelineItem::Tool(call) => Some(call.key.call_id.clone()),
                        _ => None,
                    })
                    .collect::<Vec<_>>();
                state.open_tools.extend(calls);
            } else {
                state.open_tools.clear();
            }
            cx.notify();
        }
    }

    fn toggle_tool(&mut self, call_id: &str, open: bool, cx: &mut Context<Self>) {
        let anchor = FocusAnchor::new(MainView::Session(self.session.clone()), Region::Timeline)
            .with_item(call_id.to_owned());
        if let Some(parent) = self.parent.upgrade() {
            parent.update(cx, |parent, cx| parent.note_focus(anchor, cx));
        }
        if let Some(state) = self.states.get_mut(&self.session) {
            if open {
                state.open_tools.insert(call_id.to_owned());
            } else {
                state.open_tools.remove(call_id);
            }
            let stable_id = format!("tool:{call_id}");
            if let Some(index) = state.item_ids.iter().position(|id| id == &stable_id)
                && let Some(row) = row_for_item(&state.rows, index)
            {
                state.scroller.update(cx, |scroller, cx| {
                    scroller.remeasure_items(row..row + 1, cx);
                });
            }
            cx.notify();
        }
    }

    fn toggle_command(&mut self, command_id: &str, open: bool, cx: &mut Context<Self>) {
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        state.open_commands.insert(command_id.to_owned(), open);
        let stable_id = format!("command:{command_id}");
        if let Some(index) = state.item_ids.iter().position(|id| id == &stable_id)
            && let Some(row) = row_for_item(&state.rows, index)
        {
            state.scroller.update(cx, |scroller, cx| {
                scroller.remeasure_items(row..row + 1, cx);
            });
        }
        cx.notify();
    }

    fn toggle_compaction(&mut self, compaction_id: &str, open: bool, cx: &mut Context<Self>) {
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        state
            .open_compactions
            .insert(compaction_id.to_owned(), open);
        let stable_id = format!("compaction:{compaction_id}");
        if let Some(index) = state.item_ids.iter().position(|id| id == &stable_id)
            && let Some(row) = row_for_item(&state.rows, index)
        {
            state.scroller.update(cx, |scroller, cx| {
                scroller.remeasure_items(row..row + 1, cx);
            });
        }
        cx.notify();
    }
}

/// Evicted journal rows must not keep parsed Markdown, tool state, or command
/// / compaction disclosure overrides alive.
fn retain_visible_state(state: &mut TimelineSession, items: &[TimelineItem], item_ids: &[String]) {
    let visible = item_ids.iter().map(String::as_str).collect::<BTreeSet<_>>();
    state.markdown.retain(|id, _| visible.contains(id.as_str()));
    let calls = items
        .iter()
        .filter_map(|item| match item {
            TimelineItem::Tool(call) => Some(call.key.call_id.as_str()),
            _ => None,
        })
        .collect::<BTreeSet<_>>();
    state.tool_focus.retain(|id, _| calls.contains(id.as_str()));
    state.open_tools.retain(|id| calls.contains(id.as_str()));
    let attachment_keys = items
        .iter()
        .flat_map(|item| match item {
            TimelineItem::User {
                id, attachments, ..
            } => attachments
                .iter()
                .enumerate()
                .filter_map(|(index, attachment)| match attachment {
                    UserAttachmentProjection::Image { attachment, .. } => {
                        Some(attachment_focus_key(id, index, &attachment.attachment_id))
                    }
                    UserAttachmentProjection::File(_) => None,
                })
                .collect::<Vec<_>>(),
            _ => Vec::new(),
        })
        .collect::<BTreeSet<_>>();
    state
        .attachment_focus
        .retain(|key, _| attachment_keys.contains(key));
    let commands = items
        .iter()
        .filter_map(|item| match item {
            TimelineItem::Command(command) => Some(command.command_id.as_str()),
            _ => None,
        })
        .collect::<BTreeSet<_>>();
    state
        .open_commands
        .retain(|id, _| commands.contains(id.as_str()));
    let compactions = items
        .iter()
        .filter_map(|item| match item {
            TimelineItem::Compaction(compaction) => Some(compaction.compaction_id.as_str()),
            _ => None,
        })
        .collect::<BTreeSet<_>>();
    state
        .open_compactions
        .retain(|id, _| compactions.contains(id.as_str()));
    state
        .tool_bounds
        .lock()
        .expect("lock tool bounds")
        .retain(|id, _| calls.contains(id.as_str()));
}

#[allow(clippy::too_many_arguments)]
fn maybe_trigger_auto_load_older(
    state: &mut TimelineSession,
    at_top: bool,
    show_jump: bool,
    following_tail: bool,
    parent: &WeakEntity<Workbench>,
    session: &SessionKey,
    window: &mut Window,
    cx: &mut Context<SessionTimeline>,
) {
    if !at_top && !state.pagination.loading_older {
        state.auto_load_dispatched_for = None;
    } else if at_top
        && show_jump
        && !following_tail
        && state.pagination.can_load_older
        && !state.pagination.loading_older
        && state.pagination.older_error.is_none()
    {
        let window_sig = (
            state.items.len(),
            state.items.first().map(TimelineItem::stable_id),
        );
        if state.auto_load_dispatched_for.as_ref() != Some(&window_sig) {
            state.auto_load_dispatched_for = Some(window_sig);
            let auto_parent = parent.clone();
            let auto_session = session.clone();
            window.defer(cx, move |window, cx| {
                if let Some(workbench) = auto_parent.upgrade() {
                    workbench.update(cx, |workbench, cx| {
                        workbench.load_older_history(&auto_session, window, cx);
                    });
                }
            });
        }
    }
}

impl Render for SessionTimeline {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let parent = self.parent.upgrade().expect("timeline owner is alive");
        let tokens = parent.read(cx).theme.resolved().clone();
        let Some(state) = self.states.get_mut(&self.session) else {
            return div();
        };
        let scroller = state.scroller.clone();
        let (logical_top, show_jump, following_tail) = scroller.read_with(cx, |scroller, _| {
            (
                scroller.logical_scroll_top(),
                scroller.is_scrolled_up(),
                scroller.is_following_tail(),
            )
        });
        let at_top =
            logical_top.item_ix == 0 && logical_top.offset_in_item <= px(TOP_LOAD_THRESHOLD);
        maybe_trigger_auto_load_older(
            state,
            at_top,
            show_jump,
            following_tail,
            &self.parent,
            &self.session,
            window,
            cx,
        );
        let items = Rc::clone(&self.items);
        let rows = Rc::clone(&state.rows);
        let markdown = state.markdown.clone();
        let tool_focus = state.tool_focus.clone();
        let attachment_focus = state.attachment_focus.clone();
        let open_tools = state.open_tools.clone();
        let open_commands = state.open_commands.clone();
        let open_compactions = state.open_compactions.clone();
        let tool_bounds = Arc::clone(&state.tool_bounds);
        let active_card_bounds = Arc::clone(&state.active_card_bounds);
        let connection = state.connection;
        let jobs = Rc::clone(&state.jobs);
        let entity = cx.entity().clone();
        let parent_weak = self.parent.clone();
        let session_key = self.session.clone();
        let pending_link = Arc::clone(&self.pending_link);
        let timeline = MessageScroller::new(
            format!("session-timeline:{}", session_id(&self.session)),
            scroller,
            move |index, window, cx| {
                render_row(
                    rows[index].clone(),
                    &session_key,
                    &items,
                    &entity,
                    &parent_weak,
                    &jobs,
                    &markdown,
                    &tool_focus,
                    &attachment_focus,
                    &open_tools,
                    &open_commands,
                    &open_compactions,
                    &tool_bounds,
                    &active_card_bounds,
                    connection,
                    &pending_link,
                    &tokens,
                    window,
                    cx,
                )
            },
        )
        .jump_button(false)
        .with_row_style(StyleRefinement::default().px(rems(0.)))
        .size_full();
        let pending = self
            .pending_link
            .lock()
            .expect("lock pending Markdown link")
            .clone();
        let close_link = Arc::clone(&self.pending_link);
        div()
            .relative()
            .size_full()
            .track_focus(&self.focus)
            .child(timeline)
            .when(show_jump, |this| this.child(jump_to_latest_button(cx)))
            .children(pending.map(|target| {
                LinkConfirmation::new(target).on_close(move |window, _| {
                    close_link
                        .lock()
                        .expect("lock pending Markdown link")
                        .take();
                    window.refresh();
                })
            }))
    }
}

fn jump_to_latest_button(cx: &mut Context<SessionTimeline>) -> impl IntoElement {
    div()
        .absolute()
        .bottom(px(JUMP_BUTTON_OFFSET))
        .right(px(JUMP_BUTTON_OFFSET))
        .child(
            Button::new("jump-to-latest")
                .label("Jump to latest")
                .on_click(cx.listener(|this, _, window, cx| {
                    this.jump_to_latest(window, cx);
                })),
        )
}

#[allow(clippy::too_many_arguments)]
fn render_row(
    row: TimelineRow,
    session: &SessionKey,
    items: &[TimelineItem],
    entity: &Entity<SessionTimeline>,
    parent: &WeakEntity<Workbench>,
    jobs: &SessionJobsProjection,
    markdown: &BTreeMap<String, Entity<TextViewState>>,
    tool_focus: &BTreeMap<String, FocusHandle>,
    attachment_focus: &BTreeMap<String, FocusHandle>,
    open_tools: &BTreeSet<String>,
    open_commands: &BTreeMap<String, bool>,
    open_compactions: &BTreeMap<String, bool>,
    tool_bounds: &Arc<Mutex<BTreeMap<String, Bounds<Pixels>>>>,
    active_card_bounds: &Arc<Mutex<Option<Bounds<Pixels>>>>,
    connection: ConnectionState,
    pending_link: &Arc<Mutex<Option<String>>>,
    tokens: &ResolvedTokens,
    window: &mut Window,
    cx: &mut App,
) -> gpui_kit::AnyElement {
    match row {
        TimelineRow::HistoryPagination(pagination) => {
            render_history_pagination(&pagination, session, parent, tokens)
        }
        TimelineRow::Item { index } => div()
            .w_full()
            .px_3()
            .child(render_item(
                items[index].clone(),
                session,
                entity,
                parent,
                jobs,
                markdown,
                tool_focus,
                attachment_focus,
                open_tools,
                open_commands,
                open_compactions,
                tool_bounds,
                connection,
                pending_link,
                tokens,
                window,
                cx,
            ))
            .into_any_element(),
        TimelineRow::TurnHeader { number } => render_turn_header(number, tokens),
        TimelineRow::TurnCheckpoint {
            number,
            checkpoint_seq,
        } => render_turn_checkpoint(number, checkpoint_seq, session, connection, parent, tokens),
        TimelineRow::ActiveTurn { start, len, header } => render_active_turn(
            start,
            len,
            header,
            session,
            items,
            entity,
            parent,
            jobs,
            markdown,
            tool_focus,
            attachment_focus,
            open_tools,
            open_commands,
            open_compactions,
            tool_bounds,
            active_card_bounds,
            connection,
            pending_link,
            tokens,
            window,
            cx,
        ),
    }
}

fn render_history_pagination(
    pagination: &HistoryPaginationView,
    session: &SessionKey,
    parent: &WeakEntity<Workbench>,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let mut row = div()
        .id("timeline-history-pagination")
        .test_support()
        .w_full()
        .flex()
        .flex_wrap()
        .items_center()
        .justify_center()
        .gap_2()
        .px_3()
        .py_2();
    if pagination.loading_older {
        row = row.child(
            div()
                .id("timeline-loading-older")
                .test_support()
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.metis.foreground_secondary)
                .child(Label::new("Loading older messages…")),
        );
    } else if let Some(error) = &pagination.older_error {
        let retry_parent = parent.clone();
        let retry_session = session.clone();
        let can_retry = pagination.can_load_older;
        row = row
            .child(
                div()
                    .id("timeline-older-error")
                    .test_support()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.status_info)
                    .child(Label::new(error.clone())),
            )
            .child(
                Button::new("timeline-retry-older")
                    .label("Retry")
                    .min_h(px(PAGINATION_BUTTON_MIN_HEIGHT))
                    .disabled(!can_retry)
                    .on_click(move |_, window, cx| {
                        if let Some(workbench) = retry_parent.upgrade() {
                            workbench.update(cx, |workbench, cx| {
                                workbench.load_older_history(&retry_session, window, cx);
                            });
                        }
                    }),
            );
    } else if pagination.reached_visible_limit {
        row = row.child(
            div()
                .id("timeline-older-limit")
                .test_support()
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.metis.foreground_secondary)
                .child(Label::new(
                    "Older messages are hidden above the visible limit",
                )),
        );
    } else if pagination.can_load_older {
        let load_parent = parent.clone();
        let load_session = session.clone();
        row = row.child(
            Button::new("timeline-load-older")
                .ghost()
                .label("Load older messages")
                .min_h(px(PAGINATION_BUTTON_MIN_HEIGHT))
                .on_click(move |_, window, cx| {
                    if let Some(workbench) = load_parent.upgrade() {
                        workbench.update(cx, |workbench, cx| {
                            workbench.load_older_history(&load_session, window, cx);
                        });
                    }
                }),
        );
    }
    row.into_any_element()
}

fn render_turn_header(number: u32, tokens: &ResolvedTokens) -> gpui_kit::AnyElement {
    div()
        .id(format!("turn-header-{number}"))
        .test_support()
        .flex()
        .items_center()
        .gap_2()
        .w_full()
        .px_3()
        .pt_4()
        .pb_1()
        .child(
            div()
                .flex_1()
                .border_t_1()
                .border_color(tokens.metis.border_subtle),
        )
        .child(
            div()
                .id(format!("turn-header-heading-{number}"))
                .role(Role::Heading)
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.metis.foreground_secondary)
                .child(Label::new(format!("Turn {number}"))),
        )
        .child(
            div()
                .flex_1()
                .border_t_1()
                .border_color(tokens.metis.border_subtle),
        )
        .into_any_element()
}

fn render_turn_checkpoint(
    number: u32,
    checkpoint_seq: i64,
    session: &SessionKey,
    connection: ConnectionState,
    parent: &WeakEntity<Workbench>,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let fork_parent = parent.clone();
    let fork_session_id = session.session_id.clone();
    let online = connection == ConnectionState::Online;
    div()
        .id(format!("turn-checkpoint-{number}"))
        .test_support()
        .w_full()
        .px_3()
        .pt_1()
        .pb_2()
        .flex()
        .items_center()
        .justify_end()
        .gap_2()
        .child(
            Button::new(format!("turn-checkpoint-fork-{number}"))
                .ghost()
                .label("Fork from here")
                .min_h(px(PAGINATION_BUTTON_MIN_HEIGHT))
                .min_w(px(PAGINATION_BUTTON_MIN_HEIGHT))
                .disabled(!online)
                .when(!online, |button| {
                    button.text_color(tokens.metis.foreground_secondary)
                })
                .on_click(move |_, _, cx| {
                    if let Some(workbench) = fork_parent.upgrade() {
                        workbench.update(cx, |workbench, cx| {
                            workbench.dispatch_catalog_fork(
                                fork_session_id.clone(),
                                Some(checkpoint_seq),
                                cx,
                            );
                        });
                    }
                }),
        )
        .into_any_element()
}

#[allow(clippy::too_many_arguments)]
fn render_active_turn(
    start: usize,
    len: usize,
    header: ActiveTurnHeader,
    session: &SessionKey,
    items: &[TimelineItem],
    entity: &Entity<SessionTimeline>,
    parent: &WeakEntity<Workbench>,
    jobs: &SessionJobsProjection,
    markdown: &BTreeMap<String, Entity<TextViewState>>,
    tool_focus: &BTreeMap<String, FocusHandle>,
    attachment_focus: &BTreeMap<String, FocusHandle>,
    open_tools: &BTreeSet<String>,
    open_commands: &BTreeMap<String, bool>,
    open_compactions: &BTreeMap<String, bool>,
    tool_bounds: &Arc<Mutex<BTreeMap<String, Bounds<Pixels>>>>,
    active_card_bounds: &Arc<Mutex<Option<Bounds<Pixels>>>>,
    connection: ConnectionState,
    pending_link: &Arc<Mutex<Option<String>>>,
    tokens: &ResolvedTokens,
    window: &mut Window,
    cx: &mut App,
) -> gpui_kit::AnyElement {
    let title = format!("Turn {} · Process", header.number);
    let status = header.status;
    let card = div()
        .id("session-active-turn")
        .test_support()
        .w_full()
        .my_2()
        .flex()
        .flex_col()
        .overflow_hidden()
        .rounded_lg()
        .border_1()
        .border_color(tokens.projected.border)
        .bg(tokens.projected.popover)
        .child(
            div()
                .id("session-active-turn-header")
                .test_support()
                .flex()
                .items_center()
                .justify_between()
                .px_4()
                .py_2()
                .border_b_1()
                .border_color(tokens.metis.border_subtle)
                .child(
                    div()
                        .id("session-active-turn-title")
                        .role(Role::Heading)
                        .child(Label::new(title)),
                )
                .child(
                    div()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary)
                        .child(Label::new(status)),
                ),
        )
        .child(
            div()
                .id("session-active-turn-body")
                .test_support()
                .flex()
                .flex_col()
                .w_full()
                .px_3()
                .children((start..start + len).enumerate().map(|(offset, index)| {
                    div()
                        .w_full()
                        .when(offset == 0, gpui_kit::Styled::pt_2)
                        .when(offset + 1 == len, gpui_kit::Styled::pb_2)
                        .when(offset + 1 < len, gpui_kit::Styled::pb_8)
                        .child(render_item(
                            items[index].clone(),
                            session,
                            entity,
                            parent,
                            jobs,
                            markdown,
                            tool_focus,
                            attachment_focus,
                            open_tools,
                            open_commands,
                            open_compactions,
                            tool_bounds,
                            connection,
                            pending_link,
                            tokens,
                            window,
                            cx,
                        ))
                })),
        );
    let bounds_map = Arc::clone(active_card_bounds);
    div()
        .on_children_prepainted(move |children, _, _| {
            if let Some(bounds) = children.first().copied() {
                *bounds_map.lock().expect("lock active card bounds") = Some(bounds);
            }
        })
        .child(card)
        .into_any_element()
}

#[allow(clippy::too_many_arguments)]
fn render_item(
    item: TimelineItem,
    session: &SessionKey,
    entity: &Entity<SessionTimeline>,
    parent: &WeakEntity<Workbench>,
    jobs: &SessionJobsProjection,
    markdown: &BTreeMap<String, Entity<TextViewState>>,
    tool_focus: &BTreeMap<String, FocusHandle>,
    attachment_focus: &BTreeMap<String, FocusHandle>,
    open_tools: &BTreeSet<String>,
    open_commands: &BTreeMap<String, bool>,
    open_compactions: &BTreeMap<String, bool>,
    tool_bounds: &Arc<Mutex<BTreeMap<String, Bounds<Pixels>>>>,
    connection: ConnectionState,
    pending_link: &Arc<Mutex<Option<String>>>,
    tokens: &ResolvedTokens,
    window: &mut Window,
    cx: &mut App,
) -> gpui_kit::AnyElement {
    match item {
        TimelineItem::User {
            id,
            text,
            attachments,
        } => render_user_item(
            &id,
            text.as_ref(),
            &attachments,
            session,
            parent,
            attachment_focus,
            connection,
            tokens,
            window,
            cx,
        ),
        TimelineItem::Model { id, .. } => {
            let key = format!("model:{id}");
            let Some(state) = markdown.get(&key) else {
                return div().into_any_element();
            };
            let pending_link = Arc::clone(pending_link);
            AgentMarkdown::new(state)
                .on_confirmation(move |target, window, _| {
                    *pending_link.lock().expect("lock pending Markdown link") = Some(target);
                    window.refresh();
                })
                .into_any_element()
        }
        TimelineItem::Tool(call) => {
            let call_id = call.key.call_id.clone();
            let open = open_tools.contains(&call_id);
            let focus = tool_focus
                .get(&call_id)
                .cloned()
                .expect("ToolCall focus is installed with its projection");
            let toggle_entity = entity.clone();
            let toggle_id = call_id.clone();
            let on_toggle = move |open: bool, _: &mut Window, cx: &mut App| {
                toggle_entity.update(cx, |timeline, cx| {
                    timeline.toggle_tool(&toggle_id, open, cx);
                });
            };
            let job = jobs.summary_for_tool_call(&call.key);
            let jobs_offline = jobs.offline;
            let (on_inspect_job, on_stop_job) = tool_job_callbacks(parent, &call.key, job.as_ref());
            let bounds_map = Arc::clone(tool_bounds);
            let bounds_id = call_id.clone();
            div()
                .on_children_prepainted(move |children, _, _| {
                    if let Some(bounds) = children.first().copied() {
                        bounds_map
                            .lock()
                            .expect("lock tool bounds")
                            .insert(bounds_id.clone(), bounds);
                    }
                })
                .child(ToolCallView {
                    call,
                    connection,
                    open,
                    focus,
                    tokens: tokens.clone(),
                    on_toggle: Rc::new(on_toggle),
                    job,
                    jobs_offline,
                    on_inspect_job,
                    on_stop_job,
                })
                .into_any_element()
        }
        TimelineItem::Command(command) => {
            render_command_item(&command, entity, open_commands, tokens)
        }
        TimelineItem::Compaction(compaction) => {
            render_compaction_item(&compaction, entity, open_compactions, tokens)
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct UserFileReference<'a> {
    path: &'a str,
    is_dir: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum UserTextSegment<'a> {
    Text(&'a str),
    FileRef(UserFileReference<'a>),
}

/// Parses `@path` and `@"path with spaces"` workspace references in user text,
/// matching the Host's `(?<!\S)(@"[^"\n]+"|@[^\s]+)` grammar while ignoring
/// unclosed/empty quotes, bare `@`, and email addresses, and bounding chip count.
fn parse_user_file_references(text: &str) -> Vec<UserTextSegment<'_>> {
    if text.is_empty() {
        return Vec::new();
    }

    let bytes = text.as_bytes();
    let mut segments = Vec::new();
    let mut plain_start = 0usize;
    let mut chip_count = 0usize;
    let mut idx = 0usize;

    while idx < text.len() && chip_count < MAX_USER_FILE_REF_CHIPS {
        if bytes[idx] != b'@' {
            let ch = text[idx..].chars().next().expect("idx < text.len()");
            idx += ch.len_utf8();
            continue;
        }

        let preceded_by_boundary = idx == 0
            || text[..idx]
                .chars()
                .next_back()
                .is_some_and(char::is_whitespace);
        if !preceded_by_boundary {
            idx += 1;
            continue;
        }

        let after_at = idx + 1;
        if after_at >= text.len() {
            idx += 1;
            continue;
        }

        let matched = if bytes[after_at] == b'"' {
            let inner_start = after_at + 1;
            let mut scan = inner_start;
            let mut close_idx = None;
            while scan < text.len() {
                match bytes[scan] {
                    b'"' => {
                        close_idx = Some(scan);
                        break;
                    }
                    b'\n' => break,
                    _ => scan += 1,
                }
            }
            close_idx.and_then(|close| {
                let inner = &text[inner_start..close];
                (!inner.trim().is_empty()).then_some((
                    UserFileReference {
                        path: inner,
                        is_dir: inner.ends_with('/'),
                    },
                    close + 1,
                ))
            })
        } else {
            let first = text[after_at..]
                .chars()
                .next()
                .expect("after_at < text.len()");
            if first.is_whitespace() {
                None
            } else {
                let mut end = after_at + first.len_utf8();
                while end < text.len() {
                    let next = text[end..].chars().next().expect("end < text.len()");
                    if next.is_whitespace() {
                        break;
                    }
                    end += next.len_utf8();
                }
                let inner = &text[after_at..end];
                Some((
                    UserFileReference {
                        path: inner,
                        is_dir: inner.ends_with('/'),
                    },
                    end,
                ))
            }
        };

        if let Some((file_ref, next_idx)) = matched {
            if plain_start < idx {
                segments.push(UserTextSegment::Text(&text[plain_start..idx]));
            }
            segments.push(UserTextSegment::FileRef(file_ref));
            chip_count += 1;
            plain_start = next_idx;
            idx = next_idx;
        } else {
            idx += 1;
        }
    }

    if plain_start < text.len() {
        segments.push(UserTextSegment::Text(&text[plain_start..]));
    }
    segments
}

fn render_user_file_ref_chip(
    message_id: &str,
    index: usize,
    file_ref: &UserFileReference<'_>,
    display_path: &str,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let chip_id = if file_ref.is_dir {
        format!("user-file-ref-dir:{message_id}:{index}")
    } else {
        format!("user-file-ref-file:{message_id}:{index}")
    };
    let icon = if file_ref.is_dir {
        Icon::new(AssetIconName::Folder).xsmall()
    } else {
        Icon::new(AssetIconName::File).xsmall()
    };
    div()
        .id(chip_id)
        .test_support()
        .flex()
        .items_center()
        .gap_1()
        .px_2()
        .py_0p5()
        .max_w_full()
        .min_w_0()
        .overflow_hidden()
        .rounded_md()
        .bg(tokens.metis.code_surface)
        .border_1()
        .border_color(tokens.metis.border_subtle)
        .child(
            div()
                .flex_none()
                .text_color(tokens.metis.foreground_secondary)
                .child(icon),
        )
        .child(
            div()
                .min_w_0()
                .truncate()
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.projected.foreground)
                .child(Label::new(format!("@{display_path}"))),
        )
        .into_any_element()
}

fn attachment_focus_key(message_id: &str, index: usize, attachment_id: &str) -> String {
    format!("{message_id}:{index}:{attachment_id}")
}

#[allow(clippy::too_many_arguments)]
fn render_user_item(
    id: &str,
    text: &str,
    attachments: &[UserAttachmentProjection],
    session: &SessionKey,
    parent: &WeakEntity<Workbench>,
    attachment_focus: &BTreeMap<String, FocusHandle>,
    connection: ConnectionState,
    tokens: &ResolvedTokens,
    window: &mut Window,
    cx: &mut App,
) -> gpui_kit::AnyElement {
    let show_text = !text.is_empty() || attachments.is_empty();
    let segments = parse_user_file_references(text);
    let file_refs: Vec<(&UserFileReference<'_>, String)> = segments
        .iter()
        .filter_map(|segment| match segment {
            UserTextSegment::FileRef(file_ref) => {
                let display_path =
                    sanitize_attachment_display_text(file_ref.path, USER_FILE_REF_PATH_MAX_BYTES);
                (!display_path.is_empty()).then_some((file_ref, display_path))
            }
            UserTextSegment::Text(_) => None,
        })
        .collect();
    let mut bubble = div()
        .id(format!("user-message-{id}"))
        .test_support()
        .flex()
        .flex_col()
        .gap_2()
        .max_w(relative(0.8))
        .min_w_0()
        .rounded_lg()
        .bg(tokens.projected.selection)
        .text_color(tokens.projected.foreground)
        .px_3()
        .py_2();

    if show_text {
        bubble = bubble.child(
            div()
                .id(format!("user-message-text-{id}"))
                .test_support()
                .min_w_0()
                .child(Label::new(text)),
        );
    }

    if !file_refs.is_empty() {
        bubble = bubble.child(
            div()
                .id(format!("user-file-refs:{id}"))
                .test_support()
                .flex()
                .flex_wrap()
                .items_center()
                .gap_1p5()
                .w_full()
                .min_w_0()
                .children(file_refs.into_iter().enumerate().map(
                    |(index, (file_ref, display_path))| {
                        render_user_file_ref_chip(id, index, file_ref, &display_path, tokens)
                    },
                )),
        );
    }

    if !attachments.is_empty() {
        bubble = bubble.child(
            div()
                .id(format!("user-message-attachments-{id}"))
                .test_support()
                .flex()
                .flex_wrap()
                .items_start()
                .gap_2()
                .w_full()
                .min_w_0()
                .children(attachments.iter().enumerate().map(
                    |(index, attachment)| match attachment {
                        UserAttachmentProjection::Image {
                            attachment,
                            image_index,
                            offloaded,
                        } => render_user_image_attachment(
                            id,
                            index,
                            attachment,
                            *image_index,
                            *offloaded,
                            session,
                            parent,
                            attachment_focus,
                            connection,
                            tokens,
                            window,
                            cx,
                        ),
                        UserAttachmentProjection::File(file) => {
                            render_user_file_attachment(id, index, file, tokens)
                        }
                    },
                )),
        );
    }

    div()
        .id(format!("user-message-row-{id}"))
        .test_support()
        .flex()
        .w_full()
        .justify_end()
        .child(bubble)
        .into_any_element()
}

fn format_user_image_meta(attachment: &ImageAttachmentRef) -> Option<String> {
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

fn user_image_display_name(attachment: &ImageAttachmentRef, image_index: usize) -> String {
    let sanitized = attachment.name.as_deref().map_or_else(String::new, |name| {
        sanitize_attachment_display_text(name, ATTACHMENT_NAME_MAX_BYTES)
    });
    if sanitized.is_empty() {
        format!("Image {}", image_index + 1)
    } else {
        sanitized
    }
}

fn maybe_defer_attachment_image_fetch(
    load_state: Option<&AttachmentLoadState>,
    connection: ConnectionState,
    session: &SessionKey,
    attachment: &ImageAttachmentRef,
    parent: &WeakEntity<Workbench>,
    window: &mut Window,
    cx: &mut App,
) {
    if load_state.is_none() && connection == ConnectionState::Online {
        let fetch_parent = parent.clone();
        let fetch_session = session.clone();
        let fetch_attachment = attachment.clone();
        window.defer(cx, move |_, cx| {
            if let Some(wb) = fetch_parent.upgrade() {
                wb.update(cx, |workbench, cx| {
                    workbench.request_attachment_image(&fetch_session, fetch_attachment, cx);
                });
            }
        });
    }
}

fn sanitized_attachment_error(error: &str) -> String {
    let sanitized = sanitize_attachment_display_text(error, ATTACHMENT_ERROR_MAX_BYTES);
    if sanitized.is_empty() {
        "Could not load this image.".to_owned()
    } else {
        sanitized
    }
}

#[allow(clippy::too_many_arguments)]
fn render_user_image_attachment(
    message_id: &str,
    index: usize,
    attachment: &ImageAttachmentRef,
    image_index: usize,
    offloaded: bool,
    session: &SessionKey,
    parent: &WeakEntity<Workbench>,
    attachment_focus: &BTreeMap<String, FocusHandle>,
    connection: ConnectionState,
    tokens: &ResolvedTokens,
    window: &mut Window,
    cx: &mut App,
) -> gpui_kit::AnyElement {
    let display_name = user_image_display_name(attachment, image_index);
    let meta = format_user_image_meta(attachment);
    let (thumb_w, thumb_h) = fit_aspect_box(
        attachment.width,
        attachment.height,
        AspectBoxBounds {
            max_width: ATTACHMENT_THUMB_MAX_WIDTH,
            max_height: ATTACHMENT_THUMB_MAX_HEIGHT,
            min_width: ATTACHMENT_THUMB_MIN_WIDTH,
            min_height: ATTACHMENT_THUMB_MIN_HEIGHT,
            fallback_width: ATTACHMENT_THUMB_DEFAULT_WIDTH,
            fallback_height: ATTACHMENT_THUMB_DEFAULT_HEIGHT,
        },
    );
    let load_state = parent.upgrade().and_then(|wb| {
        wb.read(cx)
            .attachment_image_state(session, &attachment.attachment_id)
    });
    maybe_defer_attachment_image_fetch(
        load_state.as_ref(),
        connection,
        session,
        attachment,
        parent,
        window,
        cx,
    );

    let focus_handle = attachment_focus.get(&attachment_focus_key(
        message_id,
        index,
        &attachment.attachment_id,
    ));
    let media = match load_state {
        Some(AttachmentLoadState::Ready(image)) => render_user_image_ready_slot(
            message_id,
            index,
            &display_name,
            image,
            thumb_w,
            thumb_h,
            offloaded,
            session,
            attachment,
            parent,
            focus_handle,
            tokens,
        ),
        Some(AttachmentLoadState::Loading) => {
            render_user_image_loading_slot(message_id, index, thumb_w, thumb_h, tokens)
        }
        None if connection == ConnectionState::Online => {
            render_user_image_loading_slot(message_id, index, thumb_w, thumb_h, tokens)
        }
        Some(AttachmentLoadState::Failed(error)) => render_user_image_failed_slot(
            message_id,
            index,
            &display_name,
            sanitized_attachment_error(&error),
            session,
            attachment,
            parent,
            connection == ConnectionState::Online,
            tokens,
        ),
        None => render_user_image_failed_slot(
            message_id,
            index,
            &display_name,
            "Host offline. Reconnect to load this image.".to_owned(),
            session,
            attachment,
            parent,
            false,
            tokens,
        ),
    };

    div()
        .id(format!("user-attachment-image:{message_id}:{index}"))
        .test_support()
        .flex()
        .flex_col()
        .gap_1()
        .w(px(ATTACHMENT_TILE_WIDTH))
        .max_w_full()
        .min_w_0()
        .child(media)
        .child(render_user_image_caption(
            message_id,
            index,
            display_name,
            meta,
            offloaded,
            tokens,
        ))
        .into_any_element()
}

#[allow(clippy::too_many_arguments)]
fn render_user_image_ready_slot(
    message_id: &str,
    index: usize,
    display_name: &str,
    image: Arc<gpui_kit::Image>,
    thumb_w: f32,
    thumb_h: f32,
    offloaded: bool,
    session: &SessionKey,
    attachment: &ImageAttachmentRef,
    parent: &WeakEntity<Workbench>,
    focus_handle: Option<&FocusHandle>,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let preview_parent = parent.clone();
    let preview_session = session.clone();
    let preview_attachment = attachment.clone();
    let return_focus = focus_handle.cloned();
    let ring = tokens.projected.ring;
    let mut trigger = BaseButton::new(format!(
        "user-attachment-image-preview:{message_id}:{index}"
    ))
    .accessibility_label(format!("Preview image: {display_name}"))
    .cursor_pointer()
    .w(px(thumb_w))
    .h(px(thumb_h))
    .min_w(px(ATTACHMENT_ACTION_MIN_HIT_TARGET))
    .min_h(px(ATTACHMENT_ACTION_MIN_HIT_TARGET))
    .max_w_full()
    .rounded_md()
    .overflow_hidden()
    .bg(tokens.metis.code_surface)
    .hover(|style| style.opacity(ATTACHMENT_THUMB_HOVER_OPACITY))
    .focus_visible(move |style| {
        let mut style = style;
        style.box_shadow.get_or_insert_default().push(BoxShadow {
            color: ring,
            offset: Point::default(),
            blur_radius: px(ATTACHMENT_FOCUS_RING_BLUR),
            spread_radius: px(ATTACHMENT_FOCUS_RING_SPREAD),
            inset: false,
        });
        style
    })
    .on_click(move |_, window, cx| {
        if let Some(wb) = preview_parent.upgrade() {
            wb.update(cx, |workbench, cx| {
                workbench.open_image_preview(
                    preview_session.clone(),
                    preview_attachment.clone(),
                    offloaded,
                    return_focus.clone(),
                    window,
                    cx,
                );
            });
        }
    })
    .child(
        img(ImageSource::Image(image))
            .w_full()
            .h_full()
            .object_fit(ObjectFit::Contain),
    );
    if let Some(focus) = focus_handle {
        trigger = trigger.track_focus(focus);
    }
    trigger.into_any_element()
}

fn render_user_image_caption(
    message_id: &str,
    index: usize,
    display_name: String,
    meta: Option<String>,
    offloaded: bool,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    div()
        .flex()
        .flex_col()
        .gap_0p5()
        .w_full()
        .min_w_0()
        .child(
            div()
                .min_w_0()
                .truncate()
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.projected.foreground)
                .child(Label::new(display_name)),
        )
        .children(meta.map(|caption| {
            div()
                .min_w_0()
                .truncate()
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.metis.foreground_secondary)
                .child(Label::new(caption))
        }))
        .when(offloaded, |caption| {
            caption.child(
                div()
                    .id(format!(
                        "user-attachment-image-offloaded:{message_id}:{index}"
                    ))
                    .test_support()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_1()
                    .w_full()
                    .min_w_0()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(Icon::new(IconName::Info).xsmall())
                    .child(Label::new("Offloaded from context")),
            )
        })
        .into_any_element()
}

fn render_user_image_loading_slot(
    message_id: &str,
    index: usize,
    thumb_w: f32,
    thumb_h: f32,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    div()
        .id(format!(
            "user-attachment-image-loading:{message_id}:{index}"
        ))
        .test_support()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap_1p5()
        .w(px(thumb_w))
        .h(px(thumb_h))
        .max_w_full()
        .min_w_0()
        .rounded_md()
        .bg(tokens.metis.code_surface)
        .px_2()
        .py_2()
        .text_size(tokens.metis.metadata_font_size)
        .text_color(tokens.metis.foreground_secondary)
        .child(Spinner::new().xsmall())
        .child(Label::new("Loading image…"))
        .into_any_element()
}

#[allow(clippy::too_many_arguments)]
fn render_user_image_failed_slot(
    message_id: &str,
    index: usize,
    display_name: &str,
    message: String,
    session: &SessionKey,
    attachment: &ImageAttachmentRef,
    parent: &WeakEntity<Workbench>,
    can_retry: bool,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let retry_parent = parent.clone();
    let retry_session = session.clone();
    let retry_attachment = attachment.clone();
    div()
        .id(format!("user-attachment-image-failed:{message_id}:{index}"))
        .test_support()
        .flex()
        .flex_col()
        .gap_1p5()
        .w_full()
        .max_w_full()
        .min_w_0()
        .rounded_md()
        .bg(tokens.metis.code_surface)
        .p_2()
        .child(
            div()
                .flex()
                .items_start()
                .gap_1p5()
                .w_full()
                .min_w_0()
                .text_color(tokens.metis.status_info)
                .child(Icon::new(IconName::TriangleAlert).xsmall())
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.projected.foreground)
                        .child(Label::new(message)),
                ),
        )
        .child(
            div().flex().items_center().child(
                Button::new(format!("user-attachment-image-retry:{message_id}:{index}"))
                    .ghost()
                    .small()
                    .label("Retry")
                    .accessibility_label(format!("Retry loading image: {display_name}"))
                    .min_h(px(ATTACHMENT_ACTION_MIN_HIT_TARGET))
                    .min_w(px(ATTACHMENT_ACTION_MIN_HIT_TARGET))
                    .disabled(!can_retry)
                    .on_click(move |_, window, cx| {
                        if let Some(wb) = retry_parent.upgrade() {
                            wb.update(cx, |workbench, cx| {
                                workbench.retry_attachment_image(
                                    &retry_session,
                                    retry_attachment.clone(),
                                    cx,
                                );
                            });
                            window.refresh();
                        }
                    }),
            ),
        )
        .into_any_element()
}

fn render_user_file_attachment(
    message_id: &str,
    index: usize,
    file: &FileAttachmentRef,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let display_name = {
        let sanitized = sanitize_attachment_display_text(&file.name, ATTACHMENT_NAME_MAX_BYTES);
        if sanitized.is_empty() {
            "Attached file".to_owned()
        } else {
            sanitized
        }
    };
    let size_text = format_byte_size(file.bytes);
    div()
        .id(format!("user-attachment-file:{message_id}:{index}"))
        .test_support()
        .flex()
        .items_center()
        .gap_2()
        .px_2p5()
        .py_1p5()
        .max_w(px(ATTACHMENT_CARD_MAX_WIDTH))
        .min_w_0()
        .rounded_md()
        .bg(tokens.metis.code_surface)
        .border_1()
        .border_color(tokens.metis.border_subtle)
        .child(
            div()
                .flex_none()
                .text_color(tokens.metis.foreground_secondary)
                .child(Icon::new(AssetIconName::File).xsmall()),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .flex_1()
                .min_w_0()
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.projected.foreground)
                        .child(Label::new(display_name)),
                )
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary)
                        .child(Label::new(size_text)),
                ),
        )
        .into_any_element()
}

fn format_compact_tokens(tokens: i64) -> Option<String> {
    let count = u64::try_from(tokens).ok().filter(|&n| n > 0)?;
    if count == 1 {
        return Some("1 token".to_owned());
    }
    if count < 1_000 {
        return Some(format!("{count} tokens"));
    }
    // Promote at 999_500 so rounding in the `k` scale never emits `~1000k tokens`.
    let (unit, suffix) = if count < 999_500 {
        (1_000_u64, "k")
    } else {
        (1_000_000_u64, "M")
    };
    let rounded_div =
        |value: u64, divisor: u64| value / divisor + u64::from(value % divisor >= divisor / 2);
    if count / unit < 100 {
        let tenths = rounded_div(count, unit / 10);
        if tenths.is_multiple_of(10) {
            Some(format!("~{}{suffix} tokens", tenths / 10))
        } else {
            Some(format!("~{}.{}{suffix} tokens", tenths / 10, tenths % 10))
        }
    } else {
        Some(format!("~{}{suffix} tokens", rounded_div(count, unit)))
    }
}

fn format_compaction_metrics(compaction: &CompactionProjection) -> Option<String> {
    let mut parts = Vec::with_capacity(2);
    if let Some(count) = compaction.shadowed_item_count.filter(|&count| count > 0) {
        if count == 1 {
            parts.push("1 item".to_owned());
        } else {
            parts.push(format!("{count} items"));
        }
    }
    if let Some(tokens) = compaction
        .shadowed_token_count
        .and_then(format_compact_tokens)
    {
        parts.push(tokens);
    }
    (!parts.is_empty()).then(|| parts.join(" · "))
}

fn compaction_headline(compaction: &CompactionProjection) -> String {
    let provenance = if compaction.is_manual {
        "/compact"
    } else {
        "Auto"
    };
    match &compaction.status {
        CompactionStatus::Running => format!("Compacting context… · {provenance}"),
        CompactionStatus::Completed => format!("Context compacted · {provenance}"),
        CompactionStatus::Failed { .. } => format!("Context compaction failed · {provenance}"),
    }
}

fn render_compaction_toggle(
    compaction_id: &str,
    expanded: bool,
    show_label: &'static str,
    hide_label: &'static str,
    entity: &Entity<SessionTimeline>,
) -> gpui_kit::AnyElement {
    let next_open = !expanded;
    let toggle_entity = entity.clone();
    let toggle_id = compaction_id.to_owned();
    let label = if expanded { hide_label } else { show_label };
    let icon = if expanded {
        IconName::ChevronUp
    } else {
        IconName::ChevronDown
    };
    Button::new(format!("compaction-toggle-{compaction_id}"))
        .ghost()
        .small()
        .flex_none()
        .icon(Icon::new(icon).xsmall())
        .label(label)
        .min_h(px(COMPACTION_TOGGLE_MIN_HIT_TARGET))
        .min_w(px(COMPACTION_TOGGLE_MIN_HIT_TARGET))
        .on_click(move |_, _, cx| {
            toggle_entity.update(cx, |timeline, cx| {
                timeline.toggle_compaction(&toggle_id, next_open, cx);
            });
        })
        .into_any_element()
}

fn render_compaction_status(
    compaction: &CompactionProjection,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let headline = compaction_headline(compaction);
    let base = div()
        .id(format!("compaction-status-{}", compaction.compaction_id))
        .test_support()
        .flex()
        .min_w_0()
        .items_center()
        .gap_1p5();
    match &compaction.status {
        CompactionStatus::Running => base
            .text_color(tokens.metis.status_info)
            .child(div().flex_none().child(Spinner::new().xsmall()))
            .child(div().min_w_0().child(Label::new(headline)))
            .into_any_element(),
        CompactionStatus::Completed => base
            .text_color(tokens.metis.foreground_secondary)
            .child(
                div()
                    .flex_none()
                    .child(Icon::new(IconName::CircleCheck).xsmall()),
            )
            .child(div().min_w_0().child(Label::new(headline)))
            .into_any_element(),
        CompactionStatus::Failed { .. } => base
            .text_color(tokens.metis.status_info)
            .child(
                div()
                    .flex_none()
                    .child(Icon::new(IconName::TriangleAlert).xsmall()),
            )
            .child(div().min_w_0().child(Label::new(headline)))
            .into_any_element(),
    }
}

fn render_compaction_disclosure(
    compaction: &CompactionProjection,
    entity: &Entity<SessionTimeline>,
    open_compactions: &BTreeMap<String, bool>,
    tokens: &ResolvedTokens,
) -> (Option<gpui_kit::AnyElement>, Option<gpui_kit::AnyElement>) {
    let compaction_id = &compaction.compaction_id;
    match &compaction.status {
        CompactionStatus::Running => (None, None),
        CompactionStatus::Completed => {
            let summary = compaction
                .summary
                .as_deref()
                .map(|raw| sanitize_command_output(raw, COMPACTION_SUMMARY_MAX_BYTES))
                .filter(|text| !text.is_empty());
            let Some(summary_text) = summary else {
                let hint = div()
                    .id(format!("compaction-hint-{compaction_id}"))
                    .test_support()
                    .min_w_0()
                    .text_color(tokens.projected.muted_foreground)
                    .child(Label::new("Summary in earlier history"))
                    .into_any_element();
                return (Some(hint), None);
            };
            let expanded = open_compactions
                .get(compaction_id)
                .copied()
                .unwrap_or(false);
            let toggle = render_compaction_toggle(
                compaction_id,
                expanded,
                "Show summary",
                "Hide summary",
                entity,
            );
            let body = expanded.then(|| {
                div()
                    .id(format!("compaction-summary-{compaction_id}"))
                    .test_support()
                    .w_full()
                    .min_w_0()
                    .overflow_hidden()
                    .px_3()
                    .pb_2()
                    .border_b_1()
                    .border_color(tokens.metis.border_subtle)
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(Label::new(summary_text))
                    .into_any_element()
            });
            (Some(toggle), body)
        }
        CompactionStatus::Failed { error } => {
            let error_display = prepare_bounded_text(
                error,
                COMPACTION_ERROR_MAX_BYTES,
                COMPACTION_ERROR_PREVIEW_MAX_LINES,
                COMPACTION_ERROR_PREVIEW_MAX_BYTES,
            )
            .unwrap_or_else(|| CommandOutputDisplay {
                full:
                    "Context compaction did not complete. Your conversation history is unchanged."
                        .to_owned(),
                preview:
                    "Context compaction did not complete. Your conversation history is unchanged."
                        .to_owned(),
                collapsible: false,
            });
            let expanded = open_compactions.get(compaction_id).copied().unwrap_or(true);
            let toggle = error_display.collapsible.then(|| {
                render_compaction_toggle(
                    compaction_id,
                    expanded,
                    "Show details",
                    "Hide details",
                    entity,
                )
            });
            let visible_error = if error_display.collapsible && !expanded {
                error_display.preview
            } else {
                error_display.full
            };
            let body = div()
                .id(format!("compaction-error-{compaction_id}"))
                .test_support()
                .w_full()
                .min_w_0()
                .overflow_hidden()
                .px_3()
                .pb_2()
                .border_b_1()
                .border_color(tokens.metis.border_subtle)
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.projected.foreground)
                .child(Label::new(visible_error))
                .into_any_element();
            (toggle, Some(body))
        }
    }
}

fn render_compaction_item(
    compaction: &CompactionProjection,
    entity: &Entity<SessionTimeline>,
    open_compactions: &BTreeMap<String, bool>,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let compaction_id = &compaction.compaction_id;
    let status_chip = render_compaction_status(compaction, tokens);
    let (header_action, body) =
        render_compaction_disclosure(compaction, entity, open_compactions, tokens);
    let metrics_chip = format_compaction_metrics(compaction).map(|text| {
        div()
            .id(format!("compaction-metrics-{compaction_id}"))
            .test_support()
            .min_w_0()
            .text_color(tokens.projected.muted_foreground)
            .child(Label::new(text))
    });

    div()
        .id(format!("compaction-item-{compaction_id}"))
        .test_support()
        .w_full()
        .min_w_0()
        .overflow_hidden()
        .my_2()
        .flex()
        .flex_col()
        .gap_1p5()
        .child(
            div()
                .id(format!("compaction-header-{compaction_id}"))
                .test_support()
                .w_full()
                .min_w_0()
                .flex()
                .items_center()
                .gap_2()
                .child(
                    div()
                        .flex_1()
                        .min_w(px(COMPACTION_DIVIDER_MIN_WIDTH))
                        .border_t_1()
                        .border_color(tokens.metis.border_subtle),
                )
                .child(
                    div()
                        .min_w_0()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_center()
                        .gap_x_2()
                        .gap_y_1()
                        .text_size(tokens.metis.metadata_font_size)
                        .child(status_chip)
                        .children(metrics_chip)
                        .children(header_action),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w(px(COMPACTION_DIVIDER_MIN_WIDTH))
                        .border_t_1()
                        .border_color(tokens.metis.border_subtle),
                ),
        )
        .children(body)
        .into_any_element()
}

fn truncate_utf8_with_ellipsis(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut boundary = max_bytes;
    while boundary > 0 && !text.is_char_boundary(boundary) {
        boundary -= 1;
    }
    let mut out = text[..boundary].trim_end().to_owned();
    out.push('…');
    out
}

fn sanitize_command_header(command: &CommandProjection) -> String {
    let raw = command.command_line();
    let mut normalized = String::new();
    for part in raw.split(|ch: char| ch.is_whitespace() || ch.is_control()) {
        if part.is_empty() {
            continue;
        }
        if !normalized.is_empty() {
            normalized.push(' ');
        }
        normalized.push_str(part);
    }
    if normalized.is_empty() {
        return "Command".to_owned();
    }
    truncate_utf8_with_ellipsis(&normalized, COMMAND_LINE_MAX_BYTES)
}

fn sanitize_command_output(raw: &str, max_bytes: usize) -> String {
    let mut out = String::new();
    let mut chars = raw.chars().peekable();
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
        if out.len() + normalized.len_utf8() > max_bytes {
            truncated = true;
            break;
        }
        out.push(normalized);
    }
    if out.trim().is_empty() {
        return String::new();
    }
    if truncated {
        out.push('…');
    }
    out
}

struct CommandOutputDisplay {
    full: String,
    preview: String,
    collapsible: bool,
}

fn prepare_bounded_text(
    raw: &str,
    max_bytes: usize,
    preview_max_lines: usize,
    preview_max_bytes: usize,
) -> Option<CommandOutputDisplay> {
    let full = sanitize_command_output(raw, max_bytes);
    if full.is_empty() {
        return None;
    }
    let line_count = full.lines().count();
    let collapsible = line_count > preview_max_lines || full.len() > preview_max_bytes;
    if !collapsible {
        return Some(CommandOutputDisplay {
            preview: full.clone(),
            full,
            collapsible: false,
        });
    }
    let head = full
        .lines()
        .take(preview_max_lines)
        .collect::<Vec<_>>()
        .join("\n");
    let preview = if head.len() > preview_max_bytes {
        truncate_utf8_with_ellipsis(&head, preview_max_bytes)
    } else {
        let mut out = head.trim_end().to_owned();
        out.push('…');
        out
    };
    Some(CommandOutputDisplay {
        full,
        preview,
        collapsible: true,
    })
}

fn prepare_command_output(raw: &str) -> Option<CommandOutputDisplay> {
    prepare_bounded_text(
        raw,
        COMMAND_OUTPUT_MAX_BYTES,
        COMMAND_PREVIEW_MAX_LINES,
        COMMAND_PREVIEW_MAX_BYTES,
    )
}

fn render_command_status(
    command_id: &str,
    status: &CommandStatus,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let base = div()
        .id(format!("command-status-{command_id}"))
        .test_support()
        .flex()
        .flex_none()
        .items_center()
        .gap_1()
        .text_size(tokens.metis.metadata_font_size);
    match status {
        CommandStatus::Running => base
            .text_color(tokens.metis.status_info)
            .child(Spinner::new().xsmall())
            .child(Label::new("Running…"))
            .into_any_element(),
        CommandStatus::Success { .. } => base
            .text_color(tokens.metis.foreground_secondary)
            .child(Icon::new(IconName::CircleCheck).xsmall())
            .child(Label::new("Done"))
            .into_any_element(),
        CommandStatus::Error { .. } => base
            .text_color(tokens.metis.status_info)
            .child(Icon::new(IconName::TriangleAlert).xsmall())
            .child(Label::new("Failed"))
            .into_any_element(),
    }
}

fn render_command_output(
    command_id: &str,
    output: CommandOutputDisplay,
    expanded: bool,
    is_error: bool,
    entity: &Entity<SessionTimeline>,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let visible_text = if output.collapsible && !expanded {
        output.preview
    } else {
        output.full
    };
    let mut container = div().flex().flex_col().gap_1().w_full().min_w_0().child(
        div()
            .id(format!("command-output-{command_id}"))
            .test_support()
            .w_full()
            .min_w_0()
            .overflow_hidden()
            .pt_1()
            .border_t_1()
            .border_color(tokens.metis.border_subtle)
            .text_size(tokens.projected.mono_font_size)
            .text_color(if is_error {
                tokens.projected.foreground
            } else {
                tokens.metis.foreground_secondary
            })
            .child(Label::new(visible_text)),
    );
    if output.collapsible {
        let next_open = !expanded;
        let toggle_entity = entity.clone();
        let toggle_id = command_id.to_owned();
        let toggle_label = if expanded {
            "Hide output"
        } else {
            "Show output"
        };
        let toggle_icon = if expanded {
            IconName::ChevronUp
        } else {
            IconName::ChevronDown
        };
        container = container.child(
            div().flex().items_center().justify_start().child(
                Button::new(format!("command-toggle-{command_id}"))
                    .ghost()
                    .small()
                    .icon(Icon::new(toggle_icon).xsmall())
                    .label(toggle_label)
                    .min_h(px(COMMAND_TOGGLE_MIN_HIT_TARGET))
                    .min_w(px(COMMAND_TOGGLE_MIN_HIT_TARGET))
                    .on_click(move |_, _, cx| {
                        toggle_entity.update(cx, |timeline, cx| {
                            timeline.toggle_command(&toggle_id, next_open, cx);
                        });
                    }),
            ),
        );
    }
    container.into_any_element()
}

fn render_command_item(
    command: &CommandProjection,
    entity: &Entity<SessionTimeline>,
    open_commands: &BTreeMap<String, bool>,
    tokens: &ResolvedTokens,
) -> gpui_kit::AnyElement {
    let command_id = &command.command_id;
    let header_line = sanitize_command_header(command);
    let is_error = matches!(command.status, CommandStatus::Error { .. });
    let output_display = match &command.status {
        CommandStatus::Running => None,
        CommandStatus::Success { text } => text.as_deref().and_then(prepare_command_output),
        CommandStatus::Error { text } => prepare_command_output(text.as_ref()).or_else(|| {
            Some(CommandOutputDisplay {
                full: "Command failed.".to_owned(),
                preview: "Command failed.".to_owned(),
                collapsible: false,
            })
        }),
    };
    let expanded = open_commands.get(command_id).copied().unwrap_or(is_error);

    div()
        .id(format!("command-item-{command_id}"))
        .test_support()
        .w_full()
        .min_w_0()
        .overflow_hidden()
        .my_1()
        .px_2p5()
        .py_1p5()
        .rounded(tokens.projected.radius)
        .bg(tokens.metis.code_surface)
        .flex()
        .flex_col()
        .gap_1()
        .child(
            div()
                .id(format!("command-header-{command_id}"))
                .test_support()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .w_full()
                .min_w_0()
                .child(
                    div()
                        .flex()
                        .flex_1()
                        .min_w_0()
                        .items_center()
                        .gap_1p5()
                        .overflow_hidden()
                        .child(
                            div()
                                .flex_none()
                                .text_color(tokens.metis.foreground_secondary)
                                .child(Icon::new(IconName::SquareTerminal).xsmall()),
                        )
                        .child(
                            div()
                                .id(format!("command-line-{command_id}"))
                                .test_support()
                                .flex_1()
                                .min_w_0()
                                .overflow_hidden()
                                .text_size(tokens.projected.mono_font_size)
                                .text_color(tokens.projected.foreground)
                                .child(Label::new(header_line)),
                        ),
                )
                .child(render_command_status(command_id, &command.status, tokens)),
        )
        .children(output_display.map(|output| {
            render_command_output(command_id, output, expanded, is_error, entity, tokens)
        }))
        .into_any_element()
}

fn tool_job_callbacks(
    parent: &WeakEntity<Workbench>,
    call_key: &crate::workbench::identity::ToolCallKey,
    job: Option<&JobSummary>,
) -> (Option<ToolJobAction>, Option<ToolJobAction>) {
    let Some(summary) = job else {
        return (None, None);
    };
    let inspect_parent = parent.clone();
    let inspect_call = call_key.clone();
    let inspect_job_id = summary.job_id.clone();
    let on_inspect: ToolJobAction = Rc::new(move |_, cx| {
        if let Some(workbench) = inspect_parent.upgrade() {
            workbench.update(cx, |workbench, cx| {
                workbench.inspect_job_from_tool_call(inspect_call.clone(), &inspect_job_id, cx);
            });
        }
    });
    let stop_parent = parent.clone();
    let stop_session = call_key.session.clone();
    let stop_job_id = summary.job_id.clone();
    let on_stop: ToolJobAction = Rc::new(move |_, cx| {
        if let Some(workbench) = stop_parent.upgrade() {
            workbench.update(cx, |workbench, cx| {
                workbench.kill_job(&stop_session, &stop_job_id, cx);
            });
        }
    });
    (Some(on_inspect), Some(on_stop))
}

#[derive(gpui_kit::IntoElement)]
struct ToolCallView {
    call: ToolCallProjection,
    connection: ConnectionState,
    open: bool,
    focus: FocusHandle,
    tokens: ResolvedTokens,
    on_toggle: ToolToggleHandler,
    job: Option<JobSummary>,
    jobs_offline: bool,
    on_inspect_job: Option<ToolJobAction>,
    on_stop_job: Option<ToolJobAction>,
}

impl RenderOnce for ToolCallView {
    fn render(self, _: &mut Window, _: &mut App) -> impl IntoElement {
        let card = ToolCardContext {
            call: self.call,
            connection: self.connection,
            open: self.open,
            focus: self.focus,
            tokens: self.tokens,
            on_toggle: self.on_toggle,
            job: self.job,
            jobs_offline: self.jobs_offline,
            on_inspect_job: self.on_inspect_job,
            on_stop_job: self.on_stop_job,
        };
        tool_call::render(&card)
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use gpui_kit::{
        TestAppContext, VisualTestContext, base::test_support, test::TestWindowExt as _,
    };

    use super::*;
    use crate::workbench::{
        preview::{open_preview, preview},
        session::TurnSpan,
    };

    const TEST_SCROLL_DELTA: f32 = 20.;

    fn user_item(id: &str, text: &str) -> TimelineItem {
        TimelineItem::User {
            id: id.to_owned(),
            text: text.into(),
            attachments: Vec::new(),
        }
    }

    fn settle(cx: &mut VisualTestContext) {
        cx.run_until_parked();
        cx.update(|window, cx| {
            window.render_frame(cx);
            window.render_frame(cx);
        });
        cx.run_until_parked();
    }

    fn build_two_turn_prepend_fixtures() -> (SessionProjection, SessionProjection) {
        let mut before = preview().sessions.remove(0);
        before.active_turn = None;
        before.items = Rc::new(vec![
            user_item("u-20", "turn 2 start"),
            user_item("u-21", "turn 2 second"),
        ]);
        before.turns = Rc::new(vec![TurnSpan {
            number: 2,
            start: 0,
            len: 2,
        }]);

        let mut after = before.clone();
        after.items = Rc::new(vec![
            user_item("u-10", "turn 1 first"),
            user_item("u-11", "turn 1 second"),
            user_item("u-19", "turn 2 earlier"),
            user_item("u-20", "turn 2 start"),
            user_item("u-21", "turn 2 second"),
        ]);
        after.turns = Rc::new(vec![
            TurnSpan {
                number: 1,
                start: 0,
                len: 2,
            },
            TurnSpan {
                number: 2,
                start: 2,
                len: 3,
            },
        ]);
        (before, after)
    }

    #[test]
    fn scroll_anchor_preserves_item_identity_across_prepend_with_turn_header_and_pagination_changes()
     {
        // Start with a window anchored at Turn 2 (no Turn 1 loaded yet) and an idle
        // pagination header at row 0.
        let (before_projection, after_projection) = build_two_turn_prepend_fixtures();
        let before_pagination = HistoryPaginationView {
            can_load_older: true,
            ..HistoryPaginationView::default()
        };
        let before_rows = timeline_rows(
            &before_projection,
            &before_projection.items,
            &before_pagination,
        );
        // [HistoryPagination, TurnHeader(2), Item(u-20), Item(u-21)]
        assert_eq!(before_rows.len(), 4);
        assert!(matches!(before_rows[0], TimelineRow::HistoryPagination(_)));
        assert_eq!(before_rows[1], TimelineRow::TurnHeader { number: 2 });
        assert_eq!(before_rows[2], TimelineRow::Item { index: 0 });

        // Prepend Turn 1 (2 items, no TurnHeader for Turn 1) plus 1 earlier item
        // in Turn 2, and exhaust older history (removing HistoryPagination).
        // Inserted items = 3, but row count delta = +2 (3 items added, 1 pagination row removed).
        let after_pagination = HistoryPaginationView::default();
        let after_rows = timeline_rows(
            &after_projection,
            &after_projection.items,
            &after_pagination,
        );
        // [Item(u-10), Item(u-11), TurnHeader(2), Item(u-19), Item(u-20), Item(u-21)]
        assert_eq!(after_rows.len(), 6);

        // Case 1: Reader anchored on `u-20` (old row 2) moves to new row 4 via
        // `PreserveExactRow`, even though inserted_items (3) != row delta (2).
        assert_eq!(
            plan_scroll_anchor(
                false,
                2,
                before_rows.len(),
                &before_rows,
                &before_projection.items,
                &after_rows,
                &after_projection.items,
            ),
            ScrollAnchorPlan::PreserveExactRow {
                old_anchor_ix: 2,
                new_anchor_ix: 4,
            }
        );
        assert_eq!(
            item_at_row(&after_rows, 4).map(|idx| after_projection.items[idx].stable_id()),
            Some("user:u-20".to_owned())
        );

        // Case 2: Reader scrolled all the way to the top pagination row (row 0)
        // stays anchored to the first surviving content row (`TurnHeader(2)` -> row 2)
        // instead of jumping to the newly prepended top item at row 0.
        assert_eq!(
            plan_scroll_anchor(
                false,
                0,
                before_rows.len(),
                &before_rows,
                &before_projection.items,
                &after_rows,
                &after_projection.items,
            ),
            ScrollAnchorPlan::JumpToRow { new_anchor_ix: 2 }
        );

        // Case 3: Appending a live item at the tail while parked at row 0 keeps
        // the pagination row in place without pushing the reader down.
        let mut appended = before_projection.clone();
        Rc::make_mut(&mut appended.items).push(user_item("u-22", "live tail"));
        Rc::make_mut(&mut appended.turns)[0].len = 3;
        let appended_rows = timeline_rows(&appended, &appended.items, &before_pagination);
        assert_eq!(
            plan_scroll_anchor(
                false,
                0,
                before_rows.len(),
                &before_rows,
                &before_projection.items,
                &appended_rows,
                &appended.items,
            ),
            ScrollAnchorPlan::PreserveExactRow {
                old_anchor_ix: 0,
                new_anchor_ix: 0,
            }
        );

        // Case 4: Reader following the tail keeps tail-follow Reset semantics.
        assert_eq!(
            plan_scroll_anchor(
                true,
                2,
                before_rows.len(),
                &before_rows,
                &before_projection.items,
                &after_rows,
                &after_projection.items,
            ),
            ScrollAnchorPlan::Reset
        );
    }

    fn set_pagination_and_settle(
        cx: &mut VisualTestContext,
        view: &Entity<Workbench>,
        session_key: &SessionKey,
        pagination: HistoryPaginationView,
    ) {
        cx.update(|_, cx| {
            view.update(cx, |view, cx| {
                view.set_history_pagination_for_test(session_key, pagination, cx);
            });
        });
        settle(cx);
    }

    fn assert_pagination_states_render_and_retry(
        cx: &mut VisualTestContext,
        view: &Entity<Workbench>,
        session_key: &SessionKey,
        load_calls: &Cell<usize>,
    ) {
        // Loading state shows non-clickable indicator and hides the action button (STA-03).
        set_pagination_and_settle(
            cx,
            view,
            session_key,
            HistoryPaginationView {
                can_load_older: false,
                loading_older: true,
                reached_visible_limit: false,
                older_error: None,
            },
        );
        cx.update(|window, _| {
            assert!(window.find("timeline-loading-older").visible());
            assert!(window.try_find("timeline-load-older").is_none());
            let texts = test_support::texts(window);
            assert!(texts.iter().any(|t| t.text() == "Loading older messages…"));
        });

        // Error state shows actionable message + Retry button (COPY-03).
        set_pagination_and_settle(
            cx,
            view,
            session_key,
            HistoryPaginationView {
                can_load_older: true,
                loading_older: false,
                reached_visible_limit: false,
                older_error: Some(
                    "Loading older messages timed out. Retry to try again.".to_owned(),
                ),
            },
        );
        let calls_before_retry = load_calls.get();
        cx.update(|window, cx| {
            assert!(window.find("timeline-older-error").visible());
            assert!(window.find("timeline-retry-older").visible());
            window.click("timeline-retry-older", cx);
        });
        settle(cx);
        assert_eq!(load_calls.get(), calls_before_retry + 1);

        // Visible-limit state renders the non-interactive notice.
        set_pagination_and_settle(
            cx,
            view,
            session_key,
            HistoryPaginationView {
                can_load_older: false,
                loading_older: false,
                reached_visible_limit: true,
                older_error: None,
            },
        );
        cx.update(|window, _| {
            assert!(window.find("timeline-older-limit").visible());
            let texts = test_support::texts(window);
            assert!(
                texts
                    .iter()
                    .any(|t| t.text() == "Older messages are hidden above the visible limit")
            );
        });
    }

    fn prepend_turn_one_projection(
        initial: &super::super::WorkbenchProjection,
    ) -> super::super::WorkbenchProjection {
        let mut prepended = initial.clone();
        let mut combined = (10..20)
            .map(|index| user_item(&format!("u-{index}"), &format!("older {index}")))
            .collect::<Vec<_>>();
        combined.extend(prepended.sessions[0].items.iter().cloned());
        prepended.sessions[0].items = Rc::new(combined);
        prepended.sessions[0].turns = Rc::new(vec![
            TurnSpan {
                number: 1,
                start: 0,
                len: 10,
            },
            TurnSpan {
                number: 2,
                start: 10,
                len: 24,
            },
        ]);
        prepended
    }

    fn assert_scroll_anchor_survives_prepend(
        cx: &mut VisualTestContext,
        view: &Entity<Workbench>,
        timeline: &Entity<SessionTimeline>,
        timeline_scroller: &Entity<gpui_kit::component::message_scroller::MessageScrollerState>,
        session_key: &SessionKey,
        initial: &super::super::WorkbenchProjection,
    ) {
        set_pagination_and_settle(
            cx,
            view,
            session_key,
            HistoryPaginationView {
                can_load_older: true,
                ..HistoryPaginationView::default()
            },
        );
        timeline_scroller.update(cx, |scroller, cx| {
            assert!(scroller.scroll_to_item(12, cx));
        });
        cx.update(|window, cx| {
            window.scroll(
                "session-timeline-content",
                gpui_kit::ScrollDelta::Pixels(gpui_kit::point(
                    px(TOP_LOAD_THRESHOLD),
                    px(TEST_SCROLL_DELTA),
                )),
                cx,
            );
        });
        settle(cx);
        let before = timeline_scroller.read_with(cx, |scroller, _| scroller.logical_scroll_top());
        let anchored_id = timeline.read_with(cx, |timeline, _| {
            let state = timeline.states.get(session_key).expect("timeline state");
            item_at_row(&state.rows, before.item_ix)
                .map(|index| state.items[index].stable_id())
                .expect("anchored item id")
        });
        assert!(before.offset_in_item > px(TOP_LOAD_THRESHOLD));

        let prepended = prepend_turn_one_projection(initial);
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                // Exhaust pagination simultaneously with prepending Turn 1.
                view.history_pagination_override
                    .insert(session_key.clone(), HistoryPaginationView::default());
                view.replace_projection(prepended, Some(session_key), window, cx);
            });
        });
        settle(cx);

        let after = timeline_scroller.read_with(cx, |scroller, _| scroller.logical_scroll_top());
        let after_id = timeline.read_with(cx, |timeline, _| {
            let state = timeline.states.get(session_key).expect("timeline state");
            item_at_row(&state.rows, after.item_ix)
                .map(|index| state.items[index].stable_id())
                .expect("relocated anchored item id")
        });
        // 10 items inserted, 1 HistoryPagination row removed -> net row shift is +9.
        assert_eq!(after.item_ix, before.item_ix + 9);
        assert_eq!(after.offset_in_item, before.offset_in_item);
        assert_eq!(after_id, anchored_id);
    }

    #[gpui_kit::test]
    fn timeline_pagination_controls_render_all_states_and_preserve_scroll_anchor_on_prepend(
        cx: &mut TestAppContext,
    ) {
        let mut initial = preview();
        let session_key = initial.sessions[0].key.clone();
        initial.sessions[0].active_turn = None;
        let items = (20..44)
            .map(|index| user_item(&format!("u-{index}"), &format!("message {index}")))
            .collect::<Vec<_>>();
        initial.sessions[0].items = Rc::new(items);
        initial.sessions[0].turns = Rc::new(vec![TurnSpan {
            number: 2,
            start: 0,
            len: 24,
        }]);

        let (handle, view, _) = open_preview(cx, initial.clone());
        let mut cx = VisualTestContext::from_window(handle.into(), cx);
        let load_calls = Rc::new(Cell::new(0usize));
        let load_calls_cb = Rc::clone(&load_calls);
        cx.update(|_, cx| {
            view.update(cx, |view, cx| {
                view.set_load_older_handler_for_test(Rc::new(move |_| {
                    load_calls_cb.set(load_calls_cb.get() + 1);
                    true
                }));
                view.set_history_pagination_for_test(
                    &session_key,
                    HistoryPaginationView {
                        can_load_older: true,
                        ..HistoryPaginationView::default()
                    },
                    cx,
                );
            });
        });
        settle(&mut cx);

        // Initial snapshot anchored at the bottom must not auto-trigger loading.
        assert_eq!(load_calls.get(), 0);

        // Preserve Composer draft selection while triggering Load older messages (STA-06).
        let composer = view
            .read_with(&cx, |view, _| view.composer.clone())
            .expect("Composer");
        let input = composer.read_with(&cx, super::super::composer::Composer::input_state);
        cx.update(|window, cx| {
            input.update(cx, |input, cx| {
                input.set_value("keep selection", window, cx);
                input.set_selected_range(2..6, cx);
            });
        });
        settle(&mut cx);

        // Scroll to the top so the pagination row is visible, then inspect & click.
        let timeline = view
            .read_with(&cx, |view, _| view.timeline.clone())
            .expect("Timeline");
        let timeline_scroller = timeline.read_with(&cx, SessionTimeline::scroller_state);
        timeline_scroller.update(&mut cx, |scroller, cx| {
            assert!(scroller.scroll_to_item(0, cx));
        });
        settle(&mut cx);
        // Auto-load fired once on reaching top while scrolled up; clicking button also works.
        let calls_after_scroll_top = load_calls.get();
        assert_eq!(calls_after_scroll_top, 1);
        cx.update(|window, cx| {
            assert!(window.find("timeline-load-older").visible());
            window.click("timeline-load-older", cx);
        });
        settle(&mut cx);
        assert_eq!(load_calls.get(), calls_after_scroll_top + 1);
        assert_eq!(
            input.read_with(&cx, |input, _| input.selected_range()),
            2..6
        );

        assert_pagination_states_render_and_retry(&mut cx, &view, &session_key, &load_calls);
        assert_scroll_anchor_survives_prepend(
            &mut cx,
            &view,
            &timeline,
            &timeline_scroller,
            &session_key,
            &initial,
        );
    }

    #[test]
    fn compaction_metrics_omit_missing_or_zero_counts() {
        let mut split = CompactionProjection {
            compaction_id: "cmp-split".to_owned(),
            source_command_id: None,
            is_manual: false,
            status: CompactionStatus::Completed,
            summary: None,
            shadowed_item_count: None,
            shadowed_token_count: None,
            anchor_seq: 15,
        };
        assert_eq!(format_compaction_metrics(&split), None);

        split.shadowed_item_count = Some(0);
        split.shadowed_token_count = Some(0);
        assert_eq!(format_compaction_metrics(&split), None);

        split.shadowed_item_count = Some(1);
        split.shadowed_token_count = None;
        assert_eq!(format_compaction_metrics(&split).as_deref(), Some("1 item"));

        split.shadowed_item_count = Some(12);
        split.shadowed_token_count = Some(18_400);
        assert_eq!(
            format_compaction_metrics(&split).as_deref(),
            Some("12 items · ~18.4k tokens")
        );
        assert_eq!(format_compact_tokens(420).as_deref(), Some("420 tokens"));
        assert_eq!(
            format_compact_tokens(125_400).as_deref(),
            Some("~125k tokens")
        );
        assert_eq!(
            format_compact_tokens(999_499).as_deref(),
            Some("~999k tokens")
        );
        assert_eq!(
            format_compact_tokens(999_500).as_deref(),
            Some("~1M tokens")
        );
        assert_eq!(
            format_compact_tokens(999_999).as_deref(),
            Some("~1M tokens")
        );
        assert_eq!(
            format_compact_tokens(1_000_000).as_deref(),
            Some("~1M tokens")
        );
        assert_eq!(
            format_compact_tokens(1_250_000).as_deref(),
            Some("~1.3M tokens")
        );
    }

    #[test]
    fn compaction_scroll_anchor_preserves_identity_on_older_backfill() {
        let mut before = preview().sessions.remove(0);
        before.active_turn = None;
        let window_split_compaction = CompactionProjection {
            compaction_id: "cmp-split".to_owned(),
            source_command_id: None,
            is_manual: false,
            status: CompactionStatus::Completed,
            summary: None,
            shadowed_item_count: None,
            shadowed_token_count: None,
            anchor_seq: 15,
        };
        before.items = Rc::new(vec![
            TimelineItem::Compaction(window_split_compaction.clone()),
            user_item("u-20", "post-compaction turn 2"),
        ]);
        before.turns = Rc::new(vec![TurnSpan {
            number: 2,
            start: 1,
            len: 1,
        }]);
        let before_pagination = HistoryPaginationView {
            can_load_older: true,
            ..HistoryPaginationView::default()
        };
        let before_rows = timeline_rows(&before, &before.items, &before_pagination);
        assert_eq!(before_rows.len(), 4);

        let mut backfilled = window_split_compaction;
        backfilled.summary = Some("Backfilled summary from older history page.".into());
        backfilled.shadowed_item_count = Some(2);
        backfilled.shadowed_token_count = Some(1_500);

        let mut after = before.clone();
        after.items = Rc::new(vec![
            user_item("u-10", "pre-compaction prompt"),
            user_item("u-11", "pre-compaction follow-up"),
            TimelineItem::Compaction(backfilled),
            user_item("u-20", "post-compaction turn 2"),
        ]);
        after.turns = Rc::new(vec![
            TurnSpan {
                number: 1,
                start: 0,
                len: 2,
            },
            TurnSpan {
                number: 2,
                start: 3,
                len: 1,
            },
        ]);
        let after_pagination = HistoryPaginationView::default();
        let after_rows = timeline_rows(&after, &after.items, &after_pagination);
        assert_eq!(after_rows.len(), 5);

        assert_eq!(
            plan_scroll_anchor(
                false,
                1,
                before_rows.len(),
                &before_rows,
                &before.items,
                &after_rows,
                &after.items,
            ),
            ScrollAnchorPlan::PreserveExactRow {
                old_anchor_ix: 1,
                new_anchor_ix: 2,
            }
        );
        assert_eq!(
            item_at_row(&after_rows, 2).map(|idx| after.items[idx].stable_id()),
            Some("compaction:cmp-split".to_owned())
        );
    }

    #[test]
    fn file_reference_parser_handles_quoted_unquoted_dirs_ignores_emails_and_bounds_count() {
        assert_eq!(parse_user_file_references(""), Vec::new());

        let non_matches = [
            "plain text without mentions",
            "Contact alice@example.com or bob@sub.domain.org",
            "bare @ and trailing @",
            "(@src/main.rs) mid-word foo@bar.rs",
            "empty @\"\" and whitespace @\"   \"",
            "unclosed @\"docs/my file.md without end",
            "multiline @\"docs/my\nfile.md\" quote",
        ];
        for sample in non_matches {
            assert_eq!(
                parse_user_file_references(sample),
                vec![UserTextSegment::Text(sample)],
                "sample must remain plain text: {sample:?}"
            );
        }

        let mixed = "Compare @src/main.rs\twith @\"docs/my file.md\".\nCheck @packages/metis-host/ and @\"docs/api specs/\" cc alice@example.com\u{3000}@src/中文.rs";
        assert_eq!(
            parse_user_file_references(mixed),
            vec![
                UserTextSegment::Text("Compare "),
                UserTextSegment::FileRef(UserFileReference {
                    path: "src/main.rs",
                    is_dir: false,
                }),
                UserTextSegment::Text("\twith "),
                UserTextSegment::FileRef(UserFileReference {
                    path: "docs/my file.md",
                    is_dir: false,
                }),
                UserTextSegment::Text(".\nCheck "),
                UserTextSegment::FileRef(UserFileReference {
                    path: "packages/metis-host/",
                    is_dir: true,
                }),
                UserTextSegment::Text(" and "),
                UserTextSegment::FileRef(UserFileReference {
                    path: "docs/api specs/",
                    is_dir: true,
                }),
                UserTextSegment::Text(" cc alice@example.com\u{3000}"),
                UserTextSegment::FileRef(UserFileReference {
                    path: "src/中文.rs",
                    is_dir: false,
                }),
            ]
        );

        // Immediately following `@` after a closing quote lacks a whitespace boundary.
        assert_eq!(
            parse_user_file_references("@\"docs/a b.md\"@src/c.rs"),
            vec![
                UserTextSegment::FileRef(UserFileReference {
                    path: "docs/a b.md",
                    is_dir: false,
                }),
                UserTextSegment::Text("@src/c.rs"),
            ]
        );

        // Unclosed quote stays plain text while a later whitespace-delimited `@` ref still parses.
        assert_eq!(
            parse_user_file_references("@\"unclosed @src/main.rs"),
            vec![
                UserTextSegment::Text("@\"unclosed "),
                UserTextSegment::FileRef(UserFileReference {
                    path: "src/main.rs",
                    is_dir: false,
                }),
            ]
        );

        // Adversarial input with more than `MAX_USER_FILE_REF_CHIPS` references is bounded cleanly.
        let many = (0..(MAX_USER_FILE_REF_CHIPS + 20))
            .map(|idx| format!("@src/file_{idx}.rs"))
            .collect::<Vec<_>>()
            .join(" ");
        let parsed = parse_user_file_references(&many);
        let ref_count = parsed
            .iter()
            .filter(|seg| matches!(seg, UserTextSegment::FileRef(_)))
            .count();
        assert_eq!(ref_count, MAX_USER_FILE_REF_CHIPS);
        assert!(matches!(
            parsed.last(),
            Some(UserTextSegment::Text(tail)) if tail.contains("@src/file_64.rs") && tail.contains("@src/file_83.rs")
        ));

        // Display sanitization strips bidi/control characters and bounds length safely.
        let sanitized_bidi = sanitize_attachment_display_text(
            "src/\u{202E}secret\u{0007}.rs",
            USER_FILE_REF_PATH_MAX_BYTES,
        );
        assert_eq!(sanitized_bidi, "src/secret.rs");
        let long_utf8 = format!("docs/{}.md", "路径段/".repeat(40));
        let sanitized_long =
            sanitize_attachment_display_text(&long_utf8, USER_FILE_REF_PATH_MAX_BYTES);
        assert!(sanitized_long.len() <= USER_FILE_REF_PATH_MAX_BYTES + '…'.len_utf8());
    }
}
