# AGENTS.md

<!-- Freshness: Commands tracks root package.json; Skills tracks .agents/skills/. Last reviewed: 2026-12 -->

## Commands (`pnpm run` is the single entry point)

- Full local gate: `pnpm run ci` (non-short-circuiting summary across all local checks, including `lint` and `verify:ui`)
- Static checks: `pnpm run ci:checks` (`check:node`, `verify:contract`, `check:docs`, `check:secrets`; used by GitHub CI)
- Build & test: `pnpm run ci:workspace` (`build`, `typecheck`, `test`; used by GitHub CI)
- Local lint (included in `pnpm run ci`, excluded from GitHub CI): `pnpm run lint` (Desktop renderer `react-hooks/rules-of-hooks`)
- Local UI smoke (included in `pnpm run ci`, excluded from GitHub CI): `pnpm run verify:ui` (multi-fixture matrix incl. `hydrating`)
- Live smoke (opt-in): `pnpm run smoke:server` / `pnpm run smoke:desktop`
- Agy ACP probe (opt-in, Tier 0 zero-quota by default; `--live` uses minimal quota): `pnpm run probe:agy`
- Commit check: `printf '%s\n\n%s\n' "$TITLE" "$BODY" | pnpm run check:commit -- -`

## Hard Boundaries

- **Version SSOTs**: `.node-version` (Node.js), root `package.json` `packageManager` (pnpm), and `pnpm-workspace.yaml` `catalog:` (shared deps & upstream runtime). Never duplicate version pins in prose or scripts, and never hand-edit `pnpm-lock.yaml`.
- **Runtime adapter isolation**: Never import `@deepseek-ai/dsh*` internals outside `packages/dsh-adapter` (ADR 0002; checked by `verify:contract`).
- **Node 24 strip-types compatibility**: `tsconfig.base.json` sets `erasableSyntaxOnly: true` — do not use TS parameter properties (`constructor(private readonly x: T)`), `enum`, or `namespace`.
- **Single state root**: Persistent host/client state lives exclusively under `METIS_HOME` (default `~/.metis`, ADR 0006). Tests and dev runs must use an isolated `METIS_HOME`.
- **Windows NTFS junction safety**: Never run raw `rmSync(dir, { recursive: true })` on profile/temp directories that may contain `node_modules/@metis/*` junctions — always call `unlinkMetisProfileLinks()` or `safeRemoveTree()` (`scripts/safe-rm.mjs`).
- **Thin CI workflows**: Keep `.github/workflows/*.yml` thin; put repeatable logic in `package.json` / `scripts/`.
- **PR & release boundary**: Never merge PRs, push release tags, publish packages, force-push shared history, or add AI-attribution trailers (`Co-Authored-By`, `Generated-with`).

## Skills (`.agents/skills/`)

- `doc-maintenance` — keep docs canonical, framed around Metis as an independent product suite, and free of drift
- `review` — pre-commit / pre-PR sweep combining diff hygiene, adversarial code review, security, and verification honesty
- `ui-design` — proportional UI/UX process for Metis surfaces (Desktop, TUI, Mobile) grounded in `docs/design/guide.md`

## Conventions

- Inject clocks, randomness, network clients, and filesystem paths as parameters so unit tests stay deterministic.
- Commit format: `type(scope): pure-ASCII English subject` (≤ 100 chars, no trailing period); body may be Chinese or English (`scripts/check-commit.mjs`).
- Product docs live in Chinese and frame **Metis** as a standalone multi-host product suite. Update affected docs in the same change as behavior changes and pass `pnpm run check:docs`.
- Ask before introducing new third-party dependencies or changing `.github/` workflows and external security boundaries.
