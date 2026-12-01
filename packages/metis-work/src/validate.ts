/**
 * Structural validation of the store.
 *
 * It answers "is this ledger internally consistent": every item parses, the
 * dependency graph is acyclic, accepted items carry an exit criterion and a
 * check, receipts match their check, and the cycle is closed. It never reads
 * the project's working tree and never runs a check; the runner produces proof.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { readCycle } from "./cycle.js";
import { evaluateItems, integrationBranchOf } from "./evaluate.js";
import { itemsDirectory, parseItemText } from "./item.js";
import { readReceipt, receiptIds, receiptKindMatches } from "./receipts.js";
import { readRuntime } from "./runtime.js";
import { readConfig } from "./store.js";
import type { Cycle, EvaluateOptions, Phase, Receipt, WorkItem } from "./types.js";

export interface Problem {
  readonly level: "error" | "warning";
  readonly itemId?: string;
  readonly message: string;
}

export interface Validation {
  readonly problems: readonly Problem[];
  readonly errors: number;
  readonly warnings: number;
}

function error(message: string, itemId?: string): Problem {
  return itemId === undefined
    ? { level: "error", message }
    : { level: "error", itemId, message };
}

function warning(message: string, itemId?: string): Problem {
  return itemId === undefined
    ? { level: "warning", message }
    : { level: "warning", itemId, message };
}

function loadItems(
  root: string,
  options: EvaluateOptions,
  problems: Problem[],
): WorkItem[] {
  const config = readConfig(root, options.storeRoot);
  const vocabulary = {
    areas: config.areas,
    severities: config.severities,
  };
  const directory = itemsDirectory(root, options.storeRoot);
  let names: string[];
  try {
    names = readdirSync(directory)
      .filter((name) => name.endsWith(".toml"))
      .sort();
  } catch {
    // A project that never used the ledger has no store; that is not an error.
    return [];
  }
  const items: WorkItem[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    try {
      const item = parseItemText(
        readFileSync(join(directory, name), "utf8"),
        name,
        vocabulary,
      );
      if (`${item.id}.toml` !== basename(name)) {
        problems.push(
          error(`${name}: id ${item.id} does not match the file name`, item.id),
        );
        continue;
      }
      if (seen.has(item.id)) {
        problems.push(error(`${name}: duplicate id ${item.id}`, item.id));
        continue;
      }
      seen.add(item.id);
      items.push(item);
    } catch (caught: unknown) {
      problems.push(
        error(caught instanceof Error ? caught.message : String(caught)),
      );
    }
  }
  return items;
}

function exists(root: string, path: string): boolean {
  try {
    statSync(resolve(root, path));
    return true;
  } catch {
    return false;
  }
}

function checkDependencies(
  items: readonly WorkItem[],
  phases: ReadonlyMap<string, Phase>,
  problems: Problem[],
): void {
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of items) {
    if (new Set(item.dependsOn).size !== item.dependsOn.length) {
      problems.push(error(`${item.id}: duplicate dependency`, item.id));
    }
    for (const dependency of item.dependsOn) {
      if (dependency === item.id) {
        problems.push(error(`${item.id}: depends on itself`, item.id));
        continue;
      }
      const target = byId.get(dependency);
      if (target === undefined) {
        problems.push(
          error(`${item.id}: unknown dependency ${dependency}`, item.id),
        );
        continue;
      }
      if (item.decision === "accepted" && target.decision !== "accepted") {
        problems.push(
          error(
            `${item.id}: accepted item depends on ${dependency} (${target.decision})`,
            item.id,
          ),
        );
      }
    }
  }

  const colors = new Map<string, 0 | 1 | 2>();
  const visit = (id: string, trail: readonly string[]): void => {
    const color = colors.get(id) ?? 0;
    if (color === 2) return;
    if (color === 1) {
      problems.push(
        error(`dependency cycle: ${[...trail, id].join(" -> ")}`, id),
      );
      return;
    }
    colors.set(id, 1);
    const item = byId.get(id);
    for (const dependency of item?.dependsOn ?? []) {
      if (byId.has(dependency)) visit(dependency, [...trail, id]);
    }
    colors.set(id, 2);
  };
  for (const item of items) visit(item.id, []);

  for (const item of items) {
    if (item.decision === "accepted" && phases.get(item.id) === "blocked") {
      problems.push(
        warning(`${item.id}: accepted but blocked by a dependency`, item.id),
      );
    }
  }
}

function checkCycle(
  root: string,
  options: EvaluateOptions,
  items: readonly WorkItem[],
  phases: ReadonlyMap<string, Phase>,
  problems: Problem[],
): void {
  let cycle: Cycle | null;
  try {
    cycle = readCycle(root, options.storeRoot);
  } catch (caught: unknown) {
    problems.push(
      error(caught instanceof Error ? caught.message : String(caught)),
    );
    return;
  }
  if (cycle === null) {
    problems.push(warning("no cycle.toml; there is no current cycle"));
    return;
  }
  if (cycle.ids.length === 0) {
    problems.push(error("cycle has no ids"));
    return;
  }
  if (cycle.ids.length > 5) {
    problems.push(error("cycle has more than 5 outcomes"));
  }
  if (cycle.ids.length < 3) {
    problems.push(
      warning(`cycle has ${cycle.ids.length} outcomes; aim for 3-5`),
    );
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  const selected = new Set(cycle.ids);
  if (selected.size !== cycle.ids.length) {
    problems.push(error("cycle contains duplicate ids"));
  }
  for (const id of cycle.ids) {
    const item = byId.get(id);
    if (item === undefined) {
      problems.push(error(`cycle references unknown item ${id}`));
      continue;
    }
    if (item.decision !== "accepted") {
      problems.push(
        error(`cycle item ${id} is ${item.decision}, not accepted`, id),
      );
    }
    for (const dependency of item.dependsOn) {
      if (!selected.has(dependency) && phases.get(dependency) !== "done") {
        problems.push(
          error(
            `cycle item ${id} needs ${dependency}, which is not in the cycle or done`,
            id,
          ),
        );
      }
    }
  }
}

function checkReceipts(
  root: string,
  options: EvaluateOptions,
  items: readonly WorkItem[],
  problems: Problem[],
): Map<string, Receipt> {
  const receipts = new Map<string, Receipt>();
  for (const item of items) {
    let receipt: Receipt | null;
    try {
      receipt = readReceipt(root, item.id, options.storeRoot);
    } catch (caught: unknown) {
      problems.push(
        error(caught instanceof Error ? caught.message : String(caught), item.id),
      );
      continue;
    }
    if (receipt === null) continue;
    receipts.set(item.id, receipt);
    if (item.decision !== "accepted") {
      problems.push(
        error(`${item.id}: receipt exists but the item is ${item.decision}`, item.id),
      );
    }
    if (!receiptKindMatches(receipt, item.check)) {
      problems.push(
        error(`${item.id}: receipt does not match the current check`, item.id),
      );
    }
    if (receipt.exitCode !== 0) {
      problems.push(error(`${item.id}: receipt records a failed check`, item.id));
    }
    if (receipt.kind === "demo") {
      if (receipt.artifact === undefined || !exists(root, receipt.artifact)) {
        problems.push(
          error(`${item.id}: demo receipt artifact is missing`, item.id),
        );
      }
    }
  }

  // A receipt whose item file is gone is left over from a deleted item; that is
  // a real inconsistency in the store, not a project problem.
  const known = new Set(items.map((item) => item.id));
  for (const id of receiptIds(root, options.storeRoot)) {
    if (!known.has(id)) problems.push(error(`orphan receipt: ${id}`, id));
  }

  return receipts;
}

export function validate(
  root: string,
  options: EvaluateOptions = {},
): Validation {
  const problems: Problem[] = [];
  const items = loadItems(root, options, problems);
  const receipts = checkReceipts(root, options, items, problems);
  const runtime = readRuntime(root, options);
  const integration = integrationBranchOf(root, options);

  let phases = new Map<string, Phase>();
  try {
    const views = evaluateItems(
      root,
      items,
      runtime,
      receipts,
      integration,
    );
    phases = new Map(views.map((view) => [view.item.id, view.phase]));
  } catch (caught: unknown) {
    problems.push(
      error(caught instanceof Error ? caught.message : String(caught)),
    );
  }

  for (const item of items) {
    if (item.decision === "accepted") {
      if (item.exit === undefined || item.exit.trim() === "") {
        problems.push(
          error(`${item.id}: accepted without exit criteria`, item.id),
        );
      }
      if (item.check === undefined) {
        problems.push(error(`${item.id}: accepted without check`, item.id));
      }
    }
    if (
      (item.decision === "deferred" || item.decision === "dropped")
      && (item.reason === undefined || item.reason.trim() === "")
    ) {
      problems.push(
        error(`${item.id}: ${item.decision} needs a reason`, item.id),
      );
    }
    if (item.check?.kind === "grep" && item.check.pattern !== undefined) {
      try {
        new RegExp(item.check.pattern);
      } catch (caught: unknown) {
        problems.push(
          error(
            `${item.id}: invalid grep pattern: ${caught instanceof Error ? caught.message : String(caught)}`,
            item.id,
          ),
        );
      }
    }
  }

  checkDependencies(items, phases, problems);
  checkCycle(root, options, items, phases, problems);

  for (const item of items) {
    if (
      item.decision === "accepted" && phases.get(item.id) === "needs-recheck"
    ) {
      problems.push(
        warning(`${item.id}: receipt is stale; submit it again`, item.id),
      );
    }
    if (
      item.decision === "accepted" && phases.get(item.id) === "rejected"
    ) {
      problems.push(
        warning(`${item.id}: the runner rejected the last submission`, item.id),
      );
    }
  }

  const errors = problems.filter((problem) => problem.level === "error").length;
  return { problems, errors, warnings: problems.length - errors };
}
