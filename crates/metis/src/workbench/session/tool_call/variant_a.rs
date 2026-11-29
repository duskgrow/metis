//! Direction A: one compact status row.
//!
//! Axes: single-line layout, flat hierarchy, high density. The title and
//! argument preview share the left side, the approval/execution status sits on
//! the right, and the expanded body is one code surface.

use gpui_kit::{
    AnyElement, IntoElement, base::TestSupportExt as _, component::label::Label, div, prelude::*,
};

use super::{BodyText, ToolCardContext, summary_button};

pub(super) fn render(card: &ToolCardContext) -> AnyElement {
    let call_id = card.call.key.call_id.clone();
    let status = card.status();
    let summary = summary_button(
        card,
        div()
            .flex()
            .items_center()
            .gap_2()
            .w_full()
            .min_w_0()
            .child(if card.open { "▾" } else { "▸" })
            .child(
                div()
                    .flex_none()
                    .child(Label::new(card.call.title.to_string())),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_color(card.tokens.metis.foreground_secondary)
                    .child(Label::new(card.call.arguments.to_string())),
            )
            .child(card.status_element(&status)),
    );
    let content = div()
        .flex_col()
        .child(summary)
        .when(card.open, |this| this.child(body(card)));

    div()
        .id(format!("tool-call-{call_id}"))
        .test_support()
        .flex_col()
        .border_l_1()
        .border_color(card.tokens.projected.border)
        .child(content)
        .into_any_element()
}

fn body(card: &ToolCardContext) -> AnyElement {
    let BodyText {
        arguments,
        cwd,
        reason,
        details,
        notice,
        output,
    } = card.body_text();
    div()
        .id(format!("tool-body-{}", card.call.key.call_id))
        .test_support()
        .flex_col()
        .gap_1()
        .p_2()
        .bg(card.tokens.metis.code_surface)
        .text_color(card.tokens.metis.foreground_secondary)
        .text_size(card.tokens.projected.mono_font_size)
        .children(details.then(|| Label::new(format!("Arguments\n{arguments}"))))
        .children(if details {
            cwd.map(|cwd| Label::new(format!("cwd {cwd}")))
        } else {
            None
        })
        .children(if details {
            reason.map(|reason| Label::new(format!("Reason\n{reason}")))
        } else {
            None
        })
        .children(notice.map(|notice| {
            div()
                .id(format!("tool-notice-{}", card.call.key.call_id))
                .test_support()
                .child(Label::new(notice))
        }))
        .child(Label::new(format!("Output\n{output}")))
        .into_any_element()
}
