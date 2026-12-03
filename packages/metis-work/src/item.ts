import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { WorkError } from "./errors.js";
import { storePaths } from "./store.js";
import { formatTomlValue, parseToml, setTomlLine, type TomlRecord } from "./toml.js";
import type { Area, CheckKind, CheckSpec, Decision, Severity, WorkItem } from "./types.js";

const ITEM_KEYS = new Set([
  "schema",
  "id",
  "title",
  "area",
  "severity",
  "decision",
  "owner",
  "opened",
  "decided_at",
  "reason",
  "exit",
  "check_kind",
  "check_run",
  "check_path",
  "check_pattern",
  "check_timeout",
  "check_script",
  "evidence",
  "writes",
  "depends_on",
  "review_files",
  "review_lines",
]);

const DECISIONS: readonly Decision[] = [
  "proposed",
  "accepted",
  "deferred",
  "dropped",
];
const CHECK_KINDS: readonly CheckKind[] = ["demo", "cmd", "file", "grep"];
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9-]*$/u;

export interface Vocabulary {
  readonly areas: readonly string[];
  readonly severities: readonly string[];
}

function fail(file: string, message: string): never {
  throw new WorkError("work/invalid-item", `${file}: ${message}`, { file });
}

function requiredString(record: TomlRecord, key: string, file: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    fail(file, `${key} is required`);
  }
  return value;
}

function optionalString(
  record: TomlRecord,
  key: string,
  file: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail(file, `${key} must be a string`);
  return value;
}

function stringArray(record: TomlRecord, key: string, file: string): string[] {
  const value = record[key];
  if (value === undefined) return [];
  if (
    !Array.isArray(value)
    || value.some((entry) => typeof entry !== "string")
  ) {
    fail(file, `${key} must be an array of strings`);
  }
  return value as string[];
}

function optionalPositiveInt(
  record: TomlRecord,
  key: string,
  file: string,
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    fail(file, `${key} must be a positive integer`);
  }
  return value;
}

function parseCheck(record: TomlRecord, file: string): CheckSpec | undefined {
  const kind = record["check_kind"];
  if (kind === undefined) {
    for (
      const key of [
        "check_run",
        "check_path",
        "check_pattern",
        "check_timeout",
        "check_script",
      ]
    ) {
      if (record[key] !== undefined) {
        fail(file, `${key} requires check_kind`);
      }
    }
    return undefined;
  }
  if (
    typeof kind !== "string"
    || !(CHECK_KINDS as readonly string[]).includes(kind)
  ) {
    fail(file, `invalid check_kind: ${String(kind)}`);
  }
  const timeout = optionalPositiveInt(record, "check_timeout", file);
  const run = optionalString(record, "check_run", file);
  const path = optionalString(record, "check_path", file);
  const pattern = optionalString(record, "check_pattern", file);
  const script = optionalString(record, "check_script", file);

  const allowed: Record<CheckKind, readonly string[]> = {
    demo: ["check_kind", "check_script"],
    cmd: ["check_kind", "check_run", "check_timeout"],
    file: ["check_kind", "check_path"],
    grep: ["check_kind", "check_path", "check_pattern"],
  };
  for (
    const key of [
      "check_run",
      "check_path",
      "check_pattern",
      "check_timeout",
      "check_script",
    ]
  ) {
    if (
      record[key] !== undefined
      && !allowed[kind as CheckKind].includes(key)
    ) {
      fail(file, `${key} is not valid for check_kind ${kind}`);
    }
  }

  switch (kind as CheckKind) {
    case "cmd":
      if (run === undefined || run.trim() === "") {
        fail(file, "cmd check requires check_run");
      }
      return {
        kind: "cmd",
        run,
        ...(timeout === undefined ? {} : { timeoutSeconds: timeout }),
      };
    case "file":
      if (path === undefined || path.trim() === "") {
        fail(file, "file check requires check_path");
      }
      return { kind: "file", path };
    case "grep":
      if (path === undefined || path.trim() === "") {
        fail(file, "grep check requires check_path");
      }
      if (pattern === undefined || pattern === "") {
        fail(file, "grep check requires check_pattern");
      }
      return { kind: "grep", path, pattern };
    case "demo":
      return {
        kind: "demo",
        ...(script === undefined ? {} : { script }),
      };
  }
}

export function parseItemText(
  text: string,
  file: string,
  vocabulary?: Vocabulary,
): WorkItem {
  const record = parseToml(text);
  for (const key of Object.keys(record)) {
    if (!ITEM_KEYS.has(key)) fail(file, `unknown key: ${key}`);
  }

  const schema = record["schema"];
  if (schema !== 1) fail(file, "schema must be 1");

  const id = requiredString(record, "id", file);
  if (!ID.test(id)) fail(file, `invalid id: ${id}`);
  const title = requiredString(record, "title", file);
  const area = requiredString(record, "area", file);
  if (
    vocabulary !== undefined
    && vocabulary.areas.length > 0
    && !vocabulary.areas.includes(area)
  ) {
    fail(file, `unknown area: ${area}`);
  }
  const decision = requiredString(record, "decision", file);
  if (!(DECISIONS as readonly string[]).includes(decision)) {
    fail(file, `invalid decision: ${decision}`);
  }
  const owner = requiredString(record, "owner", file);
  const opened = requiredString(record, "opened", file);
  if (!DATE.test(opened)) fail(file, `invalid opened date: ${opened}`);

  const severity = optionalString(record, "severity", file);
  if (
    severity !== undefined
    && vocabulary !== undefined
    && vocabulary.severities.length > 0
    && !vocabulary.severities.includes(severity)
  ) {
    fail(file, `unknown severity: ${severity}`);
  }
  const decidedAt = optionalString(record, "decided_at", file);
  if (decidedAt !== undefined && !DATE.test(decidedAt)) {
    fail(file, `invalid decided_at: ${decidedAt}`);
  }

  const reviewFiles = optionalPositiveInt(record, "review_files", file);
  const reviewLines = optionalPositiveInt(record, "review_lines", file);
  const check = parseCheck(record, file);
  const exit = optionalString(record, "exit", file);
  const reason = optionalString(record, "reason", file);
  const writes = stringArray(record, "writes", file);

  return {
    schema: 1,
    id,
    title,
    area: area as Area,
    ...(severity === undefined ? {} : { severity: severity as Severity }),
    decision: decision as Decision,
    owner,
    opened,
    ...(decidedAt === undefined ? {} : { decidedAt }),
    ...(reason === undefined ? {} : { reason }),
    ...(exit === undefined ? {} : { exit }),
    ...(check === undefined ? {} : { check }),
    evidence: stringArray(record, "evidence", file),
    writes,
    dependsOn: stringArray(record, "depends_on", file),
    ...(reviewFiles === undefined ? {} : { reviewFiles }),
    ...(reviewLines === undefined ? {} : { reviewLines }),
  };
}

export function formatItem(item: WorkItem): string {
  const lines: string[] = [`# ${item.id} — ${item.title}`, ""];
  lines.push(`schema = 1`);
  lines.push(`id = ${formatTomlValue(item.id)}`);
  lines.push(`title = ${formatTomlValue(item.title)}`);
  lines.push(`area = ${formatTomlValue(item.area)}`);
  if (item.severity !== undefined) {
    lines.push(`severity = ${formatTomlValue(item.severity)}`);
  }
  lines.push(`decision = ${formatTomlValue(item.decision)}`);
  lines.push(`owner = ${formatTomlValue(item.owner)}`);
  lines.push(`opened = ${formatTomlValue(item.opened)}`);
  if (item.decidedAt !== undefined) {
    lines.push(`decided_at = ${formatTomlValue(item.decidedAt)}`);
  }
  if (item.reason !== undefined) {
    lines.push(`reason = ${formatTomlValue(item.reason)}`);
  }
  if (item.exit !== undefined) {
    lines.push(`exit = ${formatTomlValue(item.exit)}`);
  }
  if (item.check !== undefined) {
    lines.push(`check_kind = ${formatTomlValue(item.check.kind)}`);
    if (item.check.run !== undefined) {
      lines.push(`check_run = ${formatTomlValue(item.check.run)}`);
    }
    if (item.check.path !== undefined) {
      lines.push(`check_path = ${formatTomlValue(item.check.path)}`);
    }
    if (item.check.pattern !== undefined) {
      lines.push(`check_pattern = ${formatTomlValue(item.check.pattern)}`);
    }
    if (item.check.timeoutSeconds !== undefined) {
      lines.push(
        `check_timeout = ${formatTomlValue(item.check.timeoutSeconds)}`,
      );
    }
    if (item.check.script !== undefined) {
      lines.push(`check_script = ${formatTomlValue(item.check.script)}`);
    }
  }
  lines.push(`evidence = ${formatTomlValue([...item.evidence])}`);
  lines.push(`writes = ${formatTomlValue([...item.writes])}`);
  lines.push(`depends_on = ${formatTomlValue([...item.dependsOn])}`);
  if (item.reviewFiles !== undefined) {
    lines.push(`review_files = ${item.reviewFiles}`);
  }
  if (item.reviewLines !== undefined) {
    lines.push(`review_lines = ${item.reviewLines}`);
  }
  return `${lines.join("\n")}\n`;
}

export function itemsDirectory(root: string, storeRoot?: string): string {
  return storePaths(root, storeRoot).items;
}

export function itemPath(
  root: string,
  id: string,
  storeRoot?: string,
): string {
  return join(itemsDirectory(root, storeRoot), `${id}.toml`);
}

function compareIds(left: string, right: string): number {
  const a = /^(.*?)-(\d+)$/u.exec(left);
  const b = /^(.*?)-(\d+)$/u.exec(right);
  if (a !== null && b !== null && a[1] === b[1]) {
    return Number(a[2]) - Number(b[2]);
  }
  return left.localeCompare(right);
}

export function readItems(
  root: string,
  storeRoot?: string,
  vocabulary?: Vocabulary,
): WorkItem[] {
  const directory = itemsDirectory(root, storeRoot);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  const items: WorkItem[] = [];
  const seen = new Set<string>();
  for (
    const name of names.filter((entry) => entry.endsWith(".toml")).sort(
      compareIds,
    )
  ) {
    const file = join(directory, name);
    const item = parseItemText(
      readFileSync(file, "utf8"),
      name,
      vocabulary,
    );
    if (`${item.id}.toml` !== basename(name)) {
      fail(name, `id ${item.id} does not match the file name`);
    }
    if (seen.has(item.id)) fail(name, `duplicate id: ${item.id}`);
    seen.add(item.id);
    items.push(item);
  }
  items.sort((left, right) => compareIds(left.id, right.id));
  return items;
}

export function readItem(
  root: string,
  id: string,
  storeRoot?: string,
  vocabulary?: Vocabulary,
): WorkItem | null {
  try {
    return parseItemText(
      readFileSync(itemPath(root, id, storeRoot), "utf8"),
      `${id}.toml`,
      vocabulary,
    );
  } catch (error: unknown) {
    if (
      error instanceof Error
      && "code" in error
      && error.code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }
}

function atomicWrite(path: string, text: string): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, path);
}

export function writeItem(
  root: string,
  item: WorkItem,
  storeRoot?: string,
): void {
  mkdirSync(itemsDirectory(root, storeRoot), { recursive: true });
  atomicWrite(itemPath(root, item.id, storeRoot), formatItem(item));
}

export function deleteItem(
  root: string,
  id: string,
  storeRoot?: string,
): boolean {
  try {
    rmSync(itemPath(root, id, storeRoot));
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export function writeItemDecision(
  root: string,
  id: string,
  decision: Decision,
  reason: string | undefined,
  now: Date,
  storeRoot?: string,
  vocabulary?: Vocabulary,
): WorkItem {
  const file = itemPath(root, id, storeRoot);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new WorkError("work/not-found", `work item "${id}" not found`, {
      itemId: id,
    });
  }
  let next = setTomlLine(text, "decision", decision);
  next = setTomlLine(next, "decided_at", now.toISOString().slice(0, 10));
  if (reason !== undefined) next = setTomlLine(next, "reason", reason);
  atomicWrite(file, next);
  return parseItemText(next, `${id}.toml`, vocabulary);
}

/**
 * Allocate the next free id for a prefix (`W-3` after `W-2`).
 *
 * `reserved` includes ids already seen in the event log so deleting a closed
 * task never causes a new proposal to reuse its id and inherit its closure.
 */
export function nextId(
  root: string,
  prefix: string,
  storeRoot?: string,
  reserved: Iterable<string> = [],
): string {
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}-(\\d+)$`, "u");
  let highest = 0;
  for (const item of readItems(root, storeRoot)) {
    const match = pattern.exec(item.id);
    if (match?.[1] !== undefined) highest = Math.max(highest, Number(match[1]));
  }
  for (const id of reserved) {
    const match = pattern.exec(id);
    if (match?.[1] !== undefined) highest = Math.max(highest, Number(match[1]));
  }
  return `${prefix}-${highest + 1}`;
}
