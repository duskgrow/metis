//! Embed the build commit SHA (`METIS_BUILD_SHA`) at compile time.
//!
//! Prefers an explicit `METIS_BUILD_SHA` environment variable (trimmed,
//! single-line), otherwise falls back to `git rev-parse --short=12 HEAD`, and
//! finally `"unknown"` when Git metadata is unavailable (such as tarball or
//! crates.io source builds).

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

const UNKNOWN_BUILD_SHA: &str = "unknown";
const MAX_BUILD_SHA_BYTES: usize = 64;

fn sanitize_build_sha(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_BUILD_SHA_BYTES {
        return None;
    }
    if !trimmed
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'+' | b'_'))
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn find_git_dir(manifest_dir: &Path) -> Option<PathBuf> {
    for ancestor in manifest_dir.ancestors() {
        let dot_git = ancestor.join(".git");
        if dot_git.is_dir() {
            return Some(dot_git);
        }
        if dot_git.is_file() {
            let contents = fs::read_to_string(&dot_git).ok()?;
            let gitdir = contents.trim().strip_prefix("gitdir:")?.trim();
            if gitdir.is_empty() {
                return None;
            }
            let candidate = Path::new(gitdir);
            return Some(if candidate.is_absolute() {
                candidate.to_path_buf()
            } else {
                ancestor.join(candidate)
            });
        }
    }
    None
}

fn resolve_git_common_dir(git_dir: &Path) -> PathBuf {
    let commondir_file = git_dir.join("commondir");
    let Ok(contents) = fs::read_to_string(&commondir_file) else {
        return git_dir.to_path_buf();
    };
    let trimmed = contents.trim();
    if trimmed.is_empty() {
        return git_dir.to_path_buf();
    }
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        git_dir.join(candidate)
    }
}

fn emit_git_rerun_directives(git_dir: &Path) {
    let head = git_dir.join("HEAD");
    if !head.is_file() {
        return;
    }
    println!("cargo:rerun-if-changed={}", head.display());

    let commondir_file = git_dir.join("commondir");
    if commondir_file.is_file() {
        println!("cargo:rerun-if-changed={}", commondir_file.display());
    }
    let common_dir = resolve_git_common_dir(git_dir);

    if let Ok(head_contents) = fs::read_to_string(&head)
        && let Some(reference) = head_contents.trim().strip_prefix("ref:")
    {
        let reference = reference.trim();
        if !reference.is_empty() {
            let ref_path = git_dir.join(reference);
            let common_ref_path = common_dir.join(reference);
            if ref_path.is_file() {
                println!("cargo:rerun-if-changed={}", ref_path.display());
            } else if common_ref_path != ref_path && common_ref_path.is_file() {
                println!("cargo:rerun-if-changed={}", common_ref_path.display());
            }

            let packed_refs = git_dir.join("packed-refs");
            if packed_refs.is_file() {
                println!("cargo:rerun-if-changed={}", packed_refs.display());
            }
            let common_packed_refs = common_dir.join("packed-refs");
            if common_packed_refs != packed_refs && common_packed_refs.is_file() {
                println!("cargo:rerun-if-changed={}", common_packed_refs.display());
            }
        }
    }
}

fn resolve_git_sha(manifest_dir: &Path) -> Option<String> {
    let output = Command::new("git")
        .args(["rev-parse", "--short=12", "HEAD"])
        .current_dir(manifest_dir)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8(output.stdout).ok()?;
    sanitize_build_sha(&stdout)
}

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=METIS_BUILD_SHA");

    let manifest_dir = env::var_os("CARGO_MANIFEST_DIR").map(PathBuf::from);
    if let Some(dir) = manifest_dir.as_deref()
        && let Some(git_dir) = find_git_dir(dir)
    {
        emit_git_rerun_directives(&git_dir);
    }

    let build_sha = env::var("METIS_BUILD_SHA")
        .ok()
        .and_then(|value| sanitize_build_sha(&value))
        .or_else(|| manifest_dir.as_deref().and_then(resolve_git_sha))
        .unwrap_or_else(|| UNKNOWN_BUILD_SHA.to_owned());

    println!("cargo:rustc-env=METIS_BUILD_SHA={build_sha}");
}
