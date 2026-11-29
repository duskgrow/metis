//! `design promote`: turn a reviewed run into committed evidence.
//!
//! Promotion copies the four state screenshots, element trees, and bounds into
//! `docs/design/evidence/golden/<slug>/`, rewrites the evidence index, writes
//! the run summary JSON, appends the appearance ledger, and marks the run
//! `promoted`. It refuses when the run-level check or the isolated review is
//! missing, or when a losing direction is still in the worktree.

use std::{
    fs,
    path::{Path, PathBuf},
    process::ExitCode,
};

use super::{
    date,
    json::{self, Value},
    runcheck,
    state::{Artifact, State, resolve_run, run_dir, sha256_file, workspace_root},
    toml,
};

const INDEX: &str = "docs/design/evidence/index.toml";
const GOLDEN: &str = "docs/design/evidence/golden";
const LEDGER: &str = "docs/design/ledger.md";
const INDEX_HEADER: &str = "# Committed 视觉证据索引。
#
# 每个 [[evidence]] 指向 docs/design/evidence/golden/ 下的一个文件，并记录产生
# 它的 run、commit、抓取日期与 SHA-256。`cargo xtask design check` 会拒绝未索引
# 的文件、缺失的文件和哈希不一致的文件。
#
# golden 按 surface 替换而不是累积：工作树只保留当前版本的状态图，旧版本留在
# git 历史里；不要为同一次修改同时保留多代截图。
";

pub fn run(args: &[String]) -> ExitCode {
    let mut requested = None;
    let mut adr = None;
    let mut composition = None;
    let mut density = None;
    let mut emphasis = None;
    let mut arguments = args.iter();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--run" => match value(&mut arguments, "--run") {
                Ok(value) => requested = Some(value),
                Err(code) => return code,
            },
            "--adr" => match value(&mut arguments, "--adr") {
                Ok(value) => adr = Some(value),
                Err(code) => return code,
            },
            "--composition" => match value(&mut arguments, "--composition") {
                Ok(value) => composition = Some(value),
                Err(code) => return code,
            },
            "--density" => match value(&mut arguments, "--density") {
                Ok(value) => density = Some(value),
                Err(code) => return code,
            },
            "--emphasis" => match value(&mut arguments, "--emphasis") {
                Ok(value) => emphasis = Some(value),
                Err(code) => return code,
            },
            "-h" | "--help" => {
                print_usage();
                return ExitCode::SUCCESS;
            }
            value if value.starts_with('-') => return usage("unknown option"),
            _ => return usage("unexpected argument"),
        }
    }
    let (Some(adr), Some(composition), Some(density), Some(emphasis)) =
        (adr, composition, density, emphasis)
    else {
        return usage("--adr, --composition, --density, and --emphasis are required");
    };
    match execute(
        requested.as_deref(),
        &adr,
        &composition,
        &density,
        &emphasis,
        &date::today_iso(),
    ) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

#[allow(clippy::too_many_lines, clippy::format_push_string)]
fn execute(
    requested: Option<&str>,
    adr: &str,
    composition: &str,
    density: &str,
    emphasis: &str,
    today: &str,
) -> Result<(), String> {
    let root = workspace_root();
    let slug = resolve_run(&root, requested)?;
    runcheck::validate(&root, &slug, true)?;
    let run = run_dir(&root, &slug);
    let mut state = State::load(&run.join("state.json"))?;

    check_collapsed(&root)?;
    let adr_path = checked_relative(adr)?;
    let adr_absolute = root.join(&adr_path);
    let adr_text = fs::read_to_string(&adr_absolute)
        .map_err(|err| format!("read ADR {}: {err}", adr_absolute.display()))?;
    if adr_text.trim().chars().count() < 200 {
        return Err(fail(
            &format!("a substantive ADR at {adr}"),
            "record the chosen direction, the rejected directions, and the reasons",
        ));
    }
    if !adr_text.to_lowercase().contains(&slug.to_lowercase()) {
        return Err(fail(
            &format!("an ADR that names the run {slug:?}"),
            "the ADR must identify the surface it promotes",
        ));
    }
    let pick = runcheck::pick_value(&run)?;
    let chosen = pick
        .get("chosen")
        .and_then(Value::as_str)
        .ok_or_else(|| "pick.json has no chosen direction".to_owned())?
        .to_owned();
    let review_sha256 =
        runcheck::review_hash(&run).ok_or_else(|| "review.json is missing its hash".to_owned())?;
    let pick_sha256 = sha256_file(&run.join("pick.json"))?;

    let golden = root.join(GOLDEN).join(&slug);
    if golden.exists() {
        fs::remove_dir_all(&golden)
            .map_err(|err| format!("replace {}: {err}", golden.display()))?;
    }
    fs::create_dir_all(&golden).map_err(|err| format!("create {}: {err}", golden.display()))?;
    let mut states = Vec::new();
    for name in &state.required_states {
        let source = run.join("states").join(name);
        let shot = format!("{GOLDEN}/{slug}/{name}.png");
        copy(&source.join("shot.png"), &root.join(&shot))?;
        let elements = format!("{GOLDEN}/{slug}/{name}.elements.json");
        copy(&source.join("elements.json"), &root.join(&elements))?;
        let bounds = format!("{GOLDEN}/{slug}/{name}.bounds.txt");
        copy(&source.join("bounds.txt"), &root.join(&bounds))?;
        states.push((
            name.clone(),
            Value::Object(vec![
                ("shot".to_owned(), Value::String(shot.clone())),
                ("elements".to_owned(), Value::String(elements.clone())),
                ("bounds".to_owned(), Value::String(bounds.clone())),
            ]),
        ));
    }

    let evidence_path = format!("docs/design/evidence/{slug}.json");
    let evidence = Value::Object(vec![
        ("schema".to_owned(), Value::Number("1".to_owned())),
        ("run".to_owned(), Value::String(slug.clone())),
        ("surface".to_owned(), Value::String(state.surface.clone())),
        ("kind".to_owned(), Value::String(state.kind.clone())),
        ("chosen".to_owned(), Value::String(chosen)),
        (
            "quote".to_owned(),
            pick.get("quote")
                .cloned()
                .unwrap_or(Value::Array(Vec::new())),
        ),
        (
            "picked_at".to_owned(),
            pick.get("picked_at").cloned().unwrap_or(Value::Null),
        ),
        ("promoted_at".to_owned(), Value::String(today.to_owned())),
        (
            "capture_commit".to_owned(),
            Value::String(state.commit.clone()),
        ),
        ("adr".to_owned(), Value::String(adr_path.clone())),
        ("pick_sha256".to_owned(), Value::String(pick_sha256)),
        ("review_sha256".to_owned(), Value::String(review_sha256)),
        ("states".to_owned(), Value::Object(states)),
        (
            "gates".to_owned(),
            Value::Array(
                validated_gates(&state.surface)
                    .iter()
                    .map(|gate| Value::String((*gate).to_owned()))
                    .collect(),
            ),
        ),
    ]);
    let evidence_file = root.join(&evidence_path);
    fs::write(&evidence_file, json::to_string(&evidence) + "\n")
        .map_err(|err| format!("write {}: {err}", evidence_file.display()))?;

    rewrite_index(&root, &slug, today, &state.commit)?;
    append_ledger(
        &root,
        &slug,
        &state.surface,
        composition,
        density,
        emphasis,
        &evidence_path,
        today,
    )?;

    state.phase.clear();
    state.phase.push_str("promoted");
    state.set_artifact(
        "evidence",
        Artifact {
            path: evidence_path.clone(),
            sha256: sha256_file(&evidence_file)?,
        },
    );
    state.set_artifact(
        "adr",
        Artifact {
            path: adr_path.clone(),
            sha256: sha256_file(&adr_absolute)?,
        },
    );
    state.write(&run.join("state.json"))?;
    println!("promoted: {slug}");
    println!("evidence: {evidence_path}");
    println!("golden: {GOLDEN}/{slug}/");
    println!("ledger: {LEDGER}");
    println!("next: update docs/research/design-evidence-loop/checkpoints.md in the same commit");
    Ok(())
}

/// The run-level gates that actually ran for this surface. Keep the list in
/// step with `runcheck`: the approval dock has its own spine and stale/offline
/// assertions; other pattern surfaces share the portable gates.
fn validated_gates(surface: &str) -> &'static [&'static str] {
    if surface == "approval" {
        &[
            "bounds-spine",
            "min-window",
            "hit-target",
            "text-scale",
            "stale-offline-action",
        ]
    } else {
        &[
            "surface-bounds",
            "min-window",
            "hit-target",
            "text-scale",
            "state-distinct",
        ]
    }
}

fn value(arguments: &mut std::slice::Iter<'_, String>, label: &str) -> Result<String, ExitCode> {
    arguments
        .next()
        .cloned()
        .ok_or_else(|| usage(&format!("{label} needs a value")))
}

fn check_collapsed(root: &Path) -> Result<(), String> {
    let variant_dir = root.join("crates/metis/src/workbench/session/approval_dock");
    if variant_dir.is_dir() {
        return Err(fail(
            "one promoted dock direction",
            "remove the losing variant files and keep only approval_dock.rs",
        ));
    }
    let mut stack = vec![root.join("crates/metis/src")];
    while let Some(directory) = stack.pop() {
        let Ok(entries) = fs::read_dir(&directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    name.starts_with("variant_")
                        && Path::new(name)
                            .extension()
                            .is_some_and(|ext| ext.eq_ignore_ascii_case("rs"))
                })
            {
                return Err(fail(
                    "no losing direction source files",
                    &format!("remove {}", path.display()),
                ));
            }
        }
    }
    Ok(())
}

fn checked_relative(value: &str) -> Result<String, String> {
    let normalized = value.replace('\\', "/");
    if normalized.starts_with('/') || normalized.contains("..") || normalized.contains(':') {
        return Err(fail(
            &format!("a repository-relative path, found {value:?}"),
            "pass e.g. --adr docs/decisions/0015-approval-dock-pattern.md",
        ));
    }
    Ok(normalized)
}

fn copy(source: &Path, destination: &Path) -> Result<(), String> {
    if !source.is_file() {
        return Err(fail(
            &format!("{}", source.display()),
            "re-run capture before promoting",
        ));
    }
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("create {}: {err}", parent.display()))?;
    }
    fs::copy(source, destination)
        .map(|_| ())
        .map_err(|err| format!("copy {}: {err}", source.display()))
}

#[allow(clippy::format_push_string)]
fn rewrite_index(root: &Path, slug: &str, today: &str, commit: &str) -> Result<(), String> {
    let index_path = root.join(INDEX);
    let mut entries = Vec::new();
    if index_path.is_file() {
        let text = fs::read_to_string(&index_path)
            .map_err(|err| format!("read {}: {err}", index_path.display()))?;
        let document =
            toml::parse(&text).map_err(|err| format!("{}: {err}", index_path.display()))?;
        for table in document.tables_named("evidence") {
            let entry = (
                table.string("id").unwrap_or_default().to_owned(),
                table.string("path").unwrap_or_default().to_owned(),
                table.string("sha256").unwrap_or_default().to_owned(),
                table.string("run").unwrap_or_default().to_owned(),
                table.string("commit").unwrap_or_default().to_owned(),
                table.string("captured_at").unwrap_or_default().to_owned(),
            );
            if entry.3 != slug {
                entries.push(entry);
            }
        }
    }
    let golden = root.join(GOLDEN).join(slug);
    let mut files = Vec::new();
    collect_files(&golden, &mut files);
    files.sort();
    for path in files {
        let relative = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        let id = relative
            .strip_prefix(&format!("{GOLDEN}/"))
            .unwrap_or(&relative)
            .to_owned();
        entries.push((
            id,
            relative.clone(),
            sha256_file(&path)?,
            slug.to_owned(),
            commit.to_owned(),
            today.to_owned(),
        ));
    }
    let mut text = String::from(INDEX_HEADER);
    for (id, path, sha256, run, commit, captured_at) in entries {
        text.push_str(&format!(
            "\n[[evidence]]\nid = {}\npath = {}\nsha256 = {}\nrun = {}\ncommit = {}\ncaptured_at = {}\n",
            quoted(&id),
            quoted(&path),
            quoted(&sha256),
            quoted(&run),
            quoted(&commit),
            quoted(&captured_at)
        ));
    }
    text.push_str("\n[meta]\nschema = 1\n");
    fs::write(&index_path, text).map_err(|err| format!("write {}: {err}", index_path.display()))
}

#[allow(clippy::too_many_arguments, clippy::format_push_string)]
fn append_ledger(
    root: &Path,
    slug: &str,
    surface: &str,
    composition: &str,
    density: &str,
    emphasis: &str,
    evidence: &str,
    today: &str,
) -> Result<(), String> {
    let path = root.join(LEDGER);
    let mut text = fs::read_to_string(&path).unwrap_or_else(|_| {
        "# 外观账本\n\n每次 promote 追加一条：surface、构图、密度、强调手法与证据。\n".to_owned()
    });
    let heading = format!("## {slug} · {today}");
    // Append-only: promoting the same surface twice, even on one day, is a real
    // event. Replacing the heading would hide it from the rework metric.
    text.push_str(&format!(
        "\n{heading}\n\n- surface: {surface}\n- 构图: {composition}\n- 密度: {density}\n- 强调: {emphasis}\n- 证据: {evidence}\n"
    ));
    fs::write(&path, text).map_err(|err| format!("write {}: {err}", path.display()))?;
    Ok(())
}

fn collect_files(directory: &Path, files: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_files(&path, files);
        } else {
            files.push(path);
        }
    }
}

fn quoted(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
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
        "usage: design promote [--run <slug>] --adr <path> --composition <text> --density <text> --emphasis <text>"
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_promotion_appends_an_entry_even_on_the_same_day() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let root = std::env::temp_dir().join(format!("metis-ledger-{nanos}"));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("docs/design")).expect("ledger directory");
        let path = root.join(LEDGER);
        fs::write(&path, "# 外观账本\n").expect("seed ledger");
        for _ in 0..2 {
            append_ledger(
                &root,
                "demo",
                "approval",
                "composition",
                "density",
                "emphasis",
                "docs/design/evidence/demo.json",
                "2026-11-29",
            )
            .expect("append");
        }
        let text = fs::read_to_string(&path).expect("read ledger");
        assert_eq!(text.matches("## demo · 2026-11-29").count(), 2);
        let _ = fs::remove_dir_all(&root);
    }
}
