/**
 * Receipts: proof that a delivery check passed at submission time.
 *
 * A receipt records the commit, the check that ran, its exit code, who ran it
 * and the digest of its output. Tasks are one-shot: a passing receipt moves an
 * item to `verified`, and closing it makes `done` permanent. Ongoing regression
 * protection belongs to repository tests and CI, not to re-opening past tasks.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { WorkError } from "./errors.js";
import { storePaths } from "./store.js";
import type { CheckSpec, Receipt, Runner } from "./types.js";

export function receiptPath(
  root: string,
  id: string,
  storeRoot?: string,
): string {
  return join(storePaths(root, storeRoot).receipts, `${id}.json`);
}

export function checkHash(check: CheckSpec): string {
  return createHash("sha256")
    .update(
      [
        check.kind,
        check.run ?? "",
        check.path ?? "",
        check.pattern ?? "",
        check.script ?? "",
        String(check.timeoutSeconds ?? ""),
      ].join("\0"),
    )
    .digest("hex");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function readReceipt(
  root: string,
  id: string,
  storeRoot?: string,
): Receipt | null {
  let text: string;
  try {
    text = readFileSync(receiptPath(root, id, storeRoot), "utf8");
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new WorkError(
      "work/ledger-invalid",
      `receipt for "${id}" is not valid JSON`,
      { itemId: id },
    );
  }
  if (
    !isObject(value)
    || value["schema"] !== 1
    || typeof value["item"] !== "string"
    || value["item"] !== id
    || typeof value["commit"] !== "string"
    || typeof value["checkHash"] !== "string"
    || typeof value["kind"] !== "string"
    || typeof value["exitCode"] !== "number"
    || typeof value["via"] !== "string"
    || typeof value["principal"] !== "string"
    || typeof value["at"] !== "string"
  ) {
    throw new WorkError(
      "work/ledger-invalid",
      `receipt for "${id}" has an invalid shape`,
      { itemId: id },
    );
  }
  return value as unknown as Receipt;
}

export function writeReceipt(
  root: string,
  receipt: Receipt,
  storeRoot?: string,
): void {
  const path = receiptPath(root, receipt.item, storeRoot);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`);
  renameSync(temporary, path);
}

export function deleteReceipt(
  root: string,
  id: string,
  storeRoot?: string,
): boolean {
  try {
    rmSync(receiptPath(root, id, storeRoot));
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export function receiptPassed(receipt: Receipt | null): boolean {
  return receipt !== null && receipt.exitCode === 0;
}

export function readReceipts(
  root: string,
  ids: readonly string[],
  storeRoot?: string,
): Map<string, Receipt> {
  const receipts = new Map<string, Receipt>();
  for (const id of ids) {
    const receipt = readReceipt(root, id, storeRoot);
    if (receipt !== null) receipts.set(id, receipt);
  }
  return receipts;
}

export function receiptIds(root: string, storeRoot?: string): string[] {
  try {
    return readdirSync(storePaths(root, storeRoot).receipts)
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5));
  } catch {
    return [];
  }
}

export interface CheckOutcome {
  readonly ok: boolean;
  readonly detail: string;
  readonly exitCode: number;
  readonly outputSha256?: string;
  readonly durationMs?: number;
}

function truncate(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= 2_000 ? trimmed : `…${trimmed.slice(-2_000)}`;
}

/**
 * Run a non-demo check. `cmd` goes through the injected runner, so the host can
 * decide where it executes; `file` and `grep` are cheap local reads.
 */
export function runCheck(
  root: string,
  check: CheckSpec,
  options: {
    readonly commit: string;
    readonly runner: Runner;
    readonly timeoutSeconds: number;
  },
): CheckOutcome {
  switch (check.kind) {
    case "demo":
      return {
        ok: false,
        detail: "a demo check is signed by the owner with an artifact",
        exitCode: 1,
      };
    case "cmd": {
      if (check.run === undefined || check.run.trim() === "") {
        return { ok: false, detail: "cmd check has no run command", exitCode: 1 };
      }
      const result = options.runner.run(check, {
        root,
        commit: options.commit,
        timeoutSeconds: options.timeoutSeconds,
      });
      const text = result.output;
      const sha = createHash("sha256").update(text).digest("hex");
      return {
        ok: result.exitCode === 0,
        detail: result.exitCode === 0
          ? `exit 0`
          : `exit ${result.exitCode}\n${truncate(text)}`,
        exitCode: result.exitCode,
        outputSha256: sha,
        durationMs: result.durationMs,
      };
    }
    case "file": {
      if (check.path === undefined || check.path.trim() === "") {
        return { ok: false, detail: "file check has no path", exitCode: 1 };
      }
      try {
        statSync(resolve(root, check.path));
        return { ok: true, detail: `found ${check.path}`, exitCode: 0 };
      } catch {
        return { ok: false, detail: `missing ${check.path}`, exitCode: 1 };
      }
    }
    case "grep": {
      if (check.path === undefined || check.path.trim() === "") {
        return { ok: false, detail: "grep check has no path", exitCode: 1 };
      }
      if (check.pattern === undefined || check.pattern === "") {
        return { ok: false, detail: "grep check has no pattern", exitCode: 1 };
      }
      let text: string;
      try {
        text = readFileSync(resolve(root, check.path), "utf8");
      } catch {
        return { ok: false, detail: `cannot read ${check.path}`, exitCode: 1 };
      }
      let matched: boolean;
      try {
        matched = new RegExp(check.pattern).test(text);
      } catch (error: unknown) {
        return {
          ok: false,
          detail: `invalid pattern: ${error instanceof Error ? error.message : String(error)}`,
          exitCode: 1,
        };
      }
      return matched
        ? { ok: true, detail: `matched in ${check.path}`, exitCode: 0 }
        : { ok: false, detail: `no match in ${check.path}`, exitCode: 1 };
    }
  }
}
