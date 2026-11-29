//! The approval dock: the pending tool-call decision surface.
//!
//! PR-4 keeps three dev-only directions so the maintainer can pick one from
//! screenshots before the surface is promoted. Production builds compile only
//! the promoted direction; the `design-probe` feature adds the alternatives.
//! After `design promote`, the losing renderers and this selector are deleted.

use gpui_kit::{AnyElement, Context, FocusHandle, IntoElement, SharedString};

use super::{ApprovalState, Composer, ConnectionState, ToolCallProjection};
use crate::workbench::theme::ResolvedTokens;

mod variant_a;
#[cfg(feature = "design-probe")]
mod variant_b;
#[cfg(feature = "design-probe")]
mod variant_c;

/// The dev-only direction selector. `A` is the production default; the pilot's
/// alternatives exist only in probe builds.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) enum DockVariant {
    #[default]
    A,
    #[cfg(feature = "design-probe")]
    B,
    #[cfg(feature = "design-probe")]
    C,
}

impl DockVariant {
    #[cfg(feature = "design-probe")]
    pub(crate) fn parse(value: &str) -> Result<Self, String> {
        match value {
            "a" => Ok(Self::A),
            "b" => Ok(Self::B),
            "c" => Ok(Self::C),
            other => Err(format!(
                "unknown dock variant {other:?}; expected a, b, or c"
            )),
        }
    }
}

/// Everything a direction needs to draw the dock without reading `Composer`
/// internals; interaction stays with `Composer::decide` and
/// `Composer::reveal_tool_call`.
pub(super) struct DockContext {
    pub(super) call: ToolCallProjection,
    pub(super) generation: u64,
    pub(super) can_approve: bool,
    pub(super) heading: SharedString,
    pub(super) notice: Option<SharedString>,
    pub(super) focus: FocusHandle,
    pub(super) tokens: ResolvedTokens,
}

pub(super) fn render(
    variant: DockVariant,
    dock: &DockContext,
    cx: &mut Context<Composer>,
) -> AnyElement {
    match variant {
        DockVariant::A => variant_a::render(dock, cx).into_any_element(),
        #[cfg(feature = "design-probe")]
        DockVariant::B => variant_b::render(dock, cx).into_any_element(),
        #[cfg(feature = "design-probe")]
        DockVariant::C => variant_c::render(dock, cx).into_any_element(),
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

pub(super) fn heading(approval: ApprovalState) -> SharedString {
    if matches!(approval, ApprovalState::Submitting) {
        "Approval for this tool call · Submitting".into()
    } else {
        "Approval for this tool call".into()
    }
}
