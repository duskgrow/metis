---
name: workbench-ui
description: "Use when designing, implementing, or reviewing Metis workbench UI/UX — layouts, components, themes, tokens, actions, interactions, states, or product-facing copy. Local changes need no design brief; new reusable or cross-surface semantics and interaction patterns use the design evidence loop. Not for headless-only work or isolated GPUI smoke tests without product UI."
---

# Workbench UI

Use this from the start of a workbench UI task, and again before review. The
goal is consistent daily decisions without turning every change into a design
project.

## 1. Classify the change

Ask: **does this introduce or change reusable or cross-surface user semantics,
or an interaction contract?**

| Level           | Examples                                                                                                         | Required process                                                                                                                                             |
| --------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Local**       | Fix an existing pattern; wire one action; add a one-off component or local state; use an existing semantic token | No design brief. Record the task, existing pattern, affected states, and validation in the PR.                                                               |
| **New pattern** | A shared component/pattern, navigation/layout, cross-surface action/state semantics, or a theme contract         | Use the design evidence loop in §2. Write at most a one-page brief; produce three real variants; stop for the maintainer's pick before final implementation. |

Existing ADR, semver, and release rules apply independently. A smoke example
becomes a New pattern only when it becomes the basis for a product pattern.

## 2. Start with the run state

Run these from the repo root. In a bare agent shell, prefix commands with
`direnv exec .` so the flake toolchain loads (AGENTS.md Environment).

```sh
cargo xtask design status
```

`status` prints `phase`, `next:`, and `why:`. For an existing run, follow the
printed `next:` (and any `then:`) lines; the tool refuses steps whose inputs are
missing. When `status` reports multiple runs, pass `--run <slug>` to inspect
one; exit 1 with `missing: multiple design runs` is expected, not a broken
tool. For a new task, create a run with `design new`.

With no run for your task, create one; §1 decides the kind (the command hint's
`--kind pattern` is only a default):

```sh
# New pattern
cargo xtask design new <slug> --surface workbench --kind pattern
# Local one-state check
cargo xtask design new <slug> --surface workbench --kind local
```

`workbench` is the default and the right label for workbench runs; use another
label only when the run targets a different surface. Name the run after the
surface root id (e.g. `approval-dock`, `tool-call`): `design pick` hashes the
largest element whose id contains `<slug>-`. Then fill
`target/design/runs/<slug>/brief.md` before capturing: write it in Chinese
(product docs are Chinese-first), answer only the applicable prompts, and keep
it short. The template already lists the required states; the first capture
records the authored hash.

- **Local** changes may skip the run and reuse the existing pattern and tests;
  create a Local run when you want a screenshot or bounds artifact.
- **New pattern** needs the brief, three dev-only variants that differ on at
  least two axes (layout / hierarchy / density / interaction), and a maintainer
  pick recorded with `cargo xtask design pick` before the losing directions are
  collapsed.
- `cargo xtask design capture` is Linux/WSL2 only; Windows and macOS exit 2 by
  design. Never fake a screenshot.
- A capture must produce two identical frames; a run is not captured until the
  tool says so.
- If you intentionally edit the brief after a capture, refresh its recorded
  hash with `cargo xtask design new <slug> --refresh-brief` and capture again.

## 3. Three hard rules

1. **No new direct GPUI dependency.** Component and base code goes through
   `gpui-kit` (ADR 0006); app code stays on the kit's surface.
2. **Semantic tokens are the SSOT.** Color, spacing, motion, and type come from
   the resolved tokens in `theme.rs`; components read `tokens.metis.*` or
   `tokens.projected.*`, not `cx.theme()` (TOK-01/03/04).
3. **Review is advice, not approval.** The maintainer owns the direction and
   the merge; an isolated reviewer's `review.json` is input, not a sign-off
   (PROC-04, ADR 0014).

## 4. Rule index

Start at [`docs/design/README.md`](../../../docs/design/README.md): it indexes
the rule catalog, source dispositions, checks, evidence, and ledger.

- Rules (SSOT): [`catalog.toml`](../../../docs/design/catalog.toml)
- Rule-to-check map: [`checks.toml`](../../../docs/design/checks.toml)
- Why articles: [tokens](../../../docs/design/rules/tokens.md),
  [layout](../../../docs/design/rules/layout.md),
  [states](../../../docs/design/rules/states.md),
  [copy](../../../docs/design/rules/copy.md)
- Experience SSOT: [`workbench-experience.md`](../../../docs/workbench-experience.md)
- Component contracts: [`workbench-component-contracts.md`](../../../docs/workbench-component-contracts.md)
- Decision: [ADR 0014](../../../docs/decisions/0014-adopt-design-evidence-loop.md),
  [ADR 0015](../../../docs/decisions/0015-approval-dock-pattern.md),
  [ADR 0016](../../../docs/decisions/0016-tool-call-card.md),
  [ADR 0017](../../../docs/decisions/0017-composer-height-policy.md)

Do not copy rule assertions into this skill, a brief, or a PR. Change the
catalog and its check instead; use `rule-maintenance` when the procedure itself
changes.

## 5. Finish

Before committing a code change, run `just ci`. `cargo xtask design metrics`
reports the four repository baselines (compliance, gate capture, rework, rule
survival); they are proxies, not per-PR telemetry. Co-evolve the experience
document, component contract, or ADR in the same change when the boundary
actually changes. Keep evidence current through `cargo xtask design promote`;
never hand-edit golden or the ledger.
