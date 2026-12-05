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

# Format Rust (rustfmt) and Markdown/TOML/TypeScript (dprint; config: dprint.json) — write mode
fmt:
    cargo fmt --all
    dprint fmt

# The two ignored shellcheck codes are style hints from the dist-generated
# release.yml, which we must not hand-edit (drift check); accepted policy.
# No path argument: actionlint discovers .github/workflows/ itself, because
# the Windows shell (PowerShell) does not expand globs for native commands.

# Static checks: Rust, Markdown/TOML/TypeScript/JavaScript, TS types and workflow YAML
lint: _js-install
    cargo fmt --all -- --check
    dprint check
    # --all-targets unifies dev-only GPUI features; check the normal binary too.
    cargo check --bin metis
    cargo clippy --workspace --all-targets -- -D warnings
    # The design probe is dev-only; lint it so the capture path cannot rot.
    cargo clippy -p metis --features design-probe --all-targets -- -D warnings
    pnpm --filter @metis/work typecheck
    pnpm --filter @metis/dsh-host typecheck
    actionlint -ignore 'SC2086' -ignore 'SC2129'

# Tests: compile the plugin before Rust's runtime tests, then run all Rust and JavaScript checks
test: _js-install
    pnpm --filter @metis/work build
    pnpm --filter @metis/work test
    pnpm --filter @metis/dsh-host test
    node --test scripts/check-js-licenses.test.mjs
    node --test scripts/normalize-dependabot-pr.test.mjs
    node --test scripts/prune-production.test.mjs
    cargo nextest run --workspace --all-targets
    cargo nextest run -p metis --no-default-features --test cli
    cargo test --doc --workspace

# Build a portable archive containing the headless Rust binary, Node.js, dsh and the Metis extension
headless-package: _js-install
    node scripts/package-headless.mjs

# Extract the latest headless archive and exercise Host, sessions and real Git without display libraries
headless-smoke: headless-package
    node scripts/smoke-headless.mjs

# Exercise the fixed METIS_HOME layout, shared Host ownership and durable reuse
host-state-smoke: _js-install
    pnpm --filter @metis/dsh-host build
    cargo nextest run -p metis --no-default-features --lib headless::tests
    cargo nextest run -p metis --no-default-features --test runtime host_state

# Exercise Linux user-service behavior and CLI termination without invoking systemctl
host-service-smoke:
    cargo nextest run -p metis --no-default-features --bin metis service::tests
    cargo nextest run -p metis --no-default-features --bin metis host_service_

# Exercise service/private ownership, authenticated stop, concurrent starts and crash recovery
host-daemon-smoke: host-state-smoke
    cargo nextest run -p metis --no-default-features --test runtime host_daemon

# Exercise authenticated desktop attach, private fallback, shared windows and single-instance forwarding
host-attach-smoke: host-daemon-smoke
    cargo nextest run -p metis --no-default-features --lib session_transport::host_discovery::tests
    cargo nextest run -p metis --no-default-features --test runtime host_attach

# Exercise Host protocol compatibility, actionable errors and metadata recovery
host-version-smoke: _js-install
    pnpm --filter @metis/dsh-host test
    cargo nextest run -p metis --no-default-features --lib runtime::tests::host_ready
    cargo nextest run -p metis --no-default-features --lib runtime::tests::host_reader
    cargo nextest run -p metis --no-default-features --lib headless::tests::connection_file
    cargo nextest run -p metis --no-default-features --lib session_transport::host_discovery::tests
    cargo nextest run -p metis --no-default-features --test runtime host_version_

# Exercise local Host security boundaries: loopback, auth/control, 0600/symlink fail-closed, project root, and secret redaction
host-security-smoke: _js-install
    pnpm --filter @metis/dsh-host test
    cargo nextest run -p metis --no-default-features --lib host_security_
    cargo nextest run -p metis --no-default-features --test runtime host_security_
    cargo nextest run -p metis --no-default-features --test cli host_command_serves_git_and_stops_gracefully

# Exercise durable Session history, private/service handoff, restart recovery, desktop re-attach, pagination and METIS_HOME isolation
host-history-smoke: _js-install
    pnpm --filter @metis/dsh-host build
    cargo nextest run -p metis --no-default-features --lib session_transport::tests::host_history_
    cargo nextest run -p metis --no-default-features --test runtime host_history_

# Exercise multi-provider model configuration, hot-reload, persistence across private/service Hosts, and secret protection
provider-config-smoke: _js-install
    pnpm --filter @metis/dsh-host test
    cargo nextest run -p metis --no-default-features --lib client::tests::provider_config_
    cargo nextest run -p metis --no-default-features --test runtime provider_config_

# Exercise Host-level settings/credentials/provider RPCs, conflict/offline/readonly passthrough, and multi-bridge ModelCatalog hot refresh
provider-bridge-smoke: _js-install
    pnpm --filter @metis/dsh-host build
    cargo build -p metis --bin metis
    cargo nextest run -p metis --no-default-features --lib session_transport::tests::provider_bridge_
    cargo nextest run -p metis --bin metis provider_bridge_

# Exercise Models & Providers settings UI: generic schema engine, secret/undo hardening, focus/Escape restoration, design-probe password redaction, and real-Host CRUD/hot-refresh
models-settings-smoke: _js-install
    pnpm --filter @metis/dsh-host build
    cargo build -p metis --bin metis
    cargo nextest run -p metis --features design-probe --bin metis design_probe::tests::models_settings_
    cargo nextest run -p metis --bin metis models_settings_

# Exercise a live provider end-to-end (opt-in; skips with usage instructions when unconfigured)
real-model-smoke: _js-install
    pnpm --filter @metis/dsh-host build
    cargo nextest run -p metis --no-default-features --test runtime --run-ignored ignored-only --no-capture real_model_

# Exercise provider-grouped model selector, unavailable default fallback, failure surfacing, and design lint
model-selector-smoke:
    cargo nextest run -p metis --lib client::tests::model_catalog_
    cargo nextest run -p metis --bin metis workbench::session::host_bridge::tests session_menu_keyboard_maps_checked_submenus_and_model_default_effort model_selector_ unavailable_model_disables_send_instead_of_preserving_a_fake_capability
    cargo nextest run -p metis --test workbench_popups workbench_popups_model_effort_menu_maps_checked_submenus_keyboard_and_focus
    cargo run -q -p xtask -- design lint --deny-warnings

# Run the full Host acceptance pipeline, then verify forwarded cwd, shared Host
# ownership and close cleanup together with the HostAccess state regressions.
desktop-single-instance-smoke: host-attach-smoke
    cargo nextest run -p metis --bin metis desktop_forwarded_project_path
    cargo nextest run -p metis --bin metis forwarded_window_is_rejected_after_gpui_last_window_close
    cargo nextest run -p metis --bin metis workbench::session::host_access_tests
    cargo nextest run -p metis --bin metis real_host_access_aggregates_sessions_and_recovers
    cargo nextest run -p metis --bin metis cold_start_failure_stays_offline_and_retains_the_stable_home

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

# Quarterly source, disposition, and rule-survival audit. Offline and read-only
# by default; `--refresh` asks external Git sources for their current HEAD and
# reports unreachable ones without invalidating their rules. Not part of `ci`:
# its findings need a human decision, not a red build.
design-audit:
    cargo run -q -p xtask -- design audit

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

# Core local quality gate; CI adds platform and hosting checks. The template
# repository additionally runs bootstrap smoke. pr-preflight also runs dist-check.
ci: lint test doc deny agent-check design-check design-lint design-coverage design-selftest
    @echo "just ci: all green ✅"

# Add an internal crate (unpublished by default; rules in CONTRIBUTING.md "Adding a crate")
new-crate name:
    cargo run -q -p xtask -- new-crate {{ quote(name) }}

# Work ledger: reference client over the host-side store (rules: docs/work/README.md).
# The agent contract is the dsh tools, and the store lives outside the repository, so
# none of this is a project quality gate. Only `accepted` items are work.
_work-build: _js-install
    pnpm --filter @metis/work build

work-inbox: _work-build
    node packages/metis-work/lib/cli.js inbox

work-card id: _work-build
    node packages/metis-work/lib/cli.js card {{ quote(id) }}

work-status: _work-build
    node packages/metis-work/lib/cli.js status

work-check: _work-build
    node packages/metis-work/lib/cli.js check

work-test: _work-build
    pnpm --filter @metis/work test

work-brief: _work-build
    node packages/metis-work/lib/cli.js brief

work-init: _work-build
    node packages/metis-work/lib/cli.js init

work-submit id artifact="": _work-build
    node packages/metis-work/lib/cli.js submit {{ quote(id) }}{{ if artifact == "" { "" } else { " --artifact " + quote(artifact) } }}

work-close id ref="" note="": _work-build
    node packages/metis-work/lib/cli.js close {{ quote(id) }}{{ if ref == "" { "" } else { " --ref " + quote(ref) } }}{{ if note == "" { "" } else { " --note " + quote(note) } }} --owner

work-delete id: _work-build
    node packages/metis-work/lib/cli.js delete {{ quote(id) }} --owner

work-propose title area: _work-build
    node packages/metis-work/lib/cli.js propose --title {{ quote(title) }} --area {{ quote(area) }}

work-claim id actor="agent": _work-build
    node packages/metis-work/lib/cli.js claim {{ quote(id) }} --actor {{ quote(actor) }}

work-checkpoint id demo="" note="": _work-build
    node packages/metis-work/lib/cli.js checkpoint {{ quote(id) }} --demo {{ quote(demo) }} --note {{ quote(note) }}

work-release id: _work-build
    node packages/metis-work/lib/cli.js release {{ quote(id) }}

work-decide id decision reason="": _work-build
    node packages/metis-work/lib/cli.js decide {{ quote(id) }} {{ quote(decision) }} {{ quote(reason) }} --owner
