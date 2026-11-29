//! Direction C: a two-column split with a vertical decision rail.
//!
//! Axes: two-column layout and stacked full-width actions. Context reads on
//! the left; the decision rail on the right puts the source link above the
//! primary action, so the eye moves down a single column instead of scanning a
//! horizontal pair.

use gpui_kit::{
    Context, IntoElement,
    base::{Disableable as _, TestSupportExt as _},
    component::{
        button::{Button, ButtonVariants as _},
        label::Label,
    },
    div,
    prelude::*,
    px,
};

use super::DockContext;
use crate::workbench::session::{ApprovalDecision, Composer};

const RAIL_WIDTH: f32 = 208.;

pub(super) fn render(dock: &DockContext, cx: &mut Context<Composer>) -> impl IntoElement {
    let call = &dock.call;
    let call_id = call.key.call_id.clone();
    let tokens = &dock.tokens;

    div()
        .id(format!("approval-dock-{call_id}"))
        .test_support()
        .flex()
        .items_start()
        .gap_4()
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
                        .text_color(tokens.projected.foreground)
                        .child(Label::new(call.title.as_ref())),
                )
                .child(
                    div()
                        .min_w_0()
                        .text_color(tokens.metis.foreground_secondary)
                        .child(Label::new(call.arguments.as_ref())),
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
        .child(rail(dock, &call_id, cx))
}

fn rail(dock: &DockContext, call_id: &str, cx: &mut Context<Composer>) -> impl IntoElement {
    let can_approve = dock.can_approve;
    let expected_generation = dock.generation;
    let allow_call = dock.call.key.clone();
    let reject_call = dock.call.key.clone();
    let source_call = dock.call.key.clone();
    div()
        .flex_none()
        .w(px(RAIL_WIDTH))
        .flex_col()
        .gap_2()
        .border_l_1()
        .border_color(dock.tokens.metis.border_subtle)
        .bg(dock.tokens.metis.navigation_surface)
        .p_3()
        .child(
            Button::new(format!("approval-source-{call_id}"))
                .ghost()
                .label("View tool call")
                .dropdown_caret(true)
                .w_full()
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.reveal_tool_call(&source_call, window, cx);
                })),
        )
        .child(
            Button::new(format!("approval-allow-{call_id}"))
                .primary()
                .label("Allow once")
                .w_full()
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
        .child(
            Button::new(format!("approval-reject-{call_id}"))
                .label("Reject")
                .w_full()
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
}
