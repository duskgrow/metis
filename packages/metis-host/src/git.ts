import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { Context } from "@deepseek-ai/cordis";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";

import { projectRoot } from "./project.js";
import { decodeText, MAX_TEXT_BYTES } from "./text.js";

const execFileAsync = promisify(execFile);
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
// Keep gitlink changes without running status inside submodule worktrees.
const IGNORE_SUBMODULE_DIRT = "--ignore-submodules=dirty";

export interface GitRequest {
  readonly projectId: string;
}

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    "git/command-failed": {
      readonly projectId: string;
      readonly operation: "status" | "diff";
    };
  }
}

function validRequest(request: GitRequest): boolean {
  return typeof request?.projectId === "string" && request.projectId.length > 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function gitReadEnv(): NodeJS.ProcessEnv {
  // Drop launcher overrides but keep Git's normal repository and config discovery.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
  );
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    // A read of a missing partial-clone object must not start a transport helper.
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
  };
}

async function runGit(
  root: string,
  args: readonly string[],
  signal: AbortSignal,
): Promise<Buffer> {
  const result = await execFileAsync(
    "git",
    [
      "--no-pager",
      "--no-optional-locks",
      "-c",
      // Empty means false on modern Git and is not an executable path on older Git.
      "core.fsmonitor=",
      "-c",
      `core.hooksPath=${NULL_DEVICE}`,
      ...args,
    ],
    {
      cwd: root,
      encoding: "buffer",
      env: gitReadEnv(),
      maxBuffer: MAX_TEXT_BYTES,
      signal,
      windowsHide: true,
    },
  );
  return result.stdout;
}

async function filterOverrides(root: string, signal: AbortSignal): Promise<string[]> {
  // Even internal diffs and status can apply attribute filters. Read only their
  // config keys, then disable those drivers for the read. This is not a config
  // snapshot: the repository and its included config must not change underneath us.
  let keys: Buffer;
  try {
    keys = await runGit(root, [
      "config",
      "--includes",
      "--null",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|smudge|process|required)$",
    ], signal);
  } catch (error: unknown) {
    if (!signal.aborted && error instanceof Error && "code" in error && error.code === 1) {
      return []; // No filter keys matched.
    }
    throw error;
  }

  const overrides: string[] = [];
  for (const key of new Set(decodeText(keys).split("\0"))) {
    if (!key) continue;
    // -c splits at the first '='; do not continue if it cannot express a key.
    if (key.includes("=")) throw new Error("cannot disable a Git filter with '=' in its config key");
    overrides.push("-c", `${key}=${key.toLowerCase().endsWith(".required") ? "false" : ""}`);
  }
  return overrides;
}

async function diffBase(root: string, signal: AbortSignal): Promise<string> {
  try {
    return decodeText(
      await runGit(root, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"], signal),
    ).trim();
  } catch (error: unknown) {
    if (signal.aborted) throw error;
    return decodeText(
      await runGit(root, ["hash-object", "-t", "tree", NULL_DEVICE], signal),
    ).trim();
  }
}

export class GitService extends TypertRemoteService {
  static inject = ["typertGateway", "workspaceRegistry"];

  constructor(ctx: Context) {
    super(ctx, "metisGit", { namespace: "git" });
  }

  @Remote
  async status(
    request: GitRequest,
    signal: AbortSignal,
  ): Promise<{ readonly status: string }> {
    if (!validRequest(request)) {
      throw new RemoteError(
        "gateway/bad-request",
        "git/status requires projectId",
        {},
      );
    }
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      const filters = await filterOverrides(root, signal);
      const status = await runGit(
        root,
        [
          ...filters,
          "-c",
          "status.submoduleSummary=false",
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          IGNORE_SUBMODULE_DIRT,
          "--",
          ".",
        ],
        signal,
      );
      return { status: decodeText(status) };
    } catch (error: unknown) {
      throw new RemoteError(
        "git/command-failed",
        `git status failed: ${errorMessage(error)}`,
        { projectId: request.projectId, operation: "status" },
      );
    }
  }

  @Remote
  async diff(
    request: GitRequest,
    signal: AbortSignal,
  ): Promise<{ readonly patch: string }> {
    if (!validRequest(request)) {
      throw new RemoteError(
        "gateway/bad-request",
        "git/diff requires projectId",
        {},
      );
    }
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      const base = await diffBase(root, signal);
      const filters = await filterOverrides(root, signal);
      const patch = await runGit(
        root,
        [
          ...filters,
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          "--binary",
          "--find-renames",
          IGNORE_SUBMODULE_DIRT,
          "--submodule=short",
          base,
          "--",
          ".",
        ],
        signal,
      );
      return { patch: decodeText(patch) };
    } catch (error: unknown) {
      throw new RemoteError(
        "git/command-failed",
        `git diff failed: ${errorMessage(error)}`,
        { projectId: request.projectId, operation: "diff" },
      );
    }
  }
}
