//! `design coverage`: the catalog, source dispositions and check map must close.
//!
//! Five structural checks:
//! 1. every source section has exactly one disposition, and no disposition is orphaned;
//! 2. adopt/adapt point to existing rules, reject has a reason and no rules;
//! 3. every rule's `enforced_by` resolves to an implemented check, or is explicitly pending;
//! 4. every prose rule has a `review_checkpoint`;
//! 5. every allowlist entry has an owner, a reason and an unexpired date.
//!
//! Coverage also validates the `source` column of each rule against the lock.

use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
    process::ExitCode,
};

use super::{
    catalog::{Catalog, Sources},
    checks::{Allowlist, Checks},
    date, lint,
    state::workspace_root,
};

const VALID_LAYERS: [&str; 6] = ["type", "lint", "test", "golden", "ci", "prose"];
const VALID_VERDICTS: [&str; 3] = ["adopt", "adapt", "reject"];
const VALID_STAGES: [&str; 3] = ["PR-4", "PR-5", "PR-6"];
const VALID_SOURCE_KINDS: [&str; 6] = [
    "git",
    "web",
    "document",
    "internal",
    "conversation",
    "product",
];

#[derive(Clone, Debug)]
struct Issue {
    file: &'static str,
    entry: String,
    missing: String,
    fix: String,
}

impl Issue {
    fn new(
        file: &'static str,
        entry: impl Into<String>,
        missing: impl Into<String>,
        fix: impl Into<String>,
    ) -> Self {
        Self {
            file,
            entry: entry.into(),
            missing: missing.into(),
            fix: fix.into(),
        }
    }
}

pub fn run(args: &[String]) -> ExitCode {
    let mut root = None;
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
    match execute(&root, &today) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn execute(root: &Path, today: &str) -> Result<(), String> {
    let catalog = Catalog::load(root)?;
    let sources = Sources::load(root)?;
    let checks = Checks::load(root)?;
    let mut issues = Vec::new();

    check_sections(&sources, &mut issues);
    check_dispositions(&catalog, &sources, &mut issues);
    let counts = check_rules(root, &catalog, &sources, &checks, &mut issues);
    check_allowlist(root, today, &catalog, &mut issues)?;

    if issues.is_empty() {
        println!(
            "design coverage: {} source(s), {} disposition(s), {} rule(s) ({} enforced, {} pending, {} prose), {} check(s)",
            sources.sources.len(),
            sources.dispositions.len(),
            catalog.rules.len(),
            counts.enforced,
            counts.pending,
            counts.prose,
            checks.checks.len()
        );
        let referenced: BTreeSet<&str> = catalog
            .rules
            .iter()
            .filter(|rule| rule.layer != "prose")
            .map(|rule| rule.enforced_by.as_str())
            .collect();
        let orphaned: Vec<&str> = checks
            .checks
            .iter()
            .filter(|check| !referenced.contains(check.id.as_str()))
            .map(|check| check.id.as_str())
            .collect();
        if !orphaned.is_empty() {
            println!(
                "note: checks not yet referenced by a rule: {}",
                orphaned.join(", ")
            );
        }
        return Ok(());
    }

    let mut report = format!("error: design coverage failed ({} issue(s))", issues.len());
    for issue in &issues {
        write!(
            report,
            "\n\n  file: {}\n  entry: {}\n  missing: {}\n  fix: {}",
            issue.file, issue.entry, issue.missing, issue.fix
        )
        .expect("write a coverage issue");
    }
    Err(report)
}

fn check_sections(sources: &Sources, issues: &mut Vec<Issue>) {
    let disposition_keys: BTreeMap<(&str, &str), usize> =
        sources
            .dispositions
            .iter()
            .fold(BTreeMap::new(), |mut map, disposition| {
                *map.entry((disposition.source.as_str(), disposition.section.as_str()))
                    .or_default() += 1;
                map
            });
    for source in &sources.sources {
        if source.title.trim().is_empty() {
            issues.push(Issue::new(
                "docs/design/sources.lock.toml",
                &source.id,
                "empty source title",
                "give the source a human-readable title",
            ));
        }
        if !VALID_SOURCE_KINDS.contains(&source.kind.as_str()) {
            issues.push(Issue::new(
                "docs/design/sources.lock.toml",
                &source.id,
                format!("unknown source kind {:?}", source.kind),
                "use git, web, document, internal, conversation, or product",
            ));
        }
        for section in &source.sections {
            let key = (source.id.as_str(), section.as_str());
            match disposition_keys.get(&key).copied().unwrap_or_default() {
                1 => {}
                0 => issues.push(Issue::new(
                    "docs/design/dispositions.toml",
                    format!("{}#{}", source.id, section),
                    "no disposition for this source section",
                    format!(
                        "add [[disposition]] with source = \"{}\", section = \"{}\"",
                        source.id, section
                    ),
                )),
                count => issues.push(Issue::new(
                    "docs/design/dispositions.toml",
                    format!("{}#{}", source.id, section),
                    format!("{count} dispositions for this section"),
                    "keep exactly one disposition per source section",
                )),
            }
        }
    }
    for disposition in &sources.dispositions {
        let source = sources.source(&disposition.source);
        let Some(source) = source else {
            issues.push(Issue::new(
                "docs/design/dispositions.toml",
                format!("{}#{}", disposition.source, disposition.section),
                "source id is not in sources.lock.toml",
                "fix the source id or add the source first",
            ));
            continue;
        };
        if !source
            .sections
            .iter()
            .any(|section| section == &disposition.section)
        {
            issues.push(Issue::new(
                "docs/design/dispositions.toml",
                format!("{}#{}", disposition.source, disposition.section),
                "section is not listed in sources.lock.toml",
                format!(
                    "add {:?} to {}'s sections or correct the section slug",
                    disposition.section, source.id
                ),
            ));
        }
    }
}

fn check_dispositions(catalog: &Catalog, sources: &Sources, issues: &mut Vec<Issue>) {
    for disposition in &sources.dispositions {
        let entry = format!("{}#{}", disposition.source, disposition.section);
        if !VALID_VERDICTS.contains(&disposition.verdict.as_str()) {
            issues.push(Issue::new(
                "docs/design/dispositions.toml",
                &entry,
                format!("unknown verdict {:?}", disposition.verdict),
                "use adopt, adapt, or reject",
            ));
            continue;
        }
        if disposition.verdict.as_str() == "reject" {
            if disposition.why.as_deref().unwrap_or("").trim().is_empty() {
                issues.push(Issue::new(
                    "docs/design/dispositions.toml",
                    &entry,
                    "reject has an empty why",
                    "state why the medium, platform, or product semantics do not match",
                ));
            }
            if !disposition.rules.is_empty() {
                issues.push(Issue::new(
                    "docs/design/dispositions.toml",
                    &entry,
                    "reject must not point at rules",
                    "remove the rules list; rejected sections are not enforced",
                ));
            }
        } else {
            if disposition.rules.is_empty() {
                issues.push(Issue::new(
                    "docs/design/dispositions.toml",
                    &entry,
                    "adopt/adapt has no rule",
                    "point at at least one rule id in catalog.toml",
                ));
            }
            for rule in &disposition.rules {
                if catalog.rule(rule).is_none() {
                    issues.push(Issue::new(
                        "docs/design/dispositions.toml",
                        &entry,
                        format!("rule {rule:?} is not in catalog.toml"),
                        "correct the rule id or add the rule",
                    ));
                }
            }
        }
    }
}

#[derive(Default)]
struct RuleCounts {
    enforced: usize,
    pending: usize,
    prose: usize,
}

fn check_rules(
    root: &Path,
    catalog: &Catalog,
    sources: &Sources,
    checks: &Checks,
    issues: &mut Vec<Issue>,
) -> RuleCounts {
    let mut counts = RuleCounts::default();
    if catalog.rules.len() > catalog.max_rules {
        issues.push(Issue::new(
            "docs/design/catalog.toml",
            "[[rule]]",
            format!(
                "{} rules exceed max_rules = {}",
                catalog.rules.len(),
                catalog.max_rules
            ),
            "delete rules that cannot be asserted instead of raising the cap",
        ));
    }
    let mut seen = BTreeSet::new();
    for rule in &catalog.rules {
        check_rule_shape(rule, &mut seen, sources, issues);
        if rule.layer == "prose" {
            counts.prose += 1;
            continue;
        }
        check_rule_enforcement(root, rule, checks, &mut counts, issues);
    }
    counts
}

fn check_rule_shape(
    rule: &super::catalog::Rule,
    seen: &mut BTreeSet<String>,
    sources: &Sources,
    issues: &mut Vec<Issue>,
) {
    if !seen.insert(rule.id.clone()) {
        issues.push(Issue::new(
            "docs/design/catalog.toml",
            &rule.id,
            "duplicate rule id",
            "rule ids must be unique",
        ));
    }
    if !VALID_LAYERS.contains(&rule.layer.as_str()) {
        issues.push(Issue::new(
            "docs/design/catalog.toml",
            &rule.id,
            format!("unknown layer {:?}", rule.layer),
            "use type, lint, test, golden, ci, or prose",
        ));
    }
    if rule.title.trim().is_empty() {
        issues.push(Issue::new(
            "docs/design/catalog.toml",
            &rule.id,
            "empty title",
            "name the rule in one sentence",
        ));
    }
    if rule.assertion.trim().is_empty() {
        issues.push(Issue::new(
            "docs/design/catalog.toml",
            &rule.id,
            "empty assertion",
            "state the checkable fact; a rule without an assertion should be deleted",
        ));
    }
    if !matches!(rule.severity.as_str(), "error" | "warning") {
        issues.push(Issue::new(
            "docs/design/catalog.toml",
            &rule.id,
            format!("unknown severity {:?}", rule.severity),
            "use error or warning",
        ));
    }
    check_rule_sources(rule, sources, issues);
    if rule.layer == "prose"
        && rule
            .review_checkpoint
            .as_deref()
            .unwrap_or("")
            .trim()
            .is_empty()
    {
        issues.push(Issue::new(
            "docs/design/catalog.toml",
            &rule.id,
            "prose rule has no review_checkpoint",
            "name the checklist or brief field that decides this rule",
        ));
    }
}

fn check_rule_enforcement(
    root: &Path,
    rule: &super::catalog::Rule,
    checks: &Checks,
    counts: &mut RuleCounts,
    issues: &mut Vec<Issue>,
) {
    let Some(check) = checks.check(&rule.enforced_by) else {
        issues.push(Issue::new(
            "docs/design/checks.toml",
            &rule.id,
            format!("enforced_by {:?} is not in checks.toml", rule.enforced_by),
            "add a [checks.\"...\"] entry with kind plus impl/name/command, or pending + reason",
        ));
        return;
    };
    if check
        .rule
        .as_deref()
        .is_some_and(|check_rule| check_rule != rule.id)
    {
        issues.push(Issue::new(
            "docs/design/checks.toml",
            &check.id,
            format!(
                "check maps to rule {:?} but is referenced by {}",
                check.rule.as_deref().unwrap_or_default(),
                rule.id
            ),
            "set rule to the catalog id, or remove the field for shared checks",
        ));
    }
    if check.is_pending() {
        counts.pending += 1;
        let stage = check.pending.as_deref().unwrap_or_default();
        if !VALID_STAGES.contains(&stage) {
            issues.push(Issue::new(
                "docs/design/checks.toml",
                &check.id,
                format!("unknown pending stage {stage:?}"),
                "use PR-4, PR-5, or PR-6",
            ));
        }
        if check.reason.as_deref().unwrap_or("").trim().is_empty() {
            issues.push(Issue::new(
                "docs/design/checks.toml",
                &check.id,
                "pending check has no reason",
                "say what is missing and where it lands",
            ));
        }
        return;
    }
    counts.enforced += 1;
    match check.kind.as_str() {
        "lint" | "capture" | "golden" => require_file(root, check, issues),
        "test" => {
            let Some(name) = &check.name else {
                issues.push(Issue::new(
                    "docs/design/checks.toml",
                    &check.id,
                    "test check has no name",
                    "add name = \"test_function\"",
                ));
                return;
            };
            if !test_exists(root, name) {
                issues.push(Issue::new(
                    "docs/design/checks.toml",
                    &check.id,
                    format!("test {name:?} was not found under crates/metis"),
                    "add the test or mark the check pending with a stage",
                ));
            }
        }
        "ci" if check.command.is_none() => require_file(root, check, issues),
        _ => {}
    }
}

fn check_rule_sources(rule: &super::catalog::Rule, sources: &Sources, issues: &mut Vec<Issue>) {
    for reference in rule
        .source
        .split(';')
        .map(str::trim)
        .filter(|part| !part.is_empty())
    {
        let Some((source_id, section)) = reference.split_once('#') else {
            issues.push(Issue::new(
                "docs/design/catalog.toml",
                &rule.id,
                format!("source {reference:?} has no #section"),
                "write source-id#section, separated by semicolons",
            ));
            continue;
        };
        let Some(source) = sources.source(source_id) else {
            issues.push(Issue::new(
                "docs/design/catalog.toml",
                &rule.id,
                format!("source {source_id:?} is not in sources.lock.toml"),
                "fix the source id or add the source",
            ));
            continue;
        };
        if !source.sections.iter().any(|name| name == section) {
            issues.push(Issue::new(
                "docs/design/catalog.toml",
                &rule.id,
                format!("section {section:?} is not listed for {source_id}"),
                "point at a section listed in sources.lock.toml",
            ));
        }
    }
}

fn require_file(root: &Path, check: &super::checks::Check, issues: &mut Vec<Issue>) {
    let Some(path) = &check.impl_path else {
        issues.push(Issue::new(
            "docs/design/checks.toml",
            &check.id,
            "check has no impl path",
            "add impl = \"crates/xtask/src/design/...\"",
        ));
        return;
    };
    if !root.join(path).is_file() {
        issues.push(Issue::new(
            "docs/design/checks.toml",
            &check.id,
            format!("impl file {path:?} does not exist"),
            "create the implementation or mark the check pending",
        ));
    }
}

fn test_exists(root: &Path, name: &str) -> bool {
    let directory = root.join("crates/metis");
    let mut files = Vec::new();
    collect_rust_files(&directory, &mut files);
    let needle = format!("fn {name}(");
    for file in files {
        let Ok(text) = fs::read_to_string(&file) else {
            continue;
        };
        for (index, _) in text.match_indices(&needle) {
            let prefix = &text[index.saturating_sub(800)..index];
            if prefix.contains("#[test]") || prefix.contains("#[gpui_kit::test]") {
                return true;
            }
        }
    }
    false
}

fn collect_rust_files(directory: &Path, files: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path.file_name().is_some_and(|name| name == "target") {
                continue;
            }
            collect_rust_files(&path, files);
        } else if path.extension().is_some_and(|extension| extension == "rs") {
            files.push(path);
        }
    }
}

fn check_allowlist(
    root: &Path,
    today: &str,
    catalog: &Catalog,
    issues: &mut Vec<Issue>,
) -> Result<(), String> {
    let mut allowlist = Allowlist::load(root)?;
    let rule_ids: Vec<String> = catalog.rules.iter().map(|rule| rule.id.clone()).collect();
    for error in allowlist.validate(today, &rule_ids) {
        issues.push(Issue::new(
            "docs/design/lint-allow.toml",
            "[[allow]]",
            error,
            "give the exception an owner, a reason, and a date within the current token passes",
        ));
    }
    let hits = lint::scan(root)?;
    for hit in &hits {
        if allowlist.matches(hit.rule, &hit.path, &hit.line_text) {
            allowlist.mark_used(hit.rule, &hit.path, &hit.line_text);
        }
    }
    for stale in allowlist.stale() {
        issues.push(Issue::new(
            "docs/design/lint-allow.toml",
            "[[allow]]",
            stale,
            "remove the entry or update its match patterns",
        ));
    }
    Ok(())
}

fn usage(message: &str) -> ExitCode {
    eprintln!("error: {message}");
    print_usage();
    ExitCode::from(2)
}

fn print_usage() {
    eprintln!("usage: design coverage [--root <path>] [--today YYYY-MM-DD]");
}
