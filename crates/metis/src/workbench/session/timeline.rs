use std::{
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
    sync::{Arc, Mutex},
};

use gpui_kit::{
    App, AppContext as _, Bounds, Context, Entity, FocusHandle, InteractiveElement as _,
    ListOffset, Pixels, Render, RenderOnce, Role, StatefulInteractiveElement as _, StyleRefinement,
    Subscription, WeakEntity, Window,
    base::TestSupportExt as _,
    component::{
        button::Button,
        label::Label,
        message_scroller::{MessageScroller, MessageScrollerState},
        text::TextViewState,
    },
    div,
    prelude::*,
    px, relative, rems,
};

use super::{
    ActiveTurnHeader, ConnectionState, FocusAnchor, MainView, Region, ResolvedTokens, SessionKey,
    SessionProjection, TimelineItem, ToolCallProjection, Workbench,
    host_projection::{JobSummary, SessionJobsProjection},
    session_id,
    tool_call::{self, ToolCardContext, ToolJobAction, ToolToggleHandler},
};
use crate::workbench::markdown::{AgentMarkdown, LinkConfirmation};

const JUMP_BUTTON_OFFSET: f32 = 12.;

/// One virtual-list row. Completed Turns stay item-per-row so long histories
/// keep their virtualization; the active Turn is one bounded card row.
#[derive(Clone, Debug, Eq, PartialEq)]
enum TimelineRow {
    Item {
        index: usize,
    },
    TurnHeader {
        number: u32,
    },
    ActiveTurn {
        start: usize,
        len: usize,
        header: ActiveTurnHeader,
    },
}

fn timeline_rows(projection: &SessionProjection, items: &[TimelineItem]) -> Vec<TimelineRow> {
    let header = projection.active_turn_header();
    let active_number = header.as_ref().map(|header| header.number);
    let first_span_number = projection.turns.first().map(|span| span.number);
    let mut rows = Vec::new();
    let mut cursor = 0;
    let mut active_rendered = false;
    for span in projection.turns.iter() {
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
                header: header.clone().expect("active header for its Turn"),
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
    }
    while cursor < items.len() {
        rows.push(TimelineRow::Item { index: cursor });
        cursor += 1;
    }
    if !active_rendered && let Some(header) = header {
        rows.push(TimelineRow::ActiveTurn {
            start: items.len(),
            len: 0,
            header,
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
        (TimelineRow::Item { index: previous }, TimelineRow::Item { index: current }) => {
            match (previous_items.get(*previous), items.get(*current)) {
                (Some(previous), Some(current)) => same_item_identity(previous, current),
                _ => false,
            }
        }
        (
            TimelineRow::TurnHeader { number: previous },
            TimelineRow::TurnHeader { number: current },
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

fn sync_scroller(
    state: &TimelineSession,
    previous_rows: &[TimelineRow],
    previous_items: &[TimelineItem],
    items: &[TimelineItem],
    cx: &mut Context<SessionTimeline>,
) {
    let old_count = state.scroller.read(cx).item_count();
    let new_count = state.rows.len();
    let identities_stable = old_count == new_count
        && previous_rows
            .iter()
            .zip(state.rows.iter())
            .all(|(previous, current)| same_row_identity(previous, previous_items, current, items));
    if identities_stable {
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
    } else {
        let (anchor, following_tail) = state.scroller.read_with(cx, |scroller, _| {
            (scroller.logical_scroll_top(), scroller.is_following_tail())
        });
        let relocated_anchor = if following_tail {
            None
        } else {
            previous_rows.get(anchor.item_ix).and_then(|previous| {
                state
                    .rows
                    .iter()
                    .position(|current| same_row_identity(previous, previous_items, current, items))
            })
        };
        state.scroller.update(cx, |scroller, cx| {
            if let Some(new_anchor) = relocated_anchor {
                // Keep the surviving anchor itself out of both splices so its
                // stable row identity and intra-row offset survive any rebuild.
                let old_after = old_count - anchor.item_ix - 1;
                let new_after = new_count - new_anchor - 1;
                scroller.splice(0..anchor.item_ix, new_anchor, cx);
                scroller.splice(new_anchor + 1..new_anchor + 1 + old_after, new_after, cx);
            } else {
                scroller.splice(0..old_count, new_count, cx);
            }
            scroller.remeasure_items(0..new_count, cx);
        });
    }
}

fn row_for_item(rows: &[TimelineRow], item: usize) -> Option<usize> {
    rows.iter().position(|row| match row {
        TimelineRow::Item { index } => *index == item,
        TimelineRow::ActiveTurn { start, len, .. } => item >= *start && item < start + len,
        TimelineRow::TurnHeader { .. } => false,
    })
}

fn item_at_row(rows: &[TimelineRow], row: usize) -> Option<usize> {
    match rows.get(row)? {
        TimelineRow::Item { index } => Some(*index),
        TimelineRow::ActiveTurn { start, len, .. } if *len > 0 => Some(*start),
        TimelineRow::TurnHeader { .. } | TimelineRow::ActiveTurn { .. } => None,
    }
}

struct TimelineSession {
    items: Rc<Vec<TimelineItem>>,
    connection: ConnectionState,
    jobs: Rc<SessionJobsProjection>,
    scroller: Entity<MessageScrollerState>,
    markdown: BTreeMap<String, Entity<TextViewState>>,
    item_ids: Vec<String>,
    rows: Rc<Vec<TimelineRow>>,
    tool_focus: BTreeMap<String, FocusHandle>,
    open_tools: BTreeSet<String>,
    tool_bounds: Arc<Mutex<BTreeMap<String, Bounds<Pixels>>>>,
    active_card_bounds: Arc<Mutex<Option<Bounds<Pixels>>>>,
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
        this.set_session(projection, cx);
        this
    }

    pub(super) fn set_session(&mut self, projection: &SessionProjection, cx: &mut Context<Self>) {
        self.session = projection.key.clone();
        self.items = Rc::clone(&projection.items);
        self.pending_link
            .lock()
            .expect("lock pending Markdown link")
            .take();
        self.ensure_state(projection, cx);
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        state.connection = projection.connection;
        let rows = Rc::new(timeline_rows(projection, &self.items));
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
        // Evicted journal rows must not keep parsed Markdown or tool UI alive.
        let visible = item_ids.iter().map(String::as_str).collect::<BTreeSet<_>>();
        state.markdown.retain(|id, _| visible.contains(id.as_str()));
        let calls = self
            .items
            .iter()
            .filter_map(|item| match item {
                TimelineItem::Tool(call) => Some(call.key.call_id.as_str()),
                _ => None,
            })
            .collect::<BTreeSet<_>>();
        state.tool_focus.retain(|id, _| calls.contains(id.as_str()));
        state.open_tools.retain(|id| calls.contains(id.as_str()));
        state
            .tool_bounds
            .lock()
            .expect("lock tool bounds")
            .retain(|id, _| calls.contains(id.as_str()));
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
                TimelineItem::User { .. } => {}
            }
        }
        sync_scroller(state, &previous_rows, &previous_items, &self.items, cx);
        cx.notify();
    }

    fn ensure_state(&mut self, projection: &SessionProjection, cx: &mut Context<Self>) {
        if self.states.contains_key(&projection.key) {
            return;
        }
        let key = projection.key.clone();
        let scroller = cx.new(|cx| MessageScrollerState::new(projection.items.len(), cx));
        let scroll_subscription = cx.observe(&scroller, |_, _, cx| cx.notify());
        self.states.insert(
            key,
            TimelineSession {
                items: Rc::new(Vec::new()),
                connection: projection.connection,
                jobs: Rc::new(SessionJobsProjection::default()),
                scroller,
                markdown: BTreeMap::new(),
                item_ids: Vec::new(),
                rows: Rc::new(Vec::new()),
                tool_focus: BTreeMap::new(),
                open_tools: BTreeSet::new(),
                tool_bounds: Arc::new(Mutex::new(BTreeMap::new())),
                active_card_bounds: Arc::new(Mutex::new(None)),
                _scroll_subscription: scroll_subscription,
            },
        );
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
    pub(super) fn scroller_state(&self, _: &App) -> Entity<MessageScrollerState> {
        self.states
            .get(&self.session)
            .expect("current Timeline state")
            .scroller
            .clone()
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
}

impl Render for SessionTimeline {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let parent = self.parent.upgrade().expect("timeline owner is alive");
        let tokens = parent.read(cx).theme.resolved().clone();
        let Some(state) = self.states.get(&self.session) else {
            return div();
        };
        let scroller = state.scroller.clone();
        let items = Rc::clone(&self.items);
        let rows = Rc::clone(&state.rows);
        let markdown = state.markdown.clone();
        let tool_focus = state.tool_focus.clone();
        let open_tools = state.open_tools.clone();
        let tool_bounds = Arc::clone(&state.tool_bounds);
        let active_card_bounds = Arc::clone(&state.active_card_bounds);
        let connection = state.connection;
        let jobs = Rc::clone(&state.jobs);
        let entity = cx.entity().clone();
        let parent_weak = self.parent.clone();
        let pending_link = Arc::clone(&self.pending_link);
        let show_jump = scroller.read(cx).is_scrolled_up();
        let timeline = MessageScroller::new(
            format!("session-timeline:{}", session_id(&self.session)),
            scroller,
            move |index, window, cx| {
                let rows = &rows;
                let row = rows[index].clone();
                render_row(
                    row,
                    &items,
                    &entity,
                    &parent_weak,
                    &jobs,
                    &markdown,
                    &tool_focus,
                    &open_tools,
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
            .when(show_jump, |this| {
                this.child(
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
                        ),
                )
            })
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

#[allow(clippy::too_many_arguments)]
fn render_row(
    row: TimelineRow,
    items: &[TimelineItem],
    entity: &Entity<SessionTimeline>,
    parent: &WeakEntity<Workbench>,
    jobs: &SessionJobsProjection,
    markdown: &BTreeMap<String, Entity<TextViewState>>,
    tool_focus: &BTreeMap<String, FocusHandle>,
    open_tools: &BTreeSet<String>,
    tool_bounds: &Arc<Mutex<BTreeMap<String, Bounds<Pixels>>>>,
    active_card_bounds: &Arc<Mutex<Option<Bounds<Pixels>>>>,
    connection: ConnectionState,
    pending_link: &Arc<Mutex<Option<String>>>,
    tokens: &ResolvedTokens,
    window: &mut Window,
    cx: &mut App,
) -> gpui_kit::AnyElement {
    match row {
        TimelineRow::Item { index } => div()
            .w_full()
            .px_3()
            .child(render_item(
                items[index].clone(),
                entity,
                parent,
                jobs,
                markdown,
                tool_focus,
                open_tools,
                tool_bounds,
                connection,
                pending_link,
                tokens,
                window,
                cx,
            ))
            .into_any_element(),
        TimelineRow::TurnHeader { number } => render_turn_header(number, tokens),
        TimelineRow::ActiveTurn { start, len, header } => render_active_turn(
            start,
            len,
            header,
            items,
            entity,
            parent,
            jobs,
            markdown,
            tool_focus,
            open_tools,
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

#[allow(clippy::too_many_arguments)]
fn render_active_turn(
    start: usize,
    len: usize,
    header: ActiveTurnHeader,
    items: &[TimelineItem],
    entity: &Entity<SessionTimeline>,
    parent: &WeakEntity<Workbench>,
    jobs: &SessionJobsProjection,
    markdown: &BTreeMap<String, Entity<TextViewState>>,
    tool_focus: &BTreeMap<String, FocusHandle>,
    open_tools: &BTreeSet<String>,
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
                            entity,
                            parent,
                            jobs,
                            markdown,
                            tool_focus,
                            open_tools,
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
    entity: &Entity<SessionTimeline>,
    parent: &WeakEntity<Workbench>,
    jobs: &SessionJobsProjection,
    markdown: &BTreeMap<String, Entity<TextViewState>>,
    tool_focus: &BTreeMap<String, FocusHandle>,
    open_tools: &BTreeSet<String>,
    tool_bounds: &Arc<Mutex<BTreeMap<String, Bounds<Pixels>>>>,
    connection: ConnectionState,
    pending_link: &Arc<Mutex<Option<String>>>,
    tokens: &ResolvedTokens,
    _window: &mut Window,
    _cx: &mut App,
) -> gpui_kit::AnyElement {
    match item {
        TimelineItem::User { id, text } => div()
            .id(format!("user-message-row-{id}"))
            .test_support()
            .flex()
            .w_full()
            .justify_end()
            .child(
                div()
                    .id(format!("user-message-{id}"))
                    .test_support()
                    .max_w(relative(0.8))
                    .rounded_lg()
                    .bg(tokens.projected.selection)
                    .text_color(tokens.projected.foreground)
                    .px_3()
                    .py_2()
                    .child(Label::new(text.as_ref())),
            )
            .into_any_element(),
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
    }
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
