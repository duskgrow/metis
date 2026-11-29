//! Direction B: a decision card with a footer action bar.
//!
//! Axes: taller hierarchy (identity, reason, then a separated decision row)
//! and lower density (padding and a card surface). The source link moves to
//! the footer next to the decision pair, so the card reads top-down.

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
    let tokens = &dock.tokens;

    div()
        .id(format!("approval-dock-{call_id}"))
        .test_support()
        .flex_col()
        .rounded_md()
        .border_1()
        .border_color(tokens.projected.border)
        .bg(tokens.metis.code_surface)
        .track_focus(&dock.focus)
        .child(
            div()
                .flex_col()
                .gap_2()
                .p_3()
                .child(
                    div()
                        .text_color(tokens.projected.muted_foreground)
                        .child(Label::new(dock.heading.clone())),
                )
                .child(
                    div()
                        .flex()
                        .items_baseline()
                        .gap_2()
                        .child(
                            div()
                                .flex_none()
                                .text_color(tokens.projected.foreground)
                                .child(Label::new(call.title.as_ref())),
                        )
                        .child(
                            div()
                                .min_w_0()
                                .text_color(tokens.metis.foreground_secondary)
                                .child(Label::new(call.arguments.as_ref())),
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
        .child(footer(dock, &call_id, cx))
}

fn footer(dock: &DockContext, call_id: &str, cx: &mut Context<Composer>) -> impl IntoElement {
    let can_approve = dock.can_approve;
    let expected_generation = dock.generation;
    let allow_call = dock.call.key.clone();
    let reject_call = dock.call.key.clone();
    let source_call = dock.call.key.clone();
    div()
        .flex()
        .items_center()
        .gap_2()
        .px_3()
        .py_2()
        .border_t_1()
        .border_color(dock.tokens.metis.border_subtle)
        .child(
            Button::new(format!("approval-source-{call_id}"))
                .ghost()
                .label("View tool call")
                .dropdown_caret(true)
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.reveal_tool_call(&source_call, window, cx);
                })),
        )
        .child(div().flex_1())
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
