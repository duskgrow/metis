//! `design new <slug>`: create a run with a brief template and state.

use std::{fs, process::ExitCode};

use super::state::{
    self, Artifact, State, required_states_for, run_dir, sha256_file, validate_slug, workspace_root,
};

pub fn run(args: &[String]) -> ExitCode {
    let mut slug = None;
    let mut surface = "workbench".to_owned();
    let mut kind = "pattern".to_owned();
    let mut states: Option<Vec<String>> = None;
    let mut arguments = args.iter();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--surface" => {
                let Some(value) = arguments.next() else {
                    return usage("--surface needs a value");
                };
                surface.clone_from(value);
            }
            "--kind" => {
                let Some(value) = arguments.next() else {
                    return usage("--kind needs a value");
                };
                kind.clone_from(value);
            }
            "--states" => {
                let Some(value) = arguments.next() else {
                    return usage("--states needs a comma-separated value");
                };
                states = Some(value.split(',').map(str::trim).map(str::to_owned).collect());
            }
            "-h" | "--help" => {
                print_usage();
                return ExitCode::SUCCESS;
            }
            value if value.starts_with('-') => return usage("unknown option"),
            value if slug.is_none() => slug = Some(value.to_owned()),
            _ => return usage("expected exactly one run slug"),
        }
    }
    let Some(slug) = slug else {
        return usage("missing run slug");
    };
    match create(&slug, &surface, &kind, states.as_deref()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}

fn create(slug: &str, surface: &str, kind: &str, states: Option<&[String]>) -> Result<(), String> {
    validate_slug(slug)?;
    let root = workspace_root();
    let run = run_dir(&root, slug);
    let state_path = run.join("state.json");
    if state_path.exists() {
        return Err(format!(
            "run {slug:?} already exists at {}\nrun: cargo run -q -p xtask -- design status --run {slug}",
            run.display()
        ));
    }
    let required_states = {
        let _ = required_states_for(kind)?;
        match states {
            Some(states) => {
                for state in states {
                    if !state::is_known_state(state) {
                        return Err(format!(
                            "unknown state {state:?}; expected default, pending, decided, queue, offline, stale, host-filter"
                        ));
                    }
                }
                states.to_vec()
            }
            None => required_states_for(kind)?,
        }
    };
    fs::create_dir_all(&run).map_err(|err| format!("create {}: {err}", run.display()))?;
    let brief_path = run.join("brief.md");
    if !brief_path.exists() {
        fs::write(
            &brief_path,
            brief_template(slug, surface, kind, &required_states),
        )
        .map_err(|err| format!("write {}: {err}", brief_path.display()))?;
    }
    let brief = sha256_file(&brief_path)?;
    let state = State {
        slug: slug.to_owned(),
        phase: "brief".to_owned(),
        surface: surface.to_owned(),
        kind: kind.to_owned(),
        commit: state::git_commit(&root),
        required_states,
        artifacts: vec![(
            "brief".to_owned(),
            Artifact {
                path: "brief.md".to_owned(),
                sha256: brief,
            },
        )],
    };
    state.write(&state_path)?;
    println!("created: {}", brief_path.display());
    println!("created: {}", state_path.display());
    println!("next: cargo run -q -p xtask -- design capture --run {slug} --all-states");
    Ok(())
}

fn brief_template(slug: &str, surface: &str, kind: &str, states: &[String]) -> String {
    format!(
        "# {slug} brief\n\n- surface: {surface}\n- kind: {kind}\n- required states: {}\n\n## 1. 任务与现状问题\n\n## 2. 代表内容与状态\n\n## 3. 现有模式为何不够\n\n## 4. 行为与键盘/焦点路径\n\n## 5. Token\n\n## 6. 无障碍、主题/密度、长内容\n\n## 7. 验证与例外\n",
        states.join(", ")
    )
}

fn usage(message: &str) -> ExitCode {
    eprintln!("error: {message}");
    print_usage();
    ExitCode::from(2)
}

fn print_usage() {
    eprintln!(
        "usage: design new <slug> [--surface <surface>] [--kind pattern|baseline|local] [--states a,b]"
    );
}
