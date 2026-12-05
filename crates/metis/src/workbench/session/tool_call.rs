//! The tool-call card: the transcript's durable record of one Host call.
//!
//! The direction was chosen by the maintainer in PR-6's pick gate (density and
//! use experience first): one compact status row, with the approval/execution
//! state as text on the right and one code surface for the expanded body. The
//! losing directions stay in git history.

use std::rc::Rc;

use gpui_kit::{
    AnyElement, App, BoxShadow, FocusHandle, Hsla, IntoElement, Point, Window,
    base::{Button, Disableable as _, TestSupportExt as _},
    component::{button::Button as ActionButton, label::Label},
    div,
    prelude::*,
    px,
};

use super::{
    ApprovalDecision, ApprovalState, ConnectionState, ExecutionState, ToolCallProjection,
    host_projection::{JobProjectionStatus, JobSummary},
    jobs_rail,
};
use crate::workbench::theme::ResolvedTokens;

pub(super) struct ToolCardContext {
    pub(super) call: ToolCallProjection,
    pub(super) connection: ConnectionState,
    pub(super) open: bool,
    pub(super) focus: FocusHandle,
    pub(super) tokens: ResolvedTokens,
    pub(super) on_toggle: ToolToggleHandler,
    pub(super) job: Option<JobSummary>,
    pub(super) jobs_offline: bool,
    pub(super) on_inspect_job: Option<ToolJobAction>,
    pub(super) on_stop_job: Option<ToolJobAction>,
}

pub(super) type ToolToggleHandler = Rc<dyn Fn(bool, &mut Window, &mut App)>;
pub(super) type ToolJobAction = Rc<dyn Fn(&mut Window, &mut App)>;

const FOCUS_RING_BLUR: f32 = 0.;
const FOCUS_RING_WIDTH: f32 = 2.;
const MIN_HIT_TARGET: f32 = 24.;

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
            .child(
                div()
                    .w_4()
                    .flex_none()
                    .child(if card.open { "▾" } else { "▸" }),
            )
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
        .children(job_strip(card))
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
        notice,
        output,
    } = card.body_text();
    div()
        .id(format!("tool-body-{}", card.call.key.call_id))
        .test_support()
        .flex_col()
        .gap_1()
        .pt_2()
        .pr_2()
        .pb_2()
        .pl_7()
        .bg(card.tokens.metis.code_surface)
        .text_color(card.tokens.metis.foreground_secondary)
        .text_size(card.tokens.projected.mono_font_size)
        .child(Label::new(format!("Arguments\n{arguments}")))
        .children(cwd.map(|cwd| Label::new(format!("Working directory\n{cwd}"))))
        .children(reason.map(|reason| Label::new(format!("Reason\n{reason}"))))
        .children(notice.map(|notice| {
            div()
                .id(format!("tool-notice-{}", card.call.key.call_id))
                .test_support()
                .child(Label::new(format!("Notice\n{notice}")))
        }))
        .child(Label::new(format!("Output\n{output}")))
        .into_any_element()
}

/// Inline background-job identity strip on the originating `ToolCall` card.
/// Keeps one shared card identity (no duplicate execution card) while exposing
/// live job state, `Inspect output`, and `Stop`.
fn job_strip(card: &ToolCardContext) -> Option<AnyElement> {
    let job = card.job.as_ref()?;
    let call_id = &card.call.key.call_id;
    let status_text =
        jobs_rail::job_status_summary(job.status, job.progress.as_deref(), job.detail.as_deref());
    let status_color = match job.status {
        JobProjectionStatus::Failed
        | JobProjectionStatus::Unknown
        | JobProjectionStatus::Offline => card.tokens.metis.status_info,
        JobProjectionStatus::Running
        | JobProjectionStatus::Stopping
        | JobProjectionStatus::Completed
        | JobProjectionStatus::Killed => card.tokens.metis.foreground_secondary,
    };

    let inspect_action = card.on_inspect_job.clone();
    let inspect_button = ActionButton::new(format!("tool-call-inspect-job-{call_id}"))
        .label("Inspect output")
        .min_h(px(MIN_HIT_TARGET))
        .min_w(px(MIN_HIT_TARGET))
        .on_click(move |_, window, cx| {
            if let Some(handler) = &inspect_action {
                handler(window, cx);
            }
        });

    let stop_button = (!job.status.is_terminal()).then(|| {
        let can_stop = job.status.is_stoppable()
            && !card.jobs_offline
            && card.connection == ConnectionState::Online;
        let stop_label = if job.status == JobProjectionStatus::Stopping {
            "Stopping…"
        } else {
            "Stop"
        };
        let stop_action = card.on_stop_job.clone();
        let disabled_foreground = card.tokens.projected.muted_foreground;
        ActionButton::new(format!("tool-call-stop-job-{call_id}"))
            .label(stop_label)
            .min_h(px(MIN_HIT_TARGET))
            .min_w(px(MIN_HIT_TARGET))
            .disabled(!can_stop)
            .when(!can_stop, |button| button.text_color(disabled_foreground))
            .on_click(move |_, window, cx| {
                if let Some(handler) = &stop_action {
                    handler(window, cx);
                }
            })
    });

    Some(
        div()
            .id(format!("tool-call-job-{call_id}"))
            .test_support()
            .flex()
            .flex_wrap()
            .items_center()
            .justify_between()
            .gap_2()
            .pl_7()
            .pr_2()
            .py_1()
            .child(
                div()
                    .id(format!("tool-call-job-status-{call_id}"))
                    .test_support()
                    .flex_1()
                    .min_w_0()
                    .text_size(card.tokens.metis.metadata_font_size)
                    .text_color(status_color)
                    .child(Label::new(status_text).text_color(status_color)),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_2()
                    .child(inspect_button)
                    .children(stop_button),
            )
            .into_any_element(),
    )
}

/// One disclosure button for the card: the summary is the only control and the
/// body is rendered only while `open`.
fn summary_button(card: &ToolCardContext, child: impl IntoElement) -> Button {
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

/// The card's one status vocabulary. Execution and approval are different
/// dimensions, so the approval decision wins the label and execution becomes
/// the detail; neither dimension is ever inferred from color.
pub(super) struct ToolStatus {
    pub(super) label: &'static str,
    pub(super) detail: Option<&'static str>,
    pub(super) attention: bool,
}

impl ToolStatus {
    fn line(&self) -> String {
        match self.detail {
            Some(detail) => format!("{} · {}", self.label, detail),
            None => self.label.to_owned(),
        }
    }
}

impl ToolCardContext {
    fn status(&self) -> ToolStatus {
        let execution = execution_detail(self.call.execution);
        match self.call.approval {
            ApprovalState::Pending if self.connection == ConnectionState::Offline => ToolStatus {
                label: "Offline",
                detail: Some("decisions unavailable"),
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

    fn status_color(&self, status: &ToolStatus) -> Hsla {
        if status.attention {
            self.tokens.metis.status_info
        } else {
            self.tokens.metis.foreground_secondary
        }
    }

    fn status_element(&self, status: &ToolStatus) -> AnyElement {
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

    fn body_text(&self) -> BodyText {
        let output = match (&self.call.output, self.call.execution) {
            (Some(output), _) => output.to_string(),
            (None, ExecutionState::Running) => "No output yet.".to_owned(),
            (None, ExecutionState::NotExecuted)
                if matches!(
                    self.call.approval,
                    ApprovalState::Stale | ApprovalState::Decided(ApprovalDecision::Reject)
                ) =>
            {
                "Not run.".to_owned()
            }
            (None, ExecutionState::NotExecuted) => "Not run yet.".to_owned(),
            _ => "No output reported.".to_owned(),
        };
        BodyText {
            arguments: self.call.arguments.to_string(),
            cwd: self.call.cwd.as_ref().map(ToString::to_string),
            reason: self.call.reason.as_ref().map(ToString::to_string),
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
                Some("The Host is offline; decisions are unavailable until it reconnects.")
            }
            _ => None,
        }
    }
}

pub(super) struct BodyText {
    arguments: String,
    cwd: Option<String>,
    reason: Option<String>,
    notice: Option<&'static str>,
    output: String,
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
