//! Direction C: a text status rail.
//!
//! Axes: two-column layout, status-first hierarchy, medium density. The left
//! column is a text rail (no color bar, background, or border); the right
//! column carries the disclosure, argument preview, and definition-style body.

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
            .flex()
            .items_start()
            .gap_2()
            .w_full()
            .min_w_0()
            .child(if card.open { "▾" } else { "▸" })
            .child(
                div()
                    .flex_col()
                    .gap_1()
                    .flex_1()
                    .min_w_0()
                    .child(Label::new(card.call.title.to_string()))
                    .child(
                        div()
                            .text_color(card.tokens.metis.foreground_secondary)
                            .child(Label::new(card.call.arguments.to_string())),
                    ),
            ),
    );
    let gutter = div()
        .w_24()
        .flex_none()
        .flex_col()
        .gap_1()
        .child(
            div()
                .id(format!("tool-status-{call_id}"))
                .test_support()
                .text_size(card.tokens.metis.metadata_font_size)
                .text_color(card.status_color(&status))
                .child(Label::new(status.label)),
        )
        .children(status.detail.map(|detail| {
            div()
                .text_size(card.tokens.metis.metadata_font_size)
                .text_color(card.tokens.projected.muted_foreground)
                .child(Label::new(detail))
        }));
    let content = div()
        .flex_1()
        .min_w_0()
        .flex_col()
        .child(summary)
        .when(card.open, |this| this.child(body(card)));

    div()
        .id(format!("tool-call-{call_id}"))
        .test_support()
        .flex()
        .items_start()
        .gap_3()
        .py_1()
        .child(gutter)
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
        .pt_2()
        .children(details.then(|| {
            row(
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
                        row(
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
                    reason
                        .map(|reason| row(card, "Reason", reason, card.tokens.projected.font_size))
                })
                .flatten(),
        )
        .children(notice.map(|notice| {
            row(
                card,
                "Notice",
                notice.to_owned(),
                card.tokens.projected.font_size,
            )
        }))
        .child(row(
            card,
            "Output",
            output,
            card.tokens.projected.mono_font_size,
        ))
        .into_any_element()
}

fn row(card: &ToolCardContext, label: &'static str, value: String, size: Pixels) -> AnyElement {
    div()
        .flex()
        .items_start()
        .gap_3()
        .child(
            div()
                .w_20()
                .flex_none()
                .text_size(card.tokens.metis.metadata_font_size)
                .text_color(card.tokens.projected.muted_foreground)
                .child(Label::new(label)),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .text_size(size)
                .text_color(card.tokens.metis.foreground_secondary)
                .child(Label::new(value)),
        )
        .into_any_element()
}
