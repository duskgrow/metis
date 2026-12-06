//! The approval dock: a compact inline decision row above the composer.
//!
//! The direction was chosen by the maintainer in PR-4's pick gate (density
//! first, with the dock kept outside the timeline). The two losing directions
//! were compact cards and a split decision rail; they stay in git history, not
//! in the worktree. STA-04 requires a visible reason whenever the decision is
//! unavailable, so stale and offline are never explained by gray alone.
//!
//! Both Timeline-backed `ToolCall` approvals and standalone (`callId`-less) Host
//! approvals share this inline decision surface; standalone approvals never
//! fabricate a Timeline tool card or offer `View tool call`.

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

use super::{
    ApprovalDecision, ApprovalDockItem, ApprovalState, Composer, ConnectionState,
    StandaloneApprovalProjection, StandaloneApprovalState, ToolCallProjection,
    UnanswerableApprovalReason, composer::sanitize_single_line,
};
use crate::workbench::theme::ResolvedTokens;

const MAX_STANDALONE_TOOL_NAME_BYTES: usize = 128;
const MAX_STANDALONE_REASON_BYTES: usize = 512;
const MAX_STANDALONE_ERROR_BYTES: usize = 512;

/// Everything the dock needs without reading `Composer` internals; interaction
/// stays with `Composer::decide`, `Composer::decide_standalone`,
/// `Composer::dismiss_standalone`, and `Composer::reveal_tool_call`.
pub(super) struct DockContext {
    pub(super) item: ApprovalDockItem,
    pub(super) connection: ConnectionState,
    pub(super) generation: u64,
    pub(super) can_approve: bool,
    /// The source link is local navigation: the brief offers it only for
    /// `ToolCall` approvals while pending or expired and while the Host is reachable.
    pub(super) show_source: bool,
    pub(super) heading: SharedString,
    pub(super) notice: Option<SharedString>,
    pub(super) focus: FocusHandle,
    pub(super) tokens: ResolvedTokens,
}

pub(super) fn render(dock: &DockContext, cx: &mut Context<Composer>) -> AnyElement {
    match &dock.item {
        ApprovalDockItem::ToolCall(call) => render_tool_call(dock, call, cx),
        ApprovalDockItem::Standalone(approval) => render_standalone(dock, approval, cx),
    }
}

fn render_tool_call(
    dock: &DockContext,
    call: &ToolCallProjection,
    cx: &mut Context<Composer>,
) -> AnyElement {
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
        .child(tool_call_actions(dock, call, &call_id, cx))
        .into_any_element()
}

fn tool_call_actions(
    dock: &DockContext,
    call: &ToolCallProjection,
    call_id: &str,
    cx: &mut Context<Composer>,
) -> AnyElement {
    let can_approve = dock.can_approve;
    // The component library fades disabled labels to `muted_foreground` at 50%
    // opacity, which lands under 3:1 on the disabled decision surfaces. Keep the
    // muted token at full opacity; the dimmed surface and the visible Notice
    // still carry the disabled state.
    let disabled_foreground = dock.tokens.projected.muted_foreground;
    let show_source = dock.show_source;
    let source_call = call.key.clone();
    let expected_generation = dock.generation;
    let allow_call = call.key.clone();
    let reject_call = call.key.clone();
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

fn render_standalone(
    dock: &DockContext,
    approval: &StandaloneApprovalProjection,
    cx: &mut Context<Composer>,
) -> AnyElement {
    let approval_id = approval.approval_id.clone();
    let tokens = &dock.tokens;
    let tool_name = sanitize_bounded(approval.tool_name.as_ref(), MAX_STANDALONE_TOOL_NAME_BYTES)
        .unwrap_or_else(|| "Host approval".to_owned());
    let reason = approval
        .reason
        .as_deref()
        .and_then(|raw| sanitize_bounded(raw, MAX_STANDALONE_REASON_BYTES));
    let last_error = approval
        .last_error
        .as_deref()
        .and_then(|raw| sanitize_bounded(raw, MAX_STANDALONE_ERROR_BYTES));
    let badge = standalone_badge(dock.connection, approval.state);

    div()
        .id(format!("approval-dock-standalone-{approval_id}"))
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
                        .flex()
                        .items_center()
                        .flex_wrap()
                        .gap_2()
                        .child(
                            Label::new(dock.heading.clone())
                                .text_color(tokens.projected.muted_foreground),
                        )
                        .child(
                            div()
                                .id(format!("approval-tool-standalone-{approval_id}"))
                                .test_support()
                                .min_w_0()
                                .child(
                                    Label::new(tool_name)
                                        .text_color(tokens.metis.foreground_secondary),
                                ),
                        )
                        .children(badge.map(|label| {
                            div()
                                .id(format!("approval-badge-standalone-{approval_id}"))
                                .test_support()
                                .px_1()
                                .rounded(tokens.projected.radius)
                                .border_1()
                                .border_color(tokens.metis.border_subtle)
                                .bg(tokens.metis.code_surface)
                                .child(
                                    Label::new(label).text_color(tokens.projected.muted_foreground),
                                )
                        })),
                )
                .children(reason.map(|reason| {
                    div()
                        .id(format!("approval-reason-standalone-{approval_id}"))
                        .test_support()
                        .child(
                            Label::new(format!("Reason: {reason}"))
                                .text_color(tokens.metis.foreground_secondary),
                        )
                }))
                .children(last_error.map(|error| {
                    div()
                        .id(format!("approval-error-standalone-{approval_id}"))
                        .test_support()
                        .child(
                            Label::new(format!("Error: {error}"))
                                .text_color(tokens.projected.muted_foreground),
                        )
                }))
                .children(dock.notice.clone().map(|notice| {
                    div()
                        .id(format!("approval-unavailable-standalone-{approval_id}"))
                        .test_support()
                        .child(
                            Label::new(format!("Notice: {notice}"))
                                .text_color(tokens.projected.muted_foreground),
                        )
                })),
        )
        .child(standalone_actions(dock, approval, &approval_id, cx))
        .into_any_element()
}

fn standalone_actions(
    dock: &DockContext,
    approval: &StandaloneApprovalProjection,
    approval_id: &str,
    cx: &mut Context<Composer>,
) -> AnyElement {
    let can_approve = dock.can_approve;
    let is_dismissible = approval.state.is_dismissible();
    let disabled_foreground = dock.tokens.projected.muted_foreground;
    let expected_generation = approval.generation;
    let allow_id = approval_id.to_owned();
    let reject_id = approval_id.to_owned();
    let dismiss_id = approval_id.to_owned();

    if is_dismissible {
        return div()
            .flex()
            .flex_col()
            .items_end()
            .gap_1()
            .child(
                Button::new(format!("approval-dismiss-standalone-{approval_id}"))
                    .primary()
                    .label("Dismiss")
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.dismiss_standalone(&dismiss_id, window, cx);
                    })),
            )
            .into_any_element();
    }

    let reject_button = Button::new(format!("approval-reject-standalone-{approval_id}"))
        .label("Reject")
        .disabled(!can_approve)
        .when(!can_approve, |button| {
            button.text_color(disabled_foreground)
        })
        .when(can_approve, |button| {
            button.on_click(cx.listener(move |this, _, window, cx| {
                this.decide_standalone(
                    reject_id.clone(),
                    ApprovalDecision::Reject,
                    expected_generation,
                    window,
                    cx,
                );
            }))
        });

    let allow_button = Button::new(format!("approval-allow-standalone-{approval_id}"))
        .primary()
        .label("Allow once")
        .disabled(!can_approve)
        .when(!can_approve, |button| {
            button.text_color(disabled_foreground)
        })
        .when(can_approve, |button| {
            button.on_click(cx.listener(move |this, _, window, cx| {
                this.decide_standalone(
                    allow_id.clone(),
                    ApprovalDecision::AllowOnce,
                    expected_generation,
                    window,
                    cx,
                );
            }))
        });

    div()
        .flex()
        .flex_col()
        .items_end()
        .gap_1()
        .child(
            div()
                .flex()
                .gap_2()
                .child(reject_button)
                .child(allow_button),
        )
        .into_any_element()
}

fn sanitize_bounded(raw: &str, max_bytes: usize) -> Option<String> {
    let stripped: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let cleaned = sanitize_single_line(&stripped, max_bytes);
    (!cleaned.is_empty()).then_some(cleaned)
}

fn standalone_badge(
    connection: ConnectionState,
    state: StandaloneApprovalState,
) -> Option<SharedString> {
    match state {
        StandaloneApprovalState::Unanswerable { reason } => Some(match reason {
            UnanswerableApprovalReason::Offline => "Offline".into(),
            UnanswerableApprovalReason::Cancelled => "Cancelled".into(),
            UnanswerableApprovalReason::Stale => "Stale".into(),
            UnanswerableApprovalReason::CapacityExceeded => "Capacity limit".into(),
        }),
        StandaloneApprovalState::Pending if connection == ConnectionState::Offline => {
            Some("Offline".into())
        }
        StandaloneApprovalState::Pending | StandaloneApprovalState::Submitting { .. } => None,
    }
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

pub(super) fn standalone_unavailable_notice(
    connection: ConnectionState,
    state: StandaloneApprovalState,
    can_approve: bool,
) -> Option<SharedString> {
    if can_approve {
        return None;
    }
    Some(match state {
        StandaloneApprovalState::Submitting {
            decision: ApprovalDecision::AllowOnce,
        } => "Submitting… Allowing once; waiting for Host confirmation.".into(),
        StandaloneApprovalState::Submitting {
            decision: ApprovalDecision::Reject,
        } => "Submitting… Rejecting; waiting for Host confirmation.".into(),
        StandaloneApprovalState::Unanswerable {
            reason: UnanswerableApprovalReason::Offline,
        } => "Host is offline; cannot answer while disconnected.".into(),
        StandaloneApprovalState::Unanswerable {
            reason: UnanswerableApprovalReason::Cancelled,
        } => "Approval request was cancelled or answered elsewhere.".into(),
        StandaloneApprovalState::Unanswerable {
            reason: UnanswerableApprovalReason::Stale,
        } => "Approval expired or has no active Host handle.".into(),
        StandaloneApprovalState::Unanswerable {
            reason: UnanswerableApprovalReason::CapacityExceeded,
        } => "Too many pending approvals; cannot answer here.".into(),
        StandaloneApprovalState::Pending if connection == ConnectionState::Offline => {
            "Host is offline; cannot answer while disconnected.".into()
        }
        StandaloneApprovalState::Pending => {
            "This approval is not answerable in its current state.".into()
        }
    })
}

pub(super) fn heading(approval: ApprovalState) -> SharedString {
    if matches!(approval, ApprovalState::Submitting) {
        "Approval for this tool call · Submitting".into()
    } else {
        "Approval for this tool call".into()
    }
}

pub(super) fn standalone_heading(state: StandaloneApprovalState) -> SharedString {
    match state {
        StandaloneApprovalState::Submitting {
            decision: ApprovalDecision::AllowOnce,
        } => "Approval request · Allowing…".into(),
        StandaloneApprovalState::Submitting {
            decision: ApprovalDecision::Reject,
        } => "Approval request · Rejecting…".into(),
        StandaloneApprovalState::Unanswerable { .. } | StandaloneApprovalState::Pending => {
            "Approval request".into()
        }
    }
}
