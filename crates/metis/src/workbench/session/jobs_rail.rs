//! Session-scoped `Jobs Rail`: Layer 2 right companion inspector for background jobs.
//!
//! Follows Direction A in `docs/design/evidence/jobs-rail-brief.md`:
//! fixed top header + a single vertical `overflow_y_scroll()` body (`LAY-01`),
//! inline accordion expansion with at most one active `job/follow` stream per Session,
//! honest 7-state non-color vocabulary (`STA-08`), and flat hairline rows without
//! nested cards (`LAY-04`) or left accent bars (`STA-07`).

use gpui_kit::{
    AnyElement, BoxShadow, Context, Hsla, IntoElement, Point, ScrollHandle,
    base::{Button as BaseButton, Disableable as _, TestSupportExt as _},
    component::{
        button::{Button, ButtonVariants as _},
        label::Label,
    },
    div,
    prelude::*,
    px,
};
use metis::client::{JobChunk, JobChunkChannel};

use super::{
    SessionKey, ToolCallKey, Workbench,
    host_projection::{
        JOB_OUTPUT_BUFFER_BYTES, JobOutputProjection, JobProjectionStatus, JobRecordProjection,
        SessionJobsProjection,
    },
};
use crate::workbench::theme::ResolvedTokens;

const MIN_HIT_TARGET: f32 = 24.;
const ROW_HEADER_MIN_HEIGHT: f32 = 28.;
const FOCUS_RING_BLUR: f32 = 0.;
const FOCUS_RING_SPREAD: f32 = 2.;
const KIB: usize = 1024;

/// Where focus should return when `Jobs Rail` is closed without Composer owning focus.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) enum JobsReturnFocus {
    HeaderEntry,
    ToolCall(ToolCallKey),
}

/// Device-local state for the Session-scoped `Jobs Rail`.
pub(super) struct JobsRailState {
    pub(super) session: SessionKey,
    pub(super) expanded_job: Option<String>,
    pub(super) body_scroll: ScrollHandle,
    pub(super) return_focus: JobsReturnFocus,
}

impl JobsRailState {
    pub(super) fn new(
        session: SessionKey,
        expanded_job: Option<String>,
        return_focus: JobsReturnFocus,
    ) -> Self {
        Self {
            session,
            expanded_job,
            body_scroll: ScrollHandle::new(),
            return_focus,
        }
    }
}

/// Honest non-color label covering all 7 `JobProjectionStatus` values (`STA-08`).
pub(super) const fn job_status_label(status: JobProjectionStatus) -> &'static str {
    match status {
        JobProjectionStatus::Running => "Running",
        JobProjectionStatus::Stopping => "Stopping",
        JobProjectionStatus::Completed => "Completed",
        JobProjectionStatus::Killed => "Killed",
        JobProjectionStatus::Failed => "Failed",
        JobProjectionStatus::Unknown => "Unknown",
        JobProjectionStatus::Offline => "Offline",
    }
}

/// Compact single-line summary for `ToolCall` inline job status chips.
pub(super) fn job_status_summary(
    status: JobProjectionStatus,
    progress: Option<&str>,
    detail: Option<&str>,
) -> String {
    let mut parts = vec!["Background job", job_status_label(status)];
    if status.is_active()
        && let Some(progress) = progress.map(str::trim).filter(|text| !text.is_empty())
    {
        parts.push(progress);
    }
    if let Some(detail) = detail.map(str::trim).filter(|text| !text.is_empty()) {
        parts.push(detail);
    }
    parts.join(" · ")
}

fn status_text_color(status: JobProjectionStatus, tokens: &ResolvedTokens) -> Hsla {
    match status {
        JobProjectionStatus::Failed
        | JobProjectionStatus::Unknown
        | JobProjectionStatus::Offline => tokens.metis.status_info,
        JobProjectionStatus::Running
        | JobProjectionStatus::Stopping
        | JobProjectionStatus::Completed
        | JobProjectionStatus::Killed => tokens.metis.foreground_secondary,
    }
}

fn row_status_note(job: &JobRecordProjection) -> Option<String> {
    let detail = job
        .detail
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty());
    match job.status {
        JobProjectionStatus::Completed
        | JobProjectionStatus::Killed
        | JobProjectionStatus::Running => detail.map(str::to_owned),
        JobProjectionStatus::Failed => Some(
            detail
                .unwrap_or("Job failed without additional detail.")
                .to_owned(),
        ),
        JobProjectionStatus::Stopping => Some(match detail {
            Some(detail) => format!("Stopping requested — {detail}"),
            None => "Stopping requested; waiting for Host confirmation.".to_owned(),
        }),
        JobProjectionStatus::Unknown => Some(match detail {
            Some(detail) => {
                format!("Live status unknown (for example after Host restart): {detail}")
            }
            None => "Live status is unknown (for example after Host restart or interrupted sync)."
                .to_owned(),
        }),
        JobProjectionStatus::Offline => Some(match detail {
            Some(detail) => format!("Offline — status may be stale ({detail})."),
            None => "Host is offline; live status and Stop are unavailable until reconnected."
                .to_owned(),
        }),
    }
}

fn render_rail_banners(
    projection: &SessionJobsProjection,
    tokens: &ResolvedTokens,
) -> Vec<AnyElement> {
    let mut banners = Vec::new();
    if projection.offline {
        banners.push(
            div()
                .id("jobs-rail-offline-banner")
                .test_support()
                .px_3()
                .py_2()
                .border_b_1()
                .border_color(tokens.metis.border_subtle)
                .bg(tokens.metis.code_surface)
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.metis.status_info)
                .child(
                    Label::new(
                        "Host offline — live job status may be stale and Stop is disabled until reconnected.",
                    )
                    .text_color(tokens.metis.status_info),
                )
                .into_any_element(),
        );
    }
    if let Some(error) = &projection.job_list_error {
        banners.push(
            div()
                .id("jobs-rail-error-banner")
                .test_support()
                .px_3()
                .py_2()
                .border_b_1()
                .border_color(tokens.metis.border_subtle)
                .bg(tokens.metis.code_surface)
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.metis.status_info)
                .child(
                    Label::new(format!("Live job list sync unavailable: {error}"))
                        .text_color(tokens.metis.status_info),
                )
                .into_any_element(),
        );
    }
    banners
}

pub(super) fn render(
    state: &JobsRailState,
    projection: &SessionJobsProjection,
    expanded_output: Option<&JobOutputProjection>,
    tokens: &ResolvedTokens,
    rail_width: f32,
    cx: &mut Context<Workbench>,
) -> AnyElement {
    let active = projection.active_count();
    let total = projection.jobs.len();
    let summary = if total == 0 {
        "No background jobs".to_owned()
    } else {
        format!("{active} active · {total} total")
    };
    let banners = render_rail_banners(projection, tokens);

    let rows: Vec<AnyElement> = if projection.jobs.is_empty() {
        vec![
            div()
                .id("jobs-rail-empty")
                .test_support()
                .px_3()
                .py_4()
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.metis.foreground_secondary)
                .child(
                    Label::new("No background jobs in this session")
                        .text_color(tokens.metis.foreground_secondary),
                )
                .into_any_element(),
        ]
    } else {
        projection
            .jobs
            .iter()
            .map(|job| {
                let is_expanded = state.expanded_job.as_deref() == Some(job.job_id.as_str());
                let output = is_expanded.then_some(expanded_output).flatten();
                render_job_row(job, projection.offline, is_expanded, output, tokens, cx)
            })
            .collect()
    };

    div()
        .id("session-jobs-rail")
        .test_support()
        .w(px(rail_width))
        .h_full()
        .flex_none()
        .flex()
        .flex_col()
        .border_l_1()
        .border_color(tokens.projected.border)
        .bg(tokens.projected.background)
        .child(
            div()
                .id("jobs-rail-header")
                .test_support()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .px_3()
                .py_2()
                .border_b_1()
                .border_color(tokens.metis.border_subtle)
                .child(
                    div().flex_col().gap_1().child(Label::new("Jobs")).child(
                        div()
                            .id("jobs-rail-summary")
                            .test_support()
                            .text_size(tokens.metis.metadata_font_size)
                            .text_color(tokens.metis.foreground_secondary)
                            .child(
                                Label::new(summary).text_color(tokens.metis.foreground_secondary),
                            ),
                    ),
                )
                .child(
                    Button::new("jobs-rail-close")
                        .label("Close")
                        .min_h(px(MIN_HIT_TARGET))
                        .min_w(px(MIN_HIT_TARGET))
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.close_jobs_rail(true, window, cx);
                        })),
                ),
        )
        .child(
            // Single vertical scroll owner for the entire Jobs Rail (`LAY-01`).
            div()
                .id("jobs-rail-body")
                .test_support()
                .flex_1()
                .min_h_0()
                .overflow_y_scroll()
                .track_scroll(&state.body_scroll)
                .flex()
                .flex_col()
                .children(banners)
                .children(rows),
        )
        .into_any_element()
}

#[allow(clippy::too_many_lines)] // Keeps a single flat hairline row cohesive without nested cards.
fn render_job_row(
    job: &JobRecordProjection,
    offline: bool,
    is_expanded: bool,
    output: Option<&JobOutputProjection>,
    tokens: &ResolvedTokens,
    cx: &mut Context<Workbench>,
) -> AnyElement {
    let job_id = job.job_id.clone();
    let status_label = job_status_label(job.status);
    let status_color = status_text_color(job.status, tokens);
    let selection = tokens.projected.selection;
    let ring = tokens.projected.ring;
    let chevron = if is_expanded { "▾" } else { "▸" };
    let progress = job
        .status
        .is_active()
        .then(|| {
            job.progress
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        })
        .flatten();
    let detail_note = row_status_note(job);

    let toggle_job_id = job_id.clone();
    let toggle_a11y = format!("{} ({status_label})", job.label);
    let header_toggle = BaseButton::new(format!("job-toggle-{job_id}"))
        .accessibility_label(toggle_a11y)
        .aria_expanded(is_expanded)
        .selected(is_expanded)
        .cursor_pointer()
        .w_full()
        .min_h(px(ROW_HEADER_MIN_HEIGHT))
        .px_3()
        .py_2()
        .when(is_expanded, |row| row.bg(selection))
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| {
            let mut style = style.bg(selection);
            style.box_shadow.get_or_insert_default().push(BoxShadow {
                color: ring,
                offset: Point::default(),
                blur_radius: px(FOCUS_RING_BLUR),
                spread_radius: px(FOCUS_RING_SPREAD),
                inset: false,
            });
            style
        })
        .on_click(cx.listener(move |this, _, _, cx| {
            this.toggle_job_expanded(&toggle_job_id, cx);
        }))
        .child(
            div()
                .flex()
                .flex_col()
                .gap_1()
                .w_full()
                .min_w_0()
                .child(
                    div()
                        .flex()
                        .items_start()
                        .justify_between()
                        .gap_2()
                        .w_full()
                        .min_w_0()
                        .child(
                            div()
                                .flex()
                                .items_start()
                                .gap_1()
                                .flex_1()
                                .min_w_0()
                                .child(div().flex_none().child(chevron))
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w_0()
                                        .child(Label::new(job.label.clone())),
                                ),
                        )
                        .child(
                            div()
                                .id(format!("job-status-{job_id}"))
                                .test_support()
                                .flex_none()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(status_color)
                                .child(Label::new(status_label).text_color(status_color)),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap_2()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary)
                        .child(
                            Label::new(job.kind.clone())
                                .text_color(tokens.metis.foreground_secondary),
                        )
                        .children(progress.map(|text| {
                            Label::new(format!("· {text}"))
                                .text_color(tokens.metis.foreground_secondary)
                        })),
                )
                .children(detail_note.map(|note| {
                    div()
                        .id(format!("job-detail-{job_id}"))
                        .test_support()
                        .w_full()
                        .min_w_0()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(status_color)
                        .child(Label::new(note).text_color(status_color))
                })),
        );

    let inspect_job_id = job_id.clone();
    let inspect_label = if is_expanded {
        "Hide output"
    } else {
        "Inspect output"
    };
    let inspect_button = BaseButton::new(format!("job-inspect-{job_id}"))
        .accessibility_label(format!("{inspect_label} for {}", job.label))
        .aria_expanded(is_expanded)
        .cursor_pointer()
        .min_h(px(MIN_HIT_TARGET))
        .min_w(px(MIN_HIT_TARGET))
        .px_2()
        .py_1()
        .rounded(tokens.projected.radius)
        .border_1()
        .border_color(tokens.metis.border_subtle)
        .when(is_expanded, |button| button.bg(selection))
        .hover(move |style| style.bg(selection))
        .focus_visible(move |style| {
            let mut style = style.bg(selection);
            style.box_shadow.get_or_insert_default().push(BoxShadow {
                color: ring,
                offset: Point::default(),
                blur_radius: px(FOCUS_RING_BLUR),
                spread_radius: px(FOCUS_RING_SPREAD),
                inset: false,
            });
            style
        })
        .flex()
        .items_center()
        .justify_center()
        .text_size(tokens.metis.metadata_font_size)
        .child(Label::new(inspect_label).text_color(tokens.projected.foreground))
        .on_click(cx.listener(move |this, _, _, cx| {
            this.toggle_job_expanded(&inspect_job_id, cx);
        }));

    let stop_button = (!job.status.is_terminal()).then(|| {
        let can_stop = job.status.is_stoppable() && !offline;
        let stop_label = if job.status == JobProjectionStatus::Stopping {
            "Stopping…"
        } else {
            "Stop"
        };
        let stop_job_id = job_id.clone();
        let disabled_foreground = tokens.projected.muted_foreground;
        Button::new(format!("job-stop-{job_id}"))
            .label(stop_label)
            .min_h(px(MIN_HIT_TARGET))
            .min_w(px(MIN_HIT_TARGET))
            .disabled(!can_stop)
            .when(!can_stop, |button| button.text_color(disabled_foreground))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.kill_current_session_job(&stop_job_id, cx);
            }))
    });

    let reveal_button = job.tool_call.clone().map(|tool_call_key| {
        Button::new(format!("job-reveal-tool-{job_id}"))
            .ghost()
            .label("View tool call")
            .min_h(px(MIN_HIT_TARGET))
            .min_w(px(MIN_HIT_TARGET))
            .on_click(cx.listener(move |this, _, window, cx| {
                this.reveal_tool_call(&tool_call_key, window, cx);
            }))
    });

    let actions = div()
        .id(format!("job-actions-{job_id}"))
        .test_support()
        .flex()
        .flex_wrap()
        .items_center()
        .gap_2()
        .px_3()
        .pb_2()
        .when(is_expanded, |row| row.bg(selection))
        .child(inspect_button)
        .children(stop_button)
        .children(reveal_button);

    div()
        .id(format!("job-row-{job_id}"))
        .test_support()
        .flex()
        .flex_col()
        .w_full()
        .min_w_0()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .child(header_toggle)
        .child(actions)
        .when(is_expanded, |row| {
            row.child(render_expanded_output(job, output, offline, tokens))
        })
        .into_any_element()
}

struct CoalescedChunk {
    channel: Option<JobChunkChannel>,
    gap_before: bool,
    text: String,
}

fn coalesce_output_chunks(chunks: &[JobChunk]) -> Vec<CoalescedChunk> {
    let mut blocks: Vec<CoalescedChunk> = Vec::new();
    for chunk in chunks {
        if !chunk.gap_before
            && let Some(last) = blocks.last_mut()
            && last.channel == chunk.channel
        {
            last.text.push_str(&chunk.text);
        } else {
            blocks.push(CoalescedChunk {
                channel: chunk.channel,
                gap_before: chunk.gap_before,
                text: chunk.text.clone(),
            });
        }
    }
    blocks
}

fn render_output_chunks(
    job_id: &str,
    output: Option<&JobOutputProjection>,
    offline: bool,
    tokens: &ResolvedTokens,
) -> AnyElement {
    match output {
        Some(output) if !output.chunks.is_empty() => {
            let mixed_channels = has_non_stdout_channel(output);
            let blocks = coalesce_output_chunks(&output.chunks);
            let rows = blocks.into_iter().enumerate().map(|(index, block)| {
                let channel_prefix = match block.channel {
                    Some(JobChunkChannel::Stderr) => Some("[stderr] "),
                    Some(JobChunkChannel::Log) => Some("[log] "),
                    Some(JobChunkChannel::Stdout) if mixed_channels => Some("[stdout] "),
                    _ => None,
                };
                let is_stderr = block.channel == Some(JobChunkChannel::Stderr);
                let text_color = if is_stderr {
                    tokens.metis.status_info
                } else {
                    tokens.projected.foreground
                };
                let mut line = String::new();
                if block.gap_before {
                    line.push_str("[gap] ");
                }
                if let Some(prefix) = channel_prefix {
                    line.push_str(prefix);
                }
                line.push_str(&block.text);
                div()
                    .id(format!("job-output-chunk-{job_id}-{index}"))
                    .test_support()
                    .w_full()
                    .min_w_0()
                    .text_color(text_color)
                    .child(Label::new(line).text_color(text_color))
            });
            div()
                .id(format!("job-output-chunks-{job_id}"))
                .test_support()
                .flex()
                .flex_col()
                .gap_1()
                .w_full()
                .min_w_0()
                .children(rows)
                .into_any_element()
        }
        Some(output) if output.following => div()
            .id(format!("job-output-empty-{job_id}"))
            .test_support()
            .text_color(tokens.metis.foreground_secondary)
            .child(
                Label::new("Streaming live output…").text_color(tokens.metis.foreground_secondary),
            )
            .into_any_element(),
        _ if offline => div()
            .id(format!("job-output-empty-{job_id}"))
            .test_support()
            .text_color(tokens.metis.foreground_secondary)
            .child(
                Label::new("Offline — waiting to reconnect for live output.")
                    .text_color(tokens.metis.foreground_secondary),
            )
            .into_any_element(),
        _ => div()
            .id(format!("job-output-empty-{job_id}"))
            .test_support()
            .text_color(tokens.metis.foreground_secondary)
            .child(
                Label::new("No output captured yet").text_color(tokens.metis.foreground_secondary),
            )
            .into_any_element(),
    }
}

fn render_expanded_output(
    job: &JobRecordProjection,
    output: Option<&JobOutputProjection>,
    offline: bool,
    tokens: &ResolvedTokens,
) -> AnyElement {
    let job_id = &job.job_id;
    let notices = collect_output_notices(job, output);
    let chunks_element = render_output_chunks(job_id, output, offline, tokens);

    div()
        .id(format!("job-output-{job_id}"))
        .test_support()
        .flex()
        .flex_col()
        .gap_2()
        .w_full()
        .min_w_0()
        .px_3()
        .py_2()
        .border_t_1()
        .border_color(tokens.metis.border_subtle)
        .bg(tokens.metis.code_surface)
        .text_size(tokens.projected.mono_font_size)
        .children((!notices.is_empty()).then(|| {
            div()
                .id(format!("job-output-notices-{job_id}"))
                .test_support()
                .flex()
                .flex_col()
                .gap_1()
                .w_full()
                .min_w_0()
                .text_size(tokens.metis.metadata_font_size)
                .children(
                    notices
                        .into_iter()
                        .map(|notice| Label::new(notice).text_color(tokens.metis.status_info)),
                )
        }))
        .child(chunks_element)
        .into_any_element()
}

fn has_non_stdout_channel(output: &JobOutputProjection) -> bool {
    output.chunks.iter().any(|chunk| {
        matches!(
            chunk.channel,
            Some(JobChunkChannel::Stderr | JobChunkChannel::Log)
        )
    })
}

fn collect_output_notices(
    job: &JobRecordProjection,
    output: Option<&JobOutputProjection>,
) -> Vec<String> {
    let mut notices = Vec::new();
    let mut spill_paths = Vec::new();

    if let Some(output) = output {
        if output.is_truncated() {
            let cap_kib = JOB_OUTPUT_BUFFER_BYTES / KIB;
            notices.push(format!(
                "Older output truncated ({} bytes dropped; showing last {cap_kib} KiB).",
                output.truncated_bytes
            ));
        }
        if output.lossy {
            notices
                .push("Output stream was lossy; some chunks were dropped by the Host.".to_owned());
        }
        if output.gap_detected {
            notices.push(
                "Output gap detected between chunks; intermediate bytes may be missing.".to_owned(),
            );
        }
        for path in &output.spill_paths {
            if !spill_paths.contains(path) {
                spill_paths.push(path.clone());
            }
        }
        if let Some(error) = &output.error {
            notices.push(format!("Output stream error: {error}"));
        }
    }

    for path in &job.output.spill_paths {
        if !spill_paths.contains(path) {
            spill_paths.push(path.clone());
        }
    }
    if !spill_paths.is_empty() {
        notices.push(format!(
            "Full output spilled to: {}",
            spill_paths.join(", ")
        ));
    }

    notices
}
