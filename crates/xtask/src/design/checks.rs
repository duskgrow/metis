//! `checks.toml` and `lint-allow.toml`: the implementation map and its exceptions.

use std::{fs, path::Path};

use super::{
    catalog::design_path,
    date::validate_iso,
    toml::{self, Table},
};

pub const CHECKS: &str = "docs/design/checks.toml";
pub const LINT_ALLOW: &str = "docs/design/lint-allow.toml";

#[derive(Clone, Debug)]
pub struct Check {
    pub id: String,
    pub kind: String,
    pub impl_path: Option<String>,
    pub name: Option<String>,
    pub command: Option<String>,
    pub pending: Option<String>,
    pub reason: Option<String>,
    pub rule: Option<String>,
}

impl Check {
    pub fn is_pending(&self) -> bool {
        self.pending.is_some()
    }
}

#[derive(Clone, Debug, Default)]
pub struct Checks {
    pub checks: Vec<Check>,
}

impl Checks {
    pub fn load(root: &Path) -> Result<Self, String> {
        let document = load_document(root, CHECKS)?;
        let mut checks = Vec::new();
        for table in &document.tables {
            let Some(id) = table.path.get(1) else {
                continue;
            };
            if table.path.first().map(String::as_str) != Some("checks") {
                continue;
            }
            let label = format!("{CHECKS}: [checks.{id:?}]");
            let kind = table
                .string("kind")
                .ok_or_else(|| format!("{label}: missing string field \"kind\""))?;
            if !matches!(kind, "lint" | "test" | "capture" | "golden" | "ci") {
                return Err(format!(
                    "{label}: unknown kind {kind:?}; expected lint, test, capture, golden, or ci"
                ));
            }
            checks.push(Check {
                id: id.clone(),
                kind: kind.to_owned(),
                impl_path: table.string("impl").map(str::to_owned),
                name: table.string("name").map(str::to_owned),
                command: table.string("command").map(str::to_owned),
                pending: table.string("pending").map(str::to_owned),
                reason: table.string("reason").map(str::to_owned),
                rule: table.string("rule").map(str::to_owned),
            });
        }
        Ok(Self { checks })
    }

    pub fn check(&self, id: &str) -> Option<&Check> {
        self.checks.iter().find(|check| check.id == id)
    }
}

#[derive(Clone, Debug)]
pub struct AllowEntry {
    pub rule: String,
    pub file: String,
    pub owner: String,
    pub expires: String,
    pub reason: String,
    pub matches: Vec<String>,
    pub used: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Allowlist {
    pub entries: Vec<AllowEntry>,
}

impl Allowlist {
    pub fn load(root: &Path) -> Result<Self, String> {
        let path = design_path(root, LINT_ALLOW);
        if !path.is_file() {
            return Ok(Self::default());
        }
        let document = load_document(root, LINT_ALLOW)?;
        let mut entries = Vec::new();
        for (index, table) in document.tables_named("allow").enumerate() {
            let label = format!("{LINT_ALLOW}: [[allow]] #{}", index + 1);
            entries.push(AllowEntry {
                rule: required(table, "rule", &label)?,
                file: required(table, "file", &label)?,
                owner: required(table, "owner", &label)?,
                expires: required(table, "expires", &label)?,
                reason: required(table, "reason", &label)?,
                matches: table.strings("match").unwrap_or_default(),
                used: false,
            });
        }
        Ok(Self { entries })
    }

    /// Validate structure and expiry. Expired entries are errors even when they
    /// still match a hit, so an exception cannot silently become permanent.
    pub fn validate(&self, today: &str, rule_ids: &[String]) -> Vec<String> {
        let mut errors = Vec::new();
        for entry in &self.entries {
            if entry.owner.trim().is_empty() {
                errors.push(format!(
                    "allowlist: {} {} has an empty owner",
                    entry.rule, entry.file
                ));
            }
            if entry.reason.trim().is_empty() {
                errors.push(format!(
                    "allowlist: {} {} has an empty reason",
                    entry.rule, entry.file
                ));
            }
            if entry.matches.is_empty() {
                errors.push(format!(
                    "allowlist: {} {} has no match patterns",
                    entry.rule, entry.file
                ));
            }
            if let Err(error) = validate_iso(&entry.expires) {
                errors.push(format!(
                    "allowlist: {} {} has {error}",
                    entry.rule, entry.file
                ));
            } else if entry.expires.as_str() < today {
                errors.push(format!(
                    "allowlist: {} {} expired on {} (today {today})",
                    entry.rule, entry.file, entry.expires
                ));
            }
            if !rule_ids.iter().any(|id| id == &entry.rule) {
                errors.push(format!(
                    "allowlist: {} {} references an unknown rule",
                    entry.rule, entry.file
                ));
            }
        }
        errors
    }

    pub fn matches(&self, rule: &str, file: &str, line: &str) -> bool {
        self.entries.iter().any(|entry| {
            entry.rule == rule
                && entry.file == file
                && entry
                    .matches
                    .iter()
                    .any(|pattern| line.contains(pattern.as_str()))
        })
    }

    pub fn mark_used(&mut self, rule: &str, file: &str, line: &str) {
        for entry in &mut self.entries {
            if entry.rule == rule
                && entry.file == file
                && entry
                    .matches
                    .iter()
                    .any(|pattern| line.contains(pattern.as_str()))
            {
                entry.used = true;
            }
        }
    }

    pub fn stale(&self) -> Vec<String> {
        self.entries
            .iter()
            .filter(|entry| !entry.used)
            .map(|entry| {
                format!(
                    "allowlist: {} {} entry never matched a hit; remove it or update the pattern",
                    entry.rule, entry.file
                )
            })
            .collect()
    }
}

fn load_document(root: &Path, relative: &str) -> Result<toml::Document, String> {
    let path = design_path(root, relative);
    let text =
        fs::read_to_string(&path).map_err(|err| format!("read {}: {err}", path.display()))?;
    toml::parse(&text).map_err(|err| format!("{}: {err}", path.display()))
}

fn required(table: &Table, key: &str, label: &str) -> Result<String, String> {
    table
        .string(key)
        .map(str::to_owned)
        .ok_or_else(|| format!("{label}: missing string field {key:?}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expiry_is_lexicographic_after_validation() {
        assert!(validate_iso("2027-01-31").is_ok());
        assert!("2027-01-31" > "2026-11-29");
        let today = crate::design::date::today_iso();
        assert!(validate_iso(&today).is_ok());
    }

    fn entry(expires: &str, used: bool) -> Allowlist {
        Allowlist {
            entries: vec![AllowEntry {
                rule: "TOK-01".to_owned(),
                file: "x.rs".to_owned(),
                owner: "owner".to_owned(),
                expires: expires.to_owned(),
                reason: "baseline".to_owned(),
                matches: vec!["rgb(".to_owned()],
                used,
            }],
        }
    }

    #[test]
    fn expired_entries_fail() {
        let errors = entry("2020-01-01", false).validate("2026-11-29", &["TOK-01".to_owned()]);
        assert!(errors.iter().any(|error| error.contains("expired")));
    }

    #[test]
    fn stale_entries_fail_until_matched() {
        let mut allowlist = entry("2030-01-01", false);
        assert!(
            allowlist
                .stale()
                .iter()
                .any(|error| error.contains("never matched"))
        );
        assert!(allowlist.matches("TOK-01", "x.rs", "let c = rgb(0x123456);"));
        allowlist.mark_used("TOK-01", "x.rs", "let c = rgb(0x123456);");
        assert_eq!(allowlist.stale(), Vec::<String>::new());
    }
}
