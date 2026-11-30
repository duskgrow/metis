//! The approval dock: a compact inline decision row above the composer.
//!
//! The direction was chosen by the maintainer in PR-4's pick gate (density
//! first, with the dock kept outside the timeline). The two losing directions
//! were compact cards and a split decision rail; they stay in git history, not
//! in the worktree. STA-04 requires a visible reason whenever the decision is
//! unavailable, so stale and offline are never explained by gray alone.

use gpui_kit::{
    AnyElement, Context, FocusHandle, IntoElement, SharedString,
    base::{Disableable as _, TestSupportExt as _},
    component::{
        button::{Button, ButtonVariants as _},
        label::Label,
    },
    div,
    prelude::*,
};

use super::{ApprovalDecision, ApprovalState, Composer, ConnectionState, ToolCallProjection};
use crate::workbench::theme::ResolvedTokens;

/// Everything the dock needs without reading `Composer` internals; interaction
/// stays with `Composer::decide` and `Composer::reveal_tool_call`.
pub(super) struct DockContext {
    pub(super) call: ToolCallProjection,
    pub(super) generation: u64,
    pub(super) can_approve: bool,
    /// The source link is local navigation: the brief offers it only while the
    /// call is still pending or expired, and only while the Host is reachable.
    pub(super) show_source: bool,
    pub(super) heading: SharedString,
    pub(super) notice: Option<SharedString>,
    pub(super) focus: FocusHandle,
    pub(super) tokens: ResolvedTokens,
}

pub(super) fn render(dock: &DockContext, cx: &mut Context<Composer>) -> AnyElement {
    let call = &dock.call;
    let call_id = call.key.call_id.clone();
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
                // `Label` paints `theme.foreground` itself, so the token has to
                // sit on the label; a color on this wrapper never reaches it.
                .child(div().child(
                    Label::new(dock.heading.clone()).text_color(tokens.projected.muted_foreground),
                ))
                .child(
                    div().flex_1().min_w_0().child(
                        Label::new(format!("{}\n{}", call.title, call.arguments))
                            .text_color(tokens.metis.foreground_secondary),
                    ),
                )
                .children(call.cwd.clone().map(|cwd| {
                    div()
                        .id(format!("approval-cwd-{call_id}"))
                        .test_support()
                        .child(
                            Label::new(format!("Working directory {cwd}"))
                                .text_color(tokens.projected.muted_foreground),
                        )
                }))
                .children(call.reason.clone().map(|reason| {
                    div()
                        .id(format!("approval-reason-{call_id}"))
                        .test_support()
                        .child(
                            Label::new(format!("Reason: {}", reason.as_ref()))
                                .text_color(tokens.metis.foreground_secondary),
                        )
                }))
                .children(dock.notice.clone().map(|notice| {
                    div()
                        .id(format!("approval-unavailable-{call_id}"))
                        .test_support()
                        .child(
                            Label::new(format!("Notice: {notice}"))
                                .text_color(tokens.projected.muted_foreground),
                        )
                })),
        )
        .child(actions(dock, &call_id, cx))
        .into_any_element()
}

fn actions(dock: &DockContext, call_id: &str, cx: &mut Context<Composer>) -> AnyElement {
    let can_approve = dock.can_approve;
    // The component library fades disabled labels to `muted_foreground` at 50%
    // opacity, which lands under 3:1 on the disabled decision surfaces. Keep the
    // muted token at full opacity; the dimmed surface and the visible Notice
    // still carry the disabled state.
    let disabled_foreground = dock.tokens.projected.muted_foreground;
    let show_source = dock.show_source;
    let source_call = dock.call.key.clone();
    let expected_generation = dock.generation;
    let allow_call = dock.call.key.clone();
    let reject_call = dock.call.key.clone();
    div()
        .flex()
        .flex_col()
        .items_end()
        .gap_1()
        .child(
            div()
                .flex()
                .gap_2()
                .child(
                    Button::new(format!("approval-reject-{call_id}"))
                        .label("Reject")
                        .disabled(!can_approve)
                        .when(!can_approve, |button| {
                            button.text_color(disabled_foreground)
                        })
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
                        .when(!can_approve, |button| {
                            button.text_color(disabled_foreground)
                        })
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.decide(
                                allow_call.clone(),
                                ApprovalDecision::AllowOnce,
                                expected_generation,
                                cx,
                            );
                        })),
                ),
        )
        .children(show_source.then(|| {
            // Zero horizontal padding lets the link's glyphs end on the same
            // edge as the decision buttons instead of sitting 10px inside it.
            Button::new(format!("approval-source-{call_id}"))
                .ghost()
                .px_0()
                .label("View tool call")
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.reveal_tool_call(&source_call, window, cx);
                }))
                .into_any_element()
        }))
        .into_any_element()
}

/// The visible reason for a disabled decision. STA-04 requires the dock to say
/// why, not only to gray the buttons out.
pub(super) fn unavailable_notice(
    connection: ConnectionState,
    approval: ApprovalState,
    can_approve: bool,
) -> Option<SharedString> {
    if can_approve {
        return None;
    }
    Some(match approval {
        ApprovalState::Submitting => "Submitting this decision to the Host…".into(),
        ApprovalState::Stale => {
            "This approval expired; the Host no longer accepts a decision.".into()
        }
        ApprovalState::Decided(_) => {
            "This call was already decided; no further decision is available.".into()
        }
        _ if connection == ConnectionState::Offline => {
            "The Host is offline; decisions are unavailable until it reconnects.".into()
        }
        _ => "This approval is not answerable in its current state.".into(),
    })
}

pub(super) fn heading(approval: ApprovalState) -> SharedString {
    if matches!(approval, ApprovalState::Submitting) {
        "Approval for this tool call · Submitting".into()
    } else {
        "Approval for this tool call".into()
    }
}
