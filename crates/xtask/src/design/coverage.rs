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
    lint::Token,
    state::workspace_root,
};

const VALID_LAYERS: [&str; 6] = ["type", "lint", "test", "golden", "ci", "prose"];
const VALID_VERDICTS: [&str; 3] = ["adopt", "adapt", "reject"];
const VALID_DESIGN_COMMANDS: [&str; 10] = [
    "status", "new", "capture", "pick", "packet", "promote", "lint", "coverage", "selftest",
    "check",
];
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
            "design coverage: {} source(s), {} disposition(s), {} rule(s) ({} implemented, {} pending, {} prose), {} check(s)",
            sources.sources.len(),
            sources.dispositions.len(),
            catalog.rules.len(),
            counts.implemented,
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
    implemented: usize,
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

fn check_mapping(
    rule: &super::catalog::Rule,
    check: &super::checks::Check,
    issues: &mut Vec<Issue>,
) {
    if !matches!(
        (rule.layer.as_str(), check.kind.as_str()),
        ("lint", "lint")
            | ("test", "test")
            | ("golden", "golden" | "capture")
            | ("ci", "ci")
            | ("type", _)
    ) {
        issues.push(Issue::new(
            "docs/design/checks.toml",
            &check.id,
            format!(
                "kind {:?} cannot implement a {:?} rule",
                check.kind, rule.layer
            ),
            "match lint→lint, test→test, golden→golden/capture, ci→ci",
        ));
    }
    if !check.is_pending()
        && check.kind == "lint"
        && !lint::check_ids().contains(&check.id.as_str())
    {
        issues.push(Issue::new(
            "docs/design/checks.toml",
            &check.id,
            "lint check is not wired into design lint",
            "add the check id to lint::check_ids and dispatch its rule implementation",
        ));
    }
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
}

fn valid_pending_stage(stage: &str) -> bool {
    if let Some(number) = stage.strip_prefix("PR-") {
        return !number.is_empty() && number.chars().all(|c| c.is_ascii_digit());
    }
    let Some((year, quarter)) = stage.split_once("-Q") else {
        return false;
    };
    year.len() == 4
        && year.chars().all(|c| c.is_ascii_digit())
        && matches!(quarter, "1" | "2" | "3" | "4")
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
    check_mapping(rule, check, issues);
    if check.is_pending() {
        counts.pending += 1;
        let stage = check.pending.as_deref().unwrap_or_default();
        if !valid_pending_stage(stage) {
            issues.push(Issue::new(
                "docs/design/checks.toml",
                &check.id,
                format!("unknown pending stage {stage:?}"),
                "use PR-n for a milestone or YYYY-Qn for a dated deferral",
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
    counts.implemented += 1;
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
        "ci" => match check.command.as_deref() {
            Some(command) if VALID_DESIGN_COMMANDS.contains(&command) => {}
            Some(command) => issues.push(Issue::new(
                "docs/design/checks.toml",
                &check.id,
                format!("unknown ci command {command:?}"),
                "use a design subcommand: status, new, capture, pick, packet, promote, lint, coverage, selftest, check",
            )),
            None => require_file(root, check, issues),
        },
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
    for file in files {
        let Ok(text) = fs::read_to_string(&file) else {
            continue;
        };
        if test_in_text(&text, name) {
            return true;
        }
    }
    false
}

fn test_in_text(text: &str, name: &str) -> bool {
    let tokens = lint::lex(text);
    for index in 0..tokens.len().saturating_sub(2) {
        if !tokens[index].is_ident("fn")
            || tokens[index + 1].text != name
            || !tokens[index + 2].is_punct('(')
        {
            continue;
        }
        if has_test_attribute(&tokens, index) {
            return true;
        }
    }
    false
}

fn has_test_attribute(tokens: &[Token], function: usize) -> bool {
    let mut cursor = function;
    loop {
        let Some(previous) = cursor.checked_sub(1) else {
            return false;
        };
        let token = &tokens[previous];
        if token.is_ident("pub")
            || token.is_ident("async")
            || token.is_ident("unsafe")
            || token.is_ident("const")
        {
            cursor = previous;
            continue;
        }
        if token.is_punct(')') {
            let Some(open) = matching_back(tokens, previous, '(', ')') else {
                return false;
            };
            cursor = open;
            continue;
        }
        if token.is_punct(']') {
            let Some(open) = matching_back(tokens, previous, '[', ']') else {
                return false;
            };
            let attribute = &tokens[open + 1..previous];
            if !attribute.iter().any(|token| token.is_ident("cfg"))
                && attribute.iter().any(|token| token.is_ident("test"))
            {
                return true;
            }
            cursor = open;
            continue;
        }
        return false;
    }
}

fn matching_back(tokens: &[Token], close: usize, opening: char, closing: char) -> Option<usize> {
    let mut depth = 0usize;
    for index in (0..=close).rev() {
        if tokens[index].is_punct(closing) {
            depth += 1;
        } else if tokens[index].is_punct(opening) {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return Some(index);
            }
        }
    }
    None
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design::catalog::{Disposition, Rule, Source};
    use crate::design::checks::Check;

    fn source(section: &str) -> Source {
        Source {
            id: "src".to_owned(),
            title: "Source".to_owned(),
            kind: "git".to_owned(),
            repo: None,
            commit: None,
            paths: Vec::new(),
            locator: None,
            retrieved_at: None,
            verified_by: None,
            verified_at: None,
            verification: None,
            sections: vec![section.to_owned()],
        }
    }

    fn rule(id: &str, layer: &str, enforced_by: &str) -> Rule {
        Rule {
            id: id.to_owned(),
            title: "Rule".to_owned(),
            assertion: "Something checkable".to_owned(),
            layer: layer.to_owned(),
            enforced_by: enforced_by.to_owned(),
            review_checkpoint: None,
            severity: "error".to_owned(),
            source: "src#s".to_owned(),
        }
    }

    fn check(id: &str, kind: &str) -> Check {
        Check {
            id: id.to_owned(),
            kind: kind.to_owned(),
            impl_path: Some("crates/xtask/src/design/coverage.rs".to_owned()),
            name: None,
            command: None,
            pending: None,
            reason: None,
            rule: None,
        }
    }

    #[test]
    fn missing_disposition_is_an_issue() {
        let sources = Sources {
            sources: vec![source("s")],
            dispositions: Vec::new(),
            ..Sources::default()
        };
        let mut issues = Vec::new();
        check_sections(&sources, &mut issues);
        assert_eq!(issues.len(), 1);
        assert!(issues[0].missing.contains("no disposition"));
    }

    #[test]
    fn reject_needs_a_reason() {
        let sources = Sources {
            sources: vec![source("s")],
            dispositions: vec![Disposition {
                source: "src".to_owned(),
                section: "s".to_owned(),
                verdict: "reject".to_owned(),
                why: Some("  ".to_owned()),
                rules: Vec::new(),
            }],
            ..Sources::default()
        };
        let mut issues = Vec::new();
        check_dispositions(&Catalog::default(), &sources, &mut issues);
        assert!(
            issues
                .iter()
                .any(|issue| issue.missing.contains("empty why"))
        );
    }

    #[test]
    fn prose_rule_needs_a_checkpoint() {
        let mut rule = rule("P-1", "prose", "review/x");
        rule.review_checkpoint = None;
        let sources = Sources {
            sources: vec![source("s")],
            dispositions: Vec::new(),
            ..Sources::default()
        };
        let mut issues = Vec::new();
        check_rule_shape(&rule, &mut BTreeSet::new(), &sources, &mut issues);
        assert!(
            issues
                .iter()
                .any(|issue| issue.missing.contains("review_checkpoint"))
        );
    }

    #[test]
    fn missing_check_is_an_issue() {
        let rule = rule("L-1", "lint", "missing/check");
        let mut counts = RuleCounts::default();
        let mut issues = Vec::new();
        check_rule_enforcement(
            Path::new("."),
            &rule,
            &Checks::default(),
            &mut counts,
            &mut issues,
        );
        assert!(
            issues
                .iter()
                .any(|issue| issue.missing.contains("not in checks.toml"))
        );
    }

    #[test]
    fn pending_stages_accept_milestones_and_quarters() {
        assert!(valid_pending_stage("PR-4"));
        assert!(valid_pending_stage("PR-12"));
        assert!(valid_pending_stage("2027-Q1"));
        assert!(!valid_pending_stage("PR"));
        assert!(!valid_pending_stage("PR-x"));
        assert!(!valid_pending_stage("2027-Q5"));
        assert!(!valid_pending_stage("27-Q1"));
        assert!(!valid_pending_stage("later"));
    }

    #[test]
    fn pending_check_counts_and_needs_a_reason() {
        let mut check = check("pending/check", "lint");
        check.pending = Some("PR-5".to_owned());
        check.reason = None;
        let checks = Checks {
            checks: vec![check],
        };
        let rule = rule("L-1", "lint", "pending/check");
        let mut counts = RuleCounts::default();
        let mut issues = Vec::new();
        check_rule_enforcement(Path::new("."), &rule, &checks, &mut counts, &mut issues);
        assert_eq!(counts.pending, 1);
        assert!(
            issues
                .iter()
                .any(|issue| issue.missing.contains("no reason"))
        );
    }

    #[test]
    fn lint_check_must_be_wired_into_the_scanner() {
        let checks = Checks {
            checks: vec![check("design-lint/unwired", "lint")],
        };
        let rule = rule("L-1", "lint", "design-lint/unwired");
        let mut counts = RuleCounts::default();
        let mut issues = Vec::new();
        check_rule_enforcement(Path::new("."), &rule, &checks, &mut counts, &mut issues);
        assert!(
            issues
                .iter()
                .any(|issue| issue.missing.contains("not wired"))
        );
    }

    #[test]
    fn layer_and_kind_must_match() {
        let checks = Checks {
            checks: vec![check("design/ci-check", "ci")],
        };
        let rule = rule("L-1", "lint", "design/ci-check");
        let mut counts = RuleCounts::default();
        let mut issues = Vec::new();
        check_rule_enforcement(Path::new("."), &rule, &checks, &mut counts, &mut issues);
        assert!(
            issues
                .iter()
                .any(|issue| issue.missing.contains("cannot implement"))
        );
    }

    #[test]
    fn unknown_ci_command_is_an_issue() {
        let mut check = check("design/ci-check", "ci");
        check.command = Some("nope".to_owned());
        let checks = Checks {
            checks: vec![check],
        };
        let rule = rule("C-1", "ci", "design/ci-check");
        let mut counts = RuleCounts::default();
        let mut issues = Vec::new();
        check_rule_enforcement(Path::new("."), &rule, &checks, &mut counts, &mut issues);
        assert!(
            issues
                .iter()
                .any(|issue| issue.missing.contains("unknown ci command"))
        );
    }

    #[test]
    fn missing_impl_file_is_an_issue() {
        let mut check = check("design-lint/raw-color", "lint");
        check.impl_path = Some("missing.rs".to_owned());
        let checks = Checks {
            checks: vec![check],
        };
        let rule = rule("TOK-01", "lint", "design-lint/raw-color");
        let mut counts = RuleCounts::default();
        let mut issues = Vec::new();
        check_rule_enforcement(Path::new("."), &rule, &checks, &mut counts, &mut issues);
        assert!(
            issues
                .iter()
                .any(|issue| issue.missing.contains("does not exist"))
        );
    }

    #[test]
    fn invalid_source_reference_is_an_issue() {
        let mut rule = rule("R-1", "prose", "review/x");
        rule.source = "missing#s".to_owned();
        let sources = Sources {
            sources: vec![source("s")],
            dispositions: Vec::new(),
            ..Sources::default()
        };
        let mut issues = Vec::new();
        check_rule_shape(&rule, &mut BTreeSet::new(), &sources, &mut issues);
        assert!(
            issues
                .iter()
                .any(|issue| issue.missing.contains("not in sources.lock.toml"))
        );
    }

    #[test]
    fn test_names_are_found_by_tokens_not_byte_windows() {
        assert!(test_in_text("#[gpui_kit::test]\nfn probe() {}\n", "probe"));
        assert!(test_in_text(
            "// 中文注释\n#[test]\nfn probe() {}\n",
            "probe"
        ));
        assert!(!test_in_text("fn probe() {}\n", "probe"));
        assert!(!test_in_text(
            "#[test]\nfn real_test() {}\nfn helper() {}\n",
            "helper"
        ));
        assert!(!test_in_text("#[cfg(test)]\nfn helper() {}\n", "helper"));
    }
}
