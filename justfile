# The task layer: the single implementation site for every repeatable piece of
# automation in this repository. Local development, git hooks
# (.pre-commit-config.yaml) and CI (.github/workflows/) are all just callers.
# Rules: no version numbers here (reference the SSOT of the layer below); no
# bashisms or duplicated arguments in recipes — each tool's parameters live in
# that tool's own config file.

[windows]
set shell := ["powershell.exe", "-NoLogo", "-Command"]

export RUSTDOCFLAGS := "-D warnings"

# List all commands (just --list is living documentation)
default:
    @just --list

# Manual hook install for non-Nix shells — inside the devShell this happens
# automatically on entry (git cannot ship hooks with a clone). `--force`
# because prek owns every hook here: stale `<hook>.legacy` copies are removed
# instead of keeping the shim in migration mode.
setup:
    prek install --force --hook-type pre-commit --hook-type commit-msg

# In CI the pre-commit framework fails the job if files were modified by this
# (see the quality-gate job), so the check-mode twin is only exercised there.

# Install the locked JavaScript toolchain dependencies. Shared by lint/test/deny;
# just executes this dependency only once for a multi-recipe invocation.
_js-install:
    node scripts/check-node-version.mjs
    pnpm install --frozen-lockfile

# Build the dsh host plugin so Rust runtime tests never rely on test-js side effects.
_js-host-build: _js-install
    pnpm --filter @metis/dsh-host build

# Format Rust (rustfmt) and Markdown/TOML/TypeScript (dprint; config: dprint.json) — write mode
fmt:
    cargo fmt --all
    dprint fmt

# Verify formatting for Rust and dprint-managed files
check-fmt:
    cargo fmt --all -- --check
    dprint check

# The two ignored shellcheck codes are style hints from the dist-generated
# release.yml, which we must not hand-edit (drift check); accepted policy.
# No path argument: actionlint discovers .github/workflows/ itself, because
# the Windows shell (PowerShell) does not expand globs for native commands.
check-actions:
    actionlint -ignore 'SC2086' -ignore 'SC2129'

# Static xtask gates (agent docs + design rules/coverage/evidence index)
check-xtask-static: agent-check design-check design-lint design-coverage

# Typecheck JavaScript/TypeScript packages
lint-js: _js-install
    pnpm --filter @metis/dsh-host typecheck

# Run JavaScript/TypeScript package tests and standalone Node script unit tests
test-js: _js-install
    pnpm --filter @metis/dsh-host test
    node --test scripts/check-js-licenses.test.mjs
    node --test scripts/normalize-dependabot-pr.test.mjs
    node --test scripts/prune-production.test.mjs
    node --test scripts/run-steps.test.mjs

# Static Rust checks: normal binary, workspace clippy, and dev-only design probe
lint-rust:
    # --all-targets unifies dev-only GPUI features; check the normal binary too.
    cargo check --bin metis
    cargo clippy --workspace --all-targets -- -D warnings
    # The design probe is dev-only; lint it so the capture path cannot rot.
    cargo clippy -p metis --features design-probe --all-targets -- -D warnings

# Run design-probe unit tests on Unix; Windows has no native capture backend.
[unix]
_test-design-probe:
    cargo nextest run -p metis --features design-probe --bin metis design_probe::tests

[windows]
_test-design-probe:
    @echo "Skipping design_probe::tests on Windows (no native capture backend)"

# Run all Rust test suites (builds the dsh host plugin first via _js-host-build)
test-rust: _js-host-build
    cargo nextest run --workspace --all-targets
    cargo nextest run -p metis --no-default-features --lib --test cli --test runtime --test work_cli
    just _test-design-probe
    cargo test --doc --workspace

# Static checks: Rust, Markdown/TOML/TypeScript/JavaScript, TS types and workflow YAML
lint: check-fmt lint-js check-actions lint-rust

# Tests: JavaScript/TypeScript and all Rust test suites
test: test-js test-rust

# Build a portable archive containing the headless Rust binary, Node.js, dsh and the Metis extension
headless-package: _js-install
    node scripts/package-headless.mjs

# Extract the latest headless archive and exercise Host, sessions and real Git without display libraries
headless-smoke: headless-package
    node scripts/smoke-headless.mjs

# Exercise a live provider end-to-end (opt-in; skips with usage instructions when unconfigured)
real-model-smoke: _js-host-build
    cargo nextest run -p metis --no-default-features --test runtime --run-ignored ignored-only --no-capture real_model_

# Exercise a real Editor through isolated Wayland, Fcitx5, cross-process clipboard and native pixels
native-editor-smoke:
    node scripts/smoke-native-editor.mjs

# Run the same native Editor acceptance in an Ubuntu 24.04 Docker environment
native-editor-smoke-ubuntu:
    node scripts/smoke-native-editor-ubuntu.mjs

# Run opt-in Workbench performance acceptance on the preregistered reference runner
perf-workbench:
    cargo nextest run --release -p metis --test workbench_performance --run-ignored all -j 1

# Build docs (rustdoc warnings are errors; RUSTDOCFLAGS injected at the top of this file)
doc:
    cargo doc --no-deps --workspace

# Dependency policy: advisories / licenses / duplicate versions / sources (see deny.toml).
# All warnings are errors except missing Cargo license metadata, which can be absent
# even when a crate ships an accepted LICENSE file. Unlicensed crates and disallowed
# file-detected licenses still fail. Staleness fuses reject expired advisory, skip
# and per-crate license exceptions.
deny: _js-install
    cargo deny check -A no-license-field -D warnings -D advisory-not-detected -D yanked-not-detected -D index-failure -D license-exception-not-encountered -D gather-failure -D unmatched-skip -D unnecessary-skip
    pnpm audit
    pnpm licenses list --json | node scripts/check-js-licenses.mjs

# .github/workflows/release.yml is generated by `dist generate` — never
# hand-edit it; this recipe is the drift check (also a CI job).

# Drift check: fail if generated release.yml diverges from dist-workspace.toml
dist-check:
    dist generate --mode ci --check

# Snapshot review: approve diffs one by one; CI is read-only and never auto-accepts
snapshot-review:
    cargo insta review

# Smoke check for agent-facing docs: SKILL.md frontmatter, size budgets, and
# pointer integrity (AGENTS.md / CLAUDE.md / .claude/skills). Std-only Rust in
# crates/xtask; runs on every platform `just ci` runs on.
agent-check:
    cargo run -q -p xtask -- agent-check

# Design gates: static rule lints, catalog/source coverage, and defect selftest.
# `design lint --deny-warnings` is the CI mode: a new bare pixel or mixed-script
# string blocks, while the existing baseline is pinned in
# docs/design/lint-allow.toml with an owner and an expiry. Run `design lint`
# without the flag for the advisory local view.
design-lint:
    cargo run -q -p xtask -- design lint --deny-warnings

design-coverage:
    cargo run -q -p xtask -- design coverage

# Committed visual evidence must be indexed and hash-consistent. The store is
# empty until PR-4; the command still runs so the gate is exercised.
design-check:
    cargo run -q -p xtask -- design check

# Apply the 12 defect fixtures in a throwaway worktree. Test-backed injections
# compile the metis test binary, so this is slower than the static gates; it is
# still pure CI (no GPU or display).
design-selftest:
    cargo run -q -p xtask -- design selftest

# Bump rust-toolchain.toml's channel to the latest stable release. The weekly
# toolchain-update workflow wraps this in a validated PR; requires curl.
toolchain-bump:
    cargo run -q -p xtask -- bump-toolchain

# Normalize a newly opened Dependabot PR body without overwriting later edits.
# The dependabot-pr.yml workflow is the CI caller (base checkout, gh + GH_TOKEN).
normalize-dependabot-pr:
    node scripts/normalize-dependabot-pr.mjs

# Secret scan of a PR's diff (added lines): token / private-key / .env shapes,
# hard fail. The pr-guard.yml workflow is the CI caller (needs gh + GH_TOKEN);
# `pr-guard --staged` is the local pre-commit half.
pr-guard pr="":
    cargo run -q -p xtask -- pr-guard {{ quote(pr) }}

# CI entry points (non-short-circuiting: run all listed phases and summarize at the end)
ci-checks:
    node scripts/run-steps.mjs check-fmt check-actions deny dist-check check-xtask-static

ci-js:
    node scripts/run-steps.mjs lint-js test-js

ci-rust:
    node scripts/run-steps.mjs lint-rust test-rust

ci-rust-linux:
    node scripts/run-steps.mjs lint-rust test-rust doc design-selftest

# Core local quality gate; CI splits this across ci-checks / ci-js / ci-rust*.
# Runs fast checks and JS first, then heavy Rust compilation, collecting all failures.
ci:
    node scripts/run-steps.mjs check-fmt check-actions lint-js test-js deny check-xtask-static lint-rust test-rust doc design-selftest

# Add an internal crate (unpublished by default; rules in CONTRIBUTING.md "Adding a crate")
new-crate name:
    cargo run -q -p xtask -- new-crate {{ quote(name) }}
