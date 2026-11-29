//! Direction A: a compact inline row above the composer.
//!
//! Axes: single-block layout, flat hierarchy, high density. Context stays on
//! the left, the decision pair sits top-right, and the source link shares the
//! identity row.

use gpui_kit::{
    Context, IntoElement,
    base::{Disableable as _, TestSupportExt as _},
    component::{
        button::{Button, ButtonVariants as _},
        label::Label,
    },
    div,
    prelude::*,
};

use super::DockContext;
use crate::workbench::session::{ApprovalDecision, Composer};

pub(super) fn render(dock: &DockContext, cx: &mut Context<Composer>) -> impl IntoElement {
    let call = &dock.call;
    let call_id = call.key.call_id.clone();
    let source_call = call.key.clone();
    let tokens = &dock.tokens;

    div()
        .id(format!("approval-dock-{call_id}"))
        .test_support()
        .flex()
        .items_start()
        .gap_2()
        .py_2()
        .border_t_1()
        .border_color(tokens.metis.border_subtle)
        .track_focus(&dock.focus)
        .child(
            div()
                .flex_1()
                .min_w_0()
                .flex_col()
                .gap_1()
                .child(
                    div()
                        .text_color(tokens.projected.muted_foreground)
                        .child(Label::new(dock.heading.clone())),
                )
                .child(
                    div()
                        .flex()
                        .items_start()
                        .gap_2()
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_color(tokens.metis.foreground_secondary)
                                .child(Label::new(format!("{}\n{}", call.title, call.arguments))),
                        )
                        .child(
                            Button::new(format!("approval-source-{call_id}"))
                                .ghost()
                                .label("View tool call")
                                .dropdown_caret(true)
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.reveal_tool_call(&source_call, window, cx);
                                })),
                        ),
                )
                .children(call.cwd.clone().map(|cwd| {
                    div()
                        .id(format!("approval-cwd-{call_id}"))
                        .test_support()
                        .text_color(tokens.projected.muted_foreground)
                        .child(Label::new(format!("cwd {cwd}")))
                }))
                .children(call.reason.clone().map(|reason| {
                    div()
                        .id(format!("approval-reason-{call_id}"))
                        .test_support()
                        .text_color(tokens.metis.foreground_secondary)
                        .child(Label::new(reason.as_ref()))
                }))
                .children(dock.notice.clone().map(|notice| {
                    div()
                        .id(format!("approval-unavailable-{call_id}"))
                        .test_support()
                        .text_color(tokens.projected.muted_foreground)
                        .child(Label::new(notice))
                })),
        )
        .child(actions(dock, &call_id, cx))
}

fn actions(dock: &DockContext, call_id: &str, cx: &mut Context<Composer>) -> impl IntoElement {
    let can_approve = dock.can_approve;
    let expected_generation = dock.generation;
    let allow_call = dock.call.key.clone();
    let reject_call = dock.call.key.clone();
    div()
        .flex()
        .gap_2()
        .child(
            Button::new(format!("approval-reject-{call_id}"))
                .label("Reject")
                .disabled(!can_approve)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.decide(
                        reject_call.clone(),
                        ApprovalDecision::Reject,
                        expected_generation,
                        cx,
                    );
                })),
        )
        .child(
            Button::new(format!("approval-allow-{call_id}"))
                .primary()
                .label("Allow once")
                .disabled(!can_approve)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.decide(
                        allow_call.clone(),
                        ApprovalDecision::AllowOnce,
                        expected_generation,
                        cx,
                    );
                })),
        )
}
