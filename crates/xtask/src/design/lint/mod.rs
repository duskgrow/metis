//! `design lint`: static rules over `crates/metis/src/workbench`.
//!
//! The scan is lexical, not a full Rust parse. It deliberately ignores test
//! fixtures and `theme.rs` (the token source); every remaining hit must either
//! be fixed or pinned in `docs/design/lint-allow.toml` with an owner and an
//! expiry. See `docs/design/README.md` for the heuristics and their limits.

pub mod a11y_name;
pub mod copy_mix;
mod lexer;
pub mod px_literal;
pub mod raw_color;
pub mod scroll_owner;
pub mod selection_shape;
pub mod theme_write_path;

use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::ExitCode,
};

use crate::design::{catalog::Catalog, checks::Allowlist, date, state::workspace_root};

use lexer::SourceFile;

pub use lexer::{Token, lex, test_module_mask};

pub const WORKBENCH: &str = "crates/metis/src/workbench";

#[derive(Clone, Debug)]
pub struct Hit {
    pub check: &'static str,
    pub rule: &'static str,
    pub path: String,
    pub line: usize,
    pub column: usize,
    pub message: String,
    pub help: String,
    pub severity: &'static str,
    pub line_text: String,
}

pub fn check_ids() -> [&'static str; 7] {
    [
        raw_color::CHECK,
        px_literal::CHECK,
        a11y_name::CHECK,
        theme_write_path::CHECK,
        scroll_owner::CHECK,
        selection_shape::CHECK,
        copy_mix::CHECK,
    ]
}

pub fn scan(root: &Path) -> Result<Vec<Hit>, String> {
    let workbench = root.join(WORKBENCH);
    if !workbench.is_dir() {
        return Err(format!(
            "missing: {} is not a workbench source tree\nrun: pass --root with the repository root",
            workbench.display()
        ));
    }
    let mut files = Vec::new();
    collect_rust_files(&workbench, &mut files)?;
    files.sort();
    let mut hits = Vec::new();
    for path in files {
        let relative = relative_path(root, &path);
        if is_fixture(&relative) {
            continue;
        }
        let text =
            fs::read_to_string(&path).map_err(|err| format!("read {}: {err}", path.display()))?;
        let source = SourceFile::new(relative.clone(), text);
        let tokens = lex(&source.text);
        let mask = test_module_mask(&tokens);
        if !relative.ends_with("theme.rs") {
            raw_color::check(&source, &tokens, &mask, &mut hits);
            px_literal::check(&source, &tokens, &mask, &mut hits);
        }
        a11y_name::check(&source, &tokens, &mask, &mut hits);
        theme_write_path::check(&source, &tokens, &mask, &mut hits);
        scroll_owner::check(&source, &tokens, &mask, &mut hits);
        selection_shape::check(&source, &tokens, &mask, &mut hits);
        copy_mix::check(&source, &tokens, &mask, &mut hits);
    }
    hits.sort_by(|left, right| {
        left.path
            .cmp(&right.path)
            .then(left.line.cmp(&right.line))
            .then(left.column.cmp(&right.column))
    });
    Ok(hits)
}

pub fn run(args: &[String]) -> ExitCode {
    let mut report = false;
    let mut deny_warnings = false;
    let mut rule = None;
    let mut root = None;
    let mut today = None;
    let mut arguments = args.iter();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--report" => report = true,
            "--deny-warnings" => deny_warnings = true,
            "--rule" => {
                let Some(value) = arguments.next() else {
                    return usage("--rule needs a value");
                };
                rule = Some(value.clone());
            }
            "--root" => {
                let Some(value) = arguments.next() else {
                    return usage("--root needs a value");
                };
                root = Some(PathBuf::from(value));
            }
            "--today" => {
                let Some(value) = arguments.next() else {
                    return usage("--today needs a value");
                };
                today = Some(value.clone());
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
    let today = today.unwrap_or_else(date::today_iso);
    match execute(&root, &today, rule.as_deref(), report, deny_warnings) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn execute(
    root: &Path,
    today: &str,
    rule_filter: Option<&str>,
    report: bool,
    deny_warnings: bool,
) -> Result<(), String> {
    let hits = scan(root)?;
    let catalog = Catalog::load(root)?;
    let rule_ids: Vec<String> = catalog.rules.iter().map(|rule| rule.id.clone()).collect();
    let mut allowlist = Allowlist::load(root)?;
    let mut allow_errors = allowlist.validate(today, &rule_ids);
    let mut violations = Vec::new();
    let mut totals: BTreeMap<&'static str, (usize, usize)> = check_ids()
        .into_iter()
        .map(|check| (check, (0, 0)))
        .collect();
    let mut allowed = 0usize;
    for hit in hits {
        if rule_filter.is_some_and(|filter| filter != hit.check) {
            continue;
        }
        let total = totals.get_mut(hit.check).expect("known lint check");
        total.0 += 1;
        if allowlist.matches(hit.rule, &hit.path, &hit.line_text) {
            allowlist.mark_used(hit.rule, &hit.path, &hit.line_text);
            total.1 += 1;
            allowed += 1;
        } else {
            violations.push(hit);
        }
    }
    if rule_filter.is_none() {
        allow_errors.extend(allowlist.stale());
    }
    if report {
        print_report(&totals, &violations, &allow_errors);
        return Ok(());
    }
    let errors: Vec<_> = violations
        .iter()
        .filter(|hit| hit.severity == "error")
        .collect();
    let warnings: Vec<_> = violations
        .iter()
        .filter(|hit| hit.severity == "warning")
        .collect();
    for hit in &violations {
        eprintln!(
            "{}:{}:{}  {} {}  {}",
            hit.path, hit.line, hit.column, hit.rule, hit.check, hit.message
        );
        if !hit.help.is_empty() {
            eprintln!("  help: {}", hit.help);
        }
    }
    for error in &allow_errors {
        eprintln!("error: {error}");
    }
    if !errors.is_empty() || !allow_errors.is_empty() || (deny_warnings && !warnings.is_empty()) {
        return Err(format!(
            "design lint failed: {} error(s), {} warning(s), {} allowlisted\nrun: fix the findings above or add an owner + expires entry to docs/design/lint-allow.toml",
            errors.len(),
            warnings.len(),
            allowed
        ));
    }
    println!(
        "design lint: {} error(s), {} warning(s), {} allowlisted",
        errors.len(),
        warnings.len(),
        allowed
    );
    Ok(())
}

fn print_report(
    totals: &BTreeMap<&'static str, (usize, usize)>,
    violations: &[Hit],
    allow_errors: &[String],
) {
    println!("design lint (report)");
    for (check, (total, allowed)) in totals {
        let new = total.saturating_sub(*allowed);
        println!("  {check}: {total} hit(s), {allowed} allowlisted, {new} new");
    }
    for error in allow_errors {
        println!("  error: {error}");
    }
    for hit in violations {
        println!(
            "  {}:{}:{}  {}  {}",
            hit.path, hit.line, hit.column, hit.rule, hit.message
        );
    }
}

fn collect_rust_files(directory: &Path, files: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = fs::read_dir(directory)
        .map_err(|err| format!("read directory {}: {err}", directory.display()))?;
    for entry in entries {
        let entry = entry.map_err(|err| format!("read {}: {err}", directory.display()))?;
        let path = entry.path();
        if path.is_dir() {
            collect_rust_files(&path, files)?;
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            files.push(path);
        }
    }
    Ok(())
}

fn relative_path(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn is_fixture(relative: &str) -> bool {
    relative.ends_with("/preview.rs")
        || relative.ends_with("/tests.rs")
        || relative.ends_with("_tests.rs")
}

fn usage(message: &str) -> ExitCode {
    eprintln!("error: {message}");
    print_usage();
    ExitCode::from(2)
}

fn print_usage() {
    eprintln!(
        "usage: design lint [--report] [--rule <check-id>] [--deny-warnings] [--root <path>] [--today YYYY-MM-DD]"
    );
    eprintln!("  checks: {}", check_ids().join(", "));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    #[test]
    fn scan_wires_every_lint_check() {
        let root = std::env::temp_dir().join(format!(
            "metis-design-lint-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let workbench = root.join(WORKBENCH);
        std::fs::create_dir_all(&workbench).expect("create workbench");
        std::fs::write(
            workbench.join("probe.rs"),
            r#"
            fn raw_color() { let _ = rgb(0x123456); }
            fn pixel() { let _ = px(12.); }
            fn icon() { let _ = Button::new("x").icon("x"); }
            fn theme() { Theme::global_mut(cx); }
            fn scroll() { a.overflow_y_scroll(); b.overflow_y_scroll(); }
            fn select() { row.when(selected, |item| item.border_l_2()); }
            fn copy() { let _ = "给 Agent 发消息"; }
            "#,
        )
        .expect("write probe");
        let hits = scan(&root).expect("scan");
        for check in check_ids() {
            assert!(
                hits.iter().any(|hit| hit.check == check),
                "missing {check}: {hits:?}"
            );
        }
        std::fs::remove_dir_all(&root).expect("clean probe");
    }
}
