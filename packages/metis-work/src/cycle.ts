/**
 * The cycle: which accepted ids this round promises, plus its demo script.
 *
 * It is a selection, not a task list, and it lives in the store next to the
 * items it names.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { WorkError } from "./errors.js";
import { storePaths } from "./store.js";
import { formatTomlValue, parseToml } from "./toml.js";
import type { Cycle } from "./types.js";

export function cyclePath(root: string, storeRoot?: string): string {
  return storePaths(root, storeRoot).cycle;
}

export function readCycle(root: string, storeRoot?: string): Cycle | null {
  let text: string;
  try {
    text = readFileSync(cyclePath(root, storeRoot), "utf8");
  } catch {
    return null;
  }
  const record = parseToml(text);
  const id = record["id"];
  const horizon = record["horizon"];
  const ids = record["ids"];
  const demo = record["demo"];
  if (record["schema"] !== 1) {
    throw new WorkError("work/ledger-invalid", "cycle schema must be 1", {});
  }
  if (typeof id !== "string" || id.trim() === "") {
    throw new WorkError("work/ledger-invalid", "cycle needs an id", {});
  }
  if (typeof horizon !== "string" || horizon.trim() === "") {
    throw new WorkError("work/ledger-invalid", "cycle needs a horizon", {});
  }
  if (
    !Array.isArray(ids) || ids.some((entry) => typeof entry !== "string")
  ) {
    throw new WorkError("work/ledger-invalid", "cycle ids must be strings", {});
  }
  if (
    demo !== undefined
    && (!Array.isArray(demo) || demo.some((entry) => typeof entry !== "string"))
  ) {
    throw new WorkError("work/ledger-invalid", "cycle demo must be strings", {});
  }
  return {
    schema: 1,
    id,
    horizon,
    ids: ids as string[],
    demo: (demo as string[] | undefined) ?? [],
  };
}

export function formatCycle(cycle: Cycle): string {
  return [
    `# Cycle ${cycle.id} — ${cycle.horizon}`,
    "#",
    "# This file is the selection, not a task list. Every id must be an accepted",
    "# item; dependencies must be in this cycle or already done.",
    "",
    "schema = 1",
    `id = ${formatTomlValue(cycle.id)}`,
    `horizon = ${formatTomlValue(cycle.horizon)}`,
    `ids = ${formatTomlValue([...cycle.ids])}`,
    `demo = ${formatTomlValue([...cycle.demo])}`,
    "",
  ].join("\n");
}

export function writeCycle(
  root: string,
  cycle: Cycle,
  storeRoot?: string,
): void {
  const path = cyclePath(root, storeRoot);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, formatCycle(cycle));
  renameSync(temporary, path);
}
