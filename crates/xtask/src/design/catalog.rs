//! The rule catalog, its source sections, and their dispositions.

use std::{
    fs,
    path::{Path, PathBuf},
};

use super::toml::{self, Table};

pub const CATALOG: &str = "docs/design/catalog.toml";
pub const DISPOSITIONS: &str = "docs/design/dispositions.toml";
pub const SOURCES: &str = "docs/design/sources.lock.toml";

#[derive(Clone, Debug)]
pub struct Rule {
    pub id: String,
    pub title: String,
    pub assertion: String,
    pub layer: String,
    pub enforced_by: String,
    pub review_checkpoint: Option<String>,
    pub severity: String,
    pub source: String,
}

#[derive(Clone, Debug)]
pub struct Source {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub sections: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct Disposition {
    pub source: String,
    pub section: String,
    pub verdict: String,
    pub why: Option<String>,
    pub rules: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub struct Catalog {
    pub max_rules: usize,
    pub rules: Vec<Rule>,
}

impl Catalog {
    pub fn load(root: &Path) -> Result<Self, String> {
        let document = load_document(root, CATALOG)?;
        let max_rules = document
            .table("meta")
            .and_then(|meta| meta.integer("max_rules"))
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(40);
        let mut rules = Vec::new();
        for (index, table) in document.tables_named("rule").enumerate() {
            let label = format!("{CATALOG}: [[rule]] #{}", index + 1);
            rules.push(Rule {
                id: required(table, "id", &label)?,
                title: required(table, "title", &label)?,
                assertion: required(table, "assertion", &label)?,
                layer: required(table, "layer", &label)?,
                enforced_by: required(table, "enforced_by", &label)?,
                review_checkpoint: table.string("review_checkpoint").map(str::to_owned),
                severity: required(table, "severity", &label)?,
                source: required(table, "source", &label)?,
            });
        }
        Ok(Self { max_rules, rules })
    }

    pub fn rule(&self, id: &str) -> Option<&Rule> {
        self.rules.iter().find(|rule| rule.id == id)
    }
}

#[derive(Clone, Debug, Default)]
pub struct Sources {
    pub sources: Vec<Source>,
    pub dispositions: Vec<Disposition>,
}

impl Sources {
    pub fn load(root: &Path) -> Result<Self, String> {
        let source_document = load_document(root, SOURCES)?;
        let mut sources = Vec::new();
        for (index, table) in source_document.tables_named("source").enumerate() {
            let label = format!("{SOURCES}: [[source]] #{}", index + 1);
            sources.push(Source {
                id: required(table, "id", &label)?,
                title: required(table, "title", &label)?,
                kind: required(table, "kind", &label)?,
                sections: table.strings("sections").unwrap_or_default(),
            });
        }
        let disposition_document = load_document(root, DISPOSITIONS)?;
        let mut dispositions = Vec::new();
        for (index, table) in disposition_document.tables_named("disposition").enumerate() {
            let label = format!("{DISPOSITIONS}: [[disposition]] #{}", index + 1);
            dispositions.push(Disposition {
                source: required(table, "source", &label)?,
                section: required(table, "section", &label)?,
                verdict: required(table, "verdict", &label)?,
                why: table.string("why").map(str::to_owned),
                rules: table.strings("rules").unwrap_or_default(),
            });
        }
        Ok(Self {
            sources,
            dispositions,
        })
    }

    pub fn source(&self, id: &str) -> Option<&Source> {
        self.sources.iter().find(|source| source.id == id)
    }
}

pub fn design_path(root: &Path, relative: &str) -> PathBuf {
    root.join(relative)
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
