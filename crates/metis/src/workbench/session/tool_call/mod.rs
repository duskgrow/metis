//! The tool-call card: the transcript's durable record of one Host call.
//!
//! PR-6 compares three dev-only directions for the card. Production cold start
//! always renders the default direction; the design probe selects another only
//! for the pick capture. The chosen direction is collapsed to this module after
//! the maintainer's pick, with the losing variant files removed.

mod variant_a;
#[cfg(feature = "design-probe")]
mod variant_b;
#[cfg(feature = "design-probe")]
mod variant_c;

use std::rc::Rc;

use gpui_kit::{
    AnyElement, App, BoxShadow, FocusHandle, Hsla, IntoElement, Point, Window,
    base::{Button, TestSupportExt as _},
    component::label::Label,
    div,
    prelude::*,
    px,
};

use super::{ApprovalDecision, ApprovalState, ConnectionState, ExecutionState, ToolCallProjection};
use crate::workbench::theme::ResolvedTokens;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) enum ToolCardVariant {
    #[default]
    A,
    #[cfg(feature = "design-probe")]
    B,
    #[cfg(feature = "design-probe")]
    C,
}

impl ToolCardVariant {
    #[cfg(feature = "design-probe")]
    pub(crate) fn parse(value: &str) -> Result<Self, String> {
        match value {
            "a" => Ok(Self::A),
            "b" => Ok(Self::B),
            "c" => Ok(Self::C),
            other => Err(format!(
                "unknown tool-call direction {other:?}; expected a, b, or c"
            )),
        }
    }
}

pub(super) type ToolToggleHandler = Rc<dyn Fn(bool, &mut Window, &mut App)>;

pub(super) struct ToolCardContext {
    pub(super) call: ToolCallProjection,
    pub(super) connection: ConnectionState,
    pub(super) open: bool,
    pub(super) focus: FocusHandle,
    pub(super) tokens: ResolvedTokens,
    pub(super) on_toggle: ToolToggleHandler,
}

const FOCUS_RING_BLUR: f32 = 0.;
const FOCUS_RING_WIDTH: f32 = 2.;
const MIN_HIT_TARGET: f32 = 24.;

/// One disclosure button for every direction: the summary is the only control
/// and the body is rendered by the direction only while `open`.
pub(super) fn summary_button(card: &ToolCardContext, child: impl IntoElement) -> Button {
    let call_id = card.call.key.call_id.clone();
    let open = card.open;
    let on_toggle = Rc::clone(&card.on_toggle);
    let selection = card.tokens.projected.selection;
    let ring = card.tokens.projected.ring;
    Button::new(format!("tool-{call_id}-summary"))
        .track_focus(&card.focus)
        .aria_expanded(open)
        .justify_start()
        .w_full()
        .min_h(px(MIN_HIT_TARGET))
        .rounded_md()
        .p_1()
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| {
            let mut style = style.bg(selection);
            style.box_shadow.get_or_insert_default().push(BoxShadow {
                color: ring,
                offset: Point::default(),
                blur_radius: px(FOCUS_RING_BLUR),
                spread_radius: px(FOCUS_RING_WIDTH),
                inset: false,
            });
            style
        })
        .child(child)
        .on_click(move |_, window, cx| on_toggle(!open, window, cx))
}

pub(super) fn render(variant: ToolCardVariant, card: &ToolCardContext) -> AnyElement {
    match variant {
        ToolCardVariant::A => variant_a::render(card),
        #[cfg(feature = "design-probe")]
        ToolCardVariant::B => variant_b::render(card),
        #[cfg(feature = "design-probe")]
        ToolCardVariant::C => variant_c::render(card),
    }
}

/// The card's one status vocabulary. Execution and approval are different
/// dimensions, so the approval decision wins the label and execution becomes
/// the detail; neither dimension is ever inferred from color.
pub(super) struct ToolStatus {
    pub(super) label: &'static str,
    pub(super) detail: Option<&'static str>,
    pub(super) attention: bool,
}

impl ToolStatus {
    pub(super) fn line(&self) -> String {
        match self.detail {
            Some(detail) => format!("{} · {}", self.label, detail),
            None => self.label.to_owned(),
        }
    }
}

impl ToolCardContext {
    pub(super) fn status(&self) -> ToolStatus {
        let execution = execution_detail(self.call.execution);
        match self.call.approval {
            ApprovalState::Pending if self.connection == ConnectionState::Offline => ToolStatus {
                label: "Offline",
                detail: Some("decision unavailable"),
                attention: true,
            },
            ApprovalState::Pending => ToolStatus {
                label: "Waiting for approval",
                detail: None,
                attention: true,
            },
            ApprovalState::Submitting => ToolStatus {
                label: "Submitting decision",
                detail: None,
                attention: true,
            },
            ApprovalState::Stale => ToolStatus {
                label: "Approval expired",
                detail: None,
                attention: true,
            },
            ApprovalState::Decided(ApprovalDecision::Reject) => ToolStatus {
                label: "Rejected",
                detail: None,
                attention: true,
            },
            ApprovalState::Decided(ApprovalDecision::AllowOnce) => ToolStatus {
                label: "Approved",
                detail: execution,
                attention: false,
            },
            ApprovalState::NotRequested => ToolStatus {
                label: execution_label(self.call.execution),
                detail: None,
                attention: matches!(
                    self.call.execution,
                    ExecutionState::Failed | ExecutionState::Stopped | ExecutionState::Unknown
                ),
            },
        }
    }

    pub(super) fn status_color(&self, status: &ToolStatus) -> Hsla {
        if status.attention {
            self.tokens.metis.status_info
        } else {
            self.tokens.metis.foreground_secondary
        }
    }

    pub(super) fn status_element(&self, status: &ToolStatus) -> AnyElement {
        let call_id = &self.call.key.call_id;
        div()
            .id(format!("tool-status-{call_id}"))
            .test_support()
            .flex_none()
            .text_size(self.tokens.metis.metadata_font_size)
            .text_color(self.status_color(status))
            .child(Label::new(status.line()))
            .into_any_element()
    }

    pub(super) fn body_text(&self) -> BodyText {
        let output = match (&self.call.output, self.call.execution) {
            (Some(output), _) => output.to_string(),
            (None, ExecutionState::Running) => "No output yet.".to_owned(),
            (None, ExecutionState::NotExecuted) => "Not run yet.".to_owned(),
            _ => "No output reported.".to_owned(),
        };
        BodyText {
            arguments: self.call.arguments.to_string(),
            cwd: self.call.cwd.as_ref().map(ToString::to_string),
            reason: self.call.reason.as_ref().map(ToString::to_string),
            details: matches!(
                self.call.approval,
                ApprovalState::Pending | ApprovalState::Submitting | ApprovalState::Stale
            ),
            notice: self.notice(),
            output,
        }
    }

    fn notice(&self) -> Option<&'static str> {
        match self.call.approval {
            ApprovalState::Submitting => Some("The decision is on its way to the Host."),
            ApprovalState::Stale => {
                Some("This approval expired; the Host no longer accepts a decision.")
            }
            ApprovalState::Decided(ApprovalDecision::Reject) => {
                Some("This call was rejected; it will not run.")
            }
            ApprovalState::Pending if self.connection == ConnectionState::Offline => {
                Some("The Host is offline; the decision is unavailable until it reconnects.")
            }
            _ => None,
        }
    }
}

pub(super) struct BodyText {
    pub(super) arguments: String,
    pub(super) cwd: Option<String>,
    pub(super) reason: Option<String>,
    /// Arguments, cwd, and reason belong to the undecided call. Once a decision
    /// exists, the card shows its ordinary output and the dock's context is not
    /// repeated in the transcript.
    pub(super) details: bool,
    pub(super) notice: Option<&'static str>,
    pub(super) output: String,
}

fn execution_label(execution: ExecutionState) -> &'static str {
    match execution {
        ExecutionState::NotExecuted => "Not run",
        ExecutionState::Running => "Running",
        ExecutionState::Succeeded => "Succeeded",
        ExecutionState::Failed => "Failed",
        ExecutionState::Stopped => "Stopped",
        ExecutionState::Unknown => "Unknown",
    }
}

fn execution_detail(execution: ExecutionState) -> Option<&'static str> {
    match execution {
        ExecutionState::NotExecuted => None,
        ExecutionState::Running => Some("running"),
        ExecutionState::Succeeded => Some("succeeded"),
        ExecutionState::Failed => Some("failed"),
        ExecutionState::Stopped => Some("stopped"),
        ExecutionState::Unknown => Some("unknown"),
    }
}
