import { execFile, spawn } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import type { Context } from "@deepseek-ai/cordis";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";

import { contained, projectRoot } from "./project.js";
import { decodeText, decodeTextPrefix, MAX_TEXT_BYTES, TextBudgetExceededError } from "./text.js";

const execFileAsync = promisify(execFile);
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
// Keep gitlink changes without running status inside submodule worktrees.
const IGNORE_SUBMODULE_DIRT = "--ignore-submodules=dirty";
const MAX_STDERR_DIAGNOSTIC_BYTES = 64 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/u;
const GIT_BINARY_PATCH_RE = /^(?:GIT binary patch|Binary files .+ differ)$/mu;

export interface GitRequest {
  readonly projectId: string;
}

export interface GitStatusResponse {
  readonly status: string;
  readonly repoPrefix?: string;
}

export interface GitDiffRequest extends GitRequest {
  readonly path?: string;
  readonly allowTruncated?: boolean;
}

export interface GitDiffResponse {
  readonly patch: string;
  readonly truncated?: boolean;
  readonly binary?: boolean;
  readonly untracked?: boolean;
  readonly totalBytes?: number;
  readonly limitBytes?: number;
}

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    "git/command-failed": {
      readonly projectId: string;
      readonly operation: "status" | "diff";
    };
    "git/budget-exceeded": {
      readonly projectId: string;
      readonly operation: "status" | "diff";
      readonly limitBytes: number;
      readonly actualBytes?: number;
      readonly path?: string;
    };
  }
}

function validRequest(request: GitRequest): boolean {
  return typeof request?.projectId === "string" && request.projectId.length > 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function isMaxBufferError(error: unknown): boolean {
  return isErrno(error, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
}

function isGitBinaryPatch(patch: string): boolean {
  return GIT_BINARY_PATCH_RE.test(patch);
}

function trimToLastCompleteLine(text: string): string {
  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline === -1) return text;
  return text.slice(0, lastNewline + 1);
}

function gitBaseArgs(args: readonly string[]): string[] {
  return [
    "--no-pager",
    "--no-optional-locks",
    "-c",
    // Empty means false on modern Git and is not an executable path on older Git.
    "core.fsmonitor=",
    "-c",
    `core.hooksPath=${NULL_DEVICE}`,
    ...args,
  ];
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
  const result = await execFileAsync("git", gitBaseArgs(args), {
    cwd: root,
    encoding: "buffer",
    env: gitReadEnv(),
    maxBuffer: MAX_TEXT_BYTES,
    signal,
    windowsHide: true,
  });
  return result.stdout;
}

interface BoundedGitOutput {
  readonly stdout: Buffer;
  readonly truncated: boolean;
}

function runGitBounded(
  root: string,
  args: readonly string[],
  limitBytes: number,
  signal: AbortSignal,
): Promise<BoundedGitOutput> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(signal.reason ?? new Error("git command aborted"));
      return;
    }

    const child = spawn("git", gitBaseArgs(args), {
      cwd: root,
      env: gitReadEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let collectedBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };

    const finishResolve = (value: BoundedGitOutput) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(value);
    };

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(error);
    };

    const stopChild = () => {
      child.stdout.destroy();
      child.stderr.destroy();
      child.kill();
    };

    const onAbort = () => {
      stopChild();
      finishReject(signal.reason ?? new Error("git command aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated || settled) return;
      const remaining = limitBytes - collectedBytes;
      if (chunk.byteLength <= remaining) {
        stdoutChunks.push(chunk);
        collectedBytes += chunk.byteLength;
        return;
      }
      if (remaining > 0) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        collectedBytes += remaining;
      }
      truncated = true;
      stopChild();
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (truncated || settled || stderrBytes >= MAX_STDERR_DIAGNOSTIC_BYTES) return;
      const remaining = MAX_STDERR_DIAGNOSTIC_BYTES - stderrBytes;
      const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    });

    child.on("error", (error) => {
      finishReject(error);
    });

    child.on("close", (code, exitSignal) => {
      if (signal.aborted) {
        finishReject(signal.reason ?? new Error("git command aborted"));
        return;
      }
      if (truncated) {
        finishResolve({
          stdout: Buffer.concat(stdoutChunks, collectedBytes),
          truncated: true,
        });
        return;
      }
      if (code === 0) {
        finishResolve({
          stdout: Buffer.concat(stdoutChunks, collectedBytes),
          truncated: false,
        });
        return;
      }
      const stderrText = Buffer.concat(stderrChunks, stderrBytes).toString("utf8").trim();
      finishReject(
        new Error(
          stderrText || `git exited with ${code !== null ? `code ${code}` : `signal ${exitSignal}`}`,
        ),
      );
    });
  });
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

async function repoPrefix(root: string, signal: AbortSignal): Promise<string> {
  const raw = decodeText(await runGit(root, ["rev-parse", "--show-prefix"], signal));
  return raw.replace(/\r?\n$/u, "");
}

interface ValidatedGitPath {
  readonly relPosix: string;
  readonly exists: boolean;
  readonly canonicalPath?: string;
  readonly entryStat?: Stats;
}

async function assertAncestorsContained(
  root: string,
  targetPath: string,
  projectId: string,
  rawPath: string,
): Promise<void> {
  let cursor = targetPath;
  while (true) {
    try {
      const resolved = await realpath(cursor);
      if (!contained(root, resolved)) {
        throw new RemoteError(
          "project/path-outside",
          `path "${rawPath}" resolves outside project "${projectId}"`,
          { projectId, path: rawPath },
        );
      }
      return;
    } catch (error: unknown) {
      if (error instanceof RemoteError) throw error;
      if (!isErrno(error, "ENOENT") && !isErrno(error, "ENOTDIR")) {
        throw error;
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        throw new RemoteError(
          "project/path-outside",
          `path "${rawPath}" resolves outside project "${projectId}"`,
          { projectId, path: rawPath },
        );
      }
      cursor = parent;
    }
  }
}

async function validateGitRelativePath(
  root: string,
  rawPath: string,
  projectId: string,
): Promise<ValidatedGitPath> {
  if (rawPath.length === 0 || CONTROL_CHAR_RE.test(rawPath)) {
    throw new RemoteError(
      "gateway/bad-request",
      "git/diff path must be a non-empty relative path without control characters",
      {},
    );
  }
  if (
    rawPath.startsWith("/")
    || rawPath.startsWith("\\")
    || isAbsolute(rawPath)
    || WINDOWS_DRIVE_RE.test(rawPath)
    || rawPath.split(/[/\\]/u).includes("..")
  ) {
    throw new RemoteError(
      "project/path-outside",
      `path "${rawPath}" is outside project "${projectId}"`,
      { projectId, path: rawPath },
    );
  }

  const candidate = resolve(root, rawPath);
  const rel = relative(root, candidate);
  if (rel === "") {
    throw new RemoteError(
      "gateway/bad-request",
      "git/diff path must refer to a file inside the project",
      {},
    );
  }
  if (!contained(root, candidate)) {
    throw new RemoteError(
      "project/path-outside",
      `path "${rawPath}" is outside project "${projectId}"`,
      { projectId, path: rawPath },
    );
  }

  const relPosix = rel.split(sep).join("/");
  const segments = relPosix.split("/");
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    const next = join(current, segments[index]!);
    const isLeaf = index === segments.length - 1;
    let entryStat: Stats;
    try {
      entryStat = await lstat(next);
    } catch (error: unknown) {
      if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) {
        return { relPosix, exists: false };
      }
      throw error;
    }

    if (entryStat.isSymbolicLink()) {
      const target = await readlink(next);
      const logicalTarget = resolve(current, target);
      if (!contained(root, logicalTarget)) {
        throw new RemoteError(
          "project/path-outside",
          `path "${rawPath}" resolves outside project "${projectId}"`,
          { projectId, path: rawPath },
        );
      }
      try {
        const resolved = await realpath(next);
        if (!contained(root, resolved)) {
          throw new RemoteError(
            "project/path-outside",
            `path "${rawPath}" resolves outside project "${projectId}"`,
            { projectId, path: rawPath },
          );
        }
        if (isLeaf) {
          return { relPosix, exists: true, canonicalPath: next, entryStat };
        }
        current = resolved;
      } catch (error: unknown) {
        if (error instanceof RemoteError) throw error;
        if (!isErrno(error, "ENOENT") && !isErrno(error, "ENOTDIR")) {
          throw error;
        }
        await assertAncestorsContained(root, logicalTarget, projectId, rawPath);
        if (isLeaf) {
          return { relPosix, exists: true, canonicalPath: next, entryStat };
        }
        return { relPosix, exists: false };
      }
      continue;
    }

    if (isLeaf) {
      return { relPosix, exists: true, canonicalPath: next, entryStat };
    }
    current = next;
  }

  return { relPosix, exists: false };
}

function isPorcelainPathUntracked(statusOutput: string, expectedRepoPath: string): boolean {
  const tokens = statusOutput.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const entryPath = entry.slice(3);
    if (x === "?" && y === "?" && entryPath === expectedRepoPath) {
      return true;
    }
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i += 1; // Skip paired source path in -z porcelain output.
    }
  }
  return false;
}

interface SynthesizedPatch {
  readonly patch: string;
  readonly truncated: boolean;
}

function synthesizeNewFilePatch(
  displayPath: string,
  mode: string,
  text: string,
  sourceTruncated: boolean,
  limitBytes: number,
): SynthesizedPatch {
  const headerPrefix = `diff --git a/${displayPath} b/${displayPath}\n`
    + `new file mode ${mode}\n`
    + `--- /dev/null\n`
    + `+++ b/${displayPath}\n`;
  const headerPrefixBytes = Buffer.byteLength(headerPrefix, "utf8");

  if (text.length === 0 && !sourceTruncated) {
    if (headerPrefixBytes > limitBytes) {
      return {
        patch: trimToLastCompleteLine(
          decodeTextPrefix(Buffer.from(headerPrefix, "utf8"), limitBytes).text,
        ),
        truncated: true,
      };
    }
    return { patch: headerPrefix, truncated: false };
  }

  const endsWithNewline = text.endsWith("\n");
  const lines = endsWithNewline ? text.slice(0, -1).split("\n") : text.split("\n");
  // Drop a potentially split final line when raw input was already truncated mid-line.
  if (sourceTruncated && !endsWithNewline && lines.length > 1) {
    lines.pop();
  }

  const emittedLines: string[] = [];
  let bodyBytes = 0;
  let truncated = sourceTruncated;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const isFinalLineOfCompleteFile = !sourceTruncated && i === lines.length - 1;
    const lineChunk = isFinalLineOfCompleteFile && !endsWithNewline
      ? `+${line}\n\\ No newline at end of file\n`
      : `+${line}\n`;
    const lineBytes = Buffer.byteLength(lineChunk, "utf8");
    const hunkHeader = `@@ -0,0 +1,${emittedLines.length + 1} @@\n`;
    const candidateBytes = headerPrefixBytes
      + Buffer.byteLength(hunkHeader, "utf8")
      + bodyBytes
      + lineBytes;

    if (candidateBytes <= limitBytes) {
      emittedLines.push(lineChunk);
      bodyBytes += lineBytes;
    } else {
      truncated = true;
      break;
    }
  }

  // Handle a single very long line (e.g. minified file without newlines) so
  // truncated previews still show a bounded UTF-8 prefix instead of an empty hunk.
  if (truncated && emittedLines.length === 0 && lines.length > 0) {
    const hunkHeader = "@@ -0,0 +1,1 @@\n";
    const overhead = headerPrefixBytes + Buffer.byteLength(hunkHeader, "utf8") + 2;
    const remaining = limitBytes - overhead;
    if (remaining > 0) {
      const firstLineBuf = Buffer.from(lines[0]!, "utf8");
      const bounded = decodeTextPrefix(firstLineBuf, remaining);
      emittedLines.push(`+${bounded.text}\n`);
    }
  }

  if (emittedLines.length === 0) {
    if (headerPrefixBytes <= limitBytes) {
      return { patch: headerPrefix, truncated };
    }
    return {
      patch: trimToLastCompleteLine(
        decodeTextPrefix(Buffer.from(headerPrefix, "utf8"), limitBytes).text,
      ),
      truncated: true,
    };
  }

  const patch = `${headerPrefix}@@ -0,0 +1,${emittedLines.length} @@\n${emittedLines.join("")}`;
  return { patch, truncated };
}

async function diffUntrackedFile(
  validated: ValidatedGitPath,
  displayPath: string,
  rawPath: string,
  projectId: string,
  allowTruncated: boolean,
  signal: AbortSignal,
): Promise<GitDiffResponse> {
  if (!validated.exists || !validated.canonicalPath || !validated.entryStat) {
    return {
      patch: "",
      truncated: false,
      binary: false,
      untracked: true,
      totalBytes: 0,
    };
  }

  if (validated.entryStat.isSymbolicLink()) {
    const target = await readlink(validated.canonicalPath);
    const totalBytes = Buffer.byteLength(target, "utf8");
    const synthesized = synthesizeNewFilePatch(
      displayPath,
      "120000",
      target,
      false,
      MAX_TEXT_BYTES,
    );
    if (synthesized.truncated && !allowTruncated) {
      throw new RemoteError(
        "git/budget-exceeded",
        `Untracked symlink "${rawPath}" exceeds the 512 KiB text budget.`,
        {
          projectId,
          operation: "diff",
          limitBytes: MAX_TEXT_BYTES,
          ...(totalBytes > MAX_TEXT_BYTES ? { actualBytes: totalBytes } : {}),
          path: rawPath,
        },
      );
    }
    return synthesized.truncated
      ? {
        patch: synthesized.patch,
        truncated: true,
        binary: false,
        untracked: true,
        totalBytes,
        limitBytes: MAX_TEXT_BYTES,
      }
      : {
        patch: synthesized.patch,
        truncated: false,
        binary: false,
        untracked: true,
        totalBytes,
      };
  }

  if (!validated.entryStat.isFile()) {
    throw new Error("untracked path is not a regular file");
  }

  signal.throwIfAborted();
  const flags = constants.O_RDONLY
    | (constants.O_NONBLOCK ?? 0)
    | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(validated.canonicalPath, flags);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      throw new Error("untracked path is not a regular file");
    }
    const bytes = Buffer.alloc(MAX_TEXT_BYTES + 1);
    let offset = 0;
    while (offset < bytes.byteLength) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read({
        buffer: bytes,
        offset,
        length: bytes.byteLength - offset,
        position: offset,
      });
      if (bytesRead === 0) break;
      offset += bytesRead;
    }

    const totalBytes = Math.max(metadata.size, offset);
    const decoded = decodeTextPrefix(bytes.subarray(0, offset), MAX_TEXT_BYTES, totalBytes);
    if (decoded.isBinary) {
      return {
        patch: "",
        truncated: false,
        binary: true,
        untracked: true,
        totalBytes,
        limitBytes: MAX_TEXT_BYTES,
      };
    }

    const mode = (metadata.mode & 0o111) !== 0 ? "100755" : "100644";
    const synthesized = synthesizeNewFilePatch(
      displayPath,
      mode,
      decoded.text,
      decoded.truncated,
      MAX_TEXT_BYTES,
    );
    if (synthesized.truncated && !allowTruncated) {
      throw new RemoteError(
        "git/budget-exceeded",
        `Untracked file "${rawPath}" exceeds the 512 KiB text budget.`,
        {
          projectId,
          operation: "diff",
          limitBytes: MAX_TEXT_BYTES,
          ...(totalBytes > MAX_TEXT_BYTES ? { actualBytes: totalBytes } : {}),
          path: rawPath,
        },
      );
    }

    return synthesized.truncated
      ? {
        patch: synthesized.patch,
        truncated: true,
        binary: false,
        untracked: true,
        totalBytes,
        limitBytes: MAX_TEXT_BYTES,
      }
      : {
        patch: synthesized.patch,
        truncated: false,
        binary: false,
        untracked: true,
        totalBytes,
      };
  } finally {
    await handle.close();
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
  ): Promise<GitStatusResponse> {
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
      const decodedStatus = decodeText(status);
      const prefix = (await repoPrefix(root, signal)).replace(/\/+$/u, "");
      return prefix.length > 0
        ? { status: decodedStatus, repoPrefix: prefix }
        : { status: decodedStatus };
    } catch (error: unknown) {
      if (error instanceof RemoteError) throw error;
      if (isMaxBufferError(error) || error instanceof TextBudgetExceededError) {
        throw new RemoteError(
          "git/budget-exceeded",
          "Workspace git status exceeds the 512 KiB text budget.",
          {
            projectId: request.projectId,
            operation: "status",
            limitBytes: MAX_TEXT_BYTES,
            ...(error instanceof TextBudgetExceededError && error.actualBytes !== undefined
              ? { actualBytes: error.actualBytes }
              : {}),
          },
        );
      }
      throw new RemoteError(
        "git/command-failed",
        `git status failed: ${errorMessage(error)}`,
        { projectId: request.projectId, operation: "status" },
      );
    }
  }

  @Remote
  async diff(
    request: GitDiffRequest,
    signal: AbortSignal,
  ): Promise<GitDiffResponse> {
    if (
      !validRequest(request)
      || (request.path !== undefined && typeof request.path !== "string")
      || (request.allowTruncated !== undefined && typeof request.allowTruncated !== "boolean")
    ) {
      throw new RemoteError(
        "gateway/bad-request",
        "git/diff requires projectId and valid optional path/allowTruncated parameters",
        {},
      );
    }

    const root = await projectRoot(this.ctx, request.projectId);
    const allowTruncated = request.allowTruncated === true;

    if (request.path === undefined) {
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
        if (error instanceof RemoteError) throw error;
        if (isMaxBufferError(error) || error instanceof TextBudgetExceededError) {
          throw new RemoteError(
            "git/budget-exceeded",
            "Workspace diff exceeds the 512 KiB text budget.",
            {
              projectId: request.projectId,
              operation: "diff",
              limitBytes: MAX_TEXT_BYTES,
              ...(error instanceof TextBudgetExceededError && error.actualBytes !== undefined
                ? { actualBytes: error.actualBytes }
                : {}),
            },
          );
        }
        throw new RemoteError(
          "git/command-failed",
          `git diff failed: ${errorMessage(error)}`,
          { projectId: request.projectId, operation: "diff" },
        );
      }
    }

    const rawPath = request.path;

    try {
      const validated = await validateGitRelativePath(root, rawPath, request.projectId);
      const filters = await filterOverrides(root, signal);
      const prefix = await repoPrefix(root, signal);
      const displayPath = `${prefix}${validated.relPosix}`;

      const statusBuf = await runGit(
        root,
        [
          "--literal-pathspecs",
          ...filters,
          "-c",
          "status.submoduleSummary=false",
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          IGNORE_SUBMODULE_DIRT,
          "--",
          validated.relPosix,
        ],
        signal,
      );
      const isUntracked = isPorcelainPathUntracked(decodeText(statusBuf), displayPath);

      if (isUntracked) {
        return await diffUntrackedFile(
          validated,
          displayPath,
          rawPath,
          request.projectId,
          allowTruncated,
          signal,
        );
      }

      const base = await diffBase(root, signal);
      // Omit --binary so tracked binary files emit a short marker rather than base85 payloads.
      const diffArgs = [
        "--literal-pathspecs",
        ...filters,
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--find-renames",
        IGNORE_SUBMODULE_DIRT,
        "--submodule=short",
        base,
        "--",
        validated.relPosix,
      ];

      if (allowTruncated) {
        const bounded = await runGitBounded(root, diffArgs, MAX_TEXT_BYTES, signal);
        const decoded = decodeTextPrefix(
          bounded.stdout,
          MAX_TEXT_BYTES,
          bounded.truncated ? MAX_TEXT_BYTES + 1 : bounded.stdout.byteLength,
        );
        if (decoded.isBinary) {
          return {
            patch: "",
            truncated: bounded.truncated,
            binary: true,
            untracked: false,
            limitBytes: MAX_TEXT_BYTES,
            ...(bounded.truncated ? {} : { totalBytes: bounded.stdout.byteLength }),
          };
        }
        if (bounded.truncated) {
          const prefixText = trimToLastCompleteLine(decoded.text);
          if (isGitBinaryPatch(prefixText)) {
            return {
              patch: "",
              truncated: false,
              binary: true,
              untracked: false,
              limitBytes: MAX_TEXT_BYTES,
            };
          }
          return {
            patch: prefixText,
            truncated: true,
            limitBytes: MAX_TEXT_BYTES,
            binary: false,
            untracked: false,
          };
        }
        if (isGitBinaryPatch(decoded.text)) {
          return {
            patch: "",
            truncated: false,
            binary: true,
            untracked: false,
            limitBytes: MAX_TEXT_BYTES,
          };
        }
        return {
          patch: decoded.text,
          truncated: false,
          totalBytes: bounded.stdout.byteLength,
          binary: false,
          untracked: false,
        };
      }

      const stdout = await runGit(root, diffArgs, signal);
      const decoded = decodeTextPrefix(stdout, MAX_TEXT_BYTES);
      if (decoded.isBinary) {
        return {
          patch: "",
          truncated: false,
          totalBytes: stdout.byteLength,
          binary: true,
          untracked: false,
          limitBytes: MAX_TEXT_BYTES,
        };
      }
      if (isGitBinaryPatch(decoded.text)) {
        return {
          patch: "",
          truncated: false,
          binary: true,
          untracked: false,
          limitBytes: MAX_TEXT_BYTES,
        };
      }
      return {
        patch: decoded.text,
        truncated: false,
        totalBytes: stdout.byteLength,
        binary: false,
        untracked: false,
      };
    } catch (error: unknown) {
      if (error instanceof RemoteError) throw error;
      if (isMaxBufferError(error) || error instanceof TextBudgetExceededError) {
        throw new RemoteError(
          "git/budget-exceeded",
          `Diff for "${rawPath}" exceeds the 512 KiB text budget.`,
          {
            projectId: request.projectId,
            operation: "diff",
            limitBytes: MAX_TEXT_BYTES,
            path: rawPath,
            ...(error instanceof TextBudgetExceededError && error.actualBytes !== undefined
              ? { actualBytes: error.actualBytes }
              : {}),
          },
        );
      }
      throw new RemoteError(
        "git/command-failed",
        `git diff failed: ${errorMessage(error)}`,
        { projectId: request.projectId, operation: "diff" },
      );
    }
  }
}
