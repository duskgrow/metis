//! Design run state: phases, artifacts, hashes, and resumability.

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

use super::{
    hash,
    json::{self, Value},
};

pub const BASELINE_STATES: [&str; 6] =
    ["default", "pending", "decided", "queue", "offline", "stale"];
pub const KNOWN_STATES: [&str; 9] = [
    "default",
    "pending",
    "decided",
    "queue",
    "offline",
    "stale",
    "review",
    "post-turn",
    "host-filter",
];

#[derive(Clone, Debug, PartialEq)]
pub struct Artifact {
    pub path: String,
    pub sha256: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct State {
    pub slug: String,
    pub phase: String,
    pub surface: String,
    pub kind: String,
    pub commit: String,
    pub required_states: Vec<String>,
    pub artifacts: Vec<(String, Artifact)>,
}

impl State {
    pub fn load(path: &Path) -> Result<Self, String> {
        let text =
            fs::read_to_string(path).map_err(|err| format!("read {}: {err}", path.display()))?;
        let value = json::parse(&text).map_err(|err| format!("parse {}: {err}", path.display()))?;
        Self::from_json(&value).map_err(|err| format!("{}: {err}", path.display()))
    }

    fn from_json(value: &Value) -> Result<Self, String> {
        let slug = required_str(value, "slug")?.to_owned();
        let phase = required_str(value, "phase")?.to_owned();
        let surface = required_str(value, "surface")?.to_owned();
        let kind = required_str(value, "kind")?.to_owned();
        let commit = required_str(value, "commit")?.to_owned();
        let required_states = value
            .get("required_states")
            .and_then(Value::as_array)
            .ok_or_else(|| "missing required_states array".to_owned())?
            .iter()
            .map(|state| {
                state
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| "required_states must contain strings".to_owned())
            })
            .collect::<Result<Vec<_>, _>>()?;
        let mut artifacts = Vec::new();
        if let Some(entries) = value.get("artifacts").and_then(Value::as_object) {
            for (name, artifact) in entries {
                let path = required_str(artifact, "path")?.to_owned();
                let sha256 = required_str(artifact, "sha256")?.to_owned();
                artifacts.push((name.clone(), Artifact { path, sha256 }));
            }
        }
        Ok(Self {
            slug,
            phase,
            surface,
            kind,
            commit,
            required_states,
            artifacts,
        })
    }

    pub fn write(&self, path: &Path) -> Result<(), String> {
        let mut artifacts = Vec::new();
        for (name, artifact) in &self.artifacts {
            artifacts.push((
                name.clone(),
                Value::Object(vec![
                    ("path".to_owned(), Value::String(artifact.path.clone())),
                    ("sha256".to_owned(), Value::String(artifact.sha256.clone())),
                ]),
            ));
        }
        let value = Value::Object(vec![
            ("schema".to_owned(), Value::Number("1".to_owned())),
            ("slug".to_owned(), Value::String(self.slug.clone())),
            ("phase".to_owned(), Value::String(self.phase.clone())),
            ("surface".to_owned(), Value::String(self.surface.clone())),
            ("kind".to_owned(), Value::String(self.kind.clone())),
            ("commit".to_owned(), Value::String(self.commit.clone())),
            (
                "required_states".to_owned(),
                Value::Array(
                    self.required_states
                        .iter()
                        .map(|state| Value::String(state.clone()))
                        .collect(),
                ),
            ),
            ("artifacts".to_owned(), Value::Object(artifacts)),
        ]);
        let text = json::to_string(&value) + "\n";
        fs::write(path, text).map_err(|err| format!("write {}: {err}", path.display()))
    }

    pub fn artifact(&self, name: &str) -> Option<&Artifact> {
        self.artifacts
            .iter()
            .find_map(|(key, artifact)| (key == name).then_some(artifact))
    }

    pub fn set_artifact(&mut self, name: &str, artifact: Artifact) {
        self.artifacts.retain(|(key, _)| key != name);
        self.artifacts.push((name.to_owned(), artifact));
    }

    pub fn remove_artifact(&mut self, name: &str) {
        self.artifacts.retain(|(key, _)| key != name);
    }
}

fn required_str<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("missing string field {key:?}"))
}

pub fn workspace_root() -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let root = root.canonicalize().unwrap_or(root);
    strip_verbatim_prefix(root)
}

fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            if let Some(rest) = rest.strip_prefix("UNC\\") {
                return PathBuf::from(format!(r"\\{rest}"));
            }
            return PathBuf::from(rest);
        }
    }
    path
}

pub fn runs_dir(root: &Path) -> PathBuf {
    root.join("target").join("design").join("runs")
}

pub fn baseline_dir(root: &Path) -> PathBuf {
    root.join("target").join("design").join("baseline")
}

pub fn run_dir(root: &Path, slug: &str) -> PathBuf {
    runs_dir(root).join(slug)
}

pub fn validate_slug(slug: &str) -> Result<(), String> {
    if slug.is_empty() {
        return Err("run slug is empty".to_owned());
    }
    if !slug.chars().all(|character| {
        character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-'
    }) {
        return Err(format!(
            "invalid run slug {slug:?}; use lowercase letters, digits, and hyphens"
        ));
    }
    Ok(())
}

pub fn resolve_run(root: &Path, requested: Option<&str>) -> Result<String, String> {
    let dir = runs_dir(root);
    if let Some(slug) = requested {
        validate_slug(slug)?;
        if !run_dir(root, slug).is_dir() {
            return Err(format!(
                "missing: run {slug:?} at {}\nrun: cargo run -q -p xtask -- design new {slug} --surface workbench --kind pattern",
                run_dir(root, slug).display()
            ));
        }
        return Ok(slug.to_owned());
    }
    let mut runs = Vec::new();
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                runs.push(entry.file_name().to_string_lossy().into_owned());
            }
        }
    }
    runs.sort();
    match runs.as_slice() {
        [] => Err(format!(
            "missing: no design run under {}\nrun: cargo run -q -p xtask -- design new <slug> --surface workbench --kind pattern",
            dir.display()
        )),
        [slug] => Ok(slug.clone()),
        _ => Err(format!(
            "missing: multiple design runs; pass --run\nrun: cargo run -q -p xtask -- design status --run <slug>\nnew: cargo run -q -p xtask -- design new <slug> --surface <surface> --kind pattern|local\nfound: {}",
            runs.join(", ")
        )),
    }
}

pub fn git_commit(root: &Path) -> String {
    Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(root)
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|commit| commit.trim().to_owned())
        .filter(|commit| !commit.is_empty())
        .unwrap_or_else(|| "unknown".to_owned())
}

pub fn required_states_for(kind: &str) -> Result<Vec<String>, String> {
    let states: &[&str] = match kind {
        "pattern" => &["pending", "decided", "stale", "offline"],
        "baseline" => &BASELINE_STATES,
        "local" => &["default"],
        other => {
            return Err(format!(
                "unknown run kind {other:?}; expected pattern, baseline, or local"
            ));
        }
    };
    Ok(states.iter().map(|state| (*state).to_owned()).collect())
}

pub fn is_known_state(state: &str) -> bool {
    KNOWN_STATES.contains(&state)
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    hash::sha256_file(path)
}
