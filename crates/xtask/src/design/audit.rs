//! `design audit`: the quarterly source, disposition, and rule-survival review.
//!
//! Offline and read-only by default: it never rewrites the lock or the catalog.
//! `--refresh` asks each external Git source for its current HEAD; an
//! unreachable source is reported as `unreachable <date>` and its rules stay
//! valid. Section re-reading remains a human task because the section slugs are
//! deliberate mappings, not mechanical heading slugs.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
    process::{Command, ExitCode},
};

use super::{
    catalog::{Catalog, Source, Sources},
    checks::{Check, Checks},
    date,
    state::workspace_root,
};

const REVIEW_INTERVAL_DAYS: i64 = 90;
const SURVIVAL_FLOOR: usize = 60;
const MAX_LISTED_CHANGES: usize = 6;

pub fn run(args: &[String]) -> ExitCode {
    let mut today = date::today_iso();
    let mut refresh = false;
    let mut arguments = args.iter();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--today" => {
                let Some(value) = arguments.next() else {
                    return usage("--today needs YYYY-MM-DD");
                };
                if let Err(error) = date::validate_iso(value) {
                    return usage(&error);
                }
                value.clone_into(&mut today);
            }
            "--refresh" => refresh = true,
            "-h" | "--help" => {
                print_usage();
                return ExitCode::SUCCESS;
            }
            value if value.starts_with('-') => return usage("unknown option"),
            _ => return usage("unexpected argument"),
        }
    }
    match execute(&workspace_root(), &today, refresh) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}

fn execute(root: &Path, today: &str, refresh: bool) -> Result<(), String> {
    let catalog = Catalog::load(root)?;
    let sources = Sources::load(root)?;
    let checks = Checks::load(root)?;

    println!("design audit · {today}");
    if let Some(reviewed) = &sources.last_reviewed {
        println!("lock last reviewed: {reviewed}");
    }
    println!();

    audit_sources(root, &sources, today, refresh);
    println!();
    audit_drift(root, &sources);
    println!();
    audit_dispositions(&catalog, &sources, &checks);
    println!();
    let overdue = audit_pending(&catalog, &checks, today);
    println!();

    let (alive, total) = survival(&catalog, &checks);
    let rate = tenths(alive, total);
    println!(
        "rule survival: {alive}/{total} ({}.{:01}%) — floor {SURVIVAL_FLOOR}%",
        rate / 10,
        rate % 10
    );
    if !overdue.is_empty() {
        return Err(format!(
            "overdue pending marker(s): {}; decide land-or-delete now",
            overdue.join(", ")
        ));
    }
    if alive.saturating_mul(100) < SURVIVAL_FLOOR.saturating_mul(total) {
        return Err(format!(
            "rule survival {alive}/{total} is below the {SURVIVAL_FLOOR}% floor"
        ));
    }
    Ok(())
}

fn audit_sources(root: &Path, sources: &Sources, today: &str, refresh: bool) {
    let counts = disposition_counts(sources);
    println!("sources ({})", sources.sources.len());
    for source in &sources.sources {
        println!(
            "  {:<18} {:<10} {:<44} {:>2} sections  {:>2} dispositions  {}",
            source.id,
            source.kind,
            pin(source),
            source.sections.len(),
            counts.get(source.id.as_str()).copied().unwrap_or(0),
            receipt(source),
        );
        let flags = review_flags(source, today);
        if !flags.is_empty() {
            println!("    review: {}", flags.join("; "));
        }
    }
    let human = sources
        .sources
        .iter()
        .filter(|source| {
            source
                .verified_by
                .as_deref()
                .is_some_and(|by| by.starts_with("human:"))
        })
        .count();
    let agent = sources
        .sources
        .iter()
        .filter(|source| {
            source
                .verified_by
                .as_deref()
                .is_some_and(|by| by.starts_with("agent:"))
        })
        .count();
    println!(
        "  receipts: {human} human, {agent} agent-only; append human:<name> after the reviewer checks the source"
    );
    if refresh {
        refresh_sources(root, sources, today);
    }
}

fn disposition_counts(sources: &Sources) -> BTreeMap<&str, usize> {
    let mut counts = BTreeMap::new();
    for disposition in &sources.dispositions {
        *counts.entry(disposition.source.as_str()).or_default() += 1;
    }
    counts
}

fn receipt(source: &Source) -> String {
    match (&source.verified_by, &source.verified_at) {
        (Some(by), Some(at)) => format!("{by} {at}"),
        (Some(by), None) => by.clone(),
        _ => "unverified".to_owned(),
    }
}

fn pin(source: &Source) -> String {
    if source.kind == "git" {
        let repo = source.repo.as_deref().unwrap_or("(missing repo)");
        let commit = source.commit.as_deref().map_or("(missing commit)", short);
        return format!("{repo}@{commit}");
    }
    source
        .locator
        .as_deref()
        .unwrap_or(source.title.as_str())
        .to_owned()
}

fn review_flags(source: &Source, today: &str) -> Vec<String> {
    let mut flags = Vec::new();
    if source.retrieved_at.is_none() {
        flags.push("missing retrieved_at".to_owned());
    }
    if source.verified_by.is_none() {
        flags.push("no verification receipt".to_owned());
    }
    let note = source.verification.as_deref().unwrap_or("").trim();
    if note.is_empty() {
        flags.push("empty verification note".to_owned());
    } else if note.starts_with("unreachable ") {
        flags.push("recorded unreachable; rules stay valid".to_owned());
    }
    let Some(verified_at) = source.verified_at.as_deref() else {
        flags.push("missing verified_at".to_owned());
        return flags;
    };
    let Some(verified_day) = date::day_number(verified_at) else {
        flags.push(format!("invalid verified_at {verified_at:?}"));
        return flags;
    };
    let Some(today_day) = date::day_number(today) else {
        return flags;
    };
    let age = today_day - verified_day;
    if age >= REVIEW_INTERVAL_DAYS {
        flags.push(format!(
            "verified {verified_at}, {age} days before {today}; quarterly review due"
        ));
    }
    flags
}

fn refresh_sources(root: &Path, sources: &Sources, today: &str) {
    println!("  refresh (network; unreachable sources keep their rules):");
    for source in &sources.sources {
        if source.kind != "git" {
            println!(
                "    {:<18} not refreshed (kind={}); use locator, hash, or archive",
                source.id, source.kind
            );
            continue;
        }
        let head = if is_self_source(source, sources) {
            git_text(root, &["rev-parse", "HEAD"]).map(|head| ("local HEAD", head, true))
        } else {
            remote_head(source).map(|head| ("upstream HEAD", head, false))
        };
        match head {
            Ok((label, head, is_self)) => {
                let head = head.trim();
                let relation = if head == source.commit.as_deref().unwrap_or_default() {
                    "same as the pin"
                } else if is_self {
                    "pin is historical; the heading drift above is the live check"
                } else {
                    "moved; re-read the sections before moving the pin"
                };
                println!("    {:<18} {label} {} ({relation})", source.id, short(head));
            }
            Err(error) => {
                println!(
                    "    {:<18} unreachable {today} ({error}); rules stay valid",
                    source.id
                );
            }
        }
    }
}

fn remote_head(source: &Source) -> Result<String, String> {
    let Some(repo) = source.repo.as_deref() else {
        return Err("no repo".to_owned());
    };
    let url = if repo.contains("://") || repo.starts_with("git@") {
        repo.to_owned()
    } else {
        format!("https://github.com/{repo}.git")
    };
    let output = Command::new("git")
        .args(["ls-remote", "--exit-code", &url, "HEAD"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_HTTP_LOW_SPEED_LIMIT", "1000")
        .env("GIT_HTTP_LOW_SPEED_TIME", "10")
        .output()
        .map_err(|error| format!("git ls-remote: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "git ls-remote exited {}",
            output.status.code().unwrap_or(-1)
        ));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let head = text
        .split_whitespace()
        .next()
        .ok_or_else(|| "empty ls-remote output".to_owned())?;
    Ok(head.to_owned())
}

fn git_text(root: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .map_err(|error| format!("git {}: {error}", args.join(" ")))?;
    if !output.status.success() {
        return Err(format!(
            "git {} exited {}",
            args.join(" "),
            output.status.code().unwrap_or(-1)
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn is_self_source(source: &Source, sources: &Sources) -> bool {
    let Some(project) = sources.project.as_deref() else {
        return false;
    };
    source
        .repo
        .as_deref()
        .and_then(|repo| repo.rsplit('/').next())
        == Some(project)
}

fn audit_drift(root: &Path, sources: &Sources) {
    println!("source drift");
    let mut checked = 0usize;
    for source in &sources.sources {
        if !is_self_source(source, sources) {
            continue;
        }
        checked += 1;
        for path in &source.paths {
            match heading_drift(root, source, path) {
                Ok(Drift::Unchanged(count)) => println!(
                    "  {} {path}: {count} headings unchanged since the pin",
                    source.id
                ),
                Ok(Drift::Changed { added, removed }) => {
                    println!("  {} {path}: headings changed since the pin", source.id);
                    print_changes("added", &added);
                    print_changes("removed", &removed);
                }
                Ok(Drift::Unreadable) => println!(
                    "  {} {path}: not a readable worktree file; check the path",
                    source.id
                ),
                Err(error) => {
                    println!("  {} {path}: not compared ({error})", source.id);
                }
            }
        }
    }
    if checked == 0 {
        println!("  no in-repo Git source; nothing to compare locally");
    }
    let external = sources
        .sources
        .iter()
        .filter(|source| source.kind == "git" && !is_self_source(source, sources))
        .count();
    if external > 0 {
        println!(
            "  {external} external Git source(s): re-read the pin manually when upstream moves"
        );
    }
}

enum Drift {
    Unchanged(usize),
    Changed {
        added: BTreeSet<String>,
        removed: BTreeSet<String>,
    },
    Unreadable,
}

fn heading_drift(root: &Path, source: &Source, path: &str) -> Result<Drift, String> {
    let Some(commit) = source.commit.as_deref() else {
        return Err("missing pinned commit".to_owned());
    };
    let Ok(current) = fs::read_to_string(root.join(path)) else {
        return Ok(Drift::Unreadable);
    };
    let pinned = git_text(root, &["show", &format!("{commit}:{path}")])
        .map_err(|error| format!("pinned blob: {error}"))?;
    let old = headings(&pinned);
    let new = headings(&current);
    if old == new {
        return Ok(Drift::Unchanged(new.len()));
    }
    Ok(Drift::Changed {
        added: new.difference(&old).cloned().collect(),
        removed: old.difference(&new).cloned().collect(),
    })
}

fn headings(content: &str) -> BTreeSet<String> {
    content
        .lines()
        .filter(|line| line.starts_with('#'))
        .map(|line| line.trim_start_matches('#').trim().to_owned())
        .filter(|text| !text.is_empty())
        .collect()
}

fn print_changes(label: &str, changes: &BTreeSet<String>) {
    if changes.is_empty() {
        return;
    }
    let listed: Vec<&str> = changes
        .iter()
        .take(MAX_LISTED_CHANGES)
        .map(String::as_str)
        .collect();
    let suffix = if changes.len() > listed.len() {
        format!(" (+{} more)", changes.len() - listed.len())
    } else {
        String::new()
    };
    println!("    {label}: {}{suffix}", listed.join(" | "));
}

fn audit_dispositions(catalog: &Catalog, sources: &Sources, checks: &Checks) {
    let mut verdicts: BTreeMap<&str, usize> = BTreeMap::new();
    let mut awaiting: Vec<(&str, &str, Vec<&str>)> = Vec::new();
    for disposition in &sources.dispositions {
        *verdicts.entry(disposition.verdict.as_str()).or_default() += 1;
        if disposition.rules.is_empty() {
            continue;
        }
        let pending: Vec<&str> = disposition
            .rules
            .iter()
            .filter(|id| rule_is_pending(catalog, checks, id))
            .map(String::as_str)
            .collect();
        if pending.len() == disposition.rules.len() {
            awaiting.push((
                disposition.source.as_str(),
                disposition.section.as_str(),
                pending,
            ));
        }
    }
    let verdicts = ["adopt", "adapt", "reject"]
        .iter()
        .filter_map(|verdict| {
            verdicts
                .get(verdict)
                .map(|count| format!("{verdict} {count}"))
        })
        .collect::<Vec<_>>()
        .join(" · ");
    println!("dispositions ({})", sources.dispositions.len());
    println!("  verdicts: {verdicts}");
    if awaiting.is_empty() {
        println!("  awaiting review: none");
    } else {
        println!(
            "  awaiting review (every referenced rule is still pending): {}",
            awaiting.len()
        );
        for (source, section, pending) in awaiting {
            println!("    {source}#{section} → {}", pending.join(", "));
        }
    }
}

fn rule_is_pending(catalog: &Catalog, checks: &Checks, id: &str) -> bool {
    let Some(rule) = catalog.rule(id) else {
        return true;
    };
    if rule.layer == "prose" {
        return rule.review_checkpoint.is_none();
    }
    checks
        .check(&rule.enforced_by)
        .is_none_or(Check::is_pending)
}

fn audit_pending(catalog: &Catalog, checks: &Checks, today: &str) -> Vec<String> {
    let pending: Vec<(&str, &str, &str, &str)> = catalog
        .rules
        .iter()
        .filter_map(|rule| {
            let check = checks.check(&rule.enforced_by)?;
            check.is_pending().then(|| {
                (
                    rule.id.as_str(),
                    check.id.as_str(),
                    check.pending.as_deref().unwrap_or("?"),
                    check.reason.as_deref().unwrap_or("(no reason)"),
                )
            })
        })
        .collect();
    println!("pending rules ({})", pending.len());
    let mut overdue = Vec::new();
    for (rule, check, marker, reason) in &pending {
        println!("  {rule:<7} {check:<32} pending {marker:<8} {reason}");
        if let Some(deadline) = marker_overdue(marker, today) {
            overdue.push(format!("{rule} ({deadline})"));
        }
    }
    if !pending.is_empty() {
        println!(
            "  decision: land the check, delete the rule, or defer with a YYYY-Qn deadline; a deadline that has passed is an audit failure"
        );
    }
    overdue
}

/// `YYYY-Qn` is a dated deferral; `PR-n` points at a milestone and is not
/// date-checked. ISO dates compare lexicographically.
fn marker_overdue(marker: &str, today: &str) -> Option<String> {
    let (year, quarter) = marker.split_once("-Q")?;
    let year: i32 = year.parse().ok()?;
    let quarter: i64 = quarter.parse().ok()?;
    let end_day = match quarter {
        1 | 4 => "31",
        2 | 3 => "30",
        _ => return None,
    };
    let end = format!("{year:04}-{:02}-{end_day}", quarter * 3);
    (today > end.as_str()).then(|| format!("deadline {end}"))
}

fn survival(catalog: &Catalog, checks: &Checks) -> (usize, usize) {
    let total = catalog.rules.len();
    let alive = catalog
        .rules
        .iter()
        .filter(|rule| {
            if rule.layer == "prose" {
                return rule.review_checkpoint.is_some();
            }
            checks
                .check(&rule.enforced_by)
                .is_some_and(|check| !check.is_pending())
        })
        .count();
    (alive, total)
}

fn tenths(part: usize, total: usize) -> usize {
    part.saturating_mul(1000).checked_div(total).unwrap_or(0)
}

fn short(sha: &str) -> &str {
    sha.get(..7).unwrap_or(sha)
}

fn usage(message: &str) -> ExitCode {
    eprintln!("error: {message}");
    print_usage();
    ExitCode::from(2)
}

fn print_usage() {
    println!("usage: design audit [--today YYYY-MM-DD] [--refresh]");
    println!("  --today    evaluate review ages against this date (default: today)");
    println!("  --refresh  ask external Git sources for their current HEAD (network)");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::design::{catalog::Rule, checks::Check};

    fn source(kind: &str) -> Source {
        Source {
            id: "demo".to_owned(),
            title: "Demo".to_owned(),
            kind: kind.to_owned(),
            repo: Some("owner/demo".to_owned()),
            commit: Some("0123456789abcdef".to_owned()),
            paths: vec!["doc.md".to_owned()],
            locator: None,
            retrieved_at: Some("2026-11-28".to_owned()),
            verified_by: Some("agent:PR-1".to_owned()),
            verified_at: Some("2026-11-28".to_owned()),
            verification: Some("checked".to_owned()),
            sections: vec!["one".to_owned()],
        }
    }

    fn rule(id: &str, layer: &str, enforced_by: &str) -> Rule {
        Rule {
            id: id.to_owned(),
            title: id.to_owned(),
            assertion: "assertion".to_owned(),
            layer: layer.to_owned(),
            enforced_by: enforced_by.to_owned(),
            review_checkpoint: (layer == "prose").then(|| "checkpoint".to_owned()),
            severity: "error".to_owned(),
            source: "demo#one".to_owned(),
        }
    }

    fn check(id: &str, pending: Option<&str>) -> Check {
        Check {
            id: id.to_owned(),
            kind: "lint".to_owned(),
            impl_path: None,
            name: None,
            command: None,
            pending: pending.map(str::to_owned),
            reason: pending.map(|_| "waiting".to_owned()),
            rule: None,
        }
    }

    #[test]
    fn headings_compare_normalized_text() {
        let set = headings("# Title\n\n## Section one\ntext\n### Deep\n####\n");
        assert_eq!(set.len(), 3);
        assert!(set.contains("Title"));
        assert!(set.contains("Section one"));
        assert!(set.contains("Deep"));
    }

    #[test]
    fn review_flags_report_due_and_unreachable_sources() {
        let mut demo = source("git");
        demo.verified_at = Some("2026-08-01".to_owned());
        demo.verification = Some("unreachable 2026-08-01".to_owned());
        let flags = review_flags(&demo, "2026-11-29");
        assert!(
            flags
                .iter()
                .any(|flag| flag.contains("quarterly review due"))
        );
        assert!(flags.iter().any(|flag| flag.contains("rules stay valid")));
    }

    #[test]
    fn review_flags_pass_a_fresh_human_receipt() {
        let mut demo = source("web");
        demo.verified_by = Some("human:maintainer".to_owned());
        demo.verified_at = Some("2026-11-20".to_owned());
        assert_eq!(review_flags(&demo, "2026-11-29").len(), 0);
    }

    #[test]
    fn self_source_matches_the_project_tail_only() {
        let sources = Sources {
            project: Some("metis".to_owned()),
            ..Sources::default()
        };
        let mut local = source("git");
        local.repo = Some("duskgrow/metis".to_owned());
        let mut external = source("git");
        external.repo = Some("longbridge/gpui-kit".to_owned());
        assert!(is_self_source(&local, &sources));
        assert!(!is_self_source(&external, &sources));
    }

    #[test]
    fn survival_counts_live_checks_and_prose_checkpoints() {
        let catalog = Catalog {
            max_rules: 40,
            rules: vec![
                rule("A-01", "lint", "lint/live"),
                rule("A-02", "test", "test/pending"),
                rule("A-03", "prose", "prose/none"),
            ],
        };
        let checks = Checks {
            checks: vec![
                check("lint/live", None),
                check("test/pending", Some("PR-9")),
            ],
        };
        assert_eq!(survival(&catalog, &checks), (2, 3));
        assert_eq!(tenths(2, 3), 666);
    }

    #[test]
    fn quarter_markers_expire_after_their_quarter() {
        assert_eq!(marker_overdue("PR-5", "2027-05-01"), None);
        assert_eq!(marker_overdue("2027-Q1", "2027-03-31"), None);
        assert!(marker_overdue("2027-Q1", "2027-04-01").is_some());
        assert!(marker_overdue("2026-Q4", "2026-11-29").is_none());
        assert!(marker_overdue("2026-Q9", "2027-04-01").is_none());
    }

    #[test]
    fn short_never_splits_a_character() {
        assert_eq!(short("abcd"), "abcd");
        assert_eq!(short("0123456789"), "0123456");
    }
}
