//! `design check`: committed visual evidence must be indexed and hashed.
//!
//! PR-3 seeds the store; PR-4 adds the before/after run checks. The rule here is
//! narrow on purpose: a file under `docs/design/evidence/golden/` that is not in
//! `index.toml` is an unreviewed screenshot, and an index entry whose hash does
//! not match is stale evidence.

use std::{
    collections::BTreeSet,
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
    process::ExitCode,
};

use super::{date::validate_iso, hash, runcheck, state::workspace_root, toml};

const INDEX: &str = "docs/design/evidence/index.toml";
const GOLDEN: &str = "docs/design/evidence/golden";

#[derive(Clone, Debug)]
struct Entry {
    id: String,
    path: String,
    sha256: String,
    run: String,
    commit: String,
    captured_at: String,
}

pub fn run(args: &[String]) -> ExitCode {
    let mut root = None;
    let mut run = None;
    let mut arguments = args.iter();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--root" => {
                let Some(value) = arguments.next() else {
                    return usage("--root needs a value");
                };
                root = Some(PathBuf::from(value));
            }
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
    let root = root.unwrap_or_else(workspace_root);
    let result = match &run {
        Some(slug) => runcheck::validate(&root, slug, false),
        None => execute(&root),
    };
    match result {
        Ok(()) => {
            match &run {
                Some(slug) => println!("design check: run {slug} is consistent"),
                None => println!("design check: evidence store is consistent"),
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn execute(root: &Path) -> Result<(), String> {
    let entries = load_entries(root)?;
    let mut issues = Vec::new();
    let mut indexed = BTreeSet::new();
    check_entries(root, &entries, &mut indexed, &mut issues);
    check_golden(root, &indexed, &mut issues);
    if issues.is_empty() {
        return Ok(());
    }
    report(&issues)
}

fn load_entries(root: &Path) -> Result<Vec<Entry>, String> {
    let index_path = root.join(INDEX);
    if !index_path.is_file() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(&index_path)
        .map_err(|err| format!("read {}: {err}", index_path.display()))?;
    let document = toml::parse(&text).map_err(|err| format!("{}: {err}", index_path.display()))?;
    let mut entries = Vec::new();
    for (position, table) in document.tables_named("evidence").enumerate() {
        let label = format!("{INDEX}: [[evidence]] #{}", position + 1);
        entries.push(Entry {
            id: required(table, "id", &label)?,
            path: required(table, "path", &label)?,
            sha256: required(table, "sha256", &label)?,
            run: required(table, "run", &label)?,
            commit: required(table, "commit", &label)?,
            captured_at: required(table, "captured_at", &label)?,
        });
    }
    Ok(entries)
}

fn check_entries(
    root: &Path,
    entries: &[Entry],
    indexed: &mut BTreeSet<String>,
    issues: &mut Vec<Issue>,
) {
    for entry in entries {
        check_entry(root, entry, indexed, issues);
    }
}

fn check_entry(
    root: &Path,
    entry: &Entry,
    indexed: &mut BTreeSet<String>,
    issues: &mut Vec<Issue>,
) {
    if !entry
        .sha256
        .chars()
        .all(|character| character.is_ascii_hexdigit())
        || entry.sha256.len() != 64
    {
        issues.push(issue(
            &entry.id,
            format!("sha256 {:?} is not 64 hexadecimal characters", entry.sha256),
            "hash the file with scripts/design-capture.mjs or sha256sum",
        ));
    }
    if let Err(error) = validate_iso(&entry.captured_at) {
        issues.push(issue(&entry.id, error, "use YYYY-MM-DD"));
    }
    if entry.run.trim().is_empty() {
        issues.push(issue(
            &entry.id,
            "run is empty",
            "name the design run that produced this evidence",
        ));
    }
    if entry.id.trim().is_empty() {
        issues.push(issue(
            &entry.id,
            "id is empty",
            "name the evidence entry, e.g. approval-dock/pending",
        ));
    }
    if entry.commit.trim().is_empty() {
        issues.push(issue(
            &entry.id,
            "commit is empty",
            "record the commit that was captured",
        ));
    } else if !(entry.commit.len() == 40 || entry.commit.len() == 64)
        || !entry
            .commit
            .chars()
            .all(|character| character.is_ascii_hexdigit())
    {
        issues.push(issue(
            &entry.id,
            format!("commit {:?} is not a 40- or 64-character SHA", entry.commit),
            "record the full captured commit hash",
        ));
    }
    let normalized = entry.path.replace('\\', "/");
    let golden_prefix = format!("{GOLDEN}/");
    if normalized.starts_with('/')
        || normalized.contains("..")
        || normalized.contains(':')
        || !normalized.starts_with(golden_prefix.as_str())
    {
        issues.push(issue(
            &entry.id,
            format!("path {:?} must stay inside {GOLDEN}/", entry.path),
            "store evidence under docs/design/evidence/golden and use a relative path",
        ));
        return;
    }
    let path = root.join(&normalized);
    if !path.is_file() {
        issues.push(issue(
            &entry.id,
            format!("missing file {}", path.display()),
            "capture the evidence or remove the index entry",
        ));
        return;
    }
    if !indexed.insert(normalized.clone()) {
        issues.push(issue(
            &entry.id,
            format!("duplicate index entry for {normalized:?}"),
            "keep one entry per evidence file",
        ));
    }
    match hash::sha256_file(&path) {
        Ok(actual) if actual == entry.sha256 => {}
        Ok(actual) => issues.push(issue(
            &entry.id,
            format!(
                "sha256 mismatch for {:?}: index {}, actual {}",
                normalized, entry.sha256, actual
            ),
            "review the new capture and update the hash together with the evidence",
        )),
        Err(error) => issues.push(issue(&entry.id, error, "make the evidence readable")),
    }
}

fn check_golden(root: &Path, indexed: &BTreeSet<String>, issues: &mut Vec<Issue>) {
    let golden = root.join(GOLDEN);
    if !golden.is_dir() {
        return;
    }
    let mut files = Vec::new();
    collect_files(&golden, &mut files);
    for path in files {
        let relative = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        if path.file_name().is_some_and(|name| name == ".gitkeep") {
            continue;
        }
        if !indexed.contains(&relative) {
            issues.push(issue(
                &relative,
                "unindexed golden file",
                "add an [[evidence]] entry with run, commit, captured_at, and sha256, or remove the file",
            ));
        }
    }
}

fn report(issues: &[Issue]) -> Result<(), String> {
    let mut report = format!("error: design check failed ({} issue(s))", issues.len());
    for (entry, missing, fix) in issues {
        write!(
            report,
            "\n\n  file: {INDEX}\n  entry: {entry}\n  missing: {missing}\n  fix: {fix}"
        )
        .expect("write an evidence issue");
    }
    Err(report)
}

type Issue = (String, String, String);

fn issue(entry: &str, missing: impl Into<String>, fix: impl Into<String>) -> Issue {
    (entry.to_owned(), missing.into(), fix.into())
}

fn required(table: &toml::Table, key: &str, label: &str) -> Result<String, String> {
    table
        .string(key)
        .map(str::to_owned)
        .ok_or_else(|| format!("{label}: missing string field {key:?}"))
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

fn usage(message: &str) -> ExitCode {
    eprintln!("error: {message}");
    print_usage();
    ExitCode::from(2)
}

fn print_usage() {
    eprintln!("usage: design check [--run <slug>] [--root <path>]");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    fn temp_root(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "metis-evidence-{label}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(root.join(GOLDEN)).expect("create golden dir");
        root
    }

    fn entry(path: &str, sha256: String) -> Entry {
        Entry {
            id: "probe".to_owned(),
            path: path.to_owned(),
            sha256,
            run: "probe-run".to_owned(),
            commit: "a".repeat(40),
            captured_at: "2026-11-29".to_owned(),
        }
    }

    #[test]
    fn evidence_paths_stay_inside_the_store() {
        assert!(GOLDEN.starts_with("docs/design/evidence"));
        assert!(INDEX.ends_with("index.toml"));
    }

    #[test]
    fn hash_mismatch_is_reported() {
        let root = temp_root("hash");
        let file = root.join(GOLDEN).join("probe.txt");
        std::fs::write(&file, "capture").expect("write evidence");
        let entry = entry("docs/design/evidence/golden/probe.txt", "0".repeat(64));
        let mut indexed = BTreeSet::new();
        let mut issues = Vec::new();
        check_entry(&root, &entry, &mut indexed, &mut issues);
        assert!(
            issues
                .iter()
                .any(|(_, missing, _)| missing.contains("sha256 mismatch")),
            "{issues:?}"
        );
        std::fs::remove_dir_all(&root).expect("clean evidence probe");
    }

    #[test]
    fn unindexed_golden_file_is_reported() {
        let root = temp_root("unindexed");
        std::fs::write(root.join(GOLDEN).join("loose.txt"), "capture").expect("write evidence");
        let mut issues = Vec::new();
        check_golden(&root, &BTreeSet::new(), &mut issues);
        assert!(
            issues
                .iter()
                .any(|(_, missing, _)| missing.contains("unindexed")),
            "{issues:?}"
        );
        std::fs::remove_dir_all(&root).expect("clean evidence probe");
    }

    #[test]
    fn paths_outside_golden_are_reported() {
        let root = temp_root("path");
        let entry = entry("docs/design/other/probe.txt", "0".repeat(64));
        let mut indexed = BTreeSet::new();
        let mut issues = Vec::new();
        check_entry(&root, &entry, &mut indexed, &mut issues);
        assert!(
            issues
                .iter()
                .any(|(_, missing, _)| missing.contains("must stay inside")),
            "{issues:?}"
        );
        std::fs::remove_dir_all(&root).expect("clean evidence probe");
    }

    #[test]
    fn valid_entry_passes() {
        let root = temp_root("valid");
        let file = root.join(GOLDEN).join("probe.txt");
        std::fs::write(&file, "capture").expect("write evidence");
        let sha256 = hash::sha256_file(&file).expect("hash evidence");
        let entry = entry("docs/design/evidence/golden/probe.txt", sha256);
        let mut indexed = BTreeSet::new();
        let mut issues = Vec::new();
        check_entry(&root, &entry, &mut indexed, &mut issues);
        assert!(issues.is_empty(), "{issues:?}");
        std::fs::remove_dir_all(&root).expect("clean evidence probe");
    }

    #[test]
    fn bad_commit_is_reported() {
        let root = temp_root("commit");
        let file = root.join(GOLDEN).join("probe.txt");
        std::fs::write(&file, "capture").expect("write evidence");
        let sha256 = hash::sha256_file(&file).expect("hash evidence");
        let mut entry = entry("docs/design/evidence/golden/probe.txt", sha256);
        entry.commit = "abc".to_owned();
        let mut indexed = BTreeSet::new();
        let mut issues = Vec::new();
        check_entry(&root, &entry, &mut indexed, &mut issues);
        assert!(
            issues.iter().any(|(_, missing, _)| missing.contains("SHA")),
            "{issues:?}"
        );
        std::fs::remove_dir_all(&root).expect("clean evidence probe");
    }
}
