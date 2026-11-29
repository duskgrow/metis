//! Direction B: a two-line identity card.
//!
//! Axes: two-tier hierarchy, lower density, sectioned body. The title and
//! status share the first line; the argument preview and cwd share the second.

use gpui_kit::{
    AnyElement, IntoElement, Pixels, base::TestSupportExt as _, component::label::Label, div,
    prelude::*,
};

use super::{BodyText, ToolCardContext, summary_button};

pub(super) fn render(card: &ToolCardContext) -> AnyElement {
    let call_id = card.call.key.call_id.clone();
    let status = card.status();
    let summary = summary_button(
        card,
        div()
            .flex_col()
            .gap_1()
            .w_full()
            .min_w_0()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .w_full()
                    .child(if card.open { "▾" } else { "▸" })
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(Label::new(card.call.title.to_string())),
                    )
                    .child(card.status_element(&status)),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .w_full()
                    .min_w_0()
                    .pl_5()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_color(card.tokens.metis.foreground_secondary)
                            .child(Label::new(card.call.arguments.to_string())),
                    )
                    .children(card.call.cwd.as_ref().map(|cwd| {
                        div()
                            .flex_none()
                            .text_size(card.tokens.metis.metadata_font_size)
                            .text_color(card.tokens.projected.muted_foreground)
                            .child(Label::new(cwd.to_string()))
                    })),
            ),
    );
    let content = div()
        .flex_col()
        .child(summary)
        .when(card.open, |this| this.child(body(card)));

    div()
        .id(format!("tool-call-{call_id}"))
        .test_support()
        .py_1()
        .border_b_1()
        .border_color(card.tokens.metis.border_subtle)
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
        .gap_2()
        .pt_2()
        .pl_5()
        .children(details.then(|| {
            section(
                card,
                "Arguments",
                arguments,
                card.tokens.projected.mono_font_size,
            )
        }))
        .children(
            details
                .then(|| {
                    cwd.map(|cwd| {
                        section(
                            card,
                            "Working directory",
                            cwd,
                            card.tokens.projected.mono_font_size,
                        )
                    })
                })
                .flatten(),
        )
        .children(
            details
                .then(|| {
                    reason.map(|reason| {
                        section(card, "Reason", reason, card.tokens.projected.font_size)
                    })
                })
                .flatten(),
        )
        .children(notice.map(|notice| {
            section(
                card,
                "Notice",
                notice.to_owned(),
                card.tokens.projected.font_size,
            )
        }))
        .child(section(
            card,
            "Output",
            output,
            card.tokens.projected.mono_font_size,
        ))
        .into_any_element()
}

fn section(card: &ToolCardContext, label: &'static str, value: String, size: Pixels) -> AnyElement {
    div()
        .flex_col()
        .gap_1()
        .child(
            div()
                .text_size(card.tokens.metis.metadata_font_size)
                .text_color(card.tokens.projected.muted_foreground)
                .child(Label::new(label)),
        )
        .child(
            div()
                .min_w_0()
                .text_size(size)
                .text_color(card.tokens.metis.foreground_secondary)
                .child(Label::new(value)),
        )
        .into_any_element()
}
