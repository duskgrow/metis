//! `design pick`: record the maintainer's direction choice after the human gate.
//!
//! The executing agent must not choose. This command only records words the
//! maintainer supplied, after proving the three directions actually differ:
//! each `variants/<v>/<state>/shot.ppm` is hashed with a 256-bit difference
//! hash over the run's surface bounds and every pair must clear
//! `--min-distance`. The surface element is the one whose path id contains
//! `<run slug>-`, so the run slug names the surface root. `--dry-run` prints
//! the measurements without writing `pick.json`.

use std::{fs, path::Path, process::ExitCode};

use super::{
    date,
    json::{self, Value},
    ppm,
    state::{Artifact, State, is_known_state, resolve_run, run_dir, sha256_file, workspace_root},
};

const VARIANTS: [&str; 3] = ["a", "b", "c"];
const DEFAULT_MIN_DISTANCE: u32 = 16;

pub fn run(args: &[String]) -> ExitCode {
    let mut requested = None;
    let mut chosen = None;
    let mut quote = Vec::new();
    let mut min_distance = DEFAULT_MIN_DISTANCE;
    let mut state = "pending".to_owned();
    let mut dry_run = false;
    let mut arguments = args.iter();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--run" => match arguments.next() {
                Some(value) => requested = Some(value.clone()),
                None => return usage("--run needs a value"),
            },
            "--variant" => match arguments.next() {
                Some(value) => {
                    if !VARIANTS.contains(&value.as_str()) {
                        return usage("--variant must be a, b, or c");
                    }
                    chosen = Some(value.clone());
                }
                None => return usage("--variant needs a value"),
            },
            "--state" => match arguments.next() {
                Some(value) => {
                    if !is_known_state(value) {
                        return usage(
                            "--state must be a known state (default, pending, decided, queue, offline, stale, review, post-turn, host-filter)",
                        );
                    }
                    state.clone_from(value);
                }
                None => return usage("--state needs a value"),
            },
            "--quote" => match arguments.next() {
                Some(value) => quote.push(value.clone()),
                None => return usage("--quote needs the maintainer's words"),
            },
            "--min-distance" => match arguments.next() {
                Some(value) => match value.parse::<u32>() {
                    Ok(parsed) if parsed <= ppm::bits() => min_distance = parsed,
                    _ => {
                        return usage(&format!("--min-distance must be 0..={}", ppm::bits()));
                    }
                },
                None => return usage("--min-distance needs a value"),
            },
            "--dry-run" => dry_run = true,
            "-h" | "--help" => {
                print_usage();
                return ExitCode::SUCCESS;
            }
            value if value.starts_with('-') => return usage("unknown option"),
            _ => return usage("unexpected argument"),
        }
    }
    let result = if dry_run {
        inspect(requested.as_deref(), &state, min_distance)
    } else {
        let Some(chosen) = chosen else {
            return usage("--variant is required; the agent must not choose a direction");
        };
        record(
            requested.as_deref(),
            &chosen,
            &state,
            &quote,
            min_distance,
            &date::today_iso(),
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

fn inspect(requested: Option<&str>, pick_state: &str, min_distance: u32) -> Result<(), String> {
    let root = workspace_root();
    let slug = resolve_run(&root, requested)?;
    let run = run_dir(&root, &slug);
    let (variants, distances) = measure(&run, &slug, pick_state, min_distance)?;
    for variant in &variants {
        println!("variant {} {}", variant.name, ppm::hex(&variant.hash));
    }
    for (pair, distance) in &distances {
        println!("distance {pair} {distance} (minimum {min_distance})");
    }
    println!("dry run: nothing written");
    Ok(())
}

fn record(
    requested: Option<&str>,
    chosen: &str,
    pick_state: &str,
    quote: &[String],
    min_distance: u32,
    today: &str,
) -> Result<(), String> {
    let spoken = quote
        .iter()
        .map(|line| line.trim())
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if spoken.chars().count() < 8 {
        return Err(fail(
            "at least 8 characters of maintainer wording",
            "ask the maintainer to say which direction and why, then pass it verbatim with --quote",
        ));
    }
    if spoken.contains("TODO") || spoken.contains('<') {
        return Err(fail(
            "verbatim maintainer wording, not a placeholder",
            "replace the placeholder with the maintainer's actual sentence",
        ));
    }
    let root = workspace_root();
    let slug = resolve_run(&root, requested)?;
    let run = run_dir(&root, &slug);
    let state_path = run.join("state.json");
    let mut state = State::load(&state_path)?;
    let (measured, distances) = measure(&run, &slug, pick_state, min_distance)?;

    let mut variants = Vec::new();
    for variant in &measured {
        variants.push((
            variant.name.to_owned(),
            Value::Object(vec![
                (
                    "shot".to_owned(),
                    Value::String(format!("variants/{}/{}/shot.png", variant.name, pick_state)),
                ),
                (
                    "sha256".to_owned(),
                    Value::String(sha256_file(&variant.png)?),
                ),
                ("dhash".to_owned(), Value::String(ppm::hex(&variant.hash))),
            ]),
        ));
    }
    let distances = distances
        .into_iter()
        .map(|(pair, distance)| (pair, Value::Number(distance.to_string())))
        .collect();

    let pick = Value::Object(vec![
        ("schema".to_owned(), Value::Number("1".to_owned())),
        ("run".to_owned(), Value::String(slug.clone())),
        ("chosen".to_owned(), Value::String(chosen.to_owned())),
        ("state".to_owned(), Value::String(pick_state.to_owned())),
        (
            "quote".to_owned(),
            Value::Array(
                quote
                    .iter()
                    .map(|line| Value::String(line.clone()))
                    .collect(),
            ),
        ),
        ("picked_at".to_owned(), Value::String(today.to_owned())),
        (
            "min_distance".to_owned(),
            Value::Number(min_distance.to_string()),
        ),
        (
            "hash_bits".to_owned(),
            Value::Number(ppm::bits().to_string()),
        ),
        ("variants".to_owned(), Value::Object(variants)),
        ("distances".to_owned(), Value::Object(distances)),
    ]);
    let pick_path = run.join("pick.json");
    fs::write(&pick_path, json::to_string(&pick) + "\n")
        .map_err(|err| format!("write {}: {err}", pick_path.display()))?;

    state.phase.clear();
    state.phase.push_str("picked");
    state.set_artifact(
        "pick",
        Artifact {
            path: "pick.json".to_owned(),
            sha256: sha256_file(&pick_path)?,
        },
    );
    state.write(&state_path)?;
    println!("picked: {chosen}");
    println!("out: {}", display(&root, &pick_path));
    println!(
        "next: collapse the losing directions in the surface module, then cargo run -q -p xtask -- design capture --run {slug} --all-states"
    );
    Ok(())
}

struct Measured {
    name: &'static str,
    png: std::path::PathBuf,
    hash: ppm::Hash,
}

type Measurements = (Vec<Measured>, Vec<(String, u32)>);

fn measure(
    run: &Path,
    slug: &str,
    pick_state: &str,
    min_distance: u32,
) -> Result<Measurements, String> {
    let mut measured = Vec::new();
    for variant in VARIANTS {
        let directory = run.join("variants").join(variant).join(pick_state);
        let png = directory.join("shot.png");
        let ppm_path = directory.join("shot.ppm");
        let elements_path = directory.join("elements.json");
        if !png.is_file() || !ppm_path.is_file() || !elements_path.is_file() {
            return Err(fail(
                &format!("variants/{variant}/{pick_state}/shot.png, shot.ppm, and elements.json"),
                &format!(
                    "cargo run -q -p xtask -- design capture --run {slug} --variant {variant} --state {pick_state}"
                ),
            ));
        }
        let bytes =
            fs::read(&ppm_path).map_err(|err| format!("read {}: {err}", ppm_path.display()))?;
        let image = ppm::parse(&bytes).map_err(|err| format!("{}: {err}", ppm_path.display()))?;
        let elements = fs::read_to_string(&elements_path)
            .map_err(|err| format!("read {}: {err}", elements_path.display()))?;
        let elements = json::parse(&elements)
            .map_err(|err| format!("parse {}: {err}", elements_path.display()))?;
        let (x, y, width, height) = surface_bounds(&elements, slug).map_err(|err| {
            format!(
                "missing: the surface bounds in {}\nwhy: {err}",
                elements_path.display()
            )
        })?;
        let region = image
            .region(x, y, width, height)
            .map_err(|err| format!("{}: {err}", ppm_path.display()))?;
        let hash = ppm::difference_hash(&image, region)
            .map_err(|err| format!("{}: {err}", ppm_path.display()))?;
        measured.push(Measured {
            name: variant,
            png,
            hash,
        });
    }

    let mut distances = Vec::new();
    for (index, left) in measured.iter().enumerate() {
        for right in measured.iter().skip(index + 1) {
            let distance = ppm::distance(&left.hash, &right.hash);
            let pair = format!("{}-{}", left.name, right.name);
            if distance < min_distance {
                return Err(fail(
                    &format!(
                        "directions {} and {} to differ by at least {min_distance} of {} hash bits, found {distance}",
                        left.name,
                        right.name,
                        ppm::bits()
                    ),
                    "change a layout, hierarchy, density, or interaction axis; a color-only change is not a direction",
                ));
            }
            distances.push((pair, distance));
        }
    }
    Ok((measured, distances))
}

fn surface_bounds(elements: &Value, slug: &str) -> Result<(f32, f32, f32, f32), String> {
    let list = elements
        .as_array()
        .ok_or_else(|| "elements.json is not an array".to_owned())?;
    let marker = format!("{slug}-");
    let mut best: Option<((f32, f32, f32, f32), f32)> = None;
    for element in list {
        let Some(path) = element.get("path").and_then(Value::as_array) else {
            continue;
        };
        let is_surface = path
            .last()
            .and_then(Value::as_str)
            .is_some_and(|name| name.contains(&marker));
        if !is_surface {
            continue;
        }
        let bounds = element
            .get("bounds")
            .ok_or_else(|| "dock element has no bounds".to_owned())?;
        let rect = (
            number(bounds, "x")?,
            number(bounds, "y")?,
            number(bounds, "width")?,
            number(bounds, "height")?,
        );
        let area = rect.2 * rect.3;
        if best.is_none_or(|(_, current)| area > current) {
            best = Some((rect, area));
        }
    }
    best.map(|(rect, _)| rect)
        .ok_or_else(|| format!("no element is registered under an id containing {marker:?}"))
}

fn number(bounds: &Value, key: &str) -> Result<f32, String> {
    match bounds.get(key) {
        Some(Value::Number(text)) => text
            .parse()
            .map_err(|_| format!("dock bounds {key} {text:?} is not a number")),
        _ => Err(format!("dock bounds has no number {key:?}")),
    }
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
        "usage: design pick [--run <slug>] (--variant a|b|c --quote \"<maintainer words>\" [--quote ...] | --dry-run) [--state <state>] [--min-distance N]"
    );
}
