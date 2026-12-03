import { statSync } from "node:fs";
import { userInfo } from "node:os";
import { resolve } from "node:path";

import { readCycle } from "./cycle.js";
import { WorkError } from "./errors.js";
import { evaluate, withinWrites } from "./evaluate.js";
import { gitChangedFiles, gitDirtyPaths, gitHead } from "./git.js";
import { deleteItem, nextId, readItem, readItems, writeItem, writeItemDecision } from "./item.js";
import { checkHash, deleteReceipt, readReceipt, receiptPassed, runCheck, writeReceipt } from "./receipts.js";
import {
  appendEvent,
  type CheckpointOptions,
  claimItem,
  type ClaimOptions,
  readRuntime,
  recordCheckpoint,
  releaseItem,
  type ReleaseOptions,
} from "./runtime.js";
import { readConfig } from "./store.js";
import type {
  Checkpoint,
  CheckSpec,
  Claim,
  Closure,
  Decision,
  ItemView,
  Principal,
  Receipt,
  Runner,
  SubmitResult,
  WorkItem,
} from "./types.js";

export interface StoreActionOptions {
  readonly storeRoot?: string;
  readonly now?: Date;
}

export interface DecideOptions extends StoreActionOptions {
  readonly vocabularyAreas?: readonly string[];
  readonly vocabularySeverities?: readonly string[];
}

const DECISIONS: readonly Decision[] = [
  "proposed",
  "accepted",
  "deferred",
  "dropped",
];

export function decideWork(
  root: string,
  id: string,
  decision: Decision,
  reason?: string,
  options: DecideOptions = {},
): WorkItem {
  if (!DECISIONS.includes(decision)) {
    throw new WorkError(
      "work/invalid-item",
      `unknown decision: ${decision}`,
      { itemId: id },
    );
  }
  const config = readConfig(root, options.storeRoot);
  const item = readItem(root, id, options.storeRoot, {
    areas: config.areas,
    severities: config.severities,
  });
  if (item === null) {
    throw new WorkError("work/not-found", `work item "${id}" not found`, {
      itemId: id,
    });
  }
  const runtime = readRuntime(root, options);
  if (Object.hasOwn(runtime.closures, id)) {
    throw new WorkError(
      "work/already-done",
      `work item "${id}" is already closed and cannot change decision`,
      { itemId: id },
    );
  }
  const receipt = readReceipt(root, id, options.storeRoot);
  if (receiptPassed(receipt) && decision !== "accepted") {
    throw new WorkError(
      "work/not-ready",
      `work item "${id}" is already verified; close it instead of changing its decision`,
      { itemId: id },
    );
  }
  if (decision === "accepted") {
    if (item.exit === undefined || item.exit.trim() === "") {
      throw new WorkError(
        "work/invalid-item",
        `work item "${id}" has no exit criteria`,
        { itemId: id },
      );
    }
    if (item.check === undefined) {
      throw new WorkError(
        "work/invalid-item",
        `work item "${id}" has no check`,
        { itemId: id },
      );
    }
    const blockedBy: string[] = [];
    for (const dependency of item.dependsOn) {
      const target = readItem(root, dependency, options.storeRoot);
      if (target === null) {
        if (Object.hasOwn(runtime.closures, dependency)) continue;
        blockedBy.push(dependency);
        continue;
      }
      if (target.decision !== "accepted") {
        blockedBy.push(dependency);
      }
    }
    if (blockedBy.length > 0) {
      throw new WorkError(
        "work/not-ready",
        `work item "${id}" depends on non-accepted items: ${blockedBy.join(", ")}`,
        { itemId: id, blockedBy },
      );
    }
  }
  if (
    (decision === "deferred" || decision === "dropped")
    && (reason === undefined || reason.trim() === "")
  ) {
    throw new WorkError("work/invalid-item", `${decision} needs a reason`, {
      itemId: id,
    });
  }
  return writeItemDecision(
    root,
    id,
    decision,
    reason,
    options.now ?? new Date(),
    options.storeRoot,
    { areas: config.areas, severities: config.severities },
  );
}

function viewFor(
  root: string,
  id: string,
  options: StoreActionOptions,
): ItemView {
  const state = evaluate(root, options);
  const view = state.items.find((entry) => entry.item.id === id);
  if (view === undefined) {
    throw new WorkError("work/not-found", `work item "${id}" not found`, {
      itemId: id,
    });
  }
  return view;
}

function claimBlocker(view: ItemView): never {
  switch (view.phase) {
    case "proposed":
    case "deferred":
    case "dropped":
      throw new WorkError(
        "work/not-accepted",
        `work item "${view.item.id}" is ${view.phase}; only accepted items can be claimed`,
        { itemId: view.item.id, decision: view.phase },
      );
    case "blocked":
      throw new WorkError(
        "work/not-ready",
        `work item "${view.item.id}" is blocked by ${view.blockedBy.join(", ")}`,
        { itemId: view.item.id, blockedBy: view.blockedBy },
      );
    case "done":
      throw new WorkError(
        "work/already-done",
        `work item "${view.item.id}" is already closed`,
        { itemId: view.item.id },
      );
    case "claimed":
    case "checkpointed":
    case "submitted":
      throw new WorkError(
        "work/already-claimed",
        `work item "${view.item.id}" is already claimed by ${view.claim?.actor ?? "another actor"}`,
        { itemId: view.item.id, agent: view.claim?.actor ?? "unknown" },
      );
    case "verified":
      throw new WorkError(
        "work/not-ready",
        `work item "${view.item.id}" is already verified; close it when merged`,
        { itemId: view.item.id },
      );
    case "rejected":
    case "ready":
      throw new WorkError(
        "work/not-ready",
        `work item "${view.item.id}" is not claimable`,
        { itemId: view.item.id },
      );
  }
  throw new WorkError(
    "work/not-ready",
    `work item "${view.item.id}" is not claimable`,
    { itemId: view.item.id },
  );
}

export function claimWork(
  root: string,
  id: string,
  options: ClaimOptions,
): Claim {
  const view = viewFor(root, id, options);
  // A rejected card is still claimable: that is how it gets fixed.
  if (view.phase !== "ready" && view.phase !== "rejected") {
    claimBlocker(view);
  }
  return claimItem(root, id, options);
}

export interface CheckpointResult {
  readonly checkpoint: Checkpoint;
  readonly over: boolean;
  readonly reason: "within-budget" | "files" | "lines";
}

export function checkpointWork(
  root: string,
  id: string,
  options: CheckpointOptions,
): CheckpointResult {
  const checkpoint = recordCheckpoint(root, id, options);
  return {
    checkpoint,
    over: checkpoint.over,
    reason: checkpoint.overReason ?? "within-budget",
  };
}

export function releaseWork(
  root: string,
  id: string,
  options: ReleaseOptions = {},
): boolean {
  return releaseItem(root, id, options);
}

export interface SubmitOptions extends StoreActionOptions {
  readonly actor: string;
  readonly runner: Runner;
  readonly artifact?: string;
  readonly principal?: Principal;
}

function receiptOf(
  view: ItemView,
  commit: string,
  attempt: number,
  outcome: {
    readonly outputSha256?: string;
    readonly durationMs?: number;
  },
  via: Receipt["via"],
  principal: Principal,
  artifact: string | undefined,
  now: Date,
): Receipt {
  const check = view.item.check as CheckSpec;
  return {
    schema: 1,
    item: view.item.id,
    commit,
    checkHash: checkHash(check),
    kind: check.kind,
    exitCode: 0,
    ...(outcome.outputSha256 === undefined
      ? {}
      : { outputSha256: outcome.outputSha256 }),
    ...(outcome.durationMs === undefined
      ? {}
      : { durationMs: outcome.durationMs }),
    ...(artifact === undefined ? {} : { artifact }),
    via,
    principal,
    attempt,
    at: now.toISOString(),
  };
}

export function submitWork(
  root: string,
  id: string,
  options: SubmitOptions,
): SubmitResult {
  const now = options.now ?? new Date();
  const config = readConfig(root, options.storeRoot);
  const view = viewFor(root, id, options);

  if (view.item.decision !== "accepted") {
    throw new WorkError(
      "work/not-accepted",
      `work item "${id}" is ${view.item.decision}; only accepted items can be submitted`,
      { itemId: id, decision: view.item.decision },
    );
  }
  if (view.phase === "done") {
    throw new WorkError(
      "work/already-done",
      `work item "${id}" is already closed`,
      { itemId: id },
    );
  }
  if (view.phase === "verified") {
    throw new WorkError(
      "work/not-ready",
      `work item "${id}" is already verified; close it when merged`,
      { itemId: id },
    );
  }
  if (view.phase === "blocked") {
    throw new WorkError(
      "work/not-ready",
      `work item "${id}" is blocked by ${view.blockedBy.join(", ")}`,
      { itemId: id, blockedBy: view.blockedBy },
    );
  }
  if (view.phase === "submitted") {
    throw new WorkError(
      "work/not-ready",
      `work item "${id}" is already waiting for the runner`,
      { itemId: id },
    );
  }
  const claim = view.claim;
  if (claim === null || claim.expired) {
    throw new WorkError(
      "work/not-claimed",
      `work item "${id}" has no live claim`,
      { itemId: id },
    );
  }
  if (claim.actor !== options.actor) {
    throw new WorkError(
      "work/not-claimed",
      `work item "${id}" is claimed by ${claim.actor}`,
      { itemId: id },
    );
  }
  if (view.gate.reason === "no-checkpoint") {
    throw new WorkError(
      "work/no-checkpoint",
      `work item "${id}" has no checkpoint; record one before submitting`,
      { itemId: id },
    );
  }
  if (config.budget === "enforced" && view.gate.over) {
    throw new WorkError(
      "work/over-budget",
      `work item "${id}" exceeded its review budget (${view.gate.reason})`,
      {
        itemId: id,
        files: view.gate.latest?.files,
        lines: view.gate.latest?.lines,
        maxFiles: view.item.reviewFiles,
        maxLines: view.item.reviewLines,
      },
    );
  }
  const check = view.item.check;
  if (check === undefined) {
    throw new WorkError(
      "work/no-check",
      `work item "${id}" has no check`,
      { itemId: id },
    );
  }

  const dirty = gitDirtyPaths(root).filter((path) => pathWithinWrites(view.item, path));
  if (config.writes === "enforced" && dirty.length > 0) {
    throw new WorkError(
      "work/dirty-tree",
      `work item "${id}" has uncommitted changes inside its write set`,
      { itemId: id, paths: dirty },
    );
  }

  const head = gitHead(root) ?? "";
  if (config.writes === "enforced" && claim.base !== "" && head !== "") {
    const changed = gitChangedFiles(root, claim.base, head, ["."]);
    if (!withinWrites(view.item, changed)) {
      throw new WorkError(
        "work/outside-writes",
        `work item "${id}" changed paths outside its write set`,
        {
          itemId: id,
          paths: changed.filter((path) => !withinWrites(view.item, [path])),
        },
      );
    }
  }

  const runtime = readRuntime(root, options);
  const attempt = (runtime.attempts[id] ?? view.submission?.attempt ?? 0) + 1;
  appendEvent(
    root,
    { type: "submit", at: now.toISOString(), id, commit: head, attempt },
    options.storeRoot,
  );

  const finish = (ok: boolean, detail: string): SubmitResult => {
    const after = evaluate(root, options);
    const phase = after.items.find((entry) => entry.item.id === id)?.phase
      ?? "submitted";
    return { ok, phase, attempt, detail, receipt: null };
  };

  if (check.kind === "demo") {
    if (options.artifact === undefined || options.artifact.trim() === "") {
      appendEvent(
        root,
        {
          type: "result",
          at: now.toISOString(),
          id,
          attempt,
          ok: false,
          detail: "a demo check needs an artifact",
          exitCode: 1,
        },
        options.storeRoot,
      );
      return finish(false, "a demo check needs an artifact");
    }
    try {
      statSync(resolve(root, options.artifact));
    } catch {
      appendEvent(
        root,
        {
          type: "result",
          at: now.toISOString(),
          id,
          attempt,
          ok: false,
          detail: `demo artifact not found: ${options.artifact}`,
          exitCode: 1,
        },
        options.storeRoot,
      );
      return finish(false, `demo artifact not found: ${options.artifact}`);
    }
    const receipt = receiptOf(
      view,
      head,
      attempt,
      {},
      "owner",
      "owner",
      options.artifact,
      now,
    );
    writeReceipt(root, receipt, options.storeRoot);
    appendEvent(
      root,
      {
        type: "result",
        at: now.toISOString(),
        id,
        attempt,
        ok: true,
        detail: `demo recorded at ${options.artifact}`,
        exitCode: 0,
      },
      options.storeRoot,
    );
    return {
      ok: true,
      phase: finish(true, "").phase,
      attempt,
      detail: `demo recorded at ${options.artifact}`,
      receipt,
    };
  }

  const timeout = Math.min(
    check.timeoutSeconds ?? config.runnerTimeout,
    config.runnerTimeout,
  );
  const outcome = runCheck(root, check, {
    commit: head,
    runner: options.runner,
    timeoutSeconds: timeout,
  });
  appendEvent(
    root,
    {
      type: "result",
      at: now.toISOString(),
      id,
      attempt,
      ok: outcome.ok,
      detail: outcome.detail,
      exitCode: outcome.exitCode,
    },
    options.storeRoot,
  );
  if (!outcome.ok) {
    return finish(false, outcome.detail);
  }
  const receipt = receiptOf(
    view,
    head,
    attempt,
    {
      ...(outcome.outputSha256 === undefined
        ? {}
        : { outputSha256: outcome.outputSha256 }),
      ...(outcome.durationMs === undefined
        ? {}
        : { durationMs: outcome.durationMs }),
    },
    "runner",
    options.principal ?? "host",
    undefined,
    now,
  );
  writeReceipt(root, receipt, options.storeRoot);
  return {
    ok: true,
    phase: finish(true, outcome.detail).phase,
    attempt,
    detail: outcome.detail,
    receipt,
  };
}

function pathWithinWrites(item: WorkItem, path: string): boolean {
  return withinWrites(item, [path]);
}

export interface ProposeInput {
  readonly title: string;
  readonly area: string;
  readonly severity?: string;
  readonly evidence?: readonly string[];
  readonly exit?: string;
  readonly check?: CheckSpec;
  readonly writes?: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly owner?: string;
  readonly prefix?: string;
}

export interface CloseOptions extends StoreActionOptions {
  readonly ref?: string;
  readonly note?: string;
}

/**
 * Mark a verified item permanently `done`.
 *
 * Closing is an owner action separate from `submit` so squash-only merges never
 * break verification receipts, and closed tasks never reopen on later edits.
 */
export function closeWork(
  root: string,
  id: string,
  options: CloseOptions = {},
): Closure {
  const now = options.now ?? new Date();
  const view = viewFor(root, id, options);
  if (view.phase === "done") {
    throw new WorkError(
      "work/already-done",
      `work item "${id}" is already closed`,
      { itemId: id },
    );
  }
  if (view.phase !== "verified") {
    throw new WorkError(
      "work/not-ready",
      `work item "${id}" is ${view.phase}; only verified items can be closed`,
      { itemId: id },
    );
  }
  const ref = options.ref?.trim() ? options.ref.trim() : (view.receipt?.commit || null);
  const note = options.note?.trim() ? options.note.trim() : null;
  const closure: Closure = {
    id,
    at: now.toISOString(),
    ref,
    note,
  };
  appendEvent(
    root,
    {
      type: "close",
      at: closure.at,
      id,
      ref: closure.ref,
      note: closure.note,
    },
    options.storeRoot,
  );
  return closure;
}

/**
 * Delete a completed or discarded item from the store, along with its receipt.
 *
 * Only terminal items (`done` or `dropped`) can be deleted, so deleting history
 * never leaves orphan receipts or silently breaks in-flight dependencies.
 */
export function deleteWork(
  root: string,
  id: string,
  options: StoreActionOptions = {},
): boolean {
  const now = options.now ?? new Date();
  const view = viewFor(root, id, options);
  if (view.phase !== "done" && view.phase !== "dropped") {
    throw new WorkError(
      "work/not-ready",
      `work item "${id}" is ${view.phase}; only done or dropped items can be deleted`,
      { itemId: id },
    );
  }
  if (view.phase === "dropped") {
    const dependents = readItems(root, options.storeRoot)
      .filter((entry) => entry.id !== id && entry.dependsOn.includes(id))
      .map((entry) => entry.id);
    if (dependents.length > 0) {
      throw new WorkError(
        "work/not-ready",
        `dropped work item "${id}" is still referenced by ${dependents.join(", ")}`,
        { itemId: id, blockedBy: dependents },
      );
    }
    const cycle = readCycle(root, options.storeRoot);
    if (cycle !== null && cycle.ids.includes(id)) {
      throw new WorkError(
        "work/not-ready",
        `dropped work item "${id}" is still listed in cycle ${cycle.id}`,
        { itemId: id },
      );
    }
  }
  deleteReceipt(root, id, options.storeRoot);
  const removed = deleteItem(root, id, options.storeRoot);
  if (removed) {
    appendEvent(
      root,
      { type: "delete", at: now.toISOString(), id },
      options.storeRoot,
    );
  }
  return removed;
}

/** Agents and the UI propose; only the owner accepts. */
export function proposeWork(
  root: string,
  input: ProposeInput,
  options: StoreActionOptions = {},
): WorkItem {
  if (input.title.trim() === "") {
    throw new WorkError("work/invalid-item", "title is required", {});
  }
  if (input.area.trim() === "") {
    throw new WorkError("work/invalid-item", "area is required", {});
  }
  const now = options.now ?? new Date();
  const runtime = readRuntime(root, options);
  const reserved = new Set<string>();
  for (const event of runtime.events) {
    reserved.add(event.type === "checkpoint" ? event.checkpoint.id : event.id);
  }
  const id = nextId(root, input.prefix ?? "W", options.storeRoot, reserved);
  const item: WorkItem = {
    schema: 1,
    id,
    title: input.title,
    area: input.area,
    ...(input.severity === undefined ? {} : { severity: input.severity }),
    decision: "proposed",
    owner: input.owner ?? process.env["METIS_OWNER"] ?? userInfo().username,
    opened: now.toISOString().slice(0, 10),
    ...(input.exit === undefined ? {} : { exit: input.exit }),
    ...(input.check === undefined ? {} : { check: input.check }),
    evidence: [...(input.evidence ?? [])],
    writes: [...(input.writes ?? [])],
    dependsOn: [...(input.dependsOn ?? [])],
  };
  writeItem(root, item, options.storeRoot);
  return item;
}
