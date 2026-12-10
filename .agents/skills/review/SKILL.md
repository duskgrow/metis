---
name: review
description: "Use before committing, before opening a PR, or when reviewing a diff. Combines mechanical diff/secret/gate checks with a fresh-eyes judgment pass over correctness, architecture boundaries, security, and test power."
---

# Code & PR review

## 1. Machine gates first

Run `pnpm run ci` (and `pnpm run smoke:server` / `pnpm run smoke:desktop` when touching runtime boot or Desktop supervision). Never report green without actually running the checks.

## 2. Mechanical hygiene

- Read the entire diff. Remove unrelated drive-by edits, debug prints, and dead code.
- Confirm no real secrets, private keys, or tokens entered code, tests, or docs (`pnpm run check:secrets`). Intentional doc examples require `pr-guard:allow`.
- Confirm commits/PR titles pass `pnpm run check:commit -- -` (English Conventional Commit header, optional Chinese/English body, no leftover HTML template comments or AI trailers).

## 3. Judgment pass (delegate to a fresh subagent on non-trivial diffs)

Evaluate the resulting code — not just the diff hunks — along five axes:

1. **Correctness & platform safety**: edge cases, error paths, cleanup on failure, Windows NTFS junction & path handling.
2. **Architecture boundaries**: respects `packages/dsh-adapter` boundary, `METIS_HOME` single state root, and ingress-agnostic Hub design.
3. **Security**: input validation at boundaries, Ed25519 signature/nonce/revocation checks, cookie scoping, and explicit human approval for new dependencies or `.github/` changes.
4. **Simplicity & unbounded growth**: flag unnecessary abstractions, duplicated sources of truth, or unbounded in-memory caches/logs.
5. **Test power & doc sync**: tests live at the lowest layer that catches regressions and would fail if the behavior broke; affected docs updated in the same change.

Classify findings as **Critical** (must fix), **Required** (fix before landing), or **Nit** (optional).
