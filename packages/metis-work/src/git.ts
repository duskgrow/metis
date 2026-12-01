/**
 * Git access: identity, the integration line, and the measurements the ledger
 * derives from it.
 *
 * Completions are judged against the integration branch, not HEAD, so every
 * worktree sees the same answer; checkpoint sizes stay a property of the local
 * workspace.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

import { WorkError } from "./errors.js";

export interface GitResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

const MAX_BUFFER = 32 * 1024 * 1024;

function environment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("GIT_")) delete env[key];
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  };
}

export function runGit(root: string, args: readonly string[]): GitResult {
  const result = spawnSync("git", ["--no-pager", "-C", root, ...args], {
    encoding: "utf8",
    env: environment(),
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
  });
  if (result.error !== undefined) {
    throw new WorkError(
      "work/git-failed",
      `git ${args[0] ?? ""} failed: ${result.error.message}`,
      { args: [...args] },
    );
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function gitText(root: string, args: readonly string[]): string | null {
  const result = runGit(root, args);
  if (result.status === 0) return result.stdout;
  if (result.status === 1) return null;
  throw new WorkError(
    "work/git-failed",
    `git ${args[0] ?? ""} failed: ${result.stderr.trim()}`,
    { args: [...args] },
  );
}

export function gitCommonDirectory(root: string): string {
  try {
    const output = gitText(root, ["rev-parse", "--git-common-dir"]);
    if (output === null || output.trim() === "") return realpathSync(root);
    return realpathSync(resolve(root, output.trim()));
  } catch {
    return realpathSync(root);
  }
}

export function projectKey(root: string): string {
  return createHash("sha256")
    .update(gitCommonDirectory(root))
    .digest("hex")
    .slice(0, 16);
}

export function gitHead(root: string): string | null {
  const output = gitText(root, ["rev-parse", "HEAD"]);
  const value = output?.trim() ?? "";
  return value === "" ? null : value;
}

export function gitIsAncestor(
  root: string,
  commit: string,
  head: string,
): boolean {
  if (commit === "" || head === "") return false;
  const result = runGit(root, ["merge-base", "--is-ancestor", commit, head]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new WorkError(
    "work/git-failed",
    `git merge-base failed: ${result.stderr.trim()}`,
    { commit, head },
  );
}

/** The configured branch when it exists, otherwise the remote default, then main. */
export function gitIntegrationBranch(
  root: string,
  configured?: string,
): string | null {
  const exists = (branch: string): boolean =>
    gitText(root, ["rev-parse", "--verify", "--quiet", branch]) !== null
    || gitText(root, ["rev-parse", "--verify", "--quiet", `origin/${branch}`])
      !== null;

  if (configured !== undefined && configured.trim() !== "") {
    return exists(configured) ? configured : null;
  }
  const remote = gitText(root, [
    "symbolic-ref",
    "--quiet",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  if (remote !== null && remote.trim() !== "") {
    const branch = remote.trim().replace(/^origin\//u, "");
    if (exists(branch)) return branch;
  }
  for (const branch of ["main", "master"]) {
    if (exists(branch)) return branch;
  }
  return null;
}

export function gitIntegrationHead(
  root: string,
  branch: string,
): string | null {
  const local = gitText(root, ["rev-parse", `${branch}`]);
  if (local !== null && local.trim() !== "") return local.trim();
  const remote = gitText(root, ["rev-parse", `origin/${branch}`]);
  return remote === null || remote.trim() === "" ? null : remote.trim();
}

export function gitChangedFiles(
  root: string,
  from: string,
  to: string,
  paths: readonly string[],
): string[] {
  if (from === "" || to === "" || paths.length === 0) return [];
  const output = gitText(root, [
    "diff",
    "--name-only",
    "-z",
    `${from}..${to}`,
    "--",
    ...paths,
  ]);
  if (output === null) return [];
  return output.split("\0").filter((entry) => entry !== "");
}

/** Every tracked or untracked change in the working tree. */
export function gitDirtyPaths(root: string): string[] {
  const output = gitText(root, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=all",
  ]);
  if (output === null) return [];
  const paths: string[] = [];
  for (const entry of output.split("\0")) {
    if (entry.length < 4) continue;
    // Rename entries are `XY old\0new`; the first path is the source.
    paths.push(entry.slice(3));
  }
  return paths;
}

export function pathWithin(
  path: string,
  roots: readonly string[],
): boolean {
  const normal = path.split("\\").join("/");
  return roots.some((root) => {
    const prefix = root.split("\\").join("/").replace(/\/+$/u, "");
    if (prefix === "") return true;
    return normal === prefix || normal.startsWith(`${prefix}/`);
  });
}

function countLines(path: string): number {
  try {
    const text = readFileSync(path, "utf8");
    if (text === "") return 0;
    const newlines = text.match(/\n/g)?.length ?? 0;
    return newlines + (text.endsWith("\n") ? 0 : 1);
  } catch {
    return 0;
  }
}

/** Cumulative change from `base` to the working tree, untracked files included. */
export function gitDiffStat(
  root: string,
  base: string,
): { readonly files: number; readonly lines: number } {
  let files = 0;
  let lines = 0;
  if (base !== "") {
    const output = gitText(root, ["diff", "--numstat", base, "--"]);
    for (const line of (output ?? "").split("\n")) {
      if (line.trim() === "") continue;
      const [added, deleted] = line.split("\t");
      files += 1;
      if (added !== undefined && /^\d+$/u.test(added)) {
        lines += Number(added);
      }
      if (deleted !== undefined && /^\d+$/u.test(deleted)) {
        lines += Number(deleted);
      }
    }
  }
  const untracked = gitText(root, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  for (const path of (untracked ?? "").split("\0")) {
    if (path === "") continue;
    files += 1;
    lines += countLines(resolve(root, path));
  }
  return { files, lines };
}
