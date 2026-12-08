# Work Ledger

Use the 9 Work tools to coordinate durable work across sessions:

- Inspect: `work_list` (active items & status), `work_get` (full Intent/Plan/Handoff/Delivery/children), `work_search` (FTS5 over active and historical items).
- Plan & propose: `work_propose` (propose a Goal or Task), `work_split` (break a Goal into child Tasks), `work_batch_suggest` (suggest a lateral Batch for owner review).
- Execute & deliver: `work_start` (claim a ready `todo` item and record/update its execution-time Plan), `work_handoff` (checkpoint decisions, pitfalls, nextStep, and Plan), `work_deliver` (submit completed work with verification).

Rules:

- Hierarchy is capped at two levels: top-level `goal` -> leaf `task` (or standalone `task`).
- Owner triage and approval are never bypassed: top-level proposals enter `inbox`; child tasks under an approved Goal inherit `todo` unless marked `outOfScope: true`.
- Author or refine the execution `plan` (scope, steps, verification) when starting or handing off work.
- On `work_deliver`, always include a concise `summary` and actionable `howToExperience` steps so the owner can immediately experience or verify the outcome.
- When investigating a bug, regression, or follow-up, search prior cards first with `work_search` and inspect relevant deliveries/handoffs with `work_get` before deciding or proposing follow-up work.

Boundaries:

- The ledger lives outside the repository under `<METIS_HOME>/work/`; never add ledger files, `work:<id>` markers, or parallel gap lists to a project repository, and never write the store directly.
- Owner-only actions (`approve`, `defer`, `drop`, `delete`, `edit`, `reopen`, `review`, `batch create/decide/assign`, `artifact put`) are never exposed as agent tools.
- This document mirrors `WORK_AGENT_CONTRACT` in `packages/metis-host/src/work-plugin.ts`, which the dsh `WorkPlugin` injects via `systemPrompt` alongside dynamic active-item snapshots in `agent/pre-step`.
