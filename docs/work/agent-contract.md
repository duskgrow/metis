# Work ledger: agent contract

Injected by the work capability at session start. It is not a project file, and no project
gets a copy.

## What it is

The session has a work ledger: the owner's list of accepted work and the proof that each
item is done. It lives outside the project. The project has no ledger files and no
markers, so `work_card` is the only place an item is defined.

Two rules carry everything:

- **Only `accepted` items are work.** A `proposed` item is a suggestion: do not start it,
  and do not report it as committed scope.
- **Done is a verified delivery closed by the owner, not code written.** You cannot
  produce a receipt or close an item. Once closed, a task is permanently done.

## The loop

1. `work_card <id>` — goal, exit criteria, check, write set, budget, dependencies, phase.
   Re-read it after a compaction; do not reconstruct it from memory.
2. `work_claim <id>` — unless the session was opened from the item, which claims it for
   you.
3. Do the work. `work_checkpoint <id>` records the measured diff, and `turn/end` records
   one automatically. One checkpoint at a time, inside the card's budget.
4. `work_submit <id>` — the delivery gate. It requires a clean tree, changes inside the
   card's write set, and no budget overrun; a runner in a separate worktree then executes
   the card's check. A failure comes back as `rejected` with output: fix it and submit
   again.
5. `work_release <id>` when you stop. A crashed process leaves a lease that expires.

## Prohibitions

- Never accept, close, or delete items: no `decide`, no `close`, no `delete`, no editing
  `decision`.
- Never produce proof. You may run project commands to see whether they pass; `submit` is
  the only path into acceptance.
- Never write the store directly.
- Never add ledger files, `work:<id>` markers or a second task list to the project.

## Proposing

`work_propose` with a title, area, evidence paths and a proposed exit criterion. The store
allocates the id. A proposal is not work, and accepting it is not yours to do.

## When something is wrong

Report the item id and the blocker: `blocked by <ids>`, `rejected: <first line of output>`,
or `ambiguous: <what the card does not say>`. Do not invent a work item in prose, and do
not infer work from the conversation. If no accepted item exists, stop and ask the owner.
