//! `design selftest`: inject known defects and prove the gates fire.
//!
//! Each defect patch is applied to a throwaway worktree at HEAD. The matching
//! check must fail with the expected marker. Visual checks that need the PR-4
//! golden channel are declared deferred with a stage and reason; their patches
//! are still applied in check-only mode so they cannot silently rot.

use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
    process::{Command, ExitCode, Output},
};

use super::{
    catalog::design_path,
    checks::Checks,
    date, json,
    state::workspace_root,
    toml::{self, Table},
};

const MANIFEST: &str = "docs/design/fixtures/defects/manifest.toml";
const MIN_CAUGHT: usize = 10;

#[derive(Clone, Debug)]
struct Defect {
    id: String,
    patch: String,
    check: String,
    expect: String,
    deferred: Option<String>,
    reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
enum Outcome {
    Caught,
    Deferred,
    Uncaught(String),
    PatchFailed(String),
}

pub fn run(args: &[String]) -> ExitCode {
    let mut root = None;
    let mut filter = None;
    let mut keep = false;
    let mut today = None;
    let mut arguments = args.iter();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--root" => {
                let Some(value) = arguments.next() else {
                    return usage("--root needs a value");
                };
                root = Some(PathBuf::from(value));
            }
            "--filter" => {
                let Some(value) = arguments.next() else {
                    return usage("--filter needs a value");
                };
                filter = Some(value.clone());
            }
            "--today" => {
                let Some(value) = arguments.next() else {
                    return usage("--today needs a value");
                };
                today = Some(value.clone());
            }
            "--keep" => keep = true,
            "-h" | "--help" => {
                print_usage();
                return ExitCode::SUCCESS;
            }
            value if value.starts_with('-') => return usage("unknown option"),
            _ => return usage("unexpected argument"),
        }
    }
    let root = root.unwrap_or_else(workspace_root);
    let today = today.unwrap_or_else(date::today_iso);
    match execute(&root, &today, filter.as_deref(), keep) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn execute(root: &Path, today: &str, filter: Option<&str>, keep: bool) -> Result<(), String> {
    let defects = load_manifest(root)?;
    let checks = Checks::load(root)?;
    if defects.len() < 12 {
        return Err(format!(
            "error: {MANIFEST} has {} defects; at least 12 are required",
            defects.len()
        ));
    }
    let selected: Vec<&Defect> = defects
        .iter()
        .filter(|defect| filter.is_none_or(|filter| defect.id == filter || defect.check == filter))
        .collect();
    if selected.is_empty() {
        return Err(format!("error: no defect matches {filter:?} in {MANIFEST}"));
    }
    let harness = Harness::prepare(root, today)?;
    if let Err(error) = harness.positive_control() {
        if !keep {
            harness.cleanup();
        }
        return Err(error);
    }
    let mut outcomes = Vec::new();
    for defect in selected {
        let outcome = harness.run_defect(defect, &checks);
        outcomes.push((defect, outcome));
    }
    if !keep {
        harness.cleanup();
    }
    let mut caught = 0usize;
    let mut deferred = 0usize;
    let mut failures = Vec::new();
    println!("design selftest");
    for (defect, outcome) in &outcomes {
        match outcome {
            Outcome::Caught => {
                caught += 1;
                println!("  caught    {} ({})", defect.id, defect.check);
            }
            Outcome::Deferred => {
                deferred += 1;
                println!(
                    "  deferred  {} ({}, {}) — {}",
                    defect.id,
                    defect.check,
                    defect.deferred.as_deref().unwrap_or("?"),
                    defect.reason.as_deref().unwrap_or("")
                );
            }
            Outcome::Uncaught(detail) => {
                failures.push(format!("{}: {}", defect.id, detail));
                println!("  uncaught  {} ({})", defect.id, defect.check);
            }
            Outcome::PatchFailed(detail) => {
                failures.push(format!("{}: {detail}", defect.id));
                println!("  patch     {}: {detail}", defect.id);
            }
        }
    }
    println!(
        "  caught {caught}/{} (deferred {deferred}); minimum {MIN_CAUGHT}",
        outcomes.len()
    );
    if filter.is_none() {
        write_summary(root, caught, deferred, outcomes.len(), failures.len())?;
    }
    if !failures.is_empty() {
        let mut message = format!(
            "error: design selftest failed:\n  {}",
            failures.join("\n  ")
        );
        message.push_str("\nrun: regenerate the stale patch or implement the missing gate");
        return Err(message);
    }
    if caught < MIN_CAUGHT && filter.is_none() {
        return Err(format!(
            "error: design selftest caught {caught}/{}; minimum is {MIN_CAUGHT}\nrun: implement the deferred gates or fix the missing checks",
            outcomes.len()
        ));
    }
    Ok(())
}

fn write_summary(
    root: &Path,
    caught: usize,
    deferred: usize,
    total: usize,
    failures: usize,
) -> Result<(), String> {
    let summary = json::Value::Object(vec![
        ("schema".to_owned(), json::Value::Number("1".to_owned())),
        ("caught".to_owned(), json::Value::Number(caught.to_string())),
        (
            "deferred".to_owned(),
            json::Value::Number(deferred.to_string()),
        ),
        ("total".to_owned(), json::Value::Number(total.to_string())),
        (
            "failures".to_owned(),
            json::Value::Number(failures.to_string()),
        ),
    ]);
    let path = root
        .join("target")
        .join("design")
        .join("selftest")
        .join("last.json");
    fs::write(&path, json::to_string(&summary) + "\n")
        .map_err(|err| format!("write {}: {err}", path.display()))
}

struct Harness {
    root: PathBuf,
    worktree: PathBuf,
    today: String,
    target: PathBuf,
}

impl Harness {
    fn prepare(root: &Path, today: &str) -> Result<Self, String> {
        let target = root.join("target").join("design").join("selftest");
        fs::create_dir_all(&target).map_err(|err| format!("create {}: {err}", target.display()))?;
        let worktree = target.join("worktree");
        if worktree.exists() {
            let _ = Command::new("git")
                .args(["worktree", "remove", "--force"])
                .arg(&worktree)
                .current_dir(root)
                .output();
            if worktree.exists() {
                fs::remove_dir_all(&worktree).map_err(|err| {
                    format!("remove stale worktree {}: {err}", worktree.display())
                })?;
            }
        }
        let output = Command::new("git")
            .args(["worktree", "add", "--detach"])
            .arg(&worktree)
            .arg("HEAD")
            .current_dir(root)
            .output()
            .map_err(|err| format!("run git worktree add: {err}"))?;
        if !output.status.success() {
            return Err(format!(
                "error: git worktree add failed\n{}",
                output_text(&output)
            ));
        }
        Ok(Self {
            root: root.to_path_buf(),
            worktree,
            today: today.to_owned(),
            target: root.join("target"),
        })
    }

    fn run_defect(&self, defect: &Defect, checks: &Checks) -> Outcome {
        let patch = design_path(
            &self.root,
            &format!("docs/design/fixtures/defects/{}", defect.patch),
        );
        if !patch.is_file() {
            return Outcome::PatchFailed(format!("missing patch {}", patch.display()));
        }
        let Some(check) = checks.check(&defect.check) else {
            return Outcome::PatchFailed(format!("unknown check {}", defect.check));
        };
        if defect.deferred.is_some() {
            return match self.apply_check(&patch) {
                Ok(()) => Outcome::Deferred,
                Err(error) => Outcome::PatchFailed(error),
            };
        }
        if let Err(error) = self.reset() {
            return Outcome::PatchFailed(error);
        }
        if let Err(error) = self.apply(&patch) {
            return Outcome::PatchFailed(error);
        }
        let result = match check.kind.as_str() {
            "lint" => self.run_lint(&defect.check, &defect.expect),
            "test" => {
                let Some(name) = &check.name else {
                    return Outcome::PatchFailed("test check has no name".to_owned());
                };
                self.run_test(name, &defect.expect)
            }
            "golden" | "capture" | "ci" => {
                let Some(command) = &check.command else {
                    return Outcome::PatchFailed(format!(
                        "check {} has no command for selftest",
                        defect.check
                    ));
                };
                self.run_evidence(command, &defect.expect)
            }
            other => Outcome::PatchFailed(format!("unsupported check kind {other}")),
        };
        if let Err(error) = self.reset() {
            eprintln!("warning: reset selftest worktree: {error}");
        }
        result
    }

    fn positive_control(&self) -> Result<(), String> {
        self.reset()?;
        let executable =
            std::env::current_exe().map_err(|error| format!("current exe: {error}"))?;
        let output = Command::new(executable)
            .args([
                "design",
                "check",
                "--root",
                self.worktree.to_str().unwrap_or_default(),
            ])
            .current_dir(&self.root)
            .output()
            .map_err(|error| format!("run design check: {error}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!(
                "error: design check fails on the clean base worktree; fixture 12 would be a false positive\n{}",
                output_text(&output)
            ))
        }
    }

    fn run_lint(&self, check: &str, expect: &str) -> Outcome {
        let executable = match std::env::current_exe() {
            Ok(executable) => executable,
            Err(error) => return Outcome::Uncaught(format!("current exe: {error}")),
        };
        let output = Command::new(executable)
            .args([
                "design",
                "lint",
                "--root",
                self.worktree.to_str().unwrap_or_default(),
                "--rule",
                check,
                "--deny-warnings",
                "--today",
                &self.today,
            ])
            .current_dir(&self.root)
            .output();
        match output {
            Ok(output) if !output.status.success() && output_text(&output).contains(expect) => {
                Outcome::Caught
            }
            Ok(output) => Outcome::Uncaught(format!(
                "exit {:?}, expected {expect:?}\n{}",
                output.status.code(),
                tail(&output_text(&output))
            )),
            Err(error) => Outcome::Uncaught(format!("run design lint: {error}")),
        }
    }

    fn run_test(&self, name: &str, expect: &str) -> Outcome {
        let expression = format!("test(~{name})");
        let output = Command::new("cargo")
            .args([
                "nextest",
                "run",
                "-p",
                "metis",
                "--bin",
                "metis",
                "-E",
                expression.as_str(),
                "--no-fail-fast",
            ])
            .current_dir(&self.worktree)
            .env("CARGO_TARGET_DIR", &self.target)
            .env("CARGO_TERM_COLOR", "never")
            .output();
        match output {
            Ok(output) => {
                let text = output_text(&output);
                if !output.status.success() && text.contains("FAIL") && text.contains(expect) {
                    Outcome::Caught
                } else {
                    Outcome::Uncaught(format!(
                        "exit {:?}, expected a failing test {expect:?}\n{}",
                        output.status.code(),
                        tail(&text)
                    ))
                }
            }
            Err(error) => Outcome::Uncaught(format!("run cargo nextest: {error}")),
        }
    }

    fn run_evidence(&self, command: &str, expect: &str) -> Outcome {
        let executable = match std::env::current_exe() {
            Ok(executable) => executable,
            Err(error) => return Outcome::Uncaught(format!("current exe: {error}")),
        };
        let output = Command::new(executable)
            .args([
                "design",
                command,
                "--root",
                self.worktree.to_str().unwrap_or_default(),
            ])
            .current_dir(&self.root)
            .output();
        match output {
            Ok(output) if !output.status.success() && output_text(&output).contains(expect) => {
                Outcome::Caught
            }
            Ok(output) => Outcome::Uncaught(format!(
                "exit {:?}, expected {expect:?}\n{}",
                output.status.code(),
                tail(&output_text(&output))
            )),
            Err(error) => Outcome::Uncaught(format!("run design {command}: {error}")),
        }
    }

    fn reset(&self) -> Result<(), String> {
        run_git(&self.worktree, &["reset", "--hard", "HEAD"])?;
        run_git(&self.worktree, &["clean", "-fd"])?;
        self.sync_base()
    }

    /// `just ci` runs before the commit, so the throwaway worktree must carry the
    /// current working-tree changes (tracked diff plus untracked new files) on
    /// top of HEAD. In a clean CI checkout this is a no-op.
    fn sync_base(&self) -> Result<(), String> {
        let diff = Command::new("git")
            .args(["diff", "HEAD", "--binary", "--no-ext-diff"])
            .current_dir(&self.root)
            .output()
            .map_err(|err| format!("run git diff: {err}"))?;
        if !diff.status.success() {
            return Err(format!("git diff HEAD failed\n{}", output_text(&diff)));
        }
        if !diff.stdout.is_empty() {
            let patch = self.target.join("design/selftest/base.patch");
            fs::write(&patch, &diff.stdout)
                .map_err(|err| format!("write {}: {err}", patch.display()))?;
            let output = Command::new("git")
                .args(["apply", "--ignore-whitespace"])
                .arg(&patch)
                .current_dir(&self.worktree)
                .output()
                .map_err(|err| format!("run git apply: {err}"))?;
            let _ = fs::remove_file(&patch);
            if !output.status.success() {
                return Err(format!(
                    "working-tree changes do not apply to the selftest worktree\n{}",
                    output_text(&output)
                ));
            }
        }
        let untracked = Command::new("git")
            .args(["ls-files", "--others", "--exclude-standard", "-z"])
            .current_dir(&self.root)
            .output()
            .map_err(|err| format!("run git ls-files: {err}"))?;
        if !untracked.status.success() {
            return Err(format!("git ls-files failed\n{}", output_text(&untracked)));
        }
        for raw in untracked.stdout.split(|byte| *byte == 0) {
            if raw.is_empty() {
                continue;
            }
            let relative = PathBuf::from(String::from_utf8_lossy(raw).into_owned());
            let source = self.root.join(&relative);
            let destination = self.worktree.join(&relative);
            if let Some(parent) = destination.parent() {
                fs::create_dir_all(parent)
                    .map_err(|err| format!("create {}: {err}", parent.display()))?;
            }
            fs::copy(&source, &destination).map_err(|err| {
                format!(
                    "copy {} to {}: {err}",
                    source.display(),
                    destination.display()
                )
            })?;
        }
        Ok(())
    }

    fn apply_check(&self, patch: &Path) -> Result<(), String> {
        self.reset()?;
        let output = Command::new("git")
            .args(["apply", "--check", "--ignore-whitespace"])
            .arg(patch)
            .current_dir(&self.worktree)
            .output()
            .map_err(|err| format!("run git apply: {err}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!(
                "patch {} no longer applies\n{}",
                patch.display(),
                output_text(&output)
            ))
        }
    }

    fn apply(&self, patch: &Path) -> Result<(), String> {
        let output = Command::new("git")
            .args(["apply", "--ignore-whitespace"])
            .arg(patch)
            .current_dir(&self.worktree)
            .output()
            .map_err(|err| format!("run git apply: {err}"))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!(
                "patch {} failed to apply\n{}",
                patch.display(),
                output_text(&output)
            ))
        }
    }

    fn cleanup(&self) {
        let output = Command::new("git")
            .args(["worktree", "remove", "--force"])
            .arg(&self.worktree)
            .current_dir(&self.root)
            .output();
        if !output.is_ok_and(|output| output.status.success()) {
            eprintln!(
                "warning: could not remove selftest worktree {}; remove it manually",
                self.worktree.display()
            );
        }
    }
}

fn load_manifest(root: &Path) -> Result<Vec<Defect>, String> {
    let path = design_path(root, MANIFEST);
    let text =
        fs::read_to_string(&path).map_err(|err| format!("read {}: {err}", path.display()))?;
    let document = toml::parse(&text).map_err(|err| format!("{}: {err}", path.display()))?;
    let mut defects = Vec::new();
    let mut ids = BTreeSet::new();
    let mut patches = BTreeSet::new();
    for (position, table) in document.tables_named("defect").enumerate() {
        let label = format!("{MANIFEST}: [[defect]] #{} ", position + 1);
        let deferred = table.string("deferred").map(str::to_owned);
        let reason = table.string("reason").map(str::to_owned);
        if deferred.is_some() && reason.as_deref().unwrap_or("").trim().is_empty() {
            return Err(format!("{label}: deferred defect has no reason"));
        }
        let defect = Defect {
            id: required(table, "id", &label)?,
            patch: required(table, "patch", &label)?,
            check: required(table, "check", &label)?,
            expect: required(table, "expect", &label)?,
            deferred,
            reason,
        };
        if !ids.insert(defect.id.clone()) {
            return Err(format!("{label}: duplicate defect id {:?}", defect.id));
        }
        if !patches.insert(defect.patch.clone()) {
            return Err(format!("{label}: duplicate patch {:?}", defect.patch));
        }
        defects.push(defect);
    }
    Ok(defects)
}

fn required(table: &Table, key: &str, label: &str) -> Result<String, String> {
    table
        .string(key)
        .map(str::to_owned)
        .ok_or_else(|| format!("{label}: missing string field {key:?}"))
}

fn run_git(directory: &Path, args: &[&str]) -> Result<(), String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(directory)
        .output()
        .map_err(|err| format!("run git {args:?}: {err}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "git {args:?} failed in {}\n{}",
            directory.display(),
            output_text(&output)
        ))
    }
}

fn output_text(output: &Output) -> String {
    let mut text = String::new();
    text.push_str(&String::from_utf8_lossy(&output.stdout));
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    text
}

fn tail(text: &str) -> String {
    const LIMIT: usize = 2_000;
    if text.len() <= LIMIT {
        return text.to_owned();
    }
    let mut start = text.len() - LIMIT;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("…{}", &text[start..])
}

fn usage(message: &str) -> ExitCode {
    eprintln!("error: {message}");
    print_usage();
    ExitCode::from(2)
}

fn print_usage() {
    eprintln!(
        "usage: design selftest [--root <path>] [--filter <id|check>] [--today YYYY-MM-DD] [--keep]"
    );
}
