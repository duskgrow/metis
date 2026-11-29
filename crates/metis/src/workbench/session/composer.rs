use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    rc::Rc,
};

use gpui_kit::{
    App, AppContext as _, Context, Entity, FocusHandle, Focusable as _, Render, RenderOnce,
    ScrollHandle, SharedString, Subscription, WeakEntity, Window,
    base::{Disableable as _, TestSupportExt as _},
    component::{
        button::{Button, ButtonVariants as _},
        input::{InputEvent, Textarea, TextareaState},
        label::Label,
        menu::DropdownMenu as _,
    },
    div,
    prelude::*,
    px,
};

use metis::client::{CatalogModel, ModelRoute, ModelSelection};

use super::{
    ApprovalDecision, ApprovalState, ConnectionState, EffectHandler, EffectResult, ExecutionState,
    FocusAnchor, MainView, QueueItemProjection, Region, SessionIntent, SessionKey,
    SessionPermissionPolicy, SessionProjection, StatsInput, ToolCallKey, ToolCallProjection,
    Workbench, approval_dock, host_bridge::PromptReceipt, logical_id, session_id,
};
use crate::workbench::stats::{ContextSegmentKind, StatsProjection};

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum StatsDomain {
    Activity,
    Usage,
    Context,
}

struct QueueItemState {
    id: String,
    input: Entity<TextareaState>,
    retry: Option<QueueRetry>,
    _input_subscription: Subscription,
}

struct QueueRetry {
    text: String,
    request_id: String,
}

#[derive(Default)]
enum QueueDispatch {
    #[default]
    Ready,
    /// The preview recorded an intent without a live transport receipt.
    Recorded,
    Submitting {
        text: String,
    },
    Paused {
        text: String,
        request_id: String,
    },
}

struct ComposerSession {
    input: Entity<TextareaState>,
    queue: Vec<QueueItemState>,
    dispatch: QueueDispatch,
    body_scroll: ScrollHandle,
    queue_focus: FocusHandle,
    menu_focus: FocusHandle,
    stats_focus: BTreeMap<StatsDomain, FocusHandle>,
    approval_focus: FocusHandle,
    local_selection: Option<ModelSelection>,
    submitted_draft: Option<String>,
    draft_retry_id: Option<String>,
    next_queue_id: u64,
    open_stats: BTreeSet<StatsDomain>,
    _input_subscription: Subscription,
    _queue_focus_subscription: Subscription,
    _approval_focus_subscription: Subscription,
}

type OpenChangeHandler = Rc<dyn Fn(&bool, &mut Window, &mut App)>;

/// The composer's height policy. `Fixed` ships; the alternatives exist only in
/// probe builds until the maintainer's pick, then the loser code is deleted.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) enum ComposerLayout {
    /// Scaled fixed region, content top-aligned: a stable split with reserved room.
    #[default]
    Fixed,
    /// The composer hugs its content; the timeline takes the remaining height.
    #[cfg(feature = "design-probe")]
    Hug,
    /// Scaled fixed region with the input card filling it and the stats as a footer.
    #[cfg(feature = "design-probe")]
    Fill,
}

impl ComposerLayout {
    #[cfg(feature = "design-probe")]
    pub(crate) fn parse(value: &str) -> Result<Self, String> {
        match value {
            "a" => Ok(Self::Fixed),
            "b" => Ok(Self::Hug),
            "c" => Ok(Self::Fill),
            other => Err(format!(
                "unknown composer direction {other:?}; expected a, b, or c"
            )),
        }
    }

    // The probe-only directions are absent from production builds, so these
    // predicates are the only place that names them.
    #[cfg(feature = "design-probe")]
    pub(crate) fn hugs(self) -> bool {
        self == Self::Hug
    }

    #[cfg(not(feature = "design-probe"))]
    pub(crate) fn hugs(self) -> bool {
        let _ = self;
        false
    }

    #[cfg(feature = "design-probe")]
    pub(crate) fn fills(self) -> bool {
        self == Self::Fill
    }

    #[cfg(not(feature = "design-probe"))]
    pub(crate) fn fills(self) -> bool {
        let _ = self;
        false
    }
}

pub(super) struct Composer {
    session: SessionKey,
    connection: ConnectionState,
    generation: u64,
    execution: ExecutionState,
    approval: Option<ToolCallProjection>,
    permission: SessionPermissionPolicy,
    models: Rc<Vec<CatalogModel>>,
    initial_selection: Option<ModelSelection>,
    loading_models: bool,
    prompt_pending: bool,
    stats: StatsInput,
    states: BTreeMap<SessionKey, ComposerSession>,
    feedback: Option<SharedString>,
    parent: WeakEntity<Workbench>,
    effects: EffectHandler,
}

impl Composer {
    pub(super) fn new(
        projection: &SessionProjection,
        parent: WeakEntity<Workbench>,
        effects: EffectHandler,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut this = Self {
            session: projection.key.clone(),
            connection: projection.connection,
            generation: projection.generation,
            execution: projection.execution,
            approval: projection.decision_surface().cloned(),
            permission: projection.permission,
            models: Rc::clone(&projection.models),
            initial_selection: projection.initial_selection.clone(),
            loading_models: projection.loading_models,
            prompt_pending: projection.prompt_pending,
            stats: projection.stats.clone(),
            states: BTreeMap::new(),
            feedback: None,
            parent,
            effects,
        };
        this.ensure_state(projection, window, cx);
        this
    }

    pub(super) fn set_session(
        &mut self,
        projection: &SessionProjection,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Only a Session whose Composer state already exists may drain, which
        // keeps construction and the first sight of a Session side-effect free.
        // A switch back to a known idle Session still hands its Queue head over.
        let dispatchable_session = self.states.contains_key(&projection.key);
        self.session = projection.key.clone();
        self.connection = projection.connection;
        self.generation = projection.generation;
        self.execution = projection.execution;
        self.approval = projection.decision_surface().cloned();
        self.permission = projection.permission;
        self.models.clone_from(&projection.models);
        self.initial_selection
            .clone_from(&projection.initial_selection);
        self.loading_models = projection.loading_models;
        self.prompt_pending = projection.prompt_pending;
        self.stats = projection.stats.clone();
        self.feedback = None;
        self.ensure_state(projection, window, cx);
        if dispatchable_session {
            self.drain_queue(false, window, cx);
        }
        cx.notify();
    }

    fn can_dispatch(&self) -> bool {
        self.connection == ConnectionState::Online
            && self.approval.is_none()
            && self.execution.is_idle()
            && !self.prompt_pending
    }

    /// Hold one Queue head until the Host acknowledges its admission. After a
    /// failed handoff, wait for the user so later idle events cannot replay it.
    fn drain_queue(&mut self, retry: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        if (self.connection != ConnectionState::Online || !self.execution.is_idle())
            && matches!(state.dispatch, QueueDispatch::Recorded)
        {
            state.dispatch = QueueDispatch::Ready;
        }
        if !self.can_dispatch() {
            return;
        }
        let Some(head) = self
            .queue_head(cx)
            .filter(|head| !head.text.trim().is_empty())
        else {
            return;
        };
        let dispatch = &self.states[&self.session].dispatch;
        let retry_id = match dispatch {
            QueueDispatch::Ready => head.retry_id,
            QueueDispatch::Paused { text, request_id } if retry => {
                (*text == head.text).then(|| request_id.clone())
            }
            _ => return,
        };
        let Some(selection) = self.current_selection() else {
            return;
        };
        let result = (self.effects.borrow_mut())(SessionIntent::Send {
            session: self.session.clone(),
            generation: self.generation,
            text: head.text.clone(),
            selection: selection.clone(),
            retry_id,
        });
        let session = self.session.clone();
        match result {
            EffectResult::PromptSubmitted => {
                self.prompt_pending = true;
                if let Some(state) = self.states.get_mut(&session) {
                    state.dispatch = QueueDispatch::Submitting { text: head.text };
                }
                cx.notify();
            }
            EffectResult::Recorded => {
                self.remove_dispatched_item(&session, &head.id, window, cx);
                if let Some(state) = self.states.get_mut(&session) {
                    state.dispatch = QueueDispatch::Recorded;
                }
            }
            // Unavailable also covers a bounded transport channel that was
            // full, not only a missing connection: the row stays queued and the
            // next projection retries it. The replacement that delivered this
            // projection may still write a Host notice afterwards, so only fill
            // an empty notice slot.
            EffectResult::Unavailable => {
                let this = cx.weak_entity();
                window.defer(cx, move |_, cx| {
                    let _ = this.update(cx, |this, cx| {
                        if this.feedback.is_some() {
                            return;
                        }
                        this.feedback = Some(
                            "The queued message was not submitted to the Host; it stays in the Queue."
                                .into(),
                        );
                        cx.notify();
                    });
                });
            }
        }
    }

    fn queue_head(&self, cx: &App) -> Option<QueueHead> {
        let head = self.states.get(&self.session)?.queue.first()?;
        let text = head.input.read(cx).value().to_string();
        Some(QueueHead {
            id: head.id.clone(),
            retry_id: head
                .retry
                .as_ref()
                .filter(|retry| retry.text == text)
                .map(|retry| retry.request_id.clone()),
            text,
        })
    }

    fn new_queue_item(
        session: &SessionKey,
        item: &QueueItemProjection,
        parent: WeakEntity<Workbench>,
        retry_id: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> QueueItemState {
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(1, 4)
                .placeholder("Queued message")
                .default_value(item.text.clone())
        });
        let changed_input = input.clone();
        let changed_session = session.clone();
        let changed_item_id = item.id.clone();
        let changed_parent = parent.clone();
        let focused_session = session.clone();
        let focused_item_id = item.id.clone();
        let subscription = cx.subscribe(&input, move |_, _, event, cx| match event {
            InputEvent::Change => {
                let input = changed_input.clone();
                let session = changed_session.clone();
                let item_id = changed_item_id.clone();
                let parent = changed_parent.clone();
                cx.defer(move |cx| {
                    let text = input.read(cx).value().to_string();
                    if let Some(parent) = parent.upgrade() {
                        parent.update(cx, |parent, _| {
                            parent.queue_item_changed(&session, &item_id, text);
                        });
                    }
                });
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
        QueueItemState {
            id: item.id.clone(),
            input,
            retry: retry_id.map(|request_id| QueueRetry {
                text: item.text.clone(),
                request_id,
            }),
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

    fn ensure_state(
        &mut self,
        projection: &SessionProjection,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.states.contains_key(&projection.key) {
            return;
        }
        let key = projection.key.clone();
        let draft = String::new();
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 8)
                .placeholder("给 Agent 发消息")
                .default_value(draft)
        });

        let subscription_key = key.clone();
        let input_subscription = cx.subscribe(&input, move |this, _, event, cx| match event {
            InputEvent::Change => {
                if let Some(state) = this.states.get_mut(&subscription_key) {
                    state.submitted_draft = None;
                    state.draft_retry_id = None;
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
        let approval_focus = cx.focus_handle();
        let approval_focus_subscription =
            cx.on_focus_in(&approval_focus, window, |this, window, cx| {
                let Some(state) = this.states.get(&this.session) else {
                    return;
                };
                let focus = state.approval_focus.clone();
                if !focus.contains_focused(window, cx) {
                    return;
                }
                let Some(call) = this.approval.as_ref() else {
                    return;
                };
                let anchor =
                    FocusAnchor::new(MainView::Session(this.session.clone()), Region::Approval)
                        .with_item(call.key.call_id.clone());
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
        let (queue_focus, queue_focus_subscription) = Self::queue_focus_scope(window, cx);

        let stats_focus = [
            StatsDomain::Activity,
            StatsDomain::Usage,
            StatsDomain::Context,
        ]
        .into_iter()
        .map(|domain| (domain, cx.focus_handle()))
        .collect();
        let queue = projection
            .queue
            .iter()
            .map(|item| Self::new_queue_item(&key, item, self.parent.clone(), None, window, cx))
            .collect();
        let next_queue_id = next_queue_id(&key, &projection.queue);
        self.states.insert(
            key,
            ComposerSession {
                input,
                queue,
                dispatch: QueueDispatch::Ready,
                body_scroll: ScrollHandle::new(),
                queue_focus,
                menu_focus: cx.focus_handle(),
                stats_focus,
                approval_focus,
                local_selection: None,
                submitted_draft: None,
                draft_retry_id: None,
                next_queue_id,
                open_stats: BTreeSet::new(),
                _input_subscription: input_subscription,
                _queue_focus_subscription: queue_focus_subscription,
                _approval_focus_subscription: approval_focus_subscription,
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
    pub(super) fn body_scroll(&self) -> Option<&ScrollHandle> {
        self.states
            .get(&self.session)
            .map(|state| &state.body_scroll)
    }

    pub(super) fn menu_focus(&self, _: &App) -> FocusHandle {
        self.states
            .get(&self.session)
            .expect("current Composer state")
            .menu_focus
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

    fn queue_snapshot(&self, session: &SessionKey, cx: &App) -> Option<Vec<QueueItemProjection>> {
        self.states.get(session).map(|state| {
            state
                .queue
                .iter()
                .map(|item| QueueItemProjection {
                    id: item.id.clone(),
                    text: item.input.read(cx).value().to_string(),
                })
                .collect()
        })
    }

    // Queue contents are client-local; a Host snapshot cannot replace them.
    pub(super) fn apply_local_queue(&self, session: &mut SessionProjection, cx: &App) {
        if let Some(queue) = self.queue_snapshot(&session.key, cx) {
            session.queue = queue;
        }
    }

    fn schedule_queue_sync(
        &self,
        session: &SessionKey,
        removed_item: Option<String>,
        focus_item: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(queue) = self.queue_snapshot(session, cx) else {
            return;
        };
        let session = session.clone();
        let parent = self.parent.clone();
        window.defer(cx, move |window, cx| {
            if let Some(parent) = parent.upgrade() {
                parent.update(cx, |parent, cx| {
                    parent.replace_queue(session, queue, removed_item, focus_item, window, cx);
                });
            }
        });
    }

    fn cancel_queue_item(&mut self, item_id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        let Some(index) = state.queue.iter().position(|item| item.id == item_id) else {
            return;
        };
        if index == 0 && matches!(state.dispatch, QueueDispatch::Submitting { .. }) {
            return;
        }
        let resume = index == 0 && matches!(state.dispatch, QueueDispatch::Paused { .. });
        if resume {
            state.dispatch = QueueDispatch::Ready;
        }
        state.queue.remove(index);
        let focus_item = state
            .queue
            .get(index)
            .or_else(|| state.queue.last())
            .map(|item| item.id.clone());
        // Cancel is a user action on the focused row, so focus lands on the row
        // that takes its place, seeded from the removed anchor.
        self.schedule_queue_sync(
            &self.session,
            Some(item_id.to_owned()),
            focus_item,
            window,
            cx,
        );
        if resume {
            self.drain_queue(false, window, cx);
        }
        cx.notify();
    }

    /// A dispatched row leaves the Queue without any focus restoration: the
    /// Host-driven update that delivered the projection must not take keyboard
    /// focus from the Composer draft.
    fn remove_dispatched_item(
        &mut self,
        session: &SessionKey,
        item_id: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(session) else {
            return;
        };
        let Some(index) = state.queue.iter().position(|item| item.id == item_id) else {
            return;
        };
        state.queue.remove(index);
        self.schedule_queue_sync(session, None, None, window, cx);
        cx.notify();
    }

    #[cfg(test)]
    pub(super) fn queue_input(&self, item_id: &str, _: &App) -> Option<Entity<TextareaState>> {
        self.states
            .get(&self.session)?
            .queue
            .iter()
            .find_map(|item| (item.id == item_id).then(|| item.input.clone()))
    }

    fn preferred_selection(&self) -> Option<&ModelSelection> {
        self.states
            .get(&self.session)?
            .local_selection
            .as_ref()
            .or(self.initial_selection.as_ref())
    }

    fn current_selection(&self) -> Option<&ModelSelection> {
        self.preferred_selection()
            .filter(|selection| self.models.iter().any(|model| model.supports(selection)))
    }

    pub(super) fn settle_prompt(
        &mut self,
        receipt: PromptReceipt,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(state) = self.states.get_mut(&receipt.session) else {
            return;
        };
        if matches!(state.dispatch, QueueDispatch::Submitting { .. }) {
            let QueueDispatch::Submitting { text } = std::mem::take(&mut state.dispatch) else {
                unreachable!("matched a submitting Queue")
            };
            if receipt.accepted {
                if let Some(item) = state.queue.first() {
                    let id = item.id.clone();
                    self.remove_dispatched_item(&receipt.session, &id, window, cx);
                }
            } else {
                state.dispatch = QueueDispatch::Paused {
                    text,
                    request_id: receipt.request_id,
                };
            }
        } else if let Some(text) = state.submitted_draft.take()
            && state.input.read(cx).value().as_ref() == text
        {
            if receipt.accepted {
                state.draft_retry_id = None;
                state
                    .input
                    .update(cx, |input, cx| input.set_value("", window, cx));
            } else {
                state.draft_retry_id = Some(receipt.request_id);
            }
        }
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
    pub(super) fn feedback(&self) -> Option<String> {
        self.feedback.as_ref().map(ToString::to_string)
    }

    #[cfg(test)]
    pub(super) fn retained_session_count(&self) -> usize {
        self.states.len()
    }

    fn select_model(&mut self, route: &ModelRoute, window: &mut Window, cx: &mut Context<Self>) {
        let Some(model) = self.models.iter().find(|model| &model.route == route) else {
            return;
        };
        self.choose(
            ModelSelection {
                route: route.clone(),
                effort: model.default_effort.clone(),
            },
            window,
            cx,
        );
    }

    fn select_effort(
        &mut self,
        selection: &ModelSelection,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self
            .preferred_selection()
            .is_some_and(|current| current.route == selection.route)
            && self.models.iter().any(|model| model.supports(selection))
        {
            self.choose(selection.clone(), window, cx);
        }
    }

    fn choose(&mut self, selection: ModelSelection, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(state) = self.states.get_mut(&self.session) {
            state.local_selection = Some(selection);
            self.feedback = None;
            self.drain_queue(false, window, cx);
            cx.notify();
        }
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

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let selection = self.current_selection().cloned();
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        let input = state.input.clone();
        let text = input.read(cx).value().to_string();
        let action = primary_action(
            self.connection,
            self.execution,
            self.approval.is_some(),
            selection.is_some(),
            &text,
        );
        if state.submitted_draft.is_some()
            || (action == Some(ComposerAction::Send) && self.prompt_pending)
        {
            return;
        }
        let Some(action) = action else {
            self.feedback = Some(if self.connection == ConnectionState::Offline {
                "Offline: Send and Queue are unavailable; the draft is preserved.".into()
            } else if text.trim().is_empty() {
                "Write a message before sending.".into()
            } else {
                "Select an available Model and a valid Effort before sending.".into()
            });
            cx.notify();
            return;
        };
        let selection = selection.expect("primary action requires a valid model");
        let queued_retry_id = state.draft_retry_id.clone();
        let (intent, queued_item) = match action {
            ComposerAction::Send => (
                SessionIntent::Send {
                    session: self.session.clone(),
                    generation: self.generation,
                    text: text.clone(),
                    selection,
                    retry_id: state.draft_retry_id.clone(),
                },
                None,
            ),
            ComposerAction::Queue => {
                let id = allocate_queue_id(&self.session, state);
                let item = QueueItemProjection {
                    id,
                    text: text.clone(),
                };
                (
                    SessionIntent::Queue {
                        item_id: item.id.clone(),
                        session: self.session.clone(),
                        text: item.text.clone(),
                        selection,
                    },
                    Some(item),
                )
            }
        };
        let result = (self.effects.borrow_mut())(intent);
        if result == EffectResult::PromptSubmitted {
            self.prompt_pending = true;
            state.submitted_draft = Some(text);
        }
        if result == EffectResult::Recorded
            && let Some(item) = queued_item
        {
            state.draft_retry_id = None;
            input.update(cx, |input, cx| input.set_value("", window, cx));
            let retry_id = queued_retry_id;
            let item = Self::new_queue_item(
                &self.session,
                &item,
                self.parent.clone(),
                retry_id,
                window,
                cx,
            );
            if let Some(state) = self.states.get_mut(&self.session) {
                state.queue.push(item);
            }
            self.schedule_queue_sync(&self.session, None, None, window, cx);
        }
        self.feedback = Some(match result {
            EffectResult::Recorded => {
                "Intent recorded locally; no Host acceptance or execution is claimed.".into()
            }
            EffectResult::PromptSubmitted => "Submitting to the Host…".into(),
            EffectResult::Unavailable => {
                "The prompt was not submitted; the draft is preserved.".into()
            }
        });
        cx.notify();
    }
}

impl Render for Composer {
    #[allow(clippy::too_many_lines)] // The single native Composer row stays together.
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
        let body_scroll = state.body_scroll.clone();
        let draft = input.read(cx).value().to_string();
        let selection = self.current_selection();
        let action_kind = action_kind(self.execution, self.approval.is_some());
        let action = primary_action(
            self.connection,
            self.execution,
            self.approval.is_some(),
            selection.is_some(),
            &draft,
        );
        let submit_disabled = action.is_none()
            || state.submitted_draft.is_some()
            || (action_kind == ComposerAction::Send && self.prompt_pending);
        let preferred = self.preferred_selection().cloned();
        let menu_focus = state.menu_focus.clone();
        let queue_focus = state.queue_focus.clone();
        let stats_focus = state.stats_focus.clone();
        let open_stats = state.open_stats.clone();
        let parent = self.parent.upgrade().expect("composer owner is alive");
        let (layout, queue_cap) = {
            let workbench = parent.read(cx);
            (workbench.composer_layout, workbench.composer_queue_cap())
        };
        let hug = layout.hugs();
        let fill = layout.fills();
        let menu_listener = window.listener_for(&parent, |this, open: &bool, window, cx| {
            this.model_menu_changed(*open, window, cx);
        });
        let stats_projection = StatsProjection::project(self.stats.clone());
        let stats_dock = render_stats(
            &stats_projection,
            &self.session,
            &stats_focus,
            &open_stats,
            &cx.weak_entity(),
        );
        let queue = state
            .queue
            .iter()
            .map(|item| (item.id.clone(), item.input.clone()))
            .collect::<Vec<_>>();
        let queue_len = queue.len();
        // A flex child only fills a scroll container that has a definite height;
        // the fill direction therefore drops the scroll when the queue is empty
        // and falls back to the scrolling body once queue items need room.
        let fill_body = fill && queue.is_empty();
        let queue_submitting = matches!(state.dispatch, QueueDispatch::Submitting { .. });
        let queue_paused = matches!(state.dispatch, QueueDispatch::Paused { .. });
        let queue_can_retry = self.can_dispatch()
            && selection.is_some()
            && queue
                .first()
                .is_some_and(|(_, input)| !input.read(cx).value().trim().is_empty());
        let feedback = self.feedback.clone();
        let approval_dock = self.approval.clone().map(|call| {
            let can_approve = self.connection == ConnectionState::Online
                && call.key.session == self.session
                && matches!(call.approval, ApprovalState::Pending);
            approval_dock::DockContext {
                heading: approval_dock::heading(call.approval),
                notice: approval_dock::unavailable_notice(
                    self.connection,
                    call.approval,
                    can_approve,
                ),
                show_source: self.connection == ConnectionState::Online
                    && matches!(call.approval, ApprovalState::Pending | ApprovalState::Stale),
                call,
                generation: self.generation,
                can_approve,
                focus: state.approval_focus.clone(),
                tokens: tokens.clone(),
            }
        });

        div()
            .id("session-composer")
            .test_support()
            .flex()
            .flex_col()
            .when(hug, gpui_kit::Styled::w_full)
            .when(!hug, gpui_kit::Styled::size_full)
            .gap_2()
            .py_2()
            .text_color(tokens.projected.foreground)
            .text_size(tokens.metis.metadata_font_size)
            .on_action(cx.listener(|this, action: &SelectModel, window, cx| {
                if action.session == this.session && action.generation == this.generation {
                    this.select_model(&action.route, window, cx);
                }
            }))
            .on_action(cx.listener(|this, action: &SelectEffort, window, cx| {
                if action.session == this.session && action.generation == this.generation {
                    this.select_effort(&action.selection, window, cx);
                }
            }))
            .children(approval_dock.map(|dock| approval_dock::render(&dock, cx)))
            .child(
                div()
                    .id("session-composer-body-region")
                    .test_support()
                    .when(!hug, |this| this.flex_1().min_h_0().relative())
                    .child(
                        div()
                            .id("session-composer-body")
                            .test_support()
                            .when(hug, |this| this.max_h(px(queue_cap)).overflow_y_scroll())
                            .when(!hug, |this| this.absolute().inset_0())
                            .when(
                                !fill_body,
                                gpui_kit::StatefulInteractiveElement::overflow_y_scroll,
                            )
                            .when(!fill_body, |this| this.track_scroll(&body_scroll))
                            .when(fill_body, gpui_kit::Styled::flex)
                            .flex_col()
                            .gap_2()
                            .children((!queue.is_empty()).then(|| {
                                div()
                                    .id("session-queue")
                                    .test_support()
                                    .flex_col()
                                    .gap_2()
                                    .track_focus(&queue_focus)
                                    .child(Label::new(format!("Queue · {queue_len}")))
                                    .children(queue.into_iter().enumerate().map(
                                        |(index, (item_id, input))| {
                                            let submitting = index == 0 && queue_submitting;
                                            let paused = index == 0 && queue_paused;
                                            let cancel_id = item_id.clone();
                                            div()
                                                .id(format!("queue-item:{item_id}"))
                                                .test_support()
                                                .flex()
                                                .items_start()
                                                .gap_2()
                                                .p_1()
                                                .rounded_md()
                                                .border_1()
                                                .border_color(tokens.projected.border)
                                                .bg(tokens.metis.code_surface)
                                                .child(
                                                    div()
                                                        .id(format!("queue-editor:{item_id}"))
                                                        .test_support()
                                                        .flex_1()
                                                        .min_w_0()
                                                        .child(
                                                            Textarea::new(&input)
                                                                .w_full()
                                                                .bordered(false)
                                                                .disabled(submitting),
                                                        ),
                                                )
                                                .children(
                                                    submitting.then(|| Label::new("Submitting…")),
                                                )
                                                .children(paused.then(|| {
                                                    Button::new("queue-retry")
                                                        .label("Retry")
                                                        .disabled(!queue_can_retry)
                                                        .on_click(cx.listener(
                                                            |this, _, window, cx| {
                                                                this.drain_queue(true, window, cx);
                                                            },
                                                        ))
                                                }))
                                                .child(
                                                    Button::new(format!("queue-cancel:{item_id}"))
                                                        .label("Cancel")
                                                        .disabled(submitting)
                                                        .on_click(cx.listener(
                                                            move |this, _, window, cx| {
                                                                this.cancel_queue_item(
                                                                    &cancel_id, window, cx,
                                                                );
                                                            },
                                                        )),
                                                )
                                        },
                                    ))
                            }))
                            .children(feedback.map(|feedback| {
                                div()
                                    .id("composer-feedback")
                                    .test_support()
                                    .text_color(tokens.metis.foreground_secondary)
                                    .child(Label::new(feedback))
                            }))
                            .child(
                                div()
                                    .id("composer-card")
                                    .test_support()
                                    .when(fill, |this| this.flex().flex_1().min_h_0())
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
                                            .when(fill, |this| this.flex_1().min_h_0())
                                            .child(
                                                Textarea::new(&input)
                                                    .w_full()
                                                    .bordered(false)
                                                    .when(fill, gpui_kit::Styled::h_full),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .id("composer-toolbar")
                                            .test_support()
                                            .flex()
                                            .items_center()
                                            .gap_2()
                                            .child(
                                                div()
                                                    .text_color(tokens.metis.foreground_secondary)
                                                    .child(Label::new(match self.permission {
                                                        SessionPermissionPolicy::AskEachTime => {
                                                            "Ask each time"
                                                        }
                                                    })),
                                            )
                                            .child(div().flex_1())
                                            .child(ModelEffortControl {
                                                models: Rc::clone(&self.models),
                                                preferred,
                                                loading: self.loading_models,
                                                session: self.session.clone(),
                                                generation: self.generation,
                                                focus: menu_focus,
                                                on_open_change: Rc::new(move |open, window, cx| {
                                                    menu_listener(open, window, cx);
                                                }),
                                            })
                                            .child(
                                                Button::new("composer-submit")
                                                    .ghost()
                                                    .label(match action_kind {
                                                        ComposerAction::Send => "Send",
                                                        ComposerAction::Queue => "Queue",
                                                    })
                                                    .disabled(submit_disabled)
                                                    .on_click(cx.listener(
                                                        |this, _, window, cx| {
                                                            this.submit(window, cx);
                                                        },
                                                    )),
                                            ),
                                    ),
                            )
                            .children(stats_dock),
                    ),
            )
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

#[derive(gpui_kit::IntoElement)]
struct ModelEffortControl {
    models: Rc<Vec<CatalogModel>>,
    preferred: Option<ModelSelection>,
    loading: bool,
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
            |model| {
                model_label(
                    model,
                    self.models
                        .iter()
                        .any(|other| other.route != model.route && other.name == model.name),
                )
            },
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
        let disabled = self.models.is_empty();
        let models = self.models;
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
                let model_rows = Rc::clone(&models);
                let model_session = session.clone();
                let selected_route = preferred.as_ref().map(|selection| selection.route.clone());
                let checked_route = selected_route.clone();
                let menu = menu.action_context(action_context.clone()).submenu(
                    "Model",
                    window,
                    cx,
                    move |menu, _, _| {
                        let mut names = HashMap::new();
                        for model in model_rows.iter() {
                            *names.entry(model.name.as_str()).or_insert(0usize) += 1;
                        }
                        model_rows.iter().fold(menu, |menu, model| {
                            menu.menu_with_check(
                                model_label(model, names[model.name.as_str()] > 1),
                                checked_route.as_ref() == Some(&model.route),
                                Box::new(SelectModel {
                                    session: model_session.clone(),
                                    generation,
                                    route: model.route.clone(),
                                }),
                            )
                        })
                    },
                );
                let Some(model) = selected_route
                    .and_then(|route| models.iter().find(|model| model.route == route))
                    .filter(|model| !model.efforts.is_empty())
                else {
                    return menu;
                };
                let selected_effort = preferred
                    .as_ref()
                    .and_then(|selection| selection.effort.clone())
                    .or_else(|| model.default_effort.clone());
                let route = model.route.clone();
                let efforts = model.efforts.clone();
                let has_default = model.default_effort.is_some();
                let effort_session = session.clone();
                menu.submenu("Effort", window, cx, move |menu, _, _| {
                    let effort_action = |effort| {
                        Box::new(SelectEffort {
                            session: effort_session.clone(),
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
                        menu.menu_with_check(
                            "Default",
                            selected_effort.is_none(),
                            effort_action(None),
                        )
                    };
                    efforts.iter().fold(menu, |menu, effort| {
                        menu.menu_with_check(
                            effort.name.clone(),
                            selected_effort.as_ref() == Some(&effort.id),
                            effort_action(Some(effort.id.clone())),
                        )
                    })
                })
            })
            .on_open_change(move |open, window, cx| on_open_change(open, window, cx))
    }
}

fn model_label(model: &CatalogModel, duplicate: bool) -> String {
    if duplicate {
        format!(
            "{} · {}/{}",
            model.name, model.route.provider, model.route.model
        )
    } else {
        model.name.clone()
    }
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
    let mut dock = div().id("composer-stats").flex().justify_center().gap_3();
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
    super::super::disclosure::Disclosure::new(
        id,
        open.contains(&domain),
        focus
            .get(&domain)
            .cloned()
            .expect("stats focus is installed"),
    )
    .summary(summary)
    .body(details)
    .on_toggle(move |open, _, cx| {
        owner
            .update(cx, |composer, cx| composer.toggle_stats(domain, open, cx))
            .expect("composer owner is alive");
    })
}

struct QueueHead {
    id: String,
    retry_id: Option<String>,
    text: String,
}

fn next_queue_id(session: &SessionKey, queue: &[QueueItemProjection]) -> u64 {
    let prefix = format!("{}:queue-intent:", session_id(session));
    queue
        .iter()
        .filter_map(|item| {
            item.id
                .strip_prefix(&prefix)
                .and_then(|suffix| suffix.parse::<u64>().ok())
        })
        .max()
        .unwrap_or_default()
}

fn allocate_queue_id(session: &SessionKey, state: &mut ComposerSession) -> String {
    state.next_queue_id += 1;
    format!(
        "{}:queue-intent:{}",
        session_id(session),
        state.next_queue_id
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
