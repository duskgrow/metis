//! Centered Layer-4 confirmation `Dialog` for high-risk permission presets
//! (`danger-full-access` and dynamic `auto`).

use gpui_kit::{
    App, SharedString, WeakEntity, Window,
    base::{Disableable as _, TestSupportExt as _},
    component::{
        Icon, IconName, Sizable as _,
        button::{Button, ButtonVariants as _},
        checkbox::Checkbox,
        dialog::{Dialog, DialogEntrance, DialogFooter},
        label::Label,
    },
    div,
    prelude::*,
    px,
};
use metis::client::{PERMISSION_PRESET_AUTO, PERMISSION_PRESET_DANGER_FULL_ACCESS};

use super::{Workbench, composer::sanitize_single_line};
use crate::workbench::theme::ResolvedTokens;

const PERMISSION_DIALOG_WIDTH: f32 = 460.;
const MAX_DIALOG_PRESET_NAME_BYTES: usize = 48;
const MAX_DIALOG_PRESET_KEY_BYTES: usize = 36;
const MAX_DIALOG_DESCRIPTION_BYTES: usize = 160;

pub(super) fn title_for_preset(preset: &str, display_name: &str) -> SharedString {
    match preset {
        PERMISSION_PRESET_DANGER_FULL_ACCESS => SharedString::new_static("Enable Full Access?"),
        PERMISSION_PRESET_AUTO => SharedString::new_static("Enable Auto Review?"),
        _ => SharedString::from(format!("Enable {display_name}?")),
    }
}

pub(super) fn confirm_action_label(preset: &str, display_name: &str) -> SharedString {
    match preset {
        PERMISSION_PRESET_DANGER_FULL_ACCESS => SharedString::new_static("Enable Full Access"),
        PERMISSION_PRESET_AUTO => SharedString::new_static("Enable Auto Review"),
        _ => SharedString::from(format!("Enable {display_name}")),
    }
}

pub(super) fn risk_explanation(preset: &str) -> SharedString {
    match preset {
        PERMISSION_PRESET_DANGER_FULL_ACCESS => SharedString::new_static(
            "Tools and commands run directly as your OS user without sandbox isolation or per-call approval prompts. File edits, shell commands, and network access proceed automatically.",
        ),
        PERMISSION_PRESET_AUTO => SharedString::new_static(
            "An automated reviewer evaluates and approves tool calls without manual approval prompts. Tools still run as your OS user; switch back anytime to restore manual prompts.",
        ),
        _ => SharedString::new_static(
            "This preset lowers or bypasses manual per-call approval prompts while tools run directly as your OS user.",
        ),
    }
}

pub(super) fn acknowledgement_label(preset: &str) -> SharedString {
    match preset {
        PERMISSION_PRESET_DANGER_FULL_ACCESS => SharedString::new_static(
            "I understand commands and tools will run without sandbox or approval prompts.",
        ),
        PERMISSION_PRESET_AUTO => SharedString::new_static(
            "I understand tool calls will be approved automatically without manual prompts.",
        ),
        _ => SharedString::new_static(
            "I understand this preset lowers or bypasses manual approval prompts.",
        ),
    }
}

fn render_dialog_title(title_text: SharedString, tokens: &ResolvedTokens) -> impl IntoElement {
    div()
        .id("permission-confirm-title")
        .test_support()
        .flex()
        .min_w_0()
        .items_center()
        .gap_2()
        .text_color(tokens.projected.foreground)
        .child(
            div().flex_shrink_0().child(
                Icon::new(IconName::TriangleAlert)
                    .small()
                    .text_color(tokens.metis.status_info),
            ),
        )
        .child(
            div()
                .flex_1()
                .min_w_0()
                .overflow_hidden()
                .child(Label::new(title_text)),
        )
}

struct SanitizedPresetCopy<'a> {
    preset: &'a str,
    display_name: String,
    preset_key: String,
    description: Option<String>,
}

fn render_dialog_body(
    copy: SanitizedPresetCopy<'_>,
    acknowledged: bool,
    tokens: &ResolvedTokens,
    workbench: WeakEntity<Workbench>,
    seq: u64,
) -> impl IntoElement {
    let risk_text = risk_explanation(copy.preset);
    let ack_text = acknowledgement_label(copy.preset);
    let SanitizedPresetCopy {
        display_name,
        preset_key,
        description,
        ..
    } = copy;
    div()
        .id("permission-confirm-dialog")
        .test_support()
        .flex()
        .flex_col()
        .min_w_0()
        .w_full()
        .gap_3()
        .text_color(tokens.projected.foreground)
        .text_size(tokens.projected.font_size)
        .child(
            div()
                .id("permission-confirm-preset")
                .test_support()
                .flex()
                .flex_col()
                .min_w_0()
                .w_full()
                .gap_1()
                .p_2()
                .rounded(tokens.projected.radius)
                .border_1()
                .border_color(tokens.metis.border_subtle)
                .bg(tokens.metis.code_surface)
                .child(
                    div()
                        .flex()
                        .items_center()
                        .flex_wrap()
                        .min_w_0()
                        .gap_1p5()
                        .text_color(tokens.projected.foreground)
                        .child(
                            div()
                                .min_w_0()
                                .max_w_full()
                                .overflow_hidden()
                                .child(Label::new(display_name)),
                        )
                        .child(
                            div()
                                .min_w_0()
                                .max_w_full()
                                .overflow_hidden()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.metis.foreground_secondary)
                                .child(Label::new(format!("({preset_key})"))),
                        ),
                )
                .children(description.map(|description| {
                    div()
                        .id("permission-confirm-description")
                        .test_support()
                        .min_w_0()
                        .w_full()
                        .overflow_hidden()
                        .text_size(tokens.metis.metadata_font_size)
                        .text_color(tokens.metis.foreground_secondary)
                        .child(Label::new(description))
                })),
        )
        .child(
            div()
                .id("permission-confirm-risk")
                .test_support()
                .min_w_0()
                .w_full()
                .text_size(tokens.metis.metadata_font_size)
                .text_color(tokens.metis.foreground_secondary)
                .child(Label::new(risk_text)),
        )
        .child(
            Checkbox::new("permission-confirm-ack")
                .checked(acknowledged)
                .label(ack_text)
                .on_click(move |checked, window, cx| {
                    if let Some(wb) = workbench.upgrade() {
                        wb.update(cx, |this, cx| {
                            this.set_permission_confirm_acknowledged(seq, *checked, window, cx);
                        });
                    }
                }),
        )
}

fn render_dialog_footer(
    action_label: SharedString,
    can_confirm: bool,
    workbench: WeakEntity<Workbench>,
    seq: u64,
) -> DialogFooter {
    let wb_cancel = workbench.clone();
    DialogFooter::new()
        .child(
            Button::new("permission-confirm-cancel")
                .ghost()
                .label("Cancel")
                .on_click(move |_, window, cx| {
                    if let Some(wb) = wb_cancel.upgrade() {
                        wb.update(cx, |this, cx| {
                            if this.active_permission_dialog_seq() == Some(seq) {
                                this.cancel_pending_permission_confirmation(true, window, cx);
                            }
                        });
                    }
                }),
        )
        .child(
            Button::new("permission-confirm-submit")
                .danger()
                .label(action_label)
                .disabled(!can_confirm)
                .on_click(move |_, window, cx| {
                    if let Some(wb) = workbench.upgrade() {
                        wb.update(cx, |this, cx| {
                            if this.active_permission_dialog_seq() == Some(seq)
                                && this.permission_confirm_acknowledged()
                                && this.can_confirm_pending_permission()
                            {
                                let _ = this.confirm_pending_permission_preset(window, cx);
                            }
                        });
                    }
                }),
        )
}

pub(super) fn build_confirmation_dialog(
    dialog: Dialog,
    workbench: WeakEntity<Workbench>,
    seq: u64,
    _window: &mut Window,
    cx: &mut App,
) -> Dialog {
    let snapshot = workbench.upgrade().and_then(|wb| {
        let view = wb.read(cx);
        if view.active_permission_dialog_seq() != Some(seq) {
            return None;
        }
        let pending = view.pending_permission_confirmation()?.clone();
        let acknowledged = view.permission_confirm_acknowledged();
        let can_confirm = acknowledged && view.can_confirm_pending_permission();
        let tokens = view.tokens();
        Some((pending, acknowledged, can_confirm, tokens))
    });

    let Some((pending, acknowledged, can_confirm, tokens)) = snapshot else {
        return dialog
            .centered()
            .w(px(PERMISSION_DIALOG_WIDTH))
            .entrance(DialogEntrance::None)
            .overlay(true)
            .overlay_closable(true)
            .keyboard(true);
    };

    let preset_key = sanitize_single_line(&pending.preset, MAX_DIALOG_PRESET_KEY_BYTES);
    let display_name = {
        let sanitized = sanitize_single_line(&pending.display_name, MAX_DIALOG_PRESET_NAME_BYTES);
        if sanitized.is_empty() {
            preset_key.clone()
        } else {
            sanitized
        }
    };
    let description = pending
        .description
        .as_deref()
        .map(|desc| sanitize_single_line(desc, MAX_DIALOG_DESCRIPTION_BYTES))
        .filter(|desc| !desc.is_empty());
    let title_text = title_for_preset(&pending.preset, &display_name);
    let action_label = confirm_action_label(&pending.preset, &display_name);
    let wb_ok = workbench.clone();
    let wb_close = workbench.clone();

    dialog
        .centered()
        .w(px(PERMISSION_DIALOG_WIDTH))
        .entrance(DialogEntrance::None)
        .overlay(true)
        .overlay_closable(true)
        .keyboard(true)
        .close_button(true)
        .title(render_dialog_title(title_text, &tokens))
        .child(render_dialog_body(
            SanitizedPresetCopy {
                preset: &pending.preset,
                display_name,
                preset_key,
                description,
            },
            acknowledged,
            &tokens,
            workbench.clone(),
            seq,
        ))
        .footer(render_dialog_footer(
            action_label,
            can_confirm,
            workbench,
            seq,
        ))
        .on_ok(move |_, window, cx| {
            let Some(wb) = wb_ok.upgrade() else {
                return true;
            };
            wb.update(cx, |this, cx| {
                if this.active_permission_dialog_seq() != Some(seq) {
                    return true;
                }
                if !this.permission_confirm_acknowledged() || !this.can_confirm_pending_permission()
                {
                    // Prevent Enter from bypassing the explicit risk checkbox gate.
                    return false;
                }
                // Dialog closes itself when `on_ok` returns `true`; clear our seq first
                // so `confirm_pending_permission_preset` does not close it twice.
                this.clear_active_permission_dialog_seq(seq);
                let _ = this.confirm_pending_permission_preset(window, cx);
                true
            })
        })
        .on_close(move |_, window, cx| {
            if let Some(wb) = wb_close.upgrade() {
                wb.update(cx, |this, cx| {
                    if this.active_permission_dialog_seq() == Some(seq) {
                        // Escape / backdrop / close icon already closes the Dialog; clear seq
                        // first so cancellation does not invoke `window.close_dialog` twice.
                        this.clear_active_permission_dialog_seq(seq);
                        this.cancel_pending_permission_confirmation(true, window, cx);
                    }
                });
            }
        })
}
