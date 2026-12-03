/**
 * Runtime state: claims, checkpoints and submissions as an append-only event log.
 *
 * State is keyed by the repository's git common directory, so every linked
 * worktree sees the same claim. The log lives outside the project and is folded
 * on read; a crash can lose the tail of a line but cannot silently overwrite
 * another process's claim. The host process is the only writer, so no lock file
 * is needed.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { WorkError } from "./errors.js";
import { gitDiffStat, gitHead } from "./git.js";
import { readItem } from "./item.js";
import { storePaths } from "./store.js";
import type { Checkpoint, Claim, Closure, RuntimeEvent, RuntimeOptions, RuntimeView, Submission } from "./types.js";

const DEFAULT_TTL_HOURS = 8;

export function runtimeDirectory(root: string, override?: string): string {
  return storePaths(root, override).directory;
}

export function eventsPath(root: string, override?: string): string {
  return storePaths(root, override).events;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function nullableString(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function parseEvent(line: string): RuntimeEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const type = record["type"];
  if (type === "close") {
    const id = record["id"];
    const at = record["at"];
    const ref = nullableString(record["ref"]);
    const note = nullableString(record["note"]);
    if (!nonEmptyString(id) || !nonEmptyString(at) || ref === undefined || note === undefined) {
      return null;
    }
    return { type: "close", id, at, ref, note };
  }
  if (type === "delete") {
    const id = record["id"];
    const at = record["at"];
    if (!nonEmptyString(id) || !nonEmptyString(at)) return null;
    return { type: "delete", id, at };
  }
  if (
    type !== "claim"
    && type !== "heartbeat"
    && type !== "checkpoint"
    && type !== "submit"
    && type !== "result"
    && type !== "release"
    && type !== "expire"
  ) {
    return null;
  }
  return value as RuntimeEvent;
}

export function foldEvents(
  events: readonly RuntimeEvent[],
  now: Date,
): RuntimeView {
  const claims: Record<string, Claim> = Object.create(null);
  const checkpoints: Record<string, Checkpoint[]> = Object.create(null);
  const submissions: Record<string, Submission> = Object.create(null);
  const attempts: Record<string, number> = Object.create(null);
  const closures: Record<string, Closure> = Object.create(null);
  const stamp = now.getTime();

  for (const event of events) {
    switch (event.type) {
      case "claim":
        claims[event.id] = {
          id: event.id,
          actor: event.actor,
          session: event.session,
          worktree: event.worktree,
          base: event.base,
          startedAt: event.at,
          leaseUntil: event.leaseUntil,
          expired: event.leaseUntil <= stamp,
        };
        // A fresh claim starts a new attempt against the current work; a prior
        // rejected submission belongs to the previous owner's try.
        if (submissions[event.id]?.rejected === true) {
          delete submissions[event.id];
        }
        break;
      case "heartbeat": {
        const claim = claims[event.id];
        if (claim !== undefined) {
          claims[event.id] = {
            ...claim,
            leaseUntil: event.leaseUntil,
            expired: event.leaseUntil <= stamp,
          };
        }
        break;
      }
      case "checkpoint":
        (checkpoints[event.checkpoint.id] ??= []).push(event.checkpoint);
        break;
      case "submit":
        attempts[event.id] = Math.max(attempts[event.id] ?? 0, event.attempt);
        submissions[event.id] = {
          at: event.at,
          commit: event.commit,
          attempt: event.attempt,
          rejected: null,
          detail: null,
        };
        break;
      case "result": {
        const current = submissions[event.id];
        if (current === undefined || current.attempt !== event.attempt) break;
        submissions[event.id] = {
          ...current,
          rejected: !event.ok,
          detail: event.detail,
        };
        break;
      }
      case "release":
      case "expire":
        delete claims[event.id];
        break;
      case "close":
        delete claims[event.id];
        closures[event.id] = {
          id: event.id,
          at: event.at,
          ref: event.ref,
          note: event.note,
        };
        break;
      case "delete":
        delete claims[event.id];
        break;
    }
  }

  return {
    claims,
    checkpoints,
    submissions,
    attempts,
    closures,
    events,
    invalidLines: 0,
  };
}

export function readRuntime(
  root: string,
  options: RuntimeOptions = {},
): RuntimeView {
  let text: string;
  try {
    text = readFileSync(eventsPath(root, options.storeRoot), "utf8");
  } catch {
    return foldEvents([], options.now ?? new Date());
  }
  const events: RuntimeEvent[] = [];
  let invalidLines = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === "") continue;
    const event = parseEvent(line);
    if (event === null) invalidLines += 1;
    else events.push(event);
  }
  return { ...foldEvents(events, options.now ?? new Date()), invalidLines };
}

export function appendEvent(
  root: string,
  event: RuntimeEvent,
  runtimeRoot?: string,
): void {
  const path = eventsPath(root, runtimeRoot);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(event)}\n`, "utf8");
}

function headOrEmpty(root: string): string {
  try {
    return gitHead(root) ?? "";
  } catch {
    return "";
  }
}

export interface ClaimOptions extends RuntimeOptions {
  readonly actor: string;
  readonly session?: string;
  readonly worktree?: string;
  readonly ttlHours?: number;
}

export function claimItem(
  root: string,
  id: string,
  options: ClaimOptions,
): Claim {
  const item = readItem(root, id, options.storeRoot);
  if (item === null) {
    throw new WorkError("work/not-found", `work item "${id}" not found`, {
      itemId: id,
    });
  }
  if (item.decision !== "accepted") {
    throw new WorkError(
      "work/not-accepted",
      `work item "${id}" is ${item.decision}; only accepted items can be claimed`,
      { itemId: id, decision: item.decision },
    );
  }

  const now = options.now ?? new Date();
  const runtime = readRuntime(root, { ...options, now });
  const existing = runtime.claims[id];
  if (existing !== undefined && !existing.expired) {
    throw new WorkError(
      "work/already-claimed",
      `work item "${id}" is already claimed by ${existing.actor}`,
      { itemId: id, agent: existing.actor },
    );
  }
  if (existing?.expired === true) {
    appendEvent(
      root,
      { type: "expire", at: now.toISOString(), id },
      options.storeRoot,
    );
  }
  const ttl = options.ttlHours ?? DEFAULT_TTL_HOURS;
  const event: RuntimeEvent = {
    type: "claim",
    at: now.toISOString(),
    id,
    actor: options.actor,
    session: options.session ?? null,
    worktree: options.worktree ?? null,
    base: headOrEmpty(root),
    leaseUntil: now.getTime() + ttl * 3_600_000,
  };
  appendEvent(root, event, options.storeRoot);
  return foldEvents(
    [...readRuntime(root, { ...options, now }).events],
    now,
  ).claims[id] as Claim;
}

export interface HeartbeatOptions extends RuntimeOptions {
  readonly actor: string;
  readonly ttlHours?: number;
}

export function heartbeatItem(
  root: string,
  id: string,
  options: HeartbeatOptions,
): Claim {
  const now = options.now ?? new Date();
  const runtime = readRuntime(root, { ...options, now });
  const claim = runtime.claims[id];
  if (claim === undefined || claim.expired) {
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
  const ttl = options.ttlHours ?? DEFAULT_TTL_HOURS;
  const event: RuntimeEvent = {
    type: "heartbeat",
    at: now.toISOString(),
    id,
    leaseUntil: now.getTime() + ttl * 3_600_000,
  };
  appendEvent(root, event, options.storeRoot);
  return foldEvents([...runtime.events, event], now).claims[id] as Claim;
}

export interface CheckpointOptions extends RuntimeOptions {
  readonly actor?: string;
  readonly demo?: string;
  readonly note?: string;
}

export function recordCheckpoint(
  root: string,
  id: string,
  options: CheckpointOptions,
): Checkpoint {
  const item = readItem(root, id, options.storeRoot);
  if (item === null) {
    throw new WorkError("work/not-found", `work item "${id}" not found`, {
      itemId: id,
    });
  }
  const now = options.now ?? new Date();
  const runtime = readRuntime(root, { ...options, now });
  const claim = runtime.claims[id];
  if (claim === undefined || claim.expired) {
    throw new WorkError(
      "work/not-claimed",
      `work item "${id}" has no live claim`,
      { itemId: id },
    );
  }
  if (options.actor !== undefined && claim.actor !== options.actor) {
    throw new WorkError(
      "work/not-claimed",
      `work item "${id}" is claimed by ${claim.actor}`,
      { itemId: id },
    );
  }
  const diff = gitDiffStat(root, claim.base);
  const overFiles = item.reviewFiles !== undefined
    && diff.files > item.reviewFiles;
  const overLines = item.reviewLines !== undefined
    && diff.lines > item.reviewLines;
  const checkpoint: Checkpoint = {
    id,
    at: now.toISOString(),
    actor: claim.actor,
    base: claim.base,
    head: headOrEmpty(root) || null,
    files: diff.files,
    lines: diff.lines,
    over: overFiles || overLines,
    overReason: overFiles ? "files" : overLines ? "lines" : null,
    demo: options.demo ?? null,
    note: options.note ?? null,
  };
  appendEvent(
    root,
    { type: "checkpoint", checkpoint },
    options.storeRoot,
  );
  return checkpoint;
}

export interface ReleaseOptions extends RuntimeOptions {
  readonly reason?: string;
}

export function releaseItem(
  root: string,
  id: string,
  options: ReleaseOptions = {},
): boolean {
  const now = options.now ?? new Date();
  const runtime = readRuntime(root, { ...options, now });
  if (runtime.claims[id] === undefined) return false;
  appendEvent(
    root,
    {
      type: "release",
      at: now.toISOString(),
      id,
      reason: options.reason ?? null,
    },
    options.storeRoot,
  );
  return true;
}
