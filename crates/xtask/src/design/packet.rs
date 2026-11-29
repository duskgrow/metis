//! `design packet`: freeze a review packet for an isolated reviewer.
//!
//! The reviewer sees the brief, the maintainer's pick, the four state captures,
//! the size/scale evidence, the polish log, and the exact `review.json` shape.
//! Nothing from the executing agent's conversation is copied in.

use std::{fs, path::Path, process::ExitCode};

use super::{
    json::Value,
    runcheck,
    state::{Artifact, State, resolve_run, run_dir, sha256_file, workspace_root},
};

pub fn run(args: &[String]) -> ExitCode {
    let mut requested = None;
    let mut arguments = args.iter();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--run" => match arguments.next() {
                Some(value) => requested = Some(value.clone()),
                None => return usage("--run needs a value"),
            },
            "-h" | "--help" => {
                print_usage();
                return ExitCode::SUCCESS;
            }
            value if value.starts_with('-') => return usage("unknown option"),
            _ => return usage("unexpected argument"),
        }
    }
    match execute(requested.as_deref()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

#[allow(clippy::too_many_lines, clippy::format_push_string)]
fn execute(requested: Option<&str>) -> Result<(), String> {
    let root = workspace_root();
    let slug = resolve_run(&root, requested)?;
    runcheck::validate(&root, &slug, false)?;
    let run = run_dir(&root, &slug);
    let state_path = run.join("state.json");
    let mut state = State::load(&state_path)?;
    let pick = runcheck::pick_value(&run)?;
    let chosen = pick
        .get("chosen")
        .and_then(Value::as_str)
        .ok_or_else(|| "pick.json has no chosen direction".to_owned())?;
    let quote = pick
        .get("quote")
        .and_then(Value::as_array)
        .map_or_else(String::new, |lines| {
            lines
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n")
        });
    let brief =
        fs::read_to_string(run.join("brief.md")).map_err(|err| format!("read brief: {err}"))?;
    let polish = fs::read_to_string(run.join("polish-log.md")).unwrap_or_else(|_| {
        "(polish-log.md is missing; the reviewer should call that out)".to_owned()
    });

    let mut packet = String::from("# Isolated review packet\n\n");
    packet.push_str(&format!(
        "Run: `{slug}` · surface: `{}` · chosen direction: `{chosen}`\n\n",
        state.surface
    ));
    packet.push_str(
        "You are the isolated reviewer. Use only this packet and the captures it\n\
         points to. Do not read the executing agent's conversation or ask it what\n\
         it intended. Score what you can see; name what you could not check.\n\n",
    );
    packet.push_str("## Maintainer's pick (verbatim)\n\n");
    for line in quote.lines() {
        packet.push_str(&format!("> {line}\n"));
    }
    packet.push_str("\n## Brief\n\n");
    packet.push_str(&brief);
    packet.push_str("\n\n## Captures\n\n");
    for state_name in &state.required_states {
        packet.push_str(&format!(
            "- {state_name}: `target/design/runs/{slug}/states/{state_name}/shot.png`\n"
        ));
    }
    packet.push_str(&format!(
        "- minimum window 1120x760: `target/design/runs/{slug}/min/pending/shot.png`\n\
         - text 125%: `target/design/runs/{slug}/text-125/pending/shot.png`\n\
         - text 150%: `target/design/runs/{slug}/text-150/pending/shot.png`\n\n"
    ));
    packet.push_str("## Polish log from the executing loop\n\n");
    packet.push_str(&polish);
    packet.push_str(
        "\n\n## What to write\n\n\
         Write `review.json` next to this packet with this exact shape:\n\n\
         ```json\n\
         {\n\
           \"schema\": 1,\n\
           \"run\": \"",
    );
    packet.push_str(&slug);
    packet.push_str(
        "\",\n\
           \"reviewer\": \"<your name or session>\",\n\
           \"reviewed_at\": \"YYYY-MM-DD\",\n\
           \"dimensions\": {\n\
             \"hierarchy\": {\"score\": 1, \"notes\": \"...\"},\n\
             \"density\": {\"score\": 1, \"notes\": \"...\"},\n\
             \"alignment\": {\"score\": 1, \"notes\": \"...\"},\n\
             \"states\": {\"score\": 1, \"notes\": \"...\"},\n\
             \"copy\": {\"score\": 1, \"notes\": \"...\"},\n\
             \"a11y\": {\"score\": 1, \"notes\": \"...\"}\n\
           },\n\
           \"findings\": [\n\
             {\"state\": \"pending\", \"region\": \"dock/actions\", \"issue\": \"...\", \"severity\": \"major\"}\n\
           ],\n\
           \"not_checked\": [\"...\"]\n\
         }\n\
         ```\n\n\
         Rules:\n\n\
         1. Score each dimension 1–5; `notes` explains what you saw.\n\
         2. At least two findings, each with a state, a region, and a concrete issue.\n\
         3. `not_checked` is honest: list what this packet could not show you (for\n\
            example real Host output, long translations, or pointer behaviour).\n\
         4. Do not propose a different direction; judge the chosen direction and\n\
            the four states as shipped.\n",
    );

    let packet_dir = run.join("packet");
    fs::create_dir_all(&packet_dir)
        .map_err(|err| format!("create {}: {err}", packet_dir.display()))?;
    let review_path = packet_dir.join("REVIEW.md");
    fs::write(&review_path, packet)
        .map_err(|err| format!("write {}: {err}", review_path.display()))?;

    state.phase.clear();
    state.phase.push_str("packed");
    state.set_artifact(
        "packet",
        Artifact {
            path: "packet/REVIEW.md".to_owned(),
            sha256: sha256_file(&review_path)?,
        },
    );
    state.write(&state_path)?;
    println!("packet: {}", display(&root, &review_path));
    println!("next: hand the packet to a fresh reviewer, write review.json, then design promote");
    Ok(())
}

fn display(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .display()
        .to_string()
}

fn usage(message: &str) -> ExitCode {
    eprintln!("error: {message}");
    print_usage();
    ExitCode::from(2)
}

fn print_usage() {
    eprintln!("usage: design packet [--run <slug>]");
}
