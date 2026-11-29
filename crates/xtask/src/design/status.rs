//! `design status`: phase, next command, and why.

use std::{path::Path, process::ExitCode};

use super::state::{self, State, resolve_run, run_dir, sha256_file, workspace_root};

pub fn run(args: &[String]) -> ExitCode {
    let mut run = None;
    let mut arguments = args.iter();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--run" => {
                let Some(value) = arguments.next() else {
                    return usage("--run needs a value");
                };
                run = Some(value.clone());
            }
            "-h" | "--help" => {
                print_usage();
                return ExitCode::SUCCESS;
            }
            value if value.starts_with('-') => return usage("unknown option"),
            _ => return usage("unexpected argument"),
        }
    }
    match status(run.as_deref()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn status(requested: Option<&str>) -> Result<(), String> {
    let root = workspace_root();
    let canonical = match resolve_run(&root, requested) {
        Ok(slug) => slug,
        Err(error) => {
            if requested.is_some() || !error.starts_with("missing: no design run") {
                return Err(error);
            }
            println!("phase: none");
            println!(
                "next: cargo run -q -p xtask -- design new <slug> --surface workbench --kind pattern"
            );
            println!(
                "why: no design run exists under {}; use --kind local for a one-state check",
                state::runs_dir(&root).display()
            );
            return Ok(());
        }
    };
    let run = run_dir(&root, &canonical);
    let state_path = run.join("state.json");
    let state = match State::load(&state_path) {
        Ok(state) => Some(state),
        Err(error) => {
            eprintln!("warning: {error}; inferring from artifacts");
            None
        }
    };
    if let Some(state) = &state {
        check_brief(&run, state)?;
    }
    let derived = if state
        .as_ref()
        .is_some_and(|state| state.artifact("capture").is_some())
    {
        "captured"
    } else if run.join("brief.md").is_file() {
        "brief"
    } else {
        "none"
    };
    let recorded = state.as_ref().map_or("none", |state| state.phase.as_str());
    let kind = state
        .as_ref()
        .map_or("pattern", |state| state.kind.as_str());
    let phase = later_phase(recorded, derived);
    println!("phase: {phase}");
    match phase {
        "brief" => {
            println!(
                "next: fill {} if needed, then cargo run -q -p xtask -- design capture --run {canonical} --all-states",
                run.join("brief.md").display()
            );
            println!("why: no capture matches the current brief");
        }
        "captured" if kind != "pattern" => {
            println!("next: none; the capture is the deliverable for a {kind} run");
            println!("why: pick, review, gates, and promote apply to pattern runs");
        }
        "captured" => {
            println!("next: cargo run -q -p xtask -- design check --run {canonical}");
            println!(
                "why: the capture matches the current brief and all required states; the run-level check validates pick, gates, polish, and review"
            );
        }
        "picked" => {
            println!(
                "next: collapse the losing directions, then cargo run -q -p xtask -- design capture --run {canonical} --all-states"
            );
            println!("why: pick.json records the maintainer's choice");
        }
        "packed" => {
            println!(
                "next: hand target/design/runs/{canonical}/packet/REVIEW.md to an isolated reviewer, write review.json, then cargo run -q -p xtask -- design promote --run {canonical} --adr <path> --composition <text> --density <text> --emphasis <text>"
            );
            println!("why: the review packet is frozen");
        }
        "promoted" => {
            println!("next: none; keep the golden and evidence current when the surface changes");
            println!("why: evidence, index, ledger, and ADR are recorded");
        }
        _ => {
            println!(
                "next: cargo run -q -p xtask -- design new {canonical} --surface workbench --kind pattern"
            );
            println!("why: neither brief.md nor states/index.json exists");
        }
    }
    Ok(())
}

fn later_phase(recorded: &str, derived: &str) -> &'static str {
    const ORDER: [&str; 6] = ["none", "brief", "captured", "picked", "packed", "promoted"];
    let recorded = ORDER.iter().position(|phase| *phase == recorded);
    let derived = ORDER
        .iter()
        .position(|phase| *phase == derived)
        .unwrap_or(0);
    match recorded {
        Some(recorded) if recorded >= derived => ORDER[recorded],
        _ => ORDER[derived],
    }
}

fn check_brief(run: &Path, state: &State) -> Result<(), String> {
    let brief = run.join("brief.md");
    if !brief.is_file() {
        return Err(format!(
            "missing: {}\nrun: write the brief, then cargo run -q -p xtask -- design capture --run {} --all-states",
            brief.display(),
            state.slug
        ));
    }
    if let Some(recorded) = state.artifact("brief") {
        let actual = sha256_file(&brief)?;
        if actual != recorded.sha256 {
            return Err(format!(
                "missing: brief.md hash matches state.json (recorded {}, actual {})\nrun: restore brief.md, or refresh the recorded hash: cargo run -q -p xtask -- design new {} --refresh-brief",
                recorded.sha256, actual, state.slug
            ));
        }
    }
    Ok(())
}

fn usage(message: &str) -> ExitCode {
    eprintln!("error: {message}");
    print_usage();
    ExitCode::from(2)
}

fn print_usage() {
    eprintln!("usage: design status [--run <slug>]");
}
