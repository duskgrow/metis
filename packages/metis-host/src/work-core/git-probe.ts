import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { WorkError } from "./errors.js";
import { systemClock } from "./interfaces.js";
import type {
  Clock,
  CommandExecutionInput,
  CommandExecutionOutput,
  CommandExecutor,
  GitRepoInfo,
  VcsProbe,
} from "./interfaces.js";
import type { GitDiffSummary } from "./types.js";

const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_KILL_GRACE_MS = 5_000;
const DEFAULT_GIT_TIMEOUT_MS = 30_000;
const DEFAULT_GIT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const KILLED_PIPE_FLUSH_GRACE_MS = 250;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/**
 * Normalizes a repository-relative path to POSIX form without leading `./` or
 * trailing `/`. Returns `null` for absolute paths, drive-qualified paths, NUL
 * bytes, `..` traversal segments, or paths that normalize to empty (e.g. `""`,
 * `"."`, `"/"`).
 */
export function normalizeRepoPath(p: string): string | null {
  if (p.length === 0 || p.includes("\0")) {
    return null;
  }

  const slashPath = p.replace(/\\/g, "/");
  if (slashPath.startsWith("/") || WINDOWS_DRIVE_RE.test(slashPath)) {
    return null;
  }

  const normalizedSegments: string[] = [];
  for (const segment of slashPath.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      return null;
    }
    normalizedSegments.push(segment);
  }

  if (normalizedSegments.length === 0) {
    return null;
  }

  return normalizedSegments.join("/");
}

/**
 * Checks whether `filePath` equals `prefix` or lies beneath `prefix/`.
 * Rejects escaping/absolute paths and empty prefixes rather than silently
 * matching every path.
 */
export function pathWithin(filePath: string, prefix: string): boolean {
  const normFile = normalizeRepoPath(filePath);
  const normPrefix = normalizeRepoPath(prefix);
  if (normFile === null || normPrefix === null) {
    return false;
  }
  return normFile === normPrefix || normFile.startsWith(`${normPrefix}/`);
}

/**
 * Parses `git status --porcelain=v1 -z` output into affected repository paths.
 * For rename (`R`) and copy (`C`) records, preserves both the destination path
 * and the following NUL-delimited original path (which carries no `XY ` prefix).
 */
export function parsePorcelainZStatus(stdout: string): string[] {
  if (stdout.length === 0) {
    return [];
  }

  const tokens = stdout.split("\0");
  const paths: string[] = [];
  const seen = new Set<string>();

  const pushPath = (raw: string): void => {
    if (raw.length === 0 || seen.has(raw)) {
      return;
    }
    seen.add(raw);
    paths.push(raw);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (entry === undefined || entry.length < 4 || entry[2] !== " ") {
      continue;
    }

    const x = entry[0] ?? "";
    const y = entry[1] ?? "";
    pushPath(entry.slice(3));

    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const origPath = tokens[i + 1];
      if (origPath !== undefined) {
        pushPath(origPath);
        i += 1;
      }
    }
  }

  return paths;
}

export interface ParsedNumstat {
  filesChanged: number;
  insertions: number;
  deletions: number;
  files: string[];
}

/**
 * Parses `git diff --numstat -z` output, including rename/copy records whose
 * third tab field is empty followed by `old_path\0new_path\0`.
 */
export function parseNumstatZ(stdout: string): ParsedNumstat {
  if (stdout.length === 0) {
    return { filesChanged: 0, insertions: 0, deletions: 0, files: [] };
  }

  const tokens = stdout.split("\0");
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  const files: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token.length === 0) {
      continue;
    }

    const parts = token.split("\t");
    if (parts.length < 3) {
      continue;
    }

    const addedStr = parts[0] ?? "";
    const deletedStr = parts[1] ?? "";
    const pathPart = parts.slice(2).join("\t");

    if (/^\d+$/.test(addedStr)) {
      insertions += Number(addedStr);
    }
    if (/^\d+$/.test(deletedStr)) {
      deletions += Number(deletedStr);
    }

    if (pathPart.length === 0) {
      // Rename or copy entry: next two NUL-delimited tokens are old and new path.
      const newPath = tokens[i + 2];
      if (newPath !== undefined && newPath.length > 0) {
        files.push(newPath);
        filesChanged += 1;
      }
      i += 2;
    } else {
      files.push(pathPart);
      filesChanged += 1;
    }
  }

  return { filesChanged, insertions, deletions, files };
}

class BoundedBufferCollector {
  private readonly chunks: Buffer[] = [];
  private collectedBytes = 0;
  private wasTruncated = false;

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer): void {
    if (chunk.length === 0) {
      return;
    }
    const remaining = this.maxBytes - this.collectedBytes;
    if (remaining <= 0) {
      this.wasTruncated = true;
      return;
    }
    if (chunk.length <= remaining) {
      this.chunks.push(chunk);
      this.collectedBytes += chunk.length;
    } else {
      this.chunks.push(chunk.subarray(0, remaining));
      this.collectedBytes += remaining;
      this.wasTruncated = true;
    }
  }

  get truncated(): boolean {
    return this.wasTruncated;
  }

  toUtf8(): string {
    if (this.chunks.length === 0) {
      return "";
    }
    return Buffer.concat(this.chunks, this.collectedBytes).toString("utf8");
  }
}

function signalProcessTree(
  pid: number | undefined,
  child: ReturnType<typeof spawn>,
  sig: NodeJS.Signals,
  detached: boolean,
): void {
  if (detached && pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Process group may already be gone; fall through to direct child kill.
    }
  }
  try {
    child.kill(sig);
  } catch {
    // Child already exited.
  }
}

export interface AsyncCommandExecutionOutput extends CommandExecutionOutput {
  outputSha256: string;
  truncated: boolean;
}

export interface AsyncCommandExecutorOptions {
  clock?: Clock;
  defaultMaxOutputBytes?: number;
  killGraceMs?: number;
}

export class AsyncCommandExecutor implements CommandExecutor {
  private readonly clock: Clock;
  private readonly defaultMaxOutputBytes: number;
  private readonly killGraceMs: number;

  constructor(options: AsyncCommandExecutorOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.defaultMaxOutputBytes = options.defaultMaxOutputBytes
      ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  }

  async execute(
    input: CommandExecutionInput,
  ): Promise<AsyncCommandExecutionOutput> {
    const startMs = this.clock.now().getTime();
    const maxBytes = Math.max(
      0,
      input.maxOutputBytes ?? this.defaultMaxOutputBytes,
    );

    if (input.signal?.aborted) {
      return {
        exitCode: null,
        signal: "SIGTERM",
        stdout: "",
        stderr: "",
        combinedOutput: "",
        timedOut: false,
        durationMs: 0,
        outputSha256: createHash("sha256").digest("hex"),
        truncated: false,
      };
    }

    const detached = process.platform !== "win32";
    const env: NodeJS.ProcessEnv = input.env !== undefined
      ? { ...process.env, ...input.env }
      : { ...process.env };

    return await new Promise<AsyncCommandExecutionOutput>((resolvePromise, rejectPromise) => {
      const child = spawn(input.command, {
        cwd: input.cwd,
        env,
        shell: true,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached,
      });

      const stdoutBuf = new BoundedBufferCollector(maxBytes);
      const stderrBuf = new BoundedBufferCollector(maxBytes);
      const combinedBuf = new BoundedBufferCollector(maxBytes);
      const hasher = createHash("sha256");

      let settled = false;
      let timedOut = false;
      let terminationStarted = false;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let pipeFlushTimer: NodeJS.Timeout | undefined;
      let observedExitCode: number | null = null;
      let observedSignal: NodeJS.Signals | null = null;

      const cleanup = (): void => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
          timeoutTimer = undefined;
        }
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
        if (pipeFlushTimer !== undefined) {
          clearTimeout(pipeFlushTimer);
          pipeFlushTimer = undefined;
        }
        if (input.signal !== undefined) {
          input.signal.removeEventListener("abort", onAbort);
        }
      };

      const finish = (
        exitCode: number | null,
        sig: NodeJS.Signals | null,
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        const durationMs = Math.max(0, this.clock.now().getTime() - startMs);
        resolvePromise({
          exitCode,
          signal: sig,
          stdout: stdoutBuf.toUtf8(),
          stderr: stderrBuf.toUtf8(),
          combinedOutput: combinedBuf.toUtf8(),
          timedOut,
          durationMs,
          outputSha256: hasher.digest("hex"),
          truncated: stdoutBuf.truncated
            || stderrBuf.truncated
            || combinedBuf.truncated,
        });
      };

      const terminate = (isTimeout: boolean): void => {
        if (isTimeout) {
          timedOut = true;
        }
        if (terminationStarted || settled) {
          return;
        }
        terminationStarted = true;
        signalProcessTree(child.pid, child, "SIGTERM", detached);

        killTimer = setTimeout(() => {
          signalProcessTree(child.pid, child, "SIGKILL", detached);
          // Guard against orphaned grandchildren holding stdio open after SIGKILL.
          pipeFlushTimer = setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(observedExitCode, observedSignal ?? "SIGKILL");
          }, KILLED_PIPE_FLUSH_GRACE_MS);
          pipeFlushTimer.unref();
        }, this.killGraceMs);
        killTimer.unref();
      };

      const onAbort = (): void => {
        terminate(false);
      };

      if (input.signal !== undefined) {
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      if (Number.isFinite(input.timeoutMs) && input.timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          terminate(true);
        }, input.timeoutMs);
        timeoutTimer.unref();
      }

      child.stdout?.on("data", (chunk: Buffer) => {
        hasher.update(chunk);
        stdoutBuf.append(chunk);
        combinedBuf.append(chunk);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        hasher.update(chunk);
        stderrBuf.append(chunk);
        combinedBuf.append(chunk);
      });

      child.on("error", (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        rejectPromise(err);
      });

      child.on("exit", (code: number | null, sig: NodeJS.Signals | null) => {
        observedExitCode = code;
        observedSignal = sig;
        if (terminationStarted && pipeFlushTimer === undefined) {
          pipeFlushTimer = setTimeout(() => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(code, sig);
          }, KILLED_PIPE_FLUSH_GRACE_MS);
          pipeFlushTimer.unref();
        }
      });

      child.on("close", (code: number | null, sig: NodeJS.Signals | null) => {
        finish(code, sig);
      });
    });
  }
}

interface GitSubprocessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("GIT_")) {
      delete env[key];
    }
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_ALLOW_PROTOCOL = "";
  return env;
}

async function execGitAsync(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<GitSubprocessResult> {
  const detached = process.platform !== "win32";
  return await new Promise<GitSubprocessResult>((resolvePromise, rejectPromise) => {
    const child = spawn("git", ["--no-pager", "-C", cwd, ...args], {
      env: gitEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached,
    });

    const stdoutBuf = new BoundedBufferCollector(maxOutputBytes);
    const stderrBuf = new BoundedBufferCollector(maxOutputBytes);

    let settled = false;
    let timedOut = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const finish = (exitCode: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolvePromise({
        exitCode,
        stdout: stdoutBuf.toUtf8(),
        stderr: stderrBuf.toUtf8(),
        timedOut,
      });
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        signalProcessTree(child.pid, child, "SIGTERM", detached);
        killTimer = setTimeout(() => {
          signalProcessTree(child.pid, child, "SIGKILL", detached);
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null);
        }, DEFAULT_KILL_GRACE_MS);
        killTimer.unref();
      }, timeoutMs);
      timeoutTimer.unref();
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf.append(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf.append(chunk);
    });

    child.on("error", (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectPromise(
        new WorkError(
          "work/git-failed",
          `git ${args[0] ?? ""} failed to spawn: ${err.message}`,
          { args: [...args], cwd },
          { cause: err },
        ),
      );
    });

    child.on("close", (code: number | null) => {
      finish(code);
    });
  });
}

export interface GitVcsProbeOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  tempBaseDir?: string;
}

export class GitVcsProbe implements VcsProbe {
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly tempBaseDir: string | undefined;

  constructor(options: GitVcsProbeOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes
      ?? DEFAULT_GIT_MAX_OUTPUT_BYTES;
    this.tempBaseDir = options.tempBaseDir;
  }

  private async runGit(
    cwd: string,
    args: readonly string[],
  ): Promise<GitSubprocessResult> {
    return await execGitAsync(cwd, args, this.timeoutMs, this.maxOutputBytes);
  }

  private async gitOk(
    cwd: string,
    args: readonly string[],
  ): Promise<string | null> {
    const result = await this.runGit(cwd, args);
    if (result.timedOut || result.exitCode !== 0) {
      return null;
    }
    return result.stdout;
  }

  private async refExists(root: string, ref: string): Promise<boolean> {
    return (await this.gitOk(root, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ])) !== null;
  }

  private async canonicalizePath(targetPath: string): Promise<string> {
    try {
      return await realpath(targetPath);
    } catch {
      return resolve(targetPath);
    }
  }

  /**
   * Returns HEAD commit SHA or `null` when the repository has no commits yet
   * (unborn HEAD) or is not a git repository.
   */
  async tryHeadCommit(root: string): Promise<string | null> {
    try {
      const output = await this.gitOk(root, ["rev-parse", "--verify", "HEAD"]);
      const trimmed = output?.trim() ?? "";
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    }
  }

  async detectGitRepo(dir: string): Promise<GitRepoInfo | null> {
    try {
      const topLevelRaw = await this.gitOk(dir, [
        "rev-parse",
        "--show-toplevel",
      ]);
      if (topLevelRaw === null || topLevelRaw.trim().length === 0) {
        return null;
      }

      const commonDirRaw = await this.gitOk(dir, [
        "rev-parse",
        "--git-common-dir",
      ]);
      if (commonDirRaw === null || commonDirRaw.trim().length === 0) {
        return null;
      }

      const rootPath = await this.canonicalizePath(
        resolve(dir, topLevelRaw.trim()),
      );
      const gitCommonDir = await this.canonicalizePath(
        resolve(dir, commonDirRaw.trim()),
      );

      const [currentBranchRaw, headCommit, remoteHeadRaw] = await Promise.all([
        this.gitOk(rootPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
        this.tryHeadCommit(rootPath),
        this.gitOk(rootPath, [
          "symbolic-ref",
          "--quiet",
          "--short",
          "refs/remotes/origin/HEAD",
        ]),
      ]);

      const currentBranch = currentBranchRaw !== null
          && currentBranchRaw.trim().length > 0
        ? currentBranchRaw.trim()
        : null;

      let defaultBranch: string | null = null;
      if (remoteHeadRaw !== null && remoteHeadRaw.trim().length > 0) {
        const stripped = remoteHeadRaw.trim().replace(/^origin\//, "");
        if (stripped.length > 0) {
          defaultBranch = stripped;
        }
      }

      if (defaultBranch === null) {
        for (const candidate of ["main", "master"]) {
          const existsLocal = await this.refExists(
            rootPath,
            `refs/heads/${candidate}`,
          );
          const existsRemote = existsLocal
            ? true
            : await this.refExists(
              rootPath,
              `refs/remotes/origin/${candidate}`,
            );
          if (existsLocal || existsRemote) {
            defaultBranch = candidate;
            break;
          }
        }
      }

      if (defaultBranch === null) {
        defaultBranch = currentBranch;
      }

      return {
        rootPath,
        gitCommonDir,
        defaultBranch,
        currentBranch,
        headCommit,
      };
    } catch {
      return null;
    }
  }

  /**
   * Resolves HEAD commit SHA. Satisfies `VcsProbe.headCommit(): Promise<string>`;
   * returns an empty string on unborn HEAD inside a valid repository rather
   * than crashing, and throws `WorkError("work/git-failed")` for non-git paths.
   */
  async headCommit(root: string): Promise<string> {
    const result = await this.runGit(root, ["rev-parse", "--verify", "HEAD"]);
    if (result.timedOut) {
      throw new WorkError(
        "work/git-failed",
        `git rev-parse HEAD timed out after ${this.timeoutMs}ms`,
        { root },
      );
    }
    if (result.exitCode === 0) {
      return result.stdout.trim();
    }

    // Distinguish unborn HEAD (valid git repository with zero commits) from an invalid repo.
    const gitDir = await this.gitOk(root, ["rev-parse", "--git-dir"]);
    if (gitDir !== null) {
      return "";
    }

    throw new WorkError(
      "work/git-failed",
      `git rev-parse HEAD failed: ${result.stderr.trim() || "not a git repository"}`,
      { root, exitCode: result.exitCode },
    );
  }

  async dirtyPaths(root: string): Promise<string[]> {
    const result = await this.runGit(root, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ]);
    if (result.timedOut || result.exitCode !== 0) {
      throw new WorkError(
        "work/git-failed",
        result.timedOut
          ? `git status timed out after ${this.timeoutMs}ms`
          : `git status failed: ${result.stderr.trim()}`,
        { root, exitCode: result.exitCode },
      );
    }
    return parsePorcelainZStatus(result.stdout);
  }

  async diffSummary(root: string, baseBranch: string): Promise<GitDiffSummary> {
    const head = await this.tryHeadCommit(root);
    const trimmedBase = baseBranch.trim();

    if (head === null) {
      return {
        baseRef: trimmedBase.length > 0 ? trimmedBase : "HEAD",
        headCommit: "",
        filesChanged: 0,
        insertions: 0,
        deletions: 0,
        files: [],
        isolated: false,
      };
    }

    let resolvedCandidate: string | null = null;
    if (trimmedBase.length > 0) {
      if (await this.refExists(root, trimmedBase)) {
        resolvedCandidate = trimmedBase;
      } else if (
        !trimmedBase.startsWith("origin/")
        && !trimmedBase.startsWith("refs/")
        && await this.refExists(root, `origin/${trimmedBase}`)
      ) {
        resolvedCandidate = `origin/${trimmedBase}`;
      }
    }

    let diffFrom: string | null = null;
    let baseRef: string = resolvedCandidate ?? head;

    if (resolvedCandidate !== null) {
      const mergeBaseRaw = await this.gitOk(root, [
        "merge-base",
        resolvedCandidate,
        "HEAD",
      ]);
      const mergeBase = mergeBaseRaw?.trim() ?? "";
      if (mergeBase.length > 0 && mergeBase !== head) {
        diffFrom = mergeBase;
        baseRef = resolvedCandidate;
      }
    }

    // If baseBranch does not exist or matches HEAD (e.g. direct commit on default
    // branch), fall back to HEAD~1..HEAD when available, otherwise empty diff.
    if (diffFrom === null) {
      if (await this.refExists(root, "HEAD~1")) {
        diffFrom = "HEAD~1";
        baseRef = "HEAD~1";
      } else {
        return {
          baseRef,
          headCommit: head,
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          files: [],
          isolated: false,
        };
      }
    }

    const diffResult = await this.runGit(root, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--numstat",
      "-z",
      diffFrom,
      "HEAD",
    ]);
    if (diffResult.timedOut || diffResult.exitCode !== 0) {
      throw new WorkError(
        "work/git-failed",
        diffResult.timedOut
          ? `git diff --numstat timed out after ${this.timeoutMs}ms`
          : `git diff --numstat failed: ${diffResult.stderr.trim()}`,
        { root, diffFrom, head, exitCode: diffResult.exitCode },
      );
    }

    const parsed = parseNumstatZ(diffResult.stdout);
    return {
      baseRef,
      headCommit: head,
      filesChanged: parsed.filesChanged,
      insertions: parsed.insertions,
      deletions: parsed.deletions,
      files: parsed.files,
      isolated: false,
    };
  }

  async withIsolatedWorktree<T>(
    root: string,
    commit: string,
    fn: (worktreePath: string) => Promise<T>,
  ): Promise<T> {
    const trimmedCommit = commit.trim();
    if (trimmedCommit.length === 0) {
      throw new WorkError(
        "work/git-failed",
        "Cannot create isolated worktree without a valid commit SHA",
        { root },
      );
    }

    const tempParent = await mkdtemp(
      join(this.tempBaseDir ?? tmpdir(), "metis-work-wt-"),
    );
    const worktreeDir = join(tempParent, "tree");
    let worktreeAdded = false;

    try {
      const addResult = await this.runGit(root, [
        "worktree",
        "add",
        "--detach",
        "--no-checkout",
        worktreeDir,
        trimmedCommit,
      ]);
      if (addResult.timedOut || addResult.exitCode !== 0) {
        throw new WorkError(
          "work/git-failed",
          addResult.timedOut
            ? `git worktree add timed out after ${this.timeoutMs}ms`
            : `git worktree add failed: ${addResult.stderr.trim()}`,
          { root, commit: trimmedCommit, exitCode: addResult.exitCode },
        );
      }
      worktreeAdded = true;

      const checkoutResult = await this.runGit(worktreeDir, [
        "checkout",
        "--force",
        trimmedCommit,
      ]);
      if (checkoutResult.timedOut || checkoutResult.exitCode !== 0) {
        throw new WorkError(
          "work/git-failed",
          checkoutResult.timedOut
            ? `git checkout in isolated worktree timed out after ${this.timeoutMs}ms`
            : `git checkout in isolated worktree failed: ${checkoutResult.stderr.trim()}`,
          {
            root,
            worktreeDir,
            commit: trimmedCommit,
            exitCode: checkoutResult.exitCode,
          },
        );
      }

      return await fn(worktreeDir);
    } finally {
      let removed = false;
      if (worktreeAdded) {
        try {
          const removeResult = await this.runGit(root, [
            "worktree",
            "remove",
            "--force",
            worktreeDir,
          ]);
          removed = !removeResult.timedOut && removeResult.exitCode === 0;
        } catch {
          removed = false;
        }
      }

      await rm(tempParent, { recursive: true, force: true }).catch(() => {
        // Best-effort cleanup; avoid masking the caller's error.
      });

      if (worktreeAdded && !removed) {
        await this.runGit(root, ["worktree", "prune"]).catch(() => {
          // Best-effort metadata cleanup.
        });
      }
    }
  }
}
