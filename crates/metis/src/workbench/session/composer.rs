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
        menu::{DropdownMenu as _, PopupMenu},
    },
    div,
    prelude::*,
    px,
};

use metis::client::{
    CatalogModel, CatalogProviderFailure, ModelRoute, ModelSelection, UserQuestionOutcome,
};

use super::{
    ApprovalDecision, ApprovalState, ConnectionState, EffectHandler, EffectResult, ExecutionState,
    FocusAnchor, MainView, QueueItemProjection, Region, SessionIntent, SessionKey,
    SessionPermissionPolicy, SessionProjection, StatsInput, ToolCallKey, ToolCallProjection,
    Workbench, approval_dock,
    host_bridge::PromptReceipt,
    host_projection::{UserQuestionLifecycle, UserQuestionProjection},
    logical_id,
    question_dock::{self, QuestionDraftState},
    session_id,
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
    question_focus: FocusHandle,
    question_draft: Option<QuestionDraftState>,
    local_selection: Option<ModelSelection>,
    submitted_draft: Option<String>,
    draft_retry_id: Option<String>,
    next_queue_id: u64,
    open_stats: BTreeSet<StatsDomain>,
    _input_subscription: Subscription,
    _queue_focus_subscription: Subscription,
    _approval_focus_subscription: Subscription,
    _question_focus_subscription: Subscription,
}

type OpenChangeHandler = Rc<dyn Fn(&bool, &mut Window, &mut App)>;

pub(super) struct Composer {
    session: SessionKey,
    connection: ConnectionState,
    generation: u64,
    execution: ExecutionState,
    approval: Option<ToolCallProjection>,
    user_question: Option<UserQuestionProjection>,
    permission: SessionPermissionPolicy,
    models: Rc<Vec<CatalogModel>>,
    catalog_failures: Rc<Vec<CatalogProviderFailure>>,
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
        user_question: Option<UserQuestionProjection>,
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
            user_question,
            permission: projection.permission,
            models: Rc::clone(&projection.models),
            catalog_failures: Rc::default(),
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
        this.sync_question_draft(window, cx);
        this
    }

    pub(super) fn set_session(
        &mut self,
        projection: &SessionProjection,
        user_question: Option<UserQuestionProjection>,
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
        self.user_question = user_question;
        self.permission = projection.permission;
        self.models.clone_from(&projection.models);
        self.initial_selection
            .clone_from(&projection.initial_selection);
        self.loading_models = projection.loading_models;
        self.prompt_pending = projection.prompt_pending;
        self.stats = projection.stats.clone();
        self.feedback = None;
        self.ensure_state(projection, window, cx);
        self.sync_question_draft(window, cx);
        if dispatchable_session {
            self.drain_queue(false, window, cx);
        }
        cx.notify();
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

    fn has_blocking_question(&self) -> bool {
        self.user_question
            .as_ref()
            .is_some_and(|question| question.lifecycle.blocks_composer())
    }

    fn can_dispatch(&self) -> bool {
        self.connection == ConnectionState::Online
            && self.approval.is_none()
            && !self.has_blocking_question()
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
                question_focus,
                question_draft: None,
                local_selection: None,
                submitted_draft: None,
                draft_retry_id: None,
                next_queue_id,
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

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let selection = self.current_selection().cloned();
        let Some(state) = self.states.get_mut(&self.session) else {
            return;
        };
        let input = state.input.clone();
        let text = input.read(cx).value().to_string();
        let decision_pending = self.approval.is_some()
            || self
                .user_question
                .as_ref()
                .is_some_and(|question| question.lifecycle.blocks_composer());
        let action = primary_action(
            self.connection,
            self.execution,
            decision_pending,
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
            } else if self.models.is_empty() {
                "No available models. Configure a model provider and API key before sending.".into()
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
        let decision_pending = self.approval.is_some() || self.has_blocking_question();
        let action_kind = action_kind(self.execution, decision_pending);
        let action = primary_action(
            self.connection,
            self.execution,
            decision_pending,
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
        let catalog_available = self.connection == ConnectionState::Online
            && !self.loading_models
            && host_catalog_ready;
        let (body_cap, question_body_cap) = parent.read(cx).composer_layout_caps(
            window.viewport_size().height.into(),
            self.approval.is_some(),
            self.user_question.is_some(),
        );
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
            .on_action(cx.listener(|this, _: &OpenModelsSettings, window, cx| {
                if let Some(parent) = this.parent.upgrade() {
                    let trigger_focus = this.menu_focus(cx);
                    parent.update(cx, |workbench, cx| {
                        workbench.open_models_settings_from_composer(trigger_focus, window, cx);
                    });
                }
            }))
            .children(approval_dock.map(|dock| approval_dock::render(&dock, cx)))
            .children(question_dock.map(|dock| question_dock::render(&dock, cx)))
            .child(
                div()
                    .id("session-composer-body-region")
                    .test_support()
                    .child(
                        div()
                            .id("session-composer-body")
                            .test_support()
                            .max_h(px(body_cap))
                            .overflow_y_scroll()
                            .track_scroll(&body_scroll)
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
                                            .child(Textarea::new(&input).w_full().bordered(false)),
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
struct OpenModelsSettings;

const MAX_MENU_FAILURE_ROWS: usize = 4;
const MAX_MENU_FAILURE_PROVIDER_BYTES: usize = 24;
const MAX_MENU_FAILURE_REASON_BYTES: usize = 56;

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
        .flex()
        .justify_center()
        .gap_3();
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
