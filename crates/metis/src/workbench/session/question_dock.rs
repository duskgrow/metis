//! The user-question dock: a single-question step surface above the composer.
//!
//! Follows Direction A in `docs/design/evidence/user-questions-brief.md`:
//! anchored above `session-composer-body-region` (below `ApprovalDock` if both
//! coexist), single bounded vertical scroll owner inside `render_question_body`,
//! non-color status & selection markers, and safe Markdown rendering through
//! `AgentMarkdown` with `LinkConfirmation`.

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use gpui_kit::{
    AnyElement, App, AppContext as _, BoxShadow, Context, Entity, FocusHandle, IntoElement, Point,
    ScrollHandle, SharedString, Subscription, Window,
    base::{Button as BaseButton, Disableable as _, TestSupportExt as _},
    component::{
        button::{Button, ButtonVariants},
        input::{InputEvent, Textarea, TextareaState},
        label::Label,
        text::TextViewState,
    },
    div,
    prelude::*,
    px,
};
use metis::client::{
    UserQuestionAnswer, UserQuestionErrorCode, UserQuestionIntent, UserQuestionItem,
    UserQuestionOutcome,
};

use super::{
    Composer, ConnectionState, SessionKey, ToolCallKey,
    host_projection::{UserQuestionLifecycle, UserQuestionProjection},
};
use crate::workbench::{
    markdown::{AgentMarkdown, LinkConfirmation},
    theme::ResolvedTokens,
};

const OPTION_ROW_MIN_HEIGHT: f32 = 28.;
const ACTION_MIN_HEIGHT: f32 = 28.;
const FOCUS_RING_BLUR: f32 = 0.;
const FOCUS_RING_SPREAD: f32 = 2.;

/// Per-question answer draft keyed by `question.id` inside `QuestionDraftState`.
pub(super) struct QuestionItemDraft {
    pub(super) selected: Vec<String>,
    pub(super) custom_active: bool,
    pub(super) skipped: bool,
    pub(super) last_custom_text: String,
    pub(super) custom_input: Entity<TextareaState>,
    _input_subscription: Subscription,
    _observe_subscription: Subscription,
}

impl QuestionItemDraft {
    pub(super) fn custom_text(&self, cx: &App) -> Option<String> {
        let value = self.custom_input.read(cx).value();
        let trimmed = value.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    }

    pub(super) fn effective_custom(&self, item: &UserQuestionItem, cx: &App) -> Option<String> {
        if matches!(item.intent, Some(UserQuestionIntent::Approval { .. })) {
            return None;
        }
        if item.options.is_empty() || self.custom_active {
            self.custom_text(cx)
        } else {
            None
        }
    }

    pub(super) fn has_answer(&self, item: &UserQuestionItem, cx: &App) -> bool {
        !self.selected.is_empty() || self.effective_custom(item, cx).is_some()
    }
}

/// Session-scoped draft state bound to one `(SessionKey, event_id)`.
pub(super) struct QuestionDraftState {
    pub(super) event_id: String,
    pub(super) current_step: usize,
    pub(super) body_scroll: ScrollHandle,
    pub(super) pending_link: Arc<Mutex<Option<String>>>,
    pub(super) answers: BTreeMap<String, QuestionItemDraft>,
    pub(super) markdown: BTreeMap<String, Entity<TextViewState>>,
}

impl QuestionDraftState {
    pub(super) fn new(
        session: &SessionKey,
        projection: &UserQuestionProjection,
        window: &mut Window,
        cx: &mut Context<Composer>,
    ) -> Self {
        let mut answers = BTreeMap::new();
        let mut markdown = BTreeMap::new();

        for item in &projection.questions {
            let question_text = display_question_text(item);
            let question_key = question_markdown_key(&item.id);
            markdown.insert(
                question_key,
                cx.new(|cx| TextViewState::markdown(question_text, cx)),
            );

            if let Some(detail) = display_detail_text(item) {
                let detail_key = detail_markdown_key(&item.id);
                markdown.insert(detail_key, cx.new(|cx| TextViewState::markdown(detail, cx)));
            }

            let placeholder = if item.options.is_empty() {
                "Type your answer..."
            } else {
                "Type another answer..."
            };
            let min_rows = if item.options.is_empty() { 2 } else { 1 };
            let custom_input = cx.new(|cx| {
                TextareaState::new(window, cx)
                    .auto_grow(min_rows, 4)
                    .placeholder(placeholder)
            });

            let sub_session = session.clone();
            let sub_event_id = projection.event_id.clone();
            let sub_question_id = item.id.clone();
            let obs_session = session.clone();
            let obs_event_id = projection.event_id.clone();
            let obs_question_id = item.id.clone();
            let is_single_select = !item.multi_select && !item.options.is_empty();
            // `TextareaState::set_value` notifies observers without emitting `InputEvent::Change`,
            // while keyboard edits emit both. Observing with `last_custom_text` deduplication
            // handles both paths without re-checking "Other" on blur or cursor notifications.
            let observe_subscription = cx.observe(&custom_input, move |this, input, cx| {
                let current_value = input.read(cx).value().to_string();
                this.on_question_custom_changed(
                    &obs_session,
                    &obs_event_id,
                    &obs_question_id,
                    is_single_select,
                    current_value,
                    cx,
                );
            });
            let input_subscription =
                cx.subscribe(&custom_input, move |this, input, event, cx| match event {
                    InputEvent::Change => {
                        let current_value = input.read(cx).value().to_string();
                        this.on_question_custom_changed(
                            &sub_session,
                            &sub_event_id,
                            &sub_question_id,
                            is_single_select,
                            current_value,
                            cx,
                        );
                    }
                    InputEvent::Blur | InputEvent::Focus | InputEvent::PressEnter { .. } => {
                        cx.notify();
                    }
                });

            answers.insert(
                item.id.clone(),
                QuestionItemDraft {
                    selected: Vec::new(),
                    custom_active: false,
                    skipped: false,
                    last_custom_text: String::new(),
                    custom_input,
                    _input_subscription: input_subscription,
                    _observe_subscription: observe_subscription,
                },
            );
        }

        Self {
            event_id: projection.event_id.clone(),
            current_step: 0,
            body_scroll: ScrollHandle::new(),
            pending_link: Arc::new(Mutex::new(None)),
            answers,
            markdown,
        }
    }

    pub(super) fn build_answers(
        &self,
        questions: &[UserQuestionItem],
        cx: &App,
    ) -> Vec<UserQuestionAnswer> {
        questions
            .iter()
            .map(|item| {
                let Some(draft) = self.answers.get(&item.id) else {
                    return UserQuestionAnswer {
                        id: item.id.clone(),
                        selected: Vec::new(),
                        custom: None,
                    };
                };
                if draft.skipped {
                    return UserQuestionAnswer {
                        id: item.id.clone(),
                        selected: Vec::new(),
                        custom: None,
                    };
                }
                let selected = if item.options.is_empty() {
                    draft.selected.clone()
                } else {
                    // Preserve protocol option order for deterministic answers.
                    let mut ordered = Vec::new();
                    for option in &item.options {
                        if draft.selected.iter().any(|chosen| chosen == &option.label) {
                            ordered.push(option.label.clone());
                        }
                    }
                    // Include any intent-provided values not listed in `options` (e.g. Approval).
                    for chosen in &draft.selected {
                        if !ordered.contains(chosen) {
                            ordered.push(chosen.clone());
                        }
                    }
                    ordered
                };
                UserQuestionAnswer {
                    id: item.id.clone(),
                    selected,
                    custom: draft.effective_custom(item, cx),
                }
            })
            .collect()
    }
}

/// Snapshot of data needed to render the question dock without borrowing
/// `Composer` internals during element assembly.
pub(super) struct DockContext {
    pub(super) session: SessionKey,
    pub(super) connection: ConnectionState,
    pub(super) projection: UserQuestionProjection,
    pub(super) current_step: usize,
    pub(super) body_scroll: ScrollHandle,
    pub(super) body_max_height: f32,
    pub(super) pending_link: Arc<Mutex<Option<String>>>,
    pub(super) question_markdown: Option<Entity<TextViewState>>,
    pub(super) detail_markdown: Option<Entity<TextViewState>>,
    pub(super) selected: Vec<String>,
    pub(super) custom_active: bool,
    pub(super) skipped: bool,
    pub(super) custom_input: Option<Entity<TextareaState>>,
    pub(super) has_answer: bool,
    pub(super) focus: FocusHandle,
    pub(super) tokens: ResolvedTokens,
}

pub(super) fn question_markdown_key(question_id: &str) -> String {
    format!("q:{question_id}")
}

pub(super) fn detail_markdown_key(question_id: &str) -> String {
    format!("d:{question_id}")
}

fn display_question_text(item: &UserQuestionItem) -> &str {
    match &item.intent {
        Some(UserQuestionIntent::Approval {
            display_question: Some(display),
            ..
        }) if !display.trim().is_empty() => display,
        _ => &item.question,
    }
}

fn display_detail_text(item: &UserQuestionItem) -> Option<&str> {
    match &item.intent {
        Some(UserQuestionIntent::Approval {
            display_detail: Some(display),
            ..
        }) if !display.trim().is_empty() => Some(display),
        _ => item
            .detail
            .as_deref()
            .filter(|text| !text.trim().is_empty()),
    }
}

fn heading_for(item: Option<&UserQuestionItem>) -> SharedString {
    if let Some(header) = item
        .and_then(|item| item.header.as_deref())
        .filter(|text| !text.trim().is_empty())
    {
        return header.to_owned().into();
    }
    match item.and_then(|item| item.intent.as_ref()) {
        Some(UserQuestionIntent::PlanReview { .. }) => "Plan review".into(),
        Some(UserQuestionIntent::Approval { .. }) => "Permission request".into(),
        _ => "Question".into(),
    }
}

fn status_label(lifecycle: &UserQuestionLifecycle) -> &'static str {
    match lifecycle {
        UserQuestionLifecycle::Pending => "Pending",
        UserQuestionLifecycle::Submitting => "Submitting…",
        UserQuestionLifecycle::Cancelled => "Cancelled",
        UserQuestionLifecycle::Stale => "Stale",
        UserQuestionLifecycle::Offline => "Offline",
        UserQuestionLifecycle::Failed { .. } => "Failed",
    }
}

fn terminal_notice(lifecycle: &UserQuestionLifecycle) -> Option<&'static str> {
    match lifecycle {
        UserQuestionLifecycle::Cancelled => {
            Some("This question was cancelled and can no longer be answered.")
        }
        UserQuestionLifecycle::Stale => {
            Some("This question expired or was handled elsewhere; it can no longer be answered.")
        }
        UserQuestionLifecycle::Offline => Some(
            "The Host is offline. Your draft is preserved, but answers cannot be submitted until it reconnects.",
        ),
        UserQuestionLifecycle::Pending
        | UserQuestionLifecycle::Submitting
        | UserQuestionLifecycle::Failed { .. } => None,
    }
}

pub(super) fn render(dock: &DockContext, cx: &mut Context<Composer>) -> AnyElement {
    let tokens = &dock.tokens;
    let total = dock.projection.questions.len();
    let step = if total == 0 {
        0
    } else {
        dock.current_step.min(total - 1)
    };
    let item = dock.projection.questions.get(step);
    let can_interact =
        dock.connection == ConnectionState::Online && dock.projection.lifecycle.is_answerable();
    let pending = dock
        .pending_link
        .lock()
        .expect("lock question pending link")
        .clone();
    let close_link = Arc::clone(&dock.pending_link);

    div()
        .id("question-dock")
        .test_support()
        .relative()
        .flex()
        .flex_col()
        .w_full()
        .gap_2()
        .py_2()
        .border_t_1()
        .border_color(tokens.metis.border_subtle)
        .track_focus(&dock.focus)
        .child(render_header(
            item,
            step,
            total,
            &dock.projection.lifecycle,
            tokens,
        ))
        .child(render_question_body(dock, item, can_interact, cx))
        .child(render_footer(dock, item, step, total, can_interact, cx))
        .children(pending.map(|target| {
            LinkConfirmation::new(target).on_close(move |window, _| {
                close_link
                    .lock()
                    .expect("lock question pending link")
                    .take();
                window.refresh();
            })
        }))
        .into_any_element()
}

fn render_header(
    item: Option<&UserQuestionItem>,
    step: usize,
    total: usize,
    lifecycle: &UserQuestionLifecycle,
    tokens: &ResolvedTokens,
) -> AnyElement {
    div()
        .id("question-dock-header")
        .test_support()
        .flex()
        .flex_wrap()
        .items_center()
        .justify_between()
        .gap_2()
        .child(
            div()
                .flex()
                .items_center()
                .gap_2()
                .min_w_0()
                .child(
                    div().id("question-dock-heading").test_support().child(
                        Label::new(heading_for(item)).text_color(tokens.projected.foreground),
                    ),
                )
                .children((total > 1).then(|| {
                    div().id("question-dock-step").test_support().child(
                        Label::new(format!("{} / {total}", step + 1))
                            .text_color(tokens.projected.muted_foreground),
                    )
                })),
        )
        .child(div().id("question-dock-status").test_support().child(
            Label::new(status_label(lifecycle)).text_color(tokens.projected.muted_foreground),
        ))
        .into_any_element()
}

fn render_lifecycle_banners(dock: &DockContext) -> Vec<AnyElement> {
    let tokens = &dock.tokens;
    let mut banners = Vec::new();

    if let UserQuestionLifecycle::Failed { reason } = &dock.projection.lifecycle {
        banners.push(
            div()
                .id("question-dock-error")
                .test_support()
                .p_2()
                .rounded(tokens.projected.radius)
                .border_1()
                .border_color(tokens.projected.border)
                .bg(tokens.metis.code_surface)
                .child(
                    Label::new(format!(
                        "Submission failed: {reason}. Review your answer and try again."
                    ))
                    .text_color(tokens.projected.foreground),
                )
                .into_any_element(),
        );
    }

    if let Some(notice) = terminal_notice(&dock.projection.lifecycle) {
        banners.push(
            div()
                .id("question-dock-notice")
                .test_support()
                .p_2()
                .rounded(tokens.projected.radius)
                .border_1()
                .border_color(tokens.metis.border_subtle)
                .bg(tokens.metis.code_surface)
                .child(Label::new(notice).text_color(tokens.projected.muted_foreground))
                .into_any_element(),
        );
    }

    if dock.projection.is_timed() {
        banners.push(
            div()
                .id("question-timed-notice")
                .test_support()
                .p_2()
                .rounded(tokens.projected.radius)
                .border_1()
                .border_color(tokens.metis.border_subtle)
                .bg(tokens.metis.code_surface)
                .child(
                    Label::new(
                        "Timed countdown continuation is not supported in this client. You can answer now, cancel, or delegate.",
                    )
                    .text_color(tokens.projected.muted_foreground),
                )
                .into_any_element(),
        );
    }

    banners
}

/// The single bounded vertical scroll owner inside the Question Dock (`LAY-01`).
fn render_question_body(
    dock: &DockContext,
    item: Option<&UserQuestionItem>,
    can_interact: bool,
    cx: &mut Context<Composer>,
) -> AnyElement {
    let tokens = &dock.tokens;
    let banners = render_lifecycle_banners(dock);

    let question_markdown = dock.question_markdown.as_ref().map(|state| {
        let pending_link = Arc::clone(&dock.pending_link);
        div()
            .id("question-text")
            .test_support()
            .w_full()
            .min_w_0()
            .child(
                AgentMarkdown::new(state).on_confirmation(move |target, window, _| {
                    *pending_link.lock().expect("lock question pending link") = Some(target);
                    window.refresh();
                }),
            )
            .into_any_element()
    });

    let subject_row = item.and_then(|item| match &item.intent {
        Some(UserQuestionIntent::Approval {
            subject_name: Some(name),
            ..
        }) if !name.trim().is_empty() => Some(
            div()
                .id("question-approval-subject")
                .test_support()
                .child(
                    Label::new(format!("Subject: {name}"))
                        .text_color(tokens.projected.muted_foreground),
                )
                .into_any_element(),
        ),
        _ => None,
    });

    let detail_markdown = dock.detail_markdown.as_ref().map(|state| {
        let pending_link = Arc::clone(&dock.pending_link);
        div()
            .id("question-detail")
            .test_support()
            .w_full()
            .min_w_0()
            .p_2()
            .rounded(tokens.projected.radius)
            .border_1()
            .border_color(tokens.metis.border_subtle)
            .bg(tokens.metis.code_surface)
            .child(
                AgentMarkdown::new(state).on_confirmation(move |target, window, _| {
                    *pending_link.lock().expect("lock question pending link") = Some(target);
                    window.refresh();
                }),
            )
            .into_any_element()
    });

    let answer_controls = item.map(|item| render_answer_controls(dock, item, can_interact, cx));

    div()
        .id("question-dock-body")
        .test_support()
        .max_h(px(dock.body_max_height))
        .overflow_y_scroll()
        .track_scroll(&dock.body_scroll)
        .flex()
        .flex_col()
        .gap_2()
        .w_full()
        .min_w_0()
        .children(banners)
        .children(question_markdown)
        .children(subject_row)
        .children(detail_markdown)
        .children(answer_controls)
        .into_any_element()
}

fn render_option_row(
    dock: &DockContext,
    item: &UserQuestionItem,
    index: usize,
    can_interact: bool,
    cx: &mut Context<Composer>,
) -> AnyElement {
    let tokens = &dock.tokens;
    let option = &item.options[index];
    let is_selected = dock.selected.iter().any(|chosen| chosen == &option.label);
    let label = option.label.as_str();
    let description = option.description.as_deref();
    let multi_select = item.multi_select;
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let click_qid = item.id.clone();
    let click_label = option.label.clone();
    let marker = if is_selected { "[x]" } else { "[ ]" };
    let a11y_label = match description.filter(|d| !d.trim().is_empty()) {
        Some(desc) => format!("{label}: {desc}"),
        None => label.to_owned(),
    };
    let desc_owned = description
        .filter(|d| !d.trim().is_empty())
        .map(str::to_owned);

    BaseButton::new(format!("question-option-{index}"))
        .accessibility_label(a11y_label)
        .selected(is_selected)
        .disabled(!can_interact)
        .when(can_interact, Styled::cursor_pointer)
        .w_full()
        .min_h(px(OPTION_ROW_MIN_HEIGHT))
        .px_2()
        .py_1()
        .rounded(tokens.projected.radius)
        .border_1()
        .border_color(if is_selected {
            tokens.projected.border
        } else {
            tokens.metis.border_subtle
        })
        .when(is_selected, |row| row.bg(selection))
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| {
            let mut style = style.bg(selection);
            style.box_shadow.get_or_insert_default().push(BoxShadow {
                color: ring,
                offset: Point::default(),
                blur_radius: px(FOCUS_RING_BLUR),
                spread_radius: px(FOCUS_RING_SPREAD),
                inset: false,
            });
            style
        })
        .flex()
        .items_start()
        .gap_2()
        .on_click(cx.listener(move |this, _, _, cx| {
            this.toggle_question_option(&click_qid, &click_label, multi_select, cx);
        }))
        .child(
            div()
                .flex_none()
                .child(Label::new(marker).text_color(if is_selected {
                    tokens.projected.foreground
                } else {
                    tokens.projected.muted_foreground
                })),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .child(Label::new(label.to_owned()).text_color(tokens.projected.foreground))
                .children(
                    desc_owned
                        .map(|desc| Label::new(desc).text_color(tokens.projected.muted_foreground)),
                ),
        )
        .into_any_element()
}

fn render_other_option(
    question_id: &str,
    custom_input: &Entity<TextareaState>,
    other_selected: bool,
    multi_select: bool,
    can_interact: bool,
    tokens: &ResolvedTokens,
    cx: &mut Context<Composer>,
) -> AnyElement {
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let other_marker = if other_selected { "[x]" } else { "[ ]" };
    let other_qid = question_id.to_owned();
    let other_header = if multi_select {
        "Other (optional)"
    } else {
        "Other"
    };

    div()
        .flex()
        .flex_col()
        .gap_1()
        .w_full()
        .child(
            BaseButton::new("question-option-other")
                .accessibility_label(other_header)
                .selected(other_selected)
                .disabled(!can_interact)
                .when(can_interact, Styled::cursor_pointer)
                .w_full()
                .min_h(px(OPTION_ROW_MIN_HEIGHT))
                .px_2()
                .py_1()
                .rounded(tokens.projected.radius)
                .border_1()
                .border_color(if other_selected {
                    tokens.projected.border
                } else {
                    tokens.metis.border_subtle
                })
                .when(other_selected, |row| row.bg(selection))
                .hover(move |style| style.bg(selection))
                .focus_visible(move |style| {
                    let mut style = style.bg(selection);
                    style.box_shadow.get_or_insert_default().push(BoxShadow {
                        color: ring,
                        offset: Point::default(),
                        blur_radius: px(FOCUS_RING_BLUR),
                        spread_radius: px(FOCUS_RING_SPREAD),
                        inset: false,
                    });
                    style
                })
                .flex()
                .items_center()
                .gap_2()
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.activate_question_other(&other_qid, multi_select, window, cx);
                }))
                .child(div().flex_none().child(Label::new(other_marker).text_color(
                    if other_selected {
                        tokens.projected.foreground
                    } else {
                        tokens.projected.muted_foreground
                    },
                )))
                .child(Label::new(other_header).text_color(tokens.projected.foreground)),
        )
        .child(
            div()
                .id("question-other-input")
                .test_support()
                .w_full()
                .p_1()
                .rounded(tokens.projected.radius)
                .border_1()
                .border_color(tokens.projected.border)
                .bg(tokens.projected.popover)
                .child(
                    Textarea::new(custom_input)
                        .w_full()
                        .bordered(false)
                        .disabled(!can_interact),
                ),
        )
        .into_any_element()
}

fn render_answer_controls(
    dock: &DockContext,
    item: &UserQuestionItem,
    can_interact: bool,
    cx: &mut Context<Composer>,
) -> AnyElement {
    let tokens = &dock.tokens;

    // `intent: "approval"` presents fixed permission actions in the footer and
    // must never render an "Other" free-text input.
    if matches!(item.intent, Some(UserQuestionIntent::Approval { .. })) {
        return div().into_any_element();
    }

    // Free-text question when no preset options are supplied.
    if item.options.is_empty() {
        return match &dock.custom_input {
            Some(input) => div()
                .id("question-freetext-input")
                .test_support()
                .w_full()
                .p_1()
                .rounded(tokens.projected.radius)
                .border_1()
                .border_color(tokens.projected.border)
                .bg(tokens.projected.popover)
                .child(
                    Textarea::new(input)
                        .w_full()
                        .bordered(false)
                        .disabled(!can_interact),
                )
                .into_any_element(),
            None => div().into_any_element(),
        };
    }

    let mut container = div()
        .id("question-options")
        .test_support()
        .flex()
        .flex_col()
        .gap_1()
        .w_full();

    for index in 0..item.options.len() {
        container = container.child(render_option_row(dock, item, index, can_interact, cx));
    }

    // Optional "Other" custom input row (allowed on single-select, multi-select, and plan-review).
    if let Some(custom_input) = &dock.custom_input {
        let other_selected = dock.custom_active;
        container = container.child(render_other_option(
            &item.id,
            custom_input,
            other_selected,
            item.multi_select,
            can_interact,
            tokens,
            cx,
        ));
    }

    container.into_any_element()
}

#[allow(clippy::too_many_lines)] // Keeps the single sticky footer action bar cohesive.
fn render_footer(
    dock: &DockContext,
    item: Option<&UserQuestionItem>,
    step: usize,
    total: usize,
    can_interact: bool,
    cx: &mut Context<Composer>,
) -> AnyElement {
    let tokens = &dock.tokens;
    let disabled_foreground = tokens.projected.muted_foreground;
    let is_submitting = matches!(dock.projection.lifecycle, UserQuestionLifecycle::Submitting);
    let is_terminal = dock.projection.lifecycle.is_terminal_dismissible();
    let event_id = dock.projection.event_id.clone();

    let mut left_actions = div().flex().flex_wrap().items_center().gap_2();

    if total > 1 {
        let prev_disabled = step == 0 || is_submitting;
        left_actions = left_actions.child(
            Button::new("question-prev")
                .label("Previous")
                .min_h(px(ACTION_MIN_HEIGHT))
                .disabled(prev_disabled)
                .when(prev_disabled, |button| {
                    button.text_color(disabled_foreground)
                })
                .on_click(cx.listener(|this, _, _, cx| {
                    this.step_question(-1, cx);
                })),
        );
    }

    // For `plan-review` with a `callId` while Host is online, offer jumping to the source tool call.
    if dock.connection == ConnectionState::Online
        && let Some(UserQuestionIntent::PlanReview {
            call_id: Some(call_id),
            ..
        }) = item.and_then(|item| item.intent.as_ref())
    {
        let target_call = ToolCallKey {
            session: dock.session.clone(),
            call_id: call_id.clone(),
        };
        left_actions = left_actions.child(
            Button::new("question-view-plan-call")
                .ghost()
                .label("View plan call")
                .min_h(px(ACTION_MIN_HEIGHT))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.reveal_tool_call(&target_call, window, cx);
                })),
        );
    }

    let mut right_actions = div().flex().flex_wrap().items_center().gap_2();

    if is_terminal {
        let dismiss_event_id = event_id;
        right_actions = right_actions
            .child(
                Button::new("question-cancel")
                    .label("Cancel")
                    .min_h(px(ACTION_MIN_HEIGHT))
                    .disabled(true)
                    .text_color(disabled_foreground),
            )
            .child(
                Button::new("question-submit")
                    .label(if total > 1 {
                        "Submit answers"
                    } else {
                        "Submit answer"
                    })
                    .min_h(px(ACTION_MIN_HEIGHT))
                    .disabled(true)
                    .text_color(disabled_foreground),
            )
            .child(
                Button::new("question-dismiss")
                    .primary()
                    .label("Dismiss")
                    .min_h(px(ACTION_MIN_HEIGHT))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.dismiss_user_question(&dismiss_event_id, window, cx);
                    })),
            );
    } else if let Some(UserQuestionIntent::Approval {
        approve,
        reject,
        always,
        display_approve,
        ..
    }) = item.and_then(|item| item.intent.as_ref())
    {
        let question_id = item.expect("approval item").id.clone();
        let approve_value = approve.clone();
        let reject_value = reject.clone();
        let approve_label = display_approve
            .as_deref()
            .filter(|label| !label.trim().is_empty())
            .unwrap_or(approve)
            .to_owned();
        let is_last = step + 1 >= total;

        right_actions = right_actions.child(
            Button::new("question-cancel")
                .ghost()
                .label("Cancel")
                .min_h(px(ACTION_MIN_HEIGHT))
                .disabled(!can_interact)
                .when(!can_interact, |button| {
                    button.text_color(disabled_foreground)
                })
                .on_click(cx.listener(|this, _, window, cx| {
                    this.cancel_user_question(window, cx);
                })),
        );

        if dock.projection.is_timed() {
            right_actions = right_actions.child(
                Button::new("question-delegate")
                    .label("Delegate")
                    .min_h(px(ACTION_MIN_HEIGHT))
                    .disabled(!can_interact)
                    .when(!can_interact, |button| {
                        button.text_color(disabled_foreground)
                    })
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.delegate_user_question(window, cx);
                    })),
            );
        }

        let reject_qid = question_id.clone();
        let reject_val = reject_value.clone();
        right_actions = right_actions.child(
            Button::new("question-approval-reject")
                .label(reject_value)
                .min_h(px(ACTION_MIN_HEIGHT))
                .disabled(!can_interact)
                .when(!can_interact, |button| {
                    button.text_color(disabled_foreground)
                })
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.choose_approval_question_option(
                        &reject_qid,
                        &reject_val,
                        is_last,
                        window,
                        cx,
                    );
                })),
        );

        if let Some(always_val) = always.clone() {
            let always_qid = question_id.clone();
            let always_click_val = always_val.clone();
            right_actions = right_actions.child(
                Button::new("question-approval-always")
                    .label(always_val)
                    .min_h(px(ACTION_MIN_HEIGHT))
                    .disabled(!can_interact)
                    .when(!can_interact, |button| {
                        button.text_color(disabled_foreground)
                    })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.choose_approval_question_option(
                            &always_qid,
                            &always_click_val,
                            is_last,
                            window,
                            cx,
                        );
                    })),
            );
        }

        let approve_qid = question_id;
        right_actions = right_actions.child(
            Button::new("question-approval-approve")
                .primary()
                .label(if is_submitting {
                    "Submitting…".to_owned()
                } else {
                    approve_label
                })
                .min_h(px(ACTION_MIN_HEIGHT))
                .disabled(!can_interact)
                .when(!can_interact, |button| {
                    button.text_color(disabled_foreground)
                })
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.choose_approval_question_option(
                        &approve_qid,
                        &approve_value,
                        is_last,
                        window,
                        cx,
                    );
                })),
        );
    } else {
        let is_last = total == 0 || step + 1 >= total;
        let plan_approve = match item.and_then(|item| item.intent.as_ref()) {
            Some(UserQuestionIntent::PlanReview { approve, .. }) => Some(approve.clone()),
            _ => None,
        };
        let has_non_approve_choice = match &plan_approve {
            Some(approve) => {
                dock.custom_active || dock.selected.iter().any(|choice| choice != approve)
            }
            None => false,
        };
        let use_plan_approve_primary =
            plan_approve.is_some() && is_last && !dock.skipped && !has_non_approve_choice;

        right_actions = right_actions.child(
            Button::new("question-cancel")
                .ghost()
                .label("Cancel")
                .min_h(px(ACTION_MIN_HEIGHT))
                .disabled(!can_interact)
                .when(!can_interact, |button| {
                    button.text_color(disabled_foreground)
                })
                .on_click(cx.listener(|this, _, window, cx| {
                    this.cancel_user_question(window, cx);
                })),
        );

        if dock.projection.is_timed() {
            right_actions = right_actions.child(
                Button::new("question-delegate")
                    .label("Delegate")
                    .min_h(px(ACTION_MIN_HEIGHT))
                    .disabled(!can_interact)
                    .when(!can_interact, |button| {
                        button.text_color(disabled_foreground)
                    })
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.delegate_user_question(window, cx);
                    })),
            );
        }

        if let Some(current_item) = item {
            let skip_qid = current_item.id.clone();
            let skip_label = if total > 1 { "Skip question" } else { "Skip" };
            right_actions = right_actions.child(
                Button::new("question-skip")
                    .label(skip_label)
                    .min_h(px(ACTION_MIN_HEIGHT))
                    .disabled(!can_interact)
                    .when(!can_interact, |button| {
                        button.text_color(disabled_foreground)
                    })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.skip_question_step(&skip_qid, is_last, window, cx);
                    })),
            );
        }

        let current_ready = dock.has_answer || dock.skipped || use_plan_approve_primary;
        let primary_disabled = !can_interact || (!is_submitting && !current_ready) || total == 0;

        let primary_label: SharedString = if is_submitting {
            "Submitting…".into()
        } else if !is_last {
            "Next question".into()
        } else if use_plan_approve_primary {
            plan_approve.clone().expect("plan approve label").into()
        } else if total == 1 {
            "Submit answer".into()
        } else {
            "Submit answers".into()
        };

        let is_primary_style =
            is_submitting || !is_last || plan_approve.is_none() || use_plan_approve_primary;
        let approve_qid = item.map(|item| item.id.clone());
        let approve_default = if use_plan_approve_primary {
            plan_approve
        } else {
            None
        };

        right_actions = right_actions.child(
            Button::new("question-submit")
                .when(is_primary_style, ButtonVariants::primary)
                .label(primary_label)
                .min_h(px(ACTION_MIN_HEIGHT))
                .disabled(primary_disabled)
                .when(primary_disabled, |button| {
                    button.text_color(disabled_foreground)
                })
                .on_click(cx.listener(move |this, _, window, cx| {
                    if let (Some(qid), Some(approve_val)) = (&approve_qid, &approve_default) {
                        this.ensure_plan_approve_selected(qid, approve_val);
                    }
                    if is_last {
                        this.submit_user_question(window, cx);
                    } else {
                        this.step_question(1, cx);
                    }
                })),
        );
    }

    div()
        .id("question-dock-footer")
        .test_support()
        .flex()
        .flex_wrap()
        .items_center()
        .justify_between()
        .gap_2()
        .w_full()
        .child(left_actions)
        .child(right_actions)
        .into_any_element()
}

pub(super) fn cancelled_outcome() -> UserQuestionOutcome {
    UserQuestionOutcome::Rejected {
        code: UserQuestionErrorCode::AskCancelled,
        message: "Cancelled by user".to_owned(),
    }
}
