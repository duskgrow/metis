//! `design metrics`: four repository-derived baselines.
//!
//! These are proxies, not dashboards: the repository stores rules, checks,
//! promotions, and the last selftest summary, but not per-PR or per-trigger
//! logs. Each line names its source so the baseline can be audited.

use std::{collections::BTreeMap, fs, path::Path, process::ExitCode};

use super::{catalog::Catalog, checks::Checks, date, json, state::workspace_root};

pub fn run(args: &[String]) -> ExitCode {
    if args.iter().any(|arg| arg == "-h" || arg == "--help") {
        print_usage();
        return ExitCode::SUCCESS;
    }
    if !args.is_empty() {
        eprintln!("usage: design metrics");
        return ExitCode::from(2);
    }
    match execute() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}

fn execute() -> Result<(), String> {
    let root = workspace_root();
    let catalog = Catalog::load(&root)?;
    let checks = Checks::load(&root)?;
    let non_prose = catalog
        .rules
        .iter()
        .filter(|rule| rule.layer != "prose")
        .collect::<Vec<_>>();
    let implemented = non_prose
        .iter()
        .filter(|rule| {
            checks
                .check(&rule.enforced_by)
                .is_some_and(|check| !check.is_pending())
        })
        .count();
    let alive = catalog
        .rules
        .iter()
        .filter(|rule| {
            (rule.layer == "prose" && rule.review_checkpoint.is_some())
                || checks
                    .check(&rule.enforced_by)
                    .is_some_and(|check| !check.is_pending())
        })
        .count();
    let (reworked, surfaces) = rework(&root);
    let capture = gate_capture(&root);

    println!("design metrics");
    println!(
        "  compliance: {implemented}/{} non-prose rules implemented ({:.1}%)",
        non_prose.len(),
        percent(implemented, non_prose.len())
    );
    match capture {
        Some((caught, total)) => {
            let caught = usize::try_from(caught).unwrap_or(usize::MAX);
            let total = usize::try_from(total).unwrap_or(usize::MAX);
            println!(
                "  gate capture: {caught}/{total} injections caught in the last selftest ({:.1}%)",
                percent(caught, total)
            );
        }
        None => println!(
            "  gate capture: unknown; run `design selftest` to record target/design/selftest/last.json"
        ),
    }
    println!(
        "  rework: {reworked}/{surfaces} surfaces re-promoted within 14 days ({:.1}%)",
        percent(reworked, surfaces)
    );
    println!(
        "  rule survival: {alive}/{} rules have an executable check or prose checkpoint ({:.1}%)",
        catalog.rules.len(),
        percent(alive, catalog.rules.len())
    );
    println!(
        "note: compliance and survival are repository proxies; per-PR and per-trigger logs are not stored."
    );
    Ok(())
}

fn gate_capture(root: &Path) -> Option<(u64, u64)> {
    let text = fs::read_to_string(root.join("target/design/selftest/last.json")).ok()?;
    let value = json::parse(&text).ok()?;
    Some((number(&value, "caught")?, number(&value, "total")?))
}

fn number(value: &json::Value, key: &str) -> Option<u64> {
    match value.get(key)? {
        json::Value::Number(text) => text.parse().ok(),
        _ => None,
    }
}

fn rework(root: &Path) -> (usize, usize) {
    let Ok(text) = fs::read_to_string(root.join("docs/design/ledger.md")) else {
        return (0, 0);
    };
    let mut promotions: BTreeMap<String, Vec<i64>> = BTreeMap::new();
    for line in text.lines() {
        let Some(rest) = line.strip_prefix("## ") else {
            continue;
        };
        let Some((slug, day)) = rest.split_once(" · ") else {
            continue;
        };
        if let Some(day) = date::day_number(day.trim()) {
            promotions
                .entry(slug.trim().to_owned())
                .or_default()
                .push(day);
        }
    }
    let total = promotions.len();
    let reworked = promotions
        .values()
        .filter(|days| {
            let mut days = (*days).clone();
            days.sort_unstable();
            days.windows(2).any(|pair| pair[1] - pair[0] <= 14)
        })
        .count();
    (reworked, total)
}

fn percent(part: usize, total: usize) -> f64 {
    if total == 0 {
        0.0
    } else {
        #[allow(clippy::cast_precision_loss)]
        let ratio = part as f64 * 100.0 / total as f64;
        ratio
    }
}

fn print_usage() {
    println!("usage: design metrics");
    println!("  prints compliance, gate capture, rework, and rule survival from repository data");
}
