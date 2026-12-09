//! Hidden `__design-probe` entry point: render one deterministic Workbench
//! state and export its element tree for `xtask design capture`.
//!
//! This is a dev-only tool. It does not classify or judge the UI, and the
//! `design-probe` feature is off by default.

use std::path::PathBuf;

#[cfg(not(windows))]
use std::{
    fmt::Write as _,
    io::{self, Write as _},
    time::Duration,
};

#[cfg(not(windows))]
use gpui_kit::{
    Bounds, Point, WindowBounds, WindowOptions,
    component::{Theme, ThemeMode},
    px, size,
    test::{TestQueryExt as _, TestWindowExt as _},
};
use miette::Result;
#[cfg(not(windows))]
use miette::miette;

#[cfg(not(windows))]
use crate::workbench::preview::{is_known_state, open_design_preview};

#[derive(clap::Args)]
pub(crate) struct DesignProbeArgs {
    /// Fixture state: default, pending, decided, queue, offline, stale, review, post-turn, or host-filter
    #[arg(long)]
    state: String,
    /// Window content size, e.g. 1440x900
    #[arg(long, default_value = "1440x900")]
    size: String,
    /// Theme: dark or light
    #[arg(long, default_value = "dark")]
    theme: String,
    /// Recorded scale; the compositor owns the real output scale
    #[arg(long, default_value = "1.0")]
    scale: f32,
    /// Text scale for A11Y-04, e.g. 1.25 or 1.5
    #[arg(long, default_value = "1.0")]
    text_scale: f32,
    /// Directory for elements.json, bounds.txt, and meta.json
    #[arg(long)]
    out: PathBuf,
    /// Emit a ready line for an external capture process
    #[arg(long)]
    emit_json: bool,
    /// Commit recorded in meta.json
    #[arg(long, default_value = "unknown")]
    commit: String,
}

#[cfg(windows)]
pub(crate) fn run(_args: DesignProbeArgs) -> Result<()> {
    eprintln!(
        "error: __design-probe has no native Windows capture backend; use WSL2 or the Linux CI artifact"
    );
    std::process::exit(2);
}

#[cfg(not(windows))]
pub(crate) fn run(args: DesignProbeArgs) -> Result<()> {
    let (width, height) = parse_size(&args.size)?;
    let theme = parse_theme(&args.theme)?;
    if !args.text_scale.is_finite() || !(0.5..=3.0).contains(&args.text_scale) {
        return Err(miette!(
            "text scale {} must be finite and between 0.5 and 3.0",
            args.text_scale
        ));
    }
    // The review state is the only state that opens the rail; every state
    // renders the chosen document shell and the active Turn card.
    if !is_known_state(&args.state) {
        return Err(miette!(
            "unknown design state {:?}; expected default, pending, decided, queue, offline, stale, review, post-turn, host-filter",
            args.state
        ));
    }
    let out = args.out.clone();
    std::fs::create_dir_all(&out).map_err(|err| {
        miette!(
            "create design probe output directory {}: {err}",
            out.display()
        )
    })?;

    #[cfg(target_os = "linux")]
    let application = {
        use gpui_kit::WindowingModes;
        gpui_kit::platform::linux(WindowingModes::WAYLAND | WindowingModes::X11)
    };
    #[cfg(not(target_os = "linux"))]
    let application = gpui_kit::application();

    application
        .with_assets(crate::workbench::WorkbenchAssets)
        .with_quit_mode(gpui_kit::QuitMode::LastWindowClosed)
        .run(move |cx| {
            gpui_kit::init(cx);
            let state = args.state.clone();
            let out = out.clone();
            let commit = args.commit.clone();
            let scale = args.scale;
            let text_scale = args.text_scale;
            let emit_json = args.emit_json;
            let theme_name = if theme.is_dark() { "dark" } else { "light" };
            let (window, _view) = gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds {
                        origin: Point::default(),
                        size: size(px(width), px(height)),
                    })),
                    focus: false,
                    show: false,
                    ..Default::default()
                },
                cx,
                |window, cx| {
                    open_design_preview(&state, theme, text_scale, window, cx)
                        .expect("validated design state")
                },
            )
            .expect("open design probe window");
            window
                .update(cx, |_, window, cx| {
                    window.render_frame(cx);
                    Theme::update(cx, |theme| {
                        theme.cursor_blink = gpui_kit::base::input::CursorBlink::steady();
                        theme.motion.duration_fast = Duration::ZERO;
                        theme.motion.duration_normal = Duration::ZERO;
                        theme.motion.duration_slow = Duration::ZERO;
                        theme.motion.spring_control = gpui_kit::base::Spring::new(Duration::ZERO);
                        theme.motion.spring_move = gpui_kit::base::Spring::new(Duration::ZERO);
                    });
                    window.render_frame(cx);
                    window.render_frame(cx);
                    export(
                        window,
                        cx,
                        &out,
                        &state,
                        (width, height),
                        theme_name,
                        scale,
                        text_scale,
                        &commit,
                    )
                    .expect("write design probe artifacts");
                    if emit_json {
                        let ready = serde_json::json!({
                            "type": "ready",
                            "pid": std::process::id(),
                            "state": state,
                            "size": [width, height],
                        });
                        println!("{ready}");
                        io::stdout().flush().expect("flush design probe ready line");
                    }
                })
                .expect("render design probe window");
        });
    Ok(())
}

#[cfg(not(windows))]
fn parse_size(value: &str) -> Result<(f32, f32)> {
    let Some((width, height)) = value.split_once('x') else {
        return Err(miette!("invalid size {value:?}; expected WIDTHxHEIGHT"));
    };
    let width: f32 = width
        .parse()
        .map_err(|_| miette!("invalid width in {value:?}"))?;
    let height: f32 = height
        .parse()
        .map_err(|_| miette!("invalid height in {value:?}"))?;
    if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
        return Err(miette!("size {value:?} must be positive and finite"));
    }
    Ok((width, height))
}

#[cfg(not(windows))]
fn parse_theme(value: &str) -> Result<ThemeMode> {
    match value {
        "dark" => Ok(ThemeMode::Dark),
        "light" => Ok(ThemeMode::Light),
        other => Err(miette!(
            "unknown theme {other:?}; expected \"dark\" or \"light\""
        )),
    }
}

#[cfg(not(windows))]
fn serialized_element_value(role: Option<gpui_kit::Role>, value: Option<&str>) -> Option<&str> {
    // Defense-in-depth: never serialize password input values to elements.json.
    if matches!(role, Some(gpui_kit::Role::PasswordInput)) {
        None
    } else {
        value
    }
}

#[cfg(not(windows))]
#[allow(clippy::too_many_arguments)]
fn export(
    window: &mut gpui_kit::Window,
    cx: &gpui_kit::App,
    out: &std::path::Path,
    state: &str,
    (width, height): (f32, f32),
    theme: &str,
    scale: f32,
    text_scale: f32,
    commit: &str,
) -> Result<()> {
    let elements: Vec<serde_json::Value> = window
        .elements()
        .into_iter()
        .map(|element| {
            let bounds = element.bounds();
            let role = element.role();
            serde_json::json!({
                "role": role.map(|role| format!("{role:?}")),
                "label": element.label(),
                "description": element.description(),
                "value": serialized_element_value(role, element.value()),
                "placeholder": element.placeholder(),
                "checked": element.checked(),
                "selected": element.selected(),
                "expanded": element.expanded(),
                "disabled": element.disabled(),
                "visible": element.visible(),
                "bounds": {
                    "x": f32::from(bounds.origin.x),
                    "y": f32::from(bounds.origin.y),
                    "width": f32::from(bounds.size.width),
                    "height": f32::from(bounds.size.height),
                },
                "path": element.path().iter().map(|id| format!("{id:?}")).collect::<Vec<_>>(),
            })
        })
        .collect();

    std::fs::write(
        out.join("elements.json"),
        serde_json::to_vec_pretty(&elements).map_err(|err| miette!("serialize elements: {err}"))?,
    )
    .map_err(|err| miette!("write elements.json: {err}"))?;

    let mut bounds = String::new();
    for element in window.elements() {
        let bounds_value = element.bounds();
        writeln!(
            bounds,
            "{}\t{}\t{:.1}\t{:.1}\t{:.1}\t{:.1}",
            element
                .role()
                .map_or_else(|| "-".to_owned(), |role| format!("{role:?}")),
            element.label().unwrap_or("-"),
            f32::from(bounds_value.origin.x),
            f32::from(bounds_value.origin.y),
            f32::from(bounds_value.size.width),
            f32::from(bounds_value.size.height),
        )
        .expect("write the bounds table");
    }
    std::fs::write(out.join("bounds.txt"), bounds)
        .map_err(|err| miette!("write bounds.txt: {err}"))?;

    let meta = serde_json::json!({
        "schema": 1,
        "state": state,
        "size": [width, height],
        "theme": theme,
        "scale": scale,
        "text_scale": text_scale,
        "commit": commit,
        "pid": std::process::id(),
        "renderer": "headless-wayland",
        "fonts": {
            "ui": Theme::global(cx).font_family.to_string(),
            "mono": Theme::global(cx).mono_font_family.to_string(),
        },
        "elements": elements.len(),
    });
    std::fs::write(
        out.join("meta.json"),
        serde_json::to_vec_pretty(&meta).map_err(|err| miette!("serialize meta: {err}"))?,
    )
    .map_err(|err| miette!("write meta.json: {err}"))?;
    Ok(())
}

#[cfg(all(test, not(windows)))]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use gpui_kit::{
        AppContext as _, Context, Entity, Render, Role, TestAppContext, VisualTestContext, Window,
        component::input::{Input, InputContentType, InputState},
        div,
        prelude::*,
        test::TestWindowExt as _,
    };

    use super::{export, serialized_element_value};

    struct PasswordProbeView {
        secret: Entity<InputState>,
        plain: Entity<InputState>,
    }

    impl Render for PasswordProbeView {
        fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
            div()
                .size_full()
                .flex()
                .flex_col()
                .child(
                    Input::new(&self.secret)
                        .id("probe-password")
                        .aria_label("API key")
                        .content_type(InputContentType::Password),
                )
                .child(
                    Input::new(&self.plain)
                        .id("probe-plain")
                        .aria_label("Endpoint"),
                )
        }
    }

    #[gpui_kit::test]
    fn models_settings_design_probe_never_serializes_password_input_value(cx: &mut TestAppContext) {
        let upstream_secret = "sk-upstream-redacted-secret-12345";
        assert_eq!(
            serialized_element_value(Some(Role::PasswordInput), Some(upstream_secret)),
            None
        );
        assert_eq!(
            serialized_element_value(Some(Role::TextInput), Some("https://example.test/v1")),
            Some("https://example.test/v1")
        );

        let secret_text = "sk-probe-password-secret-998877";
        let plain_text = "https://probe.example/v1";
        let handle = cx.add_window(|window, cx| {
            gpui_kit::init(cx);
            let secret = cx.new(|cx| InputState::new(window, cx).masked(true));
            let plain = cx.new(|cx| InputState::new(window, cx));
            secret.update(cx, |input, cx| {
                // Even if unmasked in the UI, Role::PasswordInput must never leak into elements.json.
                input.set_masked(false, window, cx);
                input.set_value(secret_text, window, cx);
            });
            plain.update(cx, |input, cx| {
                input.set_value(plain_text, window, cx);
            });
            PasswordProbeView { secret, plain }
        });
        let mut cx = VisualTestContext::from_window(handle.into(), cx);
        cx.run_until_parked();

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        let out_dir = std::env::temp_dir().join(format!(
            "metis-design-probe-pw-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&out_dir).expect("create probe output directory");

        cx.update(|window, cx| {
            window.render_frame(cx);
            export(
                window,
                cx,
                &out_dir,
                "default",
                (800., 600.),
                "dark",
                1.0,
                1.0,
                "test",
            )
            .expect("export design probe elements");
        });

        let raw = std::fs::read_to_string(out_dir.join("elements.json"))
            .expect("read exported elements.json");
        let _ = std::fs::remove_dir_all(&out_dir);

        assert!(
            !raw.contains(secret_text),
            "elements.json leaked password input secret: {raw}"
        );
        let elements: Vec<serde_json::Value> =
            serde_json::from_str(&raw).expect("parse elements.json");
        let password_el = elements
            .iter()
            .find(|el| el.get("role").and_then(serde_json::Value::as_str) == Some("PasswordInput"))
            .expect("PasswordInput element present in elements.json");
        assert!(
            password_el
                .get("value")
                .is_some_and(serde_json::Value::is_null),
            "PasswordInput value must be null, got: {password_el}"
        );
        let plain_el = elements
            .iter()
            .find(|el| {
                el.get("role").and_then(serde_json::Value::as_str) == Some("TextInput")
                    && el.get("label").and_then(serde_json::Value::as_str) == Some("Endpoint")
            })
            .expect("TextInput element present in elements.json");
        assert_eq!(
            plain_el.get("value").and_then(serde_json::Value::as_str),
            Some(plain_text)
        );
    }
}
