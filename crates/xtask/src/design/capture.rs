//! `design capture`: render states through the hidden probe and the Linux
//! headless Wayland backend, then record deterministic artifacts.

use std::{
    fs,
    path::Path,
    process::{Command, ExitCode},
};

use super::{
    json::{self, Value},
    state::{
        Artifact, BASELINE_STATES, State, baseline_dir, git_commit, is_known_state, resolve_run,
        run_dir, sha256_file, workspace_root,
    },
};

#[allow(clippy::too_many_lines)]
pub fn run(args: &[String]) -> ExitCode {
    let mut requested = None;
    let mut baseline = false;
    let mut all_states = false;
    let mut states = Vec::new();
    let mut size = "1440x900".to_owned();
    let mut size_set = false;
    let mut theme = "dark".to_owned();
    let mut scale = "1.0".to_owned();
    let mut variant: Option<String> = None;
    let mut text_scale: Option<String> = None;
    let mut min_window = false;
    let mut build = true;
    let mut arguments = args.iter();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--run" => match arguments.next() {
                Some(value) => requested = Some(value.clone()),
                None => return usage("--run needs a value"),
            },
            "--baseline" => baseline = true,
            "--all-states" => all_states = true,
            "--state" => match arguments.next() {
                Some(value) => states.push(value.clone()),
                None => return usage("--state needs a value"),
            },
            "--size" => match arguments.next() {
                Some(value) => {
                    size.clone_from(value);
                    size_set = true;
                }
                None => return usage("--size needs a value"),
            },
            "--theme" => match arguments.next() {
                Some(value) => theme.clone_from(value),
                None => return usage("--theme needs a value"),
            },
            "--scale" => match arguments.next() {
                Some(value) => scale.clone_from(value),
                None => return usage("--scale needs a value"),
            },
            "--no-build" => build = false,
            "--variant" => match arguments.next() {
                Some(value) => {
                    if !matches!(value.as_str(), "a" | "b" | "c") {
                        return usage("--variant must be a, b, or c");
                    }
                    variant = Some(value.clone());
                }
                None => return usage("--variant needs a value"),
            },
            "--text-scale" => match arguments.next() {
                Some(value) => {
                    let parsed = value.parse::<f32>();
                    if !parsed.is_ok_and(|scale| scale.is_finite() && (0.5..=3.0).contains(&scale))
                    {
                        return usage("--text-scale must be between 0.5 and 3.0");
                    }
                    text_scale = Some(value.clone());
                }
                None => return usage("--text-scale needs a value"),
            },
            "--min-window" => min_window = true,
            "-h" | "--help" => {
                print_usage();
                return ExitCode::SUCCESS;
            }
            value if value.starts_with('-') => return usage("unknown option"),
            _ => return usage("unexpected argument"),
        }
    }
    if baseline && requested.is_some() {
        return usage("--baseline does not take --run");
    }
    if baseline && (all_states || !states.is_empty()) {
        return usage("--baseline captures all six states; drop --all-states/--state");
    }
    if !baseline && all_states && !states.is_empty() {
        return usage("use either --all-states or --state, not both");
    }
    if variant.is_some() && (baseline || all_states || states.len() != 1) {
        return usage("--variant takes exactly one --state; it is a pick-stage capture");
    }
    if variant.is_some() && (text_scale.is_some() || min_window) {
        return usage("--variant cannot be combined with --text-scale or --min-window");
    }
    if text_scale.is_some() && min_window {
        return usage("use either --text-scale or --min-window, not both");
    }
    if text_scale.is_some() && baseline {
        return usage("--baseline does not take --text-scale");
    }
    if min_window {
        if size_set {
            return usage("--min-window fixes the size at 1120x760; drop --size");
        }
        "1120x760".clone_into(&mut size);
    }
    if cfg!(windows) {
        eprintln!(
            "error: design capture has no native Windows backend; use WSL2 or the Linux CI artifact"
        );
        return ExitCode::from(2);
    }
    if cfg!(target_os = "macos") {
        eprintln!(
            "error: macOS capture is not implemented in PR-2; use the Linux CI artifact or a Linux/WSL2 checkout"
        );
        return ExitCode::from(2);
    }
    let root = workspace_root();
    let result = if baseline {
        capture_baseline(&root, &size, &theme, &scale, build)
    } else {
        capture_run(
            &root,
            requested.as_deref(),
            all_states,
            &states,
            &size,
            &theme,
            &scale,
            variant.as_deref(),
            text_scale.as_deref(),
            min_window,
            build,
        )
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn capture_run(
    root: &Path,
    requested: Option<&str>,
    all_states: bool,
    selected: &[String],
    size: &str,
    theme: &str,
    scale: &str,
    variant: Option<&str>,
    text_scale: Option<&str>,
    min_window: bool,
    build: bool,
) -> Result<(), String> {
    let slug = resolve_run(root, requested)?;
    let run = run_dir(root, &slug);
    let state_path = run.join("state.json");
    if !state_path.is_file() {
        return Err(fail(
            &format!("{}", state_path.display()),
            &format!(
                "cargo run -q -p xtask -- design new {slug} --surface workbench --kind pattern"
            ),
        ));
    }
    let mut state = State::load(&state_path)?;
    check_brief(root, &run, &state)?;
    let brief = sha256_file(&run.join("brief.md"))?;
    state.set_artifact(
        "brief",
        Artifact {
            path: "brief.md".to_owned(),
            sha256: brief,
        },
    );
    let states = if all_states {
        state.required_states.clone()
    } else if !selected.is_empty() {
        selected.to_vec()
    } else {
        return Err(fail(
            "a state selection",
            &format!("cargo run -q -p xtask -- design capture --run {slug} --all-states"),
        ));
    };
    for state_name in &states {
        if !is_known_state(state_name) {
            return Err(fail(
                &format!("known state, found {state_name:?}"),
                "use default, pending, decided, queue, offline, stale, review, post-turn, or host-filter",
            ));
        }
    }
    let out = match variant {
        Some(variant) => run.join("variants").join(variant),
        None if text_scale.is_some() => run.join(format!(
            "text-{}",
            text_scale_percent(text_scale.unwrap_or("1.0"))?
        )),
        None if min_window => run.join("min"),
        None => run.join("states"),
    };
    let capture_scale: f32 =
        text_scale.map_or(1.0, |value| value.parse().expect("validated text scale"));
    capture_states(
        root,
        &states,
        &out,
        size,
        theme,
        scale,
        capture_scale,
        variant,
        build,
    )?;
    let index = write_index(&out, &states)?;
    if variant.is_some() || text_scale.is_some() || min_window {
        println!("captured: {}", states.join(", "));
        println!("deterministic: yes");
        println!("out: {}", display(root, &out));
        return Ok(());
    }
    let all_present = state
        .required_states
        .iter()
        .all(|name| out.join(name).join("shot.png").is_file());
    state.phase.clear();
    state
        .phase
        .push_str(if all_present { "captured" } else { "brief" });
    state.commit = git_commit(root);
    if all_present {
        state.set_artifact(
            "capture",
            Artifact {
                path: "states/index.json".to_owned(),
                sha256: index,
            },
        );
    }
    state.write(&state_path)?;
    println!("captured: {}", states.join(", "));
    println!("deterministic: yes");
    println!("out: {}", display(root, &out));
    println!("next: cargo run -q -p xtask -- design status --run {slug}");
    Ok(())
}

fn capture_baseline(
    root: &Path,
    size: &str,
    theme: &str,
    scale: &str,
    build: bool,
) -> Result<(), String> {
    let states: Vec<String> = BASELINE_STATES
        .iter()
        .map(|state| (*state).to_owned())
        .collect();
    let out = baseline_dir(root);
    capture_states(root, &states, &out, size, theme, scale, 1.0, None, build)?;
    write_index(&out, &states)?;
    println!("captured baseline: {}", states.join(", "));
    println!("deterministic: yes");
    println!("out: {}", display(root, &out));
    println!("next: inspect the screenshots; they are not committed");
    Ok(())
}

fn text_scale_percent(value: &str) -> Result<u32, String> {
    let scale: f32 = value
        .parse()
        .map_err(|_| format!("invalid text scale {value:?}"))?;
    let percent = (scale * 100.0).round();
    if !percent.is_finite() || percent <= 0.0 {
        return Err(format!("invalid text scale {value:?}"));
    }
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let percent = percent as u32;
    Ok(percent)
}

fn check_brief(root: &Path, run: &Path, state: &State) -> Result<(), String> {
    let brief = run.join("brief.md");
    if !brief.is_file() {
        return Err(fail(
            &format!("{}", brief.display()),
            &format!(
                "write the brief, then cargo run -q -p xtask -- design capture --run {} --all-states",
                state.slug
            ),
        ));
    }
    if let Some(recorded) = state.artifact("brief") {
        let actual = sha256_file(&brief)?;
        if actual != recorded.sha256 {
            return Err(fail(
                &format!(
                    "brief.md hash matches state.json (recorded {}, actual {})",
                    recorded.sha256, actual
                ),
                &format!(
                    "restore brief.md, or refresh the recorded hash: cargo run -q -p xtask -- design new {} --refresh-brief",
                    state.slug
                ),
            ));
        }
    }
    let commit = git_commit(root);
    if state.commit != commit {
        eprintln!(
            "warning: run was created at {} but HEAD is {}",
            state.commit, commit
        );
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn capture_states(
    root: &Path,
    states: &[String],
    out: &Path,
    size: &str,
    theme: &str,
    scale: &str,
    text_scale: f32,
    variant: Option<&str>,
    build: bool,
) -> Result<(), String> {
    if build {
        let build_status = Command::new("cargo")
            .args(["build", "-p", "metis", "--features", "design-probe"])
            .current_dir(root)
            .status()
            .map_err(|err| {
                fail(
                    &format!("cargo build: {err}"),
                    "enter the dev shell and retry",
                )
            })?;
        if !build_status.success() {
            return Err(fail(
                "cargo build -p metis --features design-probe",
                "cargo build -p metis --features design-probe",
            ));
        }
    }
    let binary = root.join("target").join("debug").join("metis");
    if !binary.is_file() {
        return Err(fail(
            &format!("{}", binary.display()),
            "cargo build -p metis --features design-probe",
        ));
    }
    fs::create_dir_all(out).map_err(|err| format!("create {}: {err}", out.display()))?;
    let script = root.join("scripts").join("design-capture.mjs");
    if !script.is_file() {
        return Err(fail(
            &format!("{}", script.display()),
            "restore scripts/design-capture.mjs",
        ));
    }
    let mut command = Command::new("node");
    command
        .arg(&script)
        .arg("--binary")
        .arg(&binary)
        .arg("--out")
        .arg(out)
        .arg("--states")
        .arg(states.join(","))
        .arg("--size")
        .arg(size)
        .arg("--theme")
        .arg(theme)
        .arg("--scale")
        .arg(scale)
        .arg("--text-scale")
        .arg(text_scale.to_string())
        .arg("--commit")
        .arg(git_commit(root));
    if let Some(variant) = variant {
        command.args(["--variant", variant]);
    }
    let capture_status = command.current_dir(root).status().map_err(|err| {
        fail(
            &format!("node: {err}"),
            "enter the dev shell (direnv allow or nix develop)",
        )
    })?;
    if !capture_status.success() {
        return Err(fail(
            "a deterministic capture",
            &format!(
                "node scripts/design-capture.mjs --binary {} --out {} --states {}",
                binary.display(),
                out.display(),
                states.join(",")
            ),
        ));
    }
    verify_states(states, out, variant.is_some())?;
    Ok(())
}

fn write_index(out: &Path, states: &[String]) -> Result<String, String> {
    let mut entries = Vec::new();
    for state in states {
        let shot = out.join(state).join("shot.png");
        if !shot.is_file() {
            continue;
        }
        entries.push((
            state.clone(),
            Value::Object(vec![
                (
                    "shot".to_owned(),
                    Value::String(format!("{state}/shot.png")),
                ),
                ("sha256".to_owned(), Value::String(sha256_file(&shot)?)),
            ]),
        ));
    }
    let index = Value::Object(vec![
        ("schema".to_owned(), Value::Number("1".to_owned())),
        ("states".to_owned(), Value::Object(entries)),
    ]);
    let index_path = out.join("index.json");
    fs::write(&index_path, json::to_string(&index) + "\n")
        .map_err(|err| format!("write {}: {err}", index_path.display()))?;
    sha256_file(&index_path)
}

fn verify_states(states: &[String], out: &Path, require_ppm: bool) -> Result<(), String> {
    for state in states {
        let directory = out.join(state);
        let shot = directory.join("shot.png");
        let first = directory.join("shot-1.png");
        let second = directory.join("shot-2.png");
        for path in [
            &shot,
            &first,
            &second,
            &directory.join("elements.json"),
            &directory.join("bounds.txt"),
            &directory.join("meta.json"),
        ] {
            if !path.is_file() {
                return Err(fail(
                    &format!("{}", path.display()),
                    &format!("re-run capture for {state}"),
                ));
            }
        }
        let first_hash = sha256_file(&first)?;
        let second_hash = sha256_file(&second)?;
        if first_hash != second_hash {
            return Err(fail(
                &format!("two identical captures for {state}"),
                &format!(
                    "keep {} and {} and fix nondeterminism",
                    first.display(),
                    second.display()
                ),
            ));
        }
        let shot_hash = sha256_file(&shot)?;
        if shot_hash != first_hash {
            return Err(fail(
                &format!("shot.png matches shot-1.png for {state}"),
                "re-run capture",
            ));
        }
        if require_ppm && !directory.join("shot.ppm").is_file() {
            return Err(fail(
                &format!("{}", directory.join("shot.ppm").display()),
                &format!("re-run capture for {state} with --variant"),
            ));
        }
        let elements_path = directory.join("elements.json");
        let elements = fs::read_to_string(&elements_path)
            .map_err(|err| format!("read {}: {err}", elements_path.display()))?;
        let elements = json::parse(&elements)
            .map_err(|err| format!("parse {}: {err}", elements_path.display()))?;
        if elements.as_array().is_none_or(<[_]>::is_empty) {
            return Err(fail(
                &format!("a non-empty element tree in {}", elements_path.display()),
                "check that the probe rendered a completed frame",
            ));
        }
    }
    Ok(())
}

fn display(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .display()
        .to_string()
}

fn fail(missing: &str, run: &str) -> String {
    format!("missing: {missing}\nrun: {run}")
}

fn usage(message: &str) -> ExitCode {
    eprintln!("error: {message}");
    print_usage();
    ExitCode::from(2)
}

fn print_usage() {
    eprintln!(
        "usage: design capture [--run <slug>] [--all-states | --state <state>] [--baseline] [--variant a|b|c] [--min-window] [--text-scale N] [--size WxH] [--theme dark|light] [--scale N] [--no-build]"
    );
}
