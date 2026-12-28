import { execFile } from "node:child_process";
import { randomBytes as nodeRandomBytes } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { resolveMetisHome, resolveMetisWorktreesDir } from "@metis/dsh-adapter";
import { expandHostCwd, resolveHostCommandEnv } from "./host-runtime-env.ts";

export const WORKSPACE_GIT_PATH = "/api/metis/workspace-git";
export const WORKSPACE_GIT_CHECKOUT_PATH = "/api/metis/workspace-git/checkout";
export const WORKSPACE_GIT_WORKTREE_PATH = "/api/metis/workspace-git/worktree";
export const WORKSPACE_GIT_WORKTREES_PATH =
  "/api/metis/workspace-git/worktrees";
export const WORKSPACE_GIT_WORKTREE_REMOVE_PATH =
  "/api/metis/workspace-git/worktree/remove";
export const WORKSPACE_PATHS_CHECK_PATH = "/api/metis/workspace-paths/check";

const DEFAULT_CACHE_TTL_MS = 2_500;
const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const DEFAULT_HEAD_RETRY_DELAY_MS = 40;
const GIT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_BRANCHES = 200;
const MAX_CHECK_PATHS = 200;
const PATH_CHECK_CONCURRENCY = 16;
const WORKTREE_STATUS_CONCURRENCY = 8;
const SHORT_SHA_LENGTH = 7;
const MAX_WORKTREE_SLUG_LENGTH = 48;
const MAX_WORKTREE_COLLISION_INDEX = 20;
const WINDOWS_RESERVED_DEVICE_RE =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

export type WorkspaceGitMergeState =
  "merge" | "rebase" | "cherry-pick" | "revert";

export interface WorkspaceGitBranchInfo {
  readonly name: string;
  readonly current: boolean;
  readonly isRemote?: boolean;
  readonly headSha?: string;
}

export interface WorkspaceGitWireResponse {
  readonly cwd: string;
  readonly pathExists: boolean;
  readonly isGitRepo: boolean;
  readonly repoRoot?: string;
  readonly mainRepoRoot?: string;
  readonly commonDir?: string;
  readonly isWorktree: boolean;
  readonly branch: string;
  readonly detached: boolean;
  readonly headSha?: string;
  readonly mergeState?: WorkspaceGitMergeState | null;
  readonly dirtyCount?: number;
  readonly stagedCount?: number;
  readonly unstagedCount?: number;
  readonly untrackedCount?: number;
  readonly ahead?: number;
  readonly behind?: number;
  readonly upstream?: string | null;
  readonly branches?: readonly WorkspaceGitBranchInfo[];
  readonly refreshedAt: number;
}

export interface WorkspaceGitCheckoutRequest {
  readonly cwd: string;
  readonly branch: string;
  readonly create?: boolean;
  readonly baseRef?: string;
}

export interface WorkspaceGitWorktreeRequest {
  readonly cwd: string;
  readonly baseRef?: string;
  readonly branchName?: string;
  readonly existingBranch?: string;
  readonly metisHome?: string;
}

export interface WorkspaceGitWorktreeWireResponse {
  readonly ok: true;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly repoRoot: string;
  readonly git: WorkspaceGitWireResponse;
}

export interface WorkspaceGitWorktreeEntry {
  readonly path: string;
  readonly branch: string;
  readonly headSha?: string;
  readonly detached: boolean;
  readonly isMain: boolean;
  readonly isManaged: boolean;
  readonly pathExists: boolean;
  readonly dirtyCount?: number;
  readonly prunable?: boolean;
}

export interface WorkspaceGitWorktreesWireResponse {
  readonly repoRoot: string;
  readonly managedRoot: string;
  readonly worktrees: readonly WorkspaceGitWorktreeEntry[];
  readonly refreshedAt: number;
}

export interface WorkspaceGitWorktreeListOptions {
  readonly metisHome?: string;
  readonly includeStatus?: boolean;
  readonly bypassCache?: boolean;
}

export interface WorkspaceGitWorktreeRemoveRequest {
  readonly cwd?: string;
  readonly worktreePath: string;
  readonly force?: boolean;
  readonly deleteBranch?: boolean;
  readonly allowExternal?: boolean;
  readonly metisHome?: string;
}

export interface WorkspaceGitWorktreeRemoveWireResponse {
  readonly ok: true;
  readonly removedPath: string;
  readonly repoRoot: string;
  readonly branch: string;
  readonly branchDeleted: boolean;
  readonly branchDeleteError?: string;
}

export interface WorkspacePathCheckEntry {
  readonly exists: boolean;
  readonly isDirectory: boolean;
  readonly isGitRepo: boolean;
  readonly isWorktree: boolean;
  readonly branch: string;
}

export interface WorkspacePathsCheckWireResponse {
  readonly results: Record<string, WorkspacePathCheckEntry>;
}

export interface ExecGitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code?: string | number;
}

export type GitCommandRunner = (
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<ExecGitResult>;

export interface WorkspaceGitServiceOptions {
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Buffer;
  readonly env?: NodeJS.ProcessEnv;
  readonly userShellPathResolver?: () => Promise<string | undefined>;
  readonly metisHome?: string;
  readonly ttlMs?: number;
  readonly timeoutMs?: number;
  readonly headRetryDelayMs?: number;
  readonly runGit?: GitCommandRunner;
}

export interface ProbeWorkspaceGitHeadOptions {
  readonly now?: () => number;
  readonly headRetryDelayMs?: number;
}

export class WorkspaceGitError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WorkspaceGitError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface InternalHeadProbe {
  readonly response: WorkspaceGitWireResponse;
  readonly gitDir?: string;
  readonly commonDir?: string;
  readonly headSignature?: string;
}

interface L2StatusSnapshot {
  readonly branch: string;
  readonly detached: boolean;
  readonly headSha?: string;
  readonly dirtyCount: number;
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly ahead: number;
  readonly behind: number;
  readonly upstream: string | null;
  readonly refreshedAt: number;
}

interface GitDirCacheBucket {
  readonly commonDir: string;
  readonly headSignature: string;
  status?: {
    readonly expiresAt: number;
    readonly value: L2StatusSnapshot;
  };
  statusInFlight?: Promise<L2StatusSnapshot>;
  branches?: {
    readonly expiresAt: number;
    readonly value: readonly WorkspaceGitBranchInfo[];
  };
  branchesInFlight?: Promise<readonly WorkspaceGitBranchInfo[]>;
}

interface WorktreeListCacheEntry {
  readonly mainRepoRoot: string;
  readonly canonicalMainRoot: string;
  readonly managedRoot: string;
  readonly commonDir?: string;
  readonly expiresAt: number;
  readonly value: WorkspaceGitWorktreesWireResponse;
}

async function buildGitEnv(options?: {
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly userShellPathResolver?: () => Promise<string | undefined>;
}): Promise<NodeJS.ProcessEnv> {
  return resolveHostCommandEnv({
    baseEnv: options?.baseEnv,
    userShellPathResolver: options?.userShellPathResolver,
    extraEnv: {
      LC_MESSAGES: "C",
      LANGUAGE: "C",
      LANG: "C",
      GIT_TERMINAL_PROMPT: "0",
    },
    deleteKeys: ["LC_ALL"],
  });
}

async function defaultRunGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  envOptions?: {
    readonly baseEnv?: NodeJS.ProcessEnv;
    readonly userShellPathResolver?: () => Promise<string | undefined>;
  },
): Promise<ExecGitResult> {
  const env = await buildGitEnv(envOptions);
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        timeout: timeoutMs,
        windowsHide: true,
        env,
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : "";
        const err = typeof stderr === "string" ? stderr : "";
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          resolvePromise({
            ok: false,
            stdout: out,
            stderr: err || error.message,
            code,
          });
          return;
        }
        resolvePromise({ ok: true, stdout: out, stderr: err });
      },
    );
  });
}

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

async function pathExistsQuiet(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

const FULL_HEX_SHA_RE = /^[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?$/u;
const SHORT_OR_FULL_HEX_SHA_RE = /^[0-9a-fA-F]{7,64}$/u;
// Disallow control characters, whitespace, flag-like leading '-', traversal '..', and Git ref metacharacters.
const FORBIDDEN_REF_CHARS_RE = /[\x00-\x1f\x7f\s~^:?*[\\]/u;
const RESERVED_GIT_PSEUDO_REFS = new Set([
  "HEAD",
  "FETCH_HEAD",
  "ORIG_HEAD",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
]);

export function isValidGitBranchName(name: string): boolean {
  if (typeof name !== "string" || name.length === 0 || name.length > 255)
    return false;
  if (RESERVED_GIT_PSEUDO_REFS.has(name)) return false;
  if (name.startsWith("-")) return false;
  if (name === "@") return false;
  if (name.startsWith("/") || name.endsWith("/")) return false;
  if (name.startsWith(".") || name.endsWith(".")) return false;
  if (name.includes("//") || name.includes("..") || name.includes("@{"))
    return false;
  if (FORBIDDEN_REF_CHARS_RE.test(name)) return false;
  const segments = name.split("/");
  for (const segment of segments) {
    if (segment.length === 0) return false;
    if (segment.startsWith(".") || segment.endsWith(".lock")) return false;
  }
  return true;
}

export function isValidGitRef(ref: string): boolean {
  if (typeof ref !== "string" || ref.length === 0 || ref.length > 255)
    return false;
  if (ref.startsWith("-")) return false;
  if (ref === "@") return false;
  if (ref.startsWith("/") || ref.endsWith("/")) return false;
  if (ref.startsWith(".") || ref.endsWith(".")) return false;
  if (ref.includes("//") || ref.includes("..") || ref.includes("@{"))
    return false;
  if (FORBIDDEN_REF_CHARS_RE.test(ref)) return false;
  const segments = ref.split("/");
  for (const segment of segments) {
    if (segment.length === 0) return false;
    if (segment.startsWith(".") || segment.endsWith(".lock")) return false;
  }
  return true;
}

function isSafeRelativeRefPath(refTarget: string): boolean {
  if (!refTarget || refTarget.includes("\0") || refTarget.includes("\\"))
    return false;
  if (isAbsolute(refTarget)) return false;
  const segments = refTarget.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

async function readHeadRawWithRetry(
  gitDir: string,
  retryDelayMs: number,
): Promise<string | null> {
  const headPath = join(gitDir, "HEAD");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const content = (await readFile(headPath, "utf8")).trim();
      if (content.length > 0) return content;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" || attempt > 0) {
        return null;
      }
    }
    if (attempt === 0) {
      await delayMs(retryDelayMs);
    }
  }
  return null;
}

async function resolveRefShortSha(
  gitDir: string,
  commonDir: string,
  refTarget: string,
): Promise<string | undefined> {
  if (!isSafeRelativeRefPath(refTarget)) return undefined;

  const candidates =
    gitDir === commonDir
      ? [join(gitDir, refTarget)]
      : [join(gitDir, refTarget), join(commonDir, refTarget)];

  for (const refPath of candidates) {
    try {
      const raw = (await readFile(refPath, "utf8")).trim();
      if (FULL_HEX_SHA_RE.test(raw)) {
        return raw.slice(0, SHORT_SHA_LENGTH).toLowerCase();
      }
    } catch {
      // Fall through to commonDir / packed-refs.
    }
  }

  try {
    const packed = await readFile(join(commonDir, "packed-refs"), "utf8");
    const lines = packed.split(/\r?\n/u);
    for (const line of lines) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const spaceIdx = line.indexOf(" ");
      if (spaceIdx <= 0) continue;
      const sha = line.slice(0, spaceIdx);
      const refName = line.slice(spaceIdx + 1).trim();
      if (refName === refTarget && FULL_HEX_SHA_RE.test(sha)) {
        return sha.slice(0, SHORT_SHA_LENGTH).toLowerCase();
      }
    }
  } catch {
    // No packed-refs or unreadable.
  }

  return undefined;
}

async function detectMergeState(
  gitDir: string,
): Promise<WorkspaceGitMergeState | null> {
  const [
    hasRebaseMerge,
    hasRebaseApply,
    hasMergeHead,
    hasCherryPick,
    hasRevert,
  ] = await Promise.all([
    pathExistsQuiet(join(gitDir, "rebase-merge")),
    pathExistsQuiet(join(gitDir, "rebase-apply")),
    pathExistsQuiet(join(gitDir, "MERGE_HEAD")),
    pathExistsQuiet(join(gitDir, "CHERRY_PICK_HEAD")),
    pathExistsQuiet(join(gitDir, "REVERT_HEAD")),
  ]);
  if (hasRebaseMerge || hasRebaseApply) return "rebase";
  if (hasMergeHead) return "merge";
  if (hasCherryPick) return "cherry-pick";
  if (hasRevert) return "revert";
  return null;
}

async function resolveGitDirsFromDotGit(
  repoRoot: string,
  dotGitPath: string,
): Promise<{
  readonly gitDir: string;
  readonly commonDir: string;
  readonly isWorktree: boolean;
} | null> {
  let dotGitInfo;
  try {
    dotGitInfo = await stat(dotGitPath);
  } catch {
    return null;
  }

  if (dotGitInfo.isDirectory()) {
    const gitDir = resolve(dotGitPath);
    let commonDir = gitDir;
    try {
      const rawCommon = (
        await readFile(join(gitDir, "commondir"), "utf8")
      ).trim();
      if (rawCommon) {
        commonDir = resolve(gitDir, rawCommon);
      }
    } catch {
      // Main repository without commondir file.
    }
    return {
      gitDir,
      commonDir,
      isWorktree: commonDir !== gitDir,
    };
  }

  if (dotGitInfo.isFile()) {
    let content: string;
    try {
      content = await readFile(dotGitPath, "utf8");
    } catch {
      return null;
    }
    const match = /^gitdir:\s*(.+)$/mu.exec(content);
    const rawGitDir = match?.[1]?.trim();
    if (!rawGitDir) return null;
    const gitDir = resolve(repoRoot, rawGitDir);
    try {
      const gitDirInfo = await stat(gitDir);
      if (!gitDirInfo.isDirectory()) return null;
    } catch {
      return null;
    }

    let commonDir = gitDir;
    try {
      const rawCommon = (
        await readFile(join(gitDir, "commondir"), "utf8")
      ).trim();
      if (rawCommon) {
        commonDir = resolve(gitDir, rawCommon);
      }
    } catch {
      // Submodule or standalone gitfile without commondir.
    }
    return {
      gitDir,
      commonDir,
      isWorktree: commonDir !== gitDir,
    };
  }

  return null;
}

async function resolveMainRepoRootFromCommonDir(
  commonDir: string,
): Promise<string | undefined> {
  const normalized = resolve(commonDir);
  if (basename(normalized).toLowerCase() !== ".git") {
    return undefined;
  }
  const candidateMain = dirname(normalized);
  if (!candidateMain || candidateMain === normalized) {
    return undefined;
  }
  try {
    const info = await stat(candidateMain);
    if (info.isDirectory()) {
      return candidateMain;
    }
  } catch {
    // Main repository directory is missing or inaccessible.
  }
  return undefined;
}

async function probeWorkspaceGitHeadInternal(
  rawCwd: string,
  options: ProbeWorkspaceGitHeadOptions = {},
): Promise<InternalHeadProbe> {
  const cwd = expandHostCwd(rawCwd);
  const now = options.now ?? Date.now;
  const retryDelayMs = options.headRetryDelayMs ?? DEFAULT_HEAD_RETRY_DELAY_MS;

  let cwdInfo;
  try {
    cwdInfo = await stat(cwd);
  } catch {
    return {
      response: {
        cwd,
        pathExists: false,
        isGitRepo: false,
        isWorktree: false,
        branch: "",
        detached: false,
        refreshedAt: now(),
      },
    };
  }

  if (!cwdInfo.isDirectory()) {
    return {
      response: {
        cwd,
        pathExists: true,
        isGitRepo: false,
        isWorktree: false,
        branch: "",
        detached: false,
        refreshedAt: now(),
      },
    };
  }

  let current = resolve(cwd);
  let found: {
    readonly repoRoot: string;
    readonly gitDir: string;
    readonly commonDir: string;
    readonly isWorktree: boolean;
  } | null = null;

  while (true) {
    const resolved = await resolveGitDirsFromDotGit(
      current,
      join(current, ".git"),
    );
    if (resolved) {
      found = { repoRoot: current, ...resolved };
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (!found) {
    return {
      response: {
        cwd,
        pathExists: true,
        isGitRepo: false,
        isWorktree: false,
        branch: "",
        detached: false,
        refreshedAt: now(),
      },
    };
  }

  const [rawHead, mergeState] = await Promise.all([
    readHeadRawWithRetry(found.gitDir, retryDelayMs),
    detectMergeState(found.gitDir),
  ]);

  let branch = "";
  let detached = false;
  let headSha: string | undefined;

  if (rawHead) {
    if (rawHead.startsWith("ref:")) {
      const refTarget = rawHead.slice(4).trim();
      branch = refTarget.startsWith("refs/heads/")
        ? refTarget.slice("refs/heads/".length)
        : refTarget;
      detached = false;
      headSha = await resolveRefShortSha(
        found.gitDir,
        found.commonDir,
        refTarget,
      );
    } else if (FULL_HEX_SHA_RE.test(rawHead)) {
      branch = "";
      detached = true;
      headSha = rawHead.slice(0, SHORT_SHA_LENGTH).toLowerCase();
    }
  }

  const mainRepoRoot = found.isWorktree
    ? await resolveMainRepoRootFromCommonDir(found.commonDir)
    : found.repoRoot;

  const response: WorkspaceGitWireResponse = {
    cwd,
    pathExists: true,
    isGitRepo: true,
    repoRoot: found.repoRoot,
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    commonDir: found.commonDir,
    isWorktree: found.isWorktree,
    branch,
    detached,
    ...(headSha ? { headSha } : {}),
    mergeState,
    refreshedAt: now(),
  };

  const headSignature = `${rawHead ?? ""}|${headSha ?? ""}|${mergeState ?? ""}`;
  return {
    response,
    gitDir: found.gitDir,
    commonDir: found.commonDir,
    headSignature,
  };
}

/**
 * L1 pure-filesystem Git probe (strictly zero `git` subprocesses).
 */
export async function probeWorkspaceGitHead(
  cwd: string,
  options: ProbeWorkspaceGitHeadOptions = {},
): Promise<WorkspaceGitWireResponse> {
  const probed = await probeWorkspaceGitHeadInternal(cwd, options);
  return probed.response;
}

export function parseGitStatusPorcelainV2(
  stdout: string,
  fallback: {
    readonly branch: string;
    readonly detached: boolean;
    readonly headSha?: string;
  },
  refreshedAt: number,
): L2StatusSnapshot {
  let branch = fallback.branch;
  let detached = fallback.detached;
  let headSha = fallback.headSha;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  let dirtyCount = 0;
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;

  const lines = stdout.split(/\r?\n/u);
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();
      if (oid && oid !== "(initial)" && SHORT_OR_FULL_HEX_SHA_RE.test(oid)) {
        headSha = oid.slice(0, SHORT_SHA_LENGTH).toLowerCase();
      }
      continue;
    }
    if (line.startsWith("# branch.head ")) {
      const headName = line.slice("# branch.head ".length).trim();
      if (headName === "(detached)") {
        detached = true;
        branch = "";
      } else if (headName) {
        detached = false;
        branch = headName;
      }
      continue;
    }
    if (line.startsWith("# branch.upstream ")) {
      const upstreamName = line.slice("# branch.upstream ".length).trim();
      upstream = upstreamName || null;
      continue;
    }
    if (line.startsWith("# branch.ab ")) {
      const ab = line.slice("# branch.ab ".length).trim();
      const match = /^\+(\d+)\s+-(\d+)$/u.exec(ab);
      if (match) {
        ahead = Number.parseInt(match[1] ?? "0", 10) || 0;
        behind = Number.parseInt(match[2] ?? "0", 10) || 0;
      }
      continue;
    }
    if (line.startsWith("? ")) {
      untrackedCount += 1;
      dirtyCount += 1;
      continue;
    }
    if (
      line.startsWith("1 ") ||
      line.startsWith("2 ") ||
      line.startsWith("u ")
    ) {
      const x = line[2];
      const y = line[3];
      dirtyCount += 1;
      if (x && x !== ".") stagedCount += 1;
      if (y && y !== ".") unstagedCount += 1;
    }
  }

  return {
    branch,
    detached,
    ...(headSha ? { headSha } : {}),
    dirtyCount,
    stagedCount,
    unstagedCount,
    untrackedCount,
    ahead,
    behind,
    upstream,
    refreshedAt,
  };
}

export function parseGitForEachRefBranches(
  stdout: string,
): readonly WorkspaceGitBranchInfo[] {
  const branches: WorkspaceGitBranchInfo[] = [];
  const lines = stdout.split(/\r?\n/u);
  for (const line of lines) {
    if (!line) continue;
    const parts = line.split("\t");
    const name = parts[0]?.trim();
    if (!name) continue;
    const current = parts[1]?.trim() === "*";
    const headSha = parts[2]?.trim();
    branches.push({
      name,
      current,
      isRemote: false,
      ...(headSha ? { headSha } : {}),
    });
    if (branches.length >= MAX_BRANCHES) break;
  }
  return branches;
}

export interface ParsedGitWorktreePorcelainEntry {
  readonly path: string;
  readonly branch: string;
  readonly headSha?: string;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly prunable: boolean;
}

export function parseGitWorktreeListPorcelain(
  stdout: string,
): readonly ParsedGitWorktreePorcelainEntry[] {
  const entries: ParsedGitWorktreePorcelainEntry[] = [];
  const lines = stdout.split(/\r?\n/u);

  let currentPath: string | null = null;
  let branch = "";
  let headSha: string | undefined;
  let detached = false;
  let bare = false;
  let prunable = false;

  const flush = (): void => {
    if (!currentPath) return;
    entries.push({
      path: resolve(currentPath),
      branch: detached ? "" : branch,
      ...(headSha ? { headSha } : {}),
      detached,
      bare,
      prunable,
    });
    currentPath = null;
    branch = "";
    headSha = undefined;
    detached = false;
    bare = false;
    prunable = false;
  };

  for (const line of lines) {
    if (line.length === 0) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      currentPath = line.slice("worktree ".length);
      continue;
    }
    if (!currentPath) continue;
    if (line.startsWith("HEAD ")) {
      const sha = line.slice("HEAD ".length).trim();
      if (sha && !/^0+$/u.test(sha) && SHORT_OR_FULL_HEX_SHA_RE.test(sha)) {
        headSha = sha.slice(0, SHORT_SHA_LENGTH).toLowerCase();
      }
      continue;
    }
    if (line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      branch = ref.startsWith("refs/heads/")
        ? ref.slice("refs/heads/".length)
        : ref;
      detached = false;
      continue;
    }
    if (line === "detached") {
      detached = true;
      branch = "";
      continue;
    }
    if (line === "bare") {
      bare = true;
      continue;
    }
    if (line === "prunable" || line.startsWith("prunable ")) {
      prunable = true;
      continue;
    }
  }
  flush();
  return entries;
}

function countPorcelainV1DirtyLines(stdout: string): number {
  let count = 0;
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.length > 0) count += 1;
  }
  return count;
}

async function resolveCanonicalPath(targetPath: string): Promise<string> {
  const normalized = resolve(targetPath);
  try {
    return await realpath(normalized);
  } catch {
    // Walk up to the nearest existing ancestor so symlinked prefixes/escapes
    // are still resolved canonically even when the leaf directory is missing.
    const missingSegments: string[] = [];
    let current = normalized;
    while (true) {
      const parent = dirname(current);
      if (parent === current) {
        return normalized;
      }
      missingSegments.push(basename(current));
      current = parent;
      try {
        const realAncestor = await realpath(current);
        return resolve(realAncestor, ...missingSegments.reverse());
      } catch {
        // Keep walking up.
      }
    }
  }
}

function normalizePathForCompare(targetPath: string): string {
  const resolved = resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathStrictlyInside(
  canonicalRoot: string,
  canonicalTarget: string,
): boolean {
  const rootCmp = normalizePathForCompare(canonicalRoot);
  const targetCmp = normalizePathForCompare(canonicalTarget);
  const rel = relative(rootCmp, targetCmp);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function isSameCanonicalPath(a: string, b: string): boolean {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

function mapWorktreeRemoveError(stderr: string): WorkspaceGitError {
  const cleaned = stderr.trim() || "git worktree remove failed";
  const lower = cleaned.toLowerCase();

  if (lower.includes("is not a working tree")) {
    return new WorkspaceGitError(404, "WORKTREE_NOT_FOUND", cleaned);
  }
  if (
    lower.includes("contains modified or untracked files") ||
    lower.includes("dirty")
  ) {
    return new WorkspaceGitError(409, "DIRTY_WORKTREE", cleaned);
  }
  if (lower.includes("is locked")) {
    return new WorkspaceGitError(409, "WORKTREE_LOCKED", cleaned);
  }
  return new WorkspaceGitError(409, "WORKTREE_REMOVE_FAILED", cleaned);
}

function mapCheckoutError(stderr: string): WorkspaceGitError {
  const cleaned = stderr.trim() || "git checkout failed";
  const lower = cleaned.toLowerCase();

  if (
    lower.includes("already checked out at") ||
    lower.includes("already used by worktree")
  ) {
    return new WorkspaceGitError(409, "BRANCH_USED_BY_WORKTREE", cleaned);
  }
  if (
    lower.includes("would be overwritten by checkout") ||
    lower.includes("would be overwritten by switch") ||
    lower.includes("please commit your changes or stash") ||
    lower.includes("you need to resolve your current index first") ||
    lower.includes("unmerged")
  ) {
    return new WorkspaceGitError(409, "DIRTY_WORKING_TREE", cleaned);
  }
  if (lower.includes("already exists")) {
    return new WorkspaceGitError(409, "BRANCH_ALREADY_EXISTS", cleaned);
  }
  if (
    lower.includes("invalid reference") ||
    lower.includes("did not match any file(s) known to git") ||
    lower.includes("not a commit and a branch") ||
    lower.includes("not a valid object name") ||
    lower.includes("unknown revision") ||
    lower.includes("did not match any")
  ) {
    return new WorkspaceGitError(400, "BRANCH_NOT_FOUND", cleaned);
  }
  return new WorkspaceGitError(400, "CHECKOUT_FAILED", cleaned);
}

function mapWorktreeError(stderr: string): WorkspaceGitError {
  const cleaned = stderr.trim() || "git worktree add failed";
  const lower = cleaned.toLowerCase();

  if (lower.includes("already exists")) {
    return new WorkspaceGitError(409, "BRANCH_ALREADY_EXISTS", cleaned);
  }
  if (
    lower.includes("not a valid object name") ||
    lower.includes("invalid reference") ||
    lower.includes("not a valid commit") ||
    lower.includes("unknown revision")
  ) {
    return new WorkspaceGitError(400, "BASE_REF_NOT_FOUND", cleaned);
  }
  if (
    lower.includes("already checked out at") ||
    lower.includes("already used by worktree")
  ) {
    return new WorkspaceGitError(409, "BRANCH_USED_BY_WORKTREE", cleaned);
  }
  return new WorkspaceGitError(409, "WORKTREE_CREATE_FAILED", cleaned);
}

function sanitizePathSlug(
  raw: string,
  fallback: string,
  maxLen: number,
): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^[.-]+|[.-]+$/gu, "")
    .slice(0, maxLen)
    .replace(/[.-]+$/gu, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  if (WINDOWS_RESERVED_DEVICE_RE.test(cleaned)) {
    const prefixed = `${fallback}-${cleaned.toLowerCase()}`
      .slice(0, maxLen)
      .replace(/[.-]+$/gu, "");
    return prefixed || fallback;
  }
  return cleaned;
}

export function deriveWorktreeDirSlug(branchName: string): string {
  const stripped = branchName.startsWith("metis/")
    ? branchName.slice("metis/".length)
    : branchName;
  return sanitizePathSlug(stripped, "wt", MAX_WORKTREE_SLUG_LENGTH);
}

function formatUtcYyyymmdd(timestampMs: number): string {
  const date = new Date(timestampMs);
  const y = String(date.getUTCFullYear());
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) break;
        results[index] = await worker(items[index]!);
      }
    }),
  );
  return results;
}

export class WorkspaceGitService {
  private readonly now: () => number;
  private readonly randomBytes: (size: number) => Buffer;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly configuredMetisHome?: string;
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly headRetryDelayMs: number;
  private readonly runGit: GitCommandRunner;
  private readonly cache = new Map<string, GitDirCacheBucket>();
  private readonly worktreeListCache = new Map<
    string,
    WorktreeListCacheEntry
  >();
  private readonly worktreeListInFlight = new Map<
    string,
    Promise<WorkspaceGitWorktreesWireResponse>
  >();
  private worktreeListCacheEpoch = 0;

  constructor(options: WorkspaceGitServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.randomBytes = options.randomBytes ?? nodeRandomBytes;
    this.env = options.env;
    this.configuredMetisHome = options.metisHome;
    this.ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    this.headRetryDelayMs =
      options.headRetryDelayMs ?? DEFAULT_HEAD_RETRY_DELAY_MS;
    this.runGit =
      options.runGit ??
      ((cwd, args, timeoutMs) =>
        defaultRunGit(cwd, args, timeoutMs, {
          baseEnv: options.env,
          userShellPathResolver: options.userShellPathResolver,
        }));
  }

  invalidateCache(gitDir: string, commonDir?: string): void {
    this.cache.delete(gitDir);
    if (commonDir) {
      for (const [key, bucket] of this.cache.entries()) {
        if (bucket.commonDir === commonDir) {
          this.cache.delete(key);
        }
      }
      let deletedWorktreeCache = false;
      for (const [key, entry] of this.worktreeListCache.entries()) {
        if (entry.commonDir === commonDir) {
          this.worktreeListCache.delete(key);
          deletedWorktreeCache = true;
        }
      }
      if (deletedWorktreeCache) {
        this.worktreeListCacheEpoch += 1;
      }
    }
  }

  invalidateWorktreeListCache(repoRoot?: string): void {
    this.worktreeListCacheEpoch += 1;
    if (!repoRoot) {
      this.worktreeListCache.clear();
      return;
    }
    const target = normalizePathForCompare(repoRoot);
    for (const [key, entry] of this.worktreeListCache.entries()) {
      if (
        normalizePathForCompare(entry.mainRepoRoot) === target ||
        normalizePathForCompare(entry.canonicalMainRoot) === target
      ) {
        this.worktreeListCache.delete(key);
      }
    }
  }

  private async invalidateWorktreeListCacheForRepo(
    repoRoot: string,
  ): Promise<void> {
    this.invalidateWorktreeListCache(repoRoot);
    const canonical = await resolveCanonicalPath(repoRoot);
    if (
      normalizePathForCompare(canonical) !== normalizePathForCompare(repoRoot)
    ) {
      this.invalidateWorktreeListCache(canonical);
    }
  }

  private getOrCreateBucket(
    gitDir: string,
    commonDir: string,
    headSignature: string,
  ): GitDirCacheBucket {
    const existing = this.cache.get(gitDir);
    if (existing && existing.headSignature === headSignature) {
      return existing;
    }
    const created: GitDirCacheBucket = {
      commonDir,
      headSignature,
    };
    this.cache.set(gitDir, created);
    return created;
  }

  private async getCachedStatus(
    bucket: GitDirCacheBucket,
    gitDir: string,
    repoRoot: string,
    l1: WorkspaceGitWireResponse,
  ): Promise<L2StatusSnapshot> {
    const currentNow = this.now();
    if (bucket.status && currentNow < bucket.status.expiresAt) {
      return bucket.status.value;
    }
    if (bucket.statusInFlight) {
      return bucket.statusInFlight;
    }

    const promise = (async (): Promise<L2StatusSnapshot> => {
      const res = await this.runGit(
        repoRoot,
        ["status", "--porcelain=v2", "--branch"],
        this.timeoutMs,
      );
      const snapshotTime = this.now();
      const parsed = res.ok
        ? parseGitStatusPorcelainV2(
            res.stdout,
            { branch: l1.branch, detached: l1.detached, headSha: l1.headSha },
            snapshotTime,
          )
        : {
            branch: l1.branch,
            detached: l1.detached,
            ...(l1.headSha ? { headSha: l1.headSha } : {}),
            dirtyCount: 0,
            stagedCount: 0,
            unstagedCount: 0,
            untrackedCount: 0,
            ahead: 0,
            behind: 0,
            upstream: null,
            refreshedAt: snapshotTime,
          };

      if (this.cache.get(gitDir) === bucket) {
        bucket.status = {
          expiresAt: snapshotTime + this.ttlMs,
          value: parsed,
        };
      }
      return parsed;
    })().finally(() => {
      if (
        this.cache.get(gitDir) === bucket &&
        bucket.statusInFlight === promise
      ) {
        bucket.statusInFlight = undefined;
      }
    });

    bucket.statusInFlight = promise;
    return promise;
  }

  private async getCachedBranches(
    bucket: GitDirCacheBucket,
    gitDir: string,
    repoRoot: string,
  ): Promise<readonly WorkspaceGitBranchInfo[]> {
    const currentNow = this.now();
    if (bucket.branches && currentNow < bucket.branches.expiresAt) {
      return bucket.branches.value;
    }
    if (bucket.branchesInFlight) {
      return bucket.branchesInFlight;
    }

    const promise = (async (): Promise<readonly WorkspaceGitBranchInfo[]> => {
      const res = await this.runGit(
        repoRoot,
        [
          "for-each-ref",
          `--count=${MAX_BRANCHES}`,
          "--sort=-committerdate",
          "--format=%(refname:short)%09%(HEAD)%09%(objectname:short)",
          "refs/heads",
        ],
        this.timeoutMs,
      );
      const list = res.ok ? parseGitForEachRefBranches(res.stdout) : [];
      if (this.cache.get(gitDir) === bucket) {
        bucket.branches = {
          expiresAt: this.now() + this.ttlMs,
          value: list,
        };
      }
      return list;
    })().finally(() => {
      if (
        this.cache.get(gitDir) === bucket &&
        bucket.branchesInFlight === promise
      ) {
        bucket.branchesInFlight = undefined;
      }
    });

    bucket.branchesInFlight = promise;
    return promise;
  }

  async getWorkspaceGit(
    cwd: string,
    options: {
      readonly mode?: "head" | "full";
      readonly includeBranches?: boolean;
    } = {},
  ): Promise<WorkspaceGitWireResponse> {
    const mode = options.mode ?? "head";
    const probed = await probeWorkspaceGitHeadInternal(cwd, {
      now: this.now,
      headRetryDelayMs: this.headRetryDelayMs,
    });

    if (
      mode !== "full" ||
      !probed.response.isGitRepo ||
      !probed.gitDir ||
      !probed.response.repoRoot
    ) {
      return probed.response;
    }

    const gitDir = probed.gitDir;
    const commonDir = probed.commonDir ?? gitDir;
    const repoRoot = probed.response.repoRoot;
    const bucket = this.getOrCreateBucket(
      gitDir,
      commonDir,
      probed.headSignature ?? "",
    );

    const statusPromise = this.getCachedStatus(
      bucket,
      gitDir,
      repoRoot,
      probed.response,
    );
    const branchesPromise = options.includeBranches
      ? this.getCachedBranches(bucket, gitDir, repoRoot)
      : Promise.resolve(undefined);
    const mainRepoRootPromise = probed.response.mainRepoRoot
      ? Promise.resolve(probed.response.mainRepoRoot)
      : this.resolveMainRepoRootFromProbe(probed);

    const [status, branches, mainRepoRoot] = await Promise.all([
      statusPromise,
      branchesPromise,
      mainRepoRootPromise,
    ]);

    return {
      ...probed.response,
      ...(mainRepoRoot ? { mainRepoRoot } : {}),
      branch: status.branch,
      detached: status.detached,
      ...(status.headSha ? { headSha: status.headSha } : {}),
      dirtyCount: status.dirtyCount,
      stagedCount: status.stagedCount,
      unstagedCount: status.unstagedCount,
      untrackedCount: status.untrackedCount,
      ahead: status.ahead,
      behind: status.behind,
      upstream: status.upstream,
      ...(branches !== undefined ? { branches } : {}),
      refreshedAt: status.refreshedAt,
    };
  }

  private async verifyBranchNameWithGit(
    repoRoot: string,
    branch: string,
  ): Promise<void> {
    if (!isValidGitBranchName(branch)) {
      throw new WorkspaceGitError(
        400,
        "INVALID_BRANCH_NAME",
        `Invalid branch name: ${branch}`,
      );
    }
    const check = await this.runGit(
      repoRoot,
      ["check-ref-format", "--branch", branch],
      this.timeoutMs,
    );
    if (!check.ok) {
      throw new WorkspaceGitError(
        400,
        "INVALID_BRANCH_NAME",
        check.stderr.trim() || `Invalid branch name: ${branch}`,
      );
    }
  }

  async checkoutBranch(
    params: WorkspaceGitCheckoutRequest,
  ): Promise<WorkspaceGitWireResponse> {
    const cwd = params.cwd.trim();
    const branch = params.branch.trim();
    const create = Boolean(params.create);
    const baseRef = params.baseRef?.trim() || undefined;

    if (!cwd || cwd.includes("\0") || !isAbsolute(cwd)) {
      throw new WorkspaceGitError(
        400,
        "INVALID_CWD",
        "cwd must be an absolute path",
      );
    }
    if (!isValidGitBranchName(branch)) {
      throw new WorkspaceGitError(
        400,
        "INVALID_BRANCH_NAME",
        `Invalid branch name: ${branch}`,
      );
    }
    if (baseRef !== undefined && !isValidGitRef(baseRef)) {
      throw new WorkspaceGitError(
        400,
        "INVALID_BASE_REF",
        `Invalid baseRef: ${baseRef}`,
      );
    }

    const probed = await probeWorkspaceGitHeadInternal(cwd, {
      now: this.now,
      headRetryDelayMs: this.headRetryDelayMs,
    });
    if (!probed.response.pathExists) {
      throw new WorkspaceGitError(
        400,
        "CWD_NOT_FOUND",
        "Workspace directory does not exist",
      );
    }
    if (
      !probed.response.isGitRepo ||
      !probed.response.repoRoot ||
      !probed.gitDir
    ) {
      throw new WorkspaceGitError(
        400,
        "NOT_GIT_REPO",
        "Workspace directory is not a Git repository",
      );
    }

    const repoRoot = probed.response.repoRoot;
    await this.verifyBranchNameWithGit(repoRoot, branch);

    let execRes: ExecGitResult;
    if (create) {
      const args = baseRef
        ? ["checkout", "-b", branch, baseRef]
        : ["checkout", "-b", branch];
      execRes = await this.runGit(repoRoot, args, this.timeoutMs);
    } else {
      execRes = await this.runGit(
        repoRoot,
        ["switch", "--", branch],
        this.timeoutMs,
      );
      if (
        !execRes.ok &&
        /'switch' is not a git command/iu.test(execRes.stderr)
      ) {
        execRes = await this.runGit(
          repoRoot,
          ["checkout", branch],
          this.timeoutMs,
        );
      }
    }

    if (!execRes.ok) {
      throw mapCheckoutError(execRes.stderr);
    }

    this.invalidateCache(probed.gitDir, create ? probed.commonDir : undefined);
    const mainRepoRoot =
      (await this.resolveMainRepoRootFromProbe(probed)) ?? repoRoot;
    await this.invalidateWorktreeListCacheForRepo(mainRepoRoot);
    return this.getWorkspaceGit(cwd, { mode: "full", includeBranches: true });
  }

  private resolveManagedMetisHome(bodyMetisHome?: string): string {
    const activeEnv = this.env ?? process.env;
    const envMetisHome = activeEnv.METIS_HOME?.trim();
    if (envMetisHome) return envMetisHome;
    if (this.configuredMetisHome?.trim())
      return this.configuredMetisHome.trim();
    const trimmedBody = bodyMetisHome?.trim();
    if (trimmedBody && !trimmedBody.includes("\0") && isAbsolute(trimmedBody)) {
      return trimmedBody;
    }
    return resolveMetisHome(activeEnv);
  }

  async createWorktree(
    params: WorkspaceGitWorktreeRequest,
  ): Promise<WorkspaceGitWorktreeWireResponse> {
    const cwd = params.cwd.trim();
    const rawExistingBranch = params.existingBranch?.trim();
    const isExistingBranchMode = Boolean(
      rawExistingBranch && rawExistingBranch.length > 0,
    );
    const rawBaseRef = params.baseRef?.trim();
    const baseRef = rawBaseRef || "HEAD";
    const rawBranchName = params.branchName?.trim();

    if (!cwd || cwd.includes("\0") || !isAbsolute(cwd)) {
      throw new WorkspaceGitError(
        400,
        "INVALID_CWD",
        "cwd must be an absolute path",
      );
    }
    if (isExistingBranchMode) {
      if (!isValidGitBranchName(rawExistingBranch!)) {
        throw new WorkspaceGitError(
          400,
          "INVALID_BRANCH_NAME",
          `Invalid branch name: ${rawExistingBranch}`,
        );
      }
    } else {
      if (!isValidGitRef(baseRef)) {
        throw new WorkspaceGitError(
          400,
          "INVALID_BASE_REF",
          `Invalid baseRef: ${baseRef}`,
        );
      }
      if (
        rawBranchName !== undefined &&
        rawBranchName.length > 0 &&
        !isValidGitBranchName(rawBranchName)
      ) {
        throw new WorkspaceGitError(
          400,
          "INVALID_BRANCH_NAME",
          `Invalid branch name: ${rawBranchName}`,
        );
      }
    }

    const probed = await probeWorkspaceGitHeadInternal(cwd, {
      now: this.now,
      headRetryDelayMs: this.headRetryDelayMs,
    });
    if (!probed.response.pathExists) {
      throw new WorkspaceGitError(
        400,
        "CWD_NOT_FOUND",
        "Workspace directory does not exist",
      );
    }
    if (
      !probed.response.isGitRepo ||
      !probed.response.repoRoot ||
      !probed.gitDir
    ) {
      throw new WorkspaceGitError(
        400,
        "NOT_GIT_REPO",
        "Workspace directory is not a Git repository",
      );
    }

    const probedRepoRoot = probed.response.repoRoot;
    const mainRepoRoot =
      (await this.resolveMainRepoRootFromProbe(probed)) ?? probedRepoRoot;
    const targetBranch = isExistingBranchMode
      ? rawExistingBranch!
      : rawBranchName && rawBranchName.length > 0
        ? rawBranchName
        : `metis/wt-${formatUtcYyyymmdd(this.now())}-${this.randomBytes(2).toString("hex")}`;

    await this.verifyBranchNameWithGit(probedRepoRoot, targetBranch);

    if (isExistingBranchMode) {
      const refRes = await this.runGit(
        probedRepoRoot,
        ["show-ref", "--verify", "--quiet", `refs/heads/${targetBranch}`],
        this.timeoutMs,
      );
      if (!refRes.ok) {
        throw new WorkspaceGitError(
          400,
          "BRANCH_NOT_FOUND",
          `本地分支 "${targetBranch}" 不存在`,
        );
      }

      const listRes = await this.runGit(
        probedRepoRoot,
        ["worktree", "list", "--porcelain"],
        this.timeoutMs,
      );
      if (listRes.ok) {
        const entries = parseGitWorktreeListPorcelain(listRes.stdout);
        const inUse = entries.find(
          (entry) => !entry.detached && entry.branch === targetBranch,
        );
        if (inUse) {
          throw new WorkspaceGitError(
            409,
            "BRANCH_IN_USE",
            `分支 "${targetBranch}" 已在另一个 Worktree 中检出`,
          );
        }
      }
    }

    const metisHome = this.resolveManagedMetisHome(params.metisHome);
    const worktreesRoot = resolveMetisWorktreesDir(metisHome);
    const sanitizedRepoName = sanitizePathSlug(
      basename(mainRepoRoot),
      "repo",
      MAX_WORKTREE_SLUG_LENGTH,
    );
    const baseSlug = deriveWorktreeDirSlug(targetBranch);
    const repoWorktreesDir = join(worktreesRoot, sanitizedRepoName);

    await mkdir(repoWorktreesDir, { recursive: true });

    const resolveSafeCandidate = (dirName: string): string => {
      const candidate = resolve(join(repoWorktreesDir, dirName));
      const rel = relative(worktreesRoot, candidate);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
        throw new WorkspaceGitError(
          400,
          "INVALID_WORKTREE_PATH",
          "Resolved worktree path escapes worktrees root",
        );
      }
      return candidate;
    };

    let targetPath = "";
    const bareCandidate = resolveSafeCandidate(baseSlug);
    if (!(await pathExistsQuiet(bareCandidate))) {
      targetPath = bareCandidate;
    }

    if (!targetPath) {
      for (let index = 2; index <= MAX_WORKTREE_COLLISION_INDEX; index += 1) {
        const candidate = resolveSafeCandidate(`${baseSlug}-${index}`);
        if (!(await pathExistsQuiet(candidate))) {
          targetPath = candidate;
          break;
        }
      }
    }

    if (!targetPath) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const suffix = this.randomBytes(3).toString("hex");
        const candidate = resolveSafeCandidate(`${baseSlug}-${suffix}`);
        if (!(await pathExistsQuiet(candidate))) {
          targetPath = candidate;
          break;
        }
      }
    }

    if (!targetPath) {
      throw new WorkspaceGitError(
        409,
        "WORKTREE_PATH_COLLISION",
        "Failed to allocate unique worktree directory",
      );
    }

    const execRes = await this.runGit(
      probedRepoRoot,
      isExistingBranchMode
        ? ["worktree", "add", "--", targetPath, targetBranch]
        : ["worktree", "add", "-b", targetBranch, "--", targetPath, baseRef],
      this.timeoutMs,
    );
    if (!execRes.ok) {
      if (isExistingBranchMode) {
        const lower = execRes.stderr.toLowerCase();
        if (
          lower.includes("already checked out at") ||
          lower.includes("already used by worktree")
        ) {
          throw new WorkspaceGitError(
            409,
            "BRANCH_IN_USE",
            `分支 "${targetBranch}" 已在另一个 Worktree 中检出`,
          );
        }
      }
      throw mapWorktreeError(execRes.stderr);
    }

    this.invalidateCache(probed.gitDir, probed.commonDir);
    await this.invalidateWorktreeListCacheForRepo(mainRepoRoot);
    const freshGit = await probeWorkspaceGitHead(targetPath, {
      now: this.now,
      headRetryDelayMs: this.headRetryDelayMs,
    });

    return {
      ok: true,
      worktreePath: targetPath,
      branch: targetBranch,
      baseRef: isExistingBranchMode ? targetBranch : baseRef,
      repoRoot: mainRepoRoot,
      git: freshGit.mainRepoRoot ? freshGit : { ...freshGit, mainRepoRoot },
    };
  }

  private async resolveMainRepoRootFromProbe(
    probed: InternalHeadProbe,
  ): Promise<string | undefined> {
    if (!probed.response.isGitRepo || !probed.response.repoRoot) {
      return undefined;
    }
    if (probed.response.mainRepoRoot) {
      return probed.response.mainRepoRoot;
    }
    if (!probed.response.isWorktree) {
      return probed.response.repoRoot;
    }
    if (probed.commonDir) {
      const fromCommon = await resolveMainRepoRootFromCommonDir(
        probed.commonDir,
      );
      if (fromCommon) return fromCommon;
    }
    const commonRes = await this.runGit(
      probed.response.repoRoot,
      ["rev-parse", "--git-common-dir"],
      this.timeoutMs,
    );
    if (commonRes.ok) {
      const rawCommon = commonRes.stdout.trim();
      if (rawCommon) {
        const resolvedCommon = resolve(probed.response.repoRoot, rawCommon);
        const fromGitCommon =
          await resolveMainRepoRootFromCommonDir(resolvedCommon);
        if (fromGitCommon) return fromGitCommon;
      }
    }
    const listRes = await this.runGit(
      probed.response.repoRoot,
      ["worktree", "list", "--porcelain"],
      this.timeoutMs,
    );
    if (listRes.ok) {
      const first = parseGitWorktreeListPorcelain(listRes.stdout)[0];
      if (first) return first.path;
    }
    return probed.response.repoRoot;
  }

  async listWorktrees(
    cwd: string,
    options: WorkspaceGitWorktreeListOptions = {},
  ): Promise<WorkspaceGitWorktreesWireResponse> {
    const trimmedCwd = cwd.trim();
    if (!trimmedCwd || trimmedCwd.includes("\0") || !isAbsolute(trimmedCwd)) {
      throw new WorkspaceGitError(
        400,
        "INVALID_CWD",
        "cwd must be an absolute path",
      );
    }

    const includeStatus = options.includeStatus !== false;
    const bypassCache = Boolean(options.bypassCache);

    const probed = await probeWorkspaceGitHeadInternal(trimmedCwd, {
      now: this.now,
      headRetryDelayMs: this.headRetryDelayMs,
    });
    if (!probed.response.pathExists) {
      throw new WorkspaceGitError(
        400,
        "CWD_NOT_FOUND",
        "Workspace directory does not exist",
      );
    }
    if (
      !probed.response.isGitRepo ||
      !probed.response.repoRoot ||
      !probed.gitDir
    ) {
      throw new WorkspaceGitError(
        400,
        "NOT_GIT_REPO",
        "Workspace directory is not a Git repository",
      );
    }

    const metisHome = this.resolveManagedMetisHome(options.metisHome);
    const managedRoot = resolve(resolveMetisWorktreesDir(metisHome));
    const probedMainRepoRoot =
      (await this.resolveMainRepoRootFromProbe(probed)) ??
      probed.response.repoRoot;
    const canonicalProbedMainRoot =
      await resolveCanonicalPath(probedMainRepoRoot);
    const cacheKey = `${normalizePathForCompare(canonicalProbedMainRoot)}::${includeStatus ? "full" : "fast"}`;
    const inFlightKey = `${cacheKey}::${normalizePathForCompare(managedRoot)}`;

    if (!bypassCache) {
      const cached = this.worktreeListCache.get(cacheKey);
      if (
        cached &&
        this.now() < cached.expiresAt &&
        cached.managedRoot === managedRoot
      ) {
        return cached.value;
      }
      const inFlight = this.worktreeListInFlight.get(inFlightKey);
      if (inFlight) {
        return inFlight;
      }
    }

    const epochBefore = this.worktreeListCacheEpoch;
    const promise = (async (): Promise<WorkspaceGitWorktreesWireResponse> => {
      const listRes = await this.runGit(
        probed.response.repoRoot!,
        ["worktree", "list", "--porcelain"],
        this.timeoutMs,
      );
      if (!listRes.ok) {
        throw new WorkspaceGitError(
          500,
          "WORKTREE_LIST_FAILED",
          listRes.stderr.trim() || "git worktree list failed",
        );
      }

      const parsed = parseGitWorktreeListPorcelain(listRes.stdout);
      const mainRepoRoot = parsed[0]?.path ?? probed.response.repoRoot!;
      const [canonicalManagedRoot, canonicalMainRoot] = await Promise.all([
        resolveCanonicalPath(managedRoot),
        resolveCanonicalPath(mainRepoRoot),
      ]);

      const worktrees = await runWithConcurrency(
        parsed.map((entry, index) => ({ entry, index })),
        WORKTREE_STATUS_CONCURRENCY,
        async ({ entry, index }): Promise<WorkspaceGitWorktreeEntry> => {
          const canonicalEntryPath = await resolveCanonicalPath(entry.path);
          let pathExists = false;
          try {
            const info = await stat(entry.path);
            pathExists = info.isDirectory();
          } catch {
            pathExists = false;
          }
          const isManaged = isPathStrictlyInside(
            canonicalManagedRoot,
            canonicalEntryPath,
          );
          const isMain =
            index === 0 ||
            isSameCanonicalPath(canonicalEntryPath, canonicalMainRoot);

          let dirtyCount: number | undefined;
          if (includeStatus && !isMain && pathExists && !entry.bare) {
            const statusRes = await this.runGit(
              entry.path,
              ["status", "--porcelain=v1"],
              this.timeoutMs,
            );
            if (statusRes.ok) {
              dirtyCount = countPorcelainV1DirtyLines(statusRes.stdout);
            }
          }

          return {
            path: entry.path,
            branch: entry.detached ? "" : entry.branch,
            ...(entry.headSha ? { headSha: entry.headSha } : {}),
            detached: entry.detached,
            isMain,
            isManaged,
            pathExists,
            ...(dirtyCount !== undefined ? { dirtyCount } : {}),
            ...(entry.prunable ? { prunable: true } : {}),
          };
        },
      );

      const refreshedAt = this.now();
      const result: WorkspaceGitWorktreesWireResponse = {
        repoRoot: mainRepoRoot,
        managedRoot,
        worktrees,
        refreshedAt,
      };

      if (this.worktreeListCacheEpoch === epochBefore) {
        const resolvedCacheKey = `${normalizePathForCompare(canonicalMainRoot)}::${includeStatus ? "full" : "fast"}`;
        this.worktreeListCache.set(resolvedCacheKey, {
          mainRepoRoot,
          canonicalMainRoot,
          managedRoot,
          commonDir: probed.commonDir,
          expiresAt: refreshedAt + this.ttlMs,
          value: result,
        });
      }

      return result;
    })();

    if (!bypassCache) {
      this.worktreeListInFlight.set(inFlightKey, promise);
    }
    try {
      return await promise;
    } finally {
      if (this.worktreeListInFlight.get(inFlightKey) === promise) {
        this.worktreeListInFlight.delete(inFlightKey);
      }
    }
  }

  async removeWorktree(
    params: WorkspaceGitWorktreeRemoveRequest,
  ): Promise<WorkspaceGitWorktreeRemoveWireResponse> {
    const rawWorktreePath = params.worktreePath.trim();
    const rawCwd = params.cwd?.trim();
    const force = Boolean(params.force);
    const deleteBranch = Boolean(params.deleteBranch);
    const allowExternal = Boolean(params.allowExternal);

    if (
      !rawWorktreePath ||
      rawWorktreePath.includes("\0") ||
      !isAbsolute(rawWorktreePath)
    ) {
      throw new WorkspaceGitError(
        400,
        "INVALID_WORKTREE_PATH",
        "worktreePath must be an absolute path",
      );
    }
    if (
      rawCwd !== undefined &&
      rawCwd.length > 0 &&
      (rawCwd.includes("\0") || !isAbsolute(rawCwd))
    ) {
      throw new WorkspaceGitError(
        400,
        "INVALID_CWD",
        "cwd must be an absolute path",
      );
    }

    const metisHome = this.resolveManagedMetisHome(params.metisHome);
    const managedRoot = resolve(resolveMetisWorktreesDir(metisHome));
    const [canonicalManagedRoot, canonicalTarget] = await Promise.all([
      resolveCanonicalPath(managedRoot),
      resolveCanonicalPath(rawWorktreePath),
    ]);
    const isManaged = isPathStrictlyInside(
      canonicalManagedRoot,
      canonicalTarget,
    );
    if (!isManaged && !allowExternal) {
      throw new WorkspaceGitError(
        403,
        "UNMANAGED_WORKTREE",
        "仅允许清理 Metis 托管目录内的 Worktree，外部 Worktree 需显式确认",
      );
    }

    const resolvedWorktreePath = resolve(rawWorktreePath);
    let targetExists = false;
    try {
      const targetInfo = await stat(canonicalTarget);
      targetExists = targetInfo.isDirectory();
    } catch {
      targetExists = false;
    }

    let mainRepoRoot: string | undefined;
    let commonDir: string | undefined;
    let mainGitDir: string | undefined;
    let probedWt: InternalHeadProbe | undefined;

    if (rawCwd && rawCwd.length > 0) {
      const probedCwd = await probeWorkspaceGitHeadInternal(rawCwd, {
        now: this.now,
        headRetryDelayMs: this.headRetryDelayMs,
      });
      if (!probedCwd.response.pathExists) {
        throw new WorkspaceGitError(
          400,
          "CWD_NOT_FOUND",
          "Workspace directory does not exist",
        );
      }
      if (!probedCwd.response.isGitRepo) {
        throw new WorkspaceGitError(
          400,
          "NOT_GIT_REPO",
          "Workspace directory is not a Git repository",
        );
      }
      mainRepoRoot = await this.resolveMainRepoRootFromProbe(probedCwd);
      commonDir = probedCwd.commonDir;
      mainGitDir = probedCwd.gitDir;
    }

    if (targetExists) {
      probedWt = await probeWorkspaceGitHeadInternal(canonicalTarget, {
        now: this.now,
        headRetryDelayMs: this.headRetryDelayMs,
      });
      if (!mainRepoRoot) {
        mainRepoRoot = await this.resolveMainRepoRootFromProbe(probedWt);
        commonDir = commonDir ?? probedWt.commonDir;
      }
    }

    if (!mainRepoRoot) {
      throw new WorkspaceGitError(
        400,
        "NOT_GIT_REPO",
        "Unable to locate parent Git repository for worktree",
      );
    }

    const canonicalMainRoot = await resolveCanonicalPath(mainRepoRoot);
    if (isSameCanonicalPath(canonicalMainRoot, canonicalTarget)) {
      throw new WorkspaceGitError(
        403,
        "MAIN_WORKTREE_FORBIDDEN",
        "不允许移除主仓库目录",
      );
    }

    let branch =
      probedWt?.response.isGitRepo && !probedWt.response.detached
        ? probedWt.response.branch
        : "";
    let gitTargetPath = canonicalTarget;

    const needsWorktreeList = !isManaged || !targetExists || !branch;
    let matchedWorktreeEntry: ParsedGitWorktreePorcelainEntry | undefined;
    let matchedWorktreeIndex = -1;

    if (needsWorktreeList) {
      const listRes = await this.runGit(
        mainRepoRoot,
        ["worktree", "list", "--porcelain"],
        this.timeoutMs,
      );
      if (!listRes.ok) {
        if (!isManaged) {
          throw new WorkspaceGitError(
            500,
            "WORKTREE_LIST_FAILED",
            listRes.stderr.trim() || "git worktree list failed",
          );
        }
      } else {
        const entries = parseGitWorktreeListPorcelain(listRes.stdout);
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i]!;
          const entryCanonical = await resolveCanonicalPath(entry.path);
          if (isSameCanonicalPath(entryCanonical, canonicalTarget)) {
            matchedWorktreeEntry = entry;
            matchedWorktreeIndex = i;
            gitTargetPath = entry.path;
            if (!branch && !entry.detached && entry.branch) {
              branch = entry.branch;
            }
            break;
          }
        }
      }
    }

    if (!isManaged) {
      if (!matchedWorktreeEntry) {
        throw new WorkspaceGitError(
          404,
          "WORKTREE_NOT_FOUND",
          "目标路径不是当前仓库已注册的 Worktree",
        );
      }
      if (matchedWorktreeIndex === 0) {
        throw new WorkspaceGitError(
          403,
          "MAIN_WORKTREE_FORBIDDEN",
          "不允许移除主仓库目录",
        );
      }
    }

    if (targetExists) {
      const statusRes = await this.runGit(
        canonicalTarget,
        ["status", "--porcelain=v1"],
        this.timeoutMs,
      );
      if (!statusRes.ok && !force) {
        throw mapWorktreeRemoveError(statusRes.stderr);
      }
      const dirtyCount = statusRes.ok
        ? countPorcelainV1DirtyLines(statusRes.stdout)
        : 0;
      if (!force && dirtyCount > 0) {
        throw new WorkspaceGitError(
          409,
          "DIRTY_WORKTREE",
          `该 Worktree 仍有 ${dirtyCount} 项未提交改动`,
          { dirtyCount },
        );
      }
    }

    if (targetExists) {
      const removeArgs = force
        ? ["worktree", "remove", "--force", "--", gitTargetPath]
        : ["worktree", "remove", "--", gitTargetPath];
      const removeRes = await this.runGit(
        mainRepoRoot,
        removeArgs,
        this.timeoutMs,
      );
      if (!removeRes.ok) {
        throw mapWorktreeRemoveError(removeRes.stderr);
      }
    } else {
      const pruneRes = await this.runGit(
        mainRepoRoot,
        ["worktree", "prune"],
        this.timeoutMs,
      );
      if (!pruneRes.ok) {
        throw mapWorktreeRemoveError(pruneRes.stderr);
      }
    }

    if (isManaged) {
      const parentDir = dirname(canonicalTarget);
      if (isPathStrictlyInside(canonicalManagedRoot, parentDir)) {
        try {
          await rmdir(parentDir);
        } catch {
          // Parent directory not empty or already removed.
        }
      }
    }

    let branchDeleted = false;
    let branchDeleteError: string | undefined;
    if (deleteBranch && branch) {
      if (!isValidGitBranchName(branch)) {
        branchDeleteError = `Invalid branch name: ${branch}`;
      } else {
        const branchRes = await this.runGit(
          mainRepoRoot,
          ["branch", force ? "-D" : "-d", "--", branch],
          this.timeoutMs,
        );
        if (branchRes.ok) {
          branchDeleted = true;
        } else {
          branchDeleted = false;
          branchDeleteError =
            branchRes.stderr.trim() || `Failed to delete branch ${branch}`;
        }
      }
    }

    const wtGitDir = probedWt?.gitDir;
    const effectiveCommonDir = commonDir ?? probedWt?.commonDir;
    if (wtGitDir) {
      this.invalidateCache(wtGitDir, effectiveCommonDir);
    }
    if (mainGitDir) {
      this.invalidateCache(mainGitDir, effectiveCommonDir);
    } else if (effectiveCommonDir) {
      this.invalidateCache(effectiveCommonDir, effectiveCommonDir);
    }
    await this.invalidateWorktreeListCacheForRepo(mainRepoRoot);

    return {
      ok: true,
      removedPath: resolvedWorktreePath,
      repoRoot: mainRepoRoot,
      branch,
      branchDeleted,
      ...(branchDeleteError !== undefined ? { branchDeleteError } : {}),
    };
  }

  async checkPaths(
    paths: readonly string[],
  ): Promise<WorkspacePathsCheckWireResponse> {
    const uniquePaths = Array.from(new Set(paths));
    const checkedEntries = await runWithConcurrency(
      uniquePaths,
      PATH_CHECK_CONCURRENCY,
      async (
        targetPath,
      ): Promise<readonly [string, WorkspacePathCheckEntry]> => {
        const resolvedTarget = expandHostCwd(targetPath, this.env);
        if (
          !resolvedTarget ||
          resolvedTarget.includes("\0") ||
          !isAbsolute(resolvedTarget)
        ) {
          return [
            targetPath,
            {
              exists: false,
              isDirectory: false,
              isGitRepo: false,
              isWorktree: false,
              branch: "",
            },
          ];
        }
        try {
          const info = await stat(resolvedTarget);
          if (!info.isDirectory()) {
            return [
              targetPath,
              {
                exists: true,
                isDirectory: false,
                isGitRepo: false,
                isWorktree: false,
                branch: "",
              },
            ];
          }
          const head = await probeWorkspaceGitHead(resolvedTarget, {
            now: this.now,
            headRetryDelayMs: this.headRetryDelayMs,
          });
          return [
            targetPath,
            {
              exists: true,
              isDirectory: true,
              isGitRepo: head.isGitRepo,
              isWorktree: head.isWorktree,
              branch: head.branch,
            },
          ];
        } catch {
          return [
            targetPath,
            {
              exists: false,
              isDirectory: false,
              isGitRepo: false,
              isWorktree: false,
              branch: "",
            },
          ];
        }
      },
    );

    const results: Record<string, WorkspacePathCheckEntry> = {};
    for (const [key, entry] of checkedEntries) {
      results[key] = entry;
    }
    return { results };
  }
}

function jsonResponse(
  payload: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(payload, {
    status,
    headers: {
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

async function parseJsonObjectBody(
  request: Request,
): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new WorkspaceGitError(
      400,
      "INVALID_REQUEST",
      "Request body must be valid JSON",
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new WorkspaceGitError(
      400,
      "INVALID_REQUEST",
      "Request body must be a JSON object",
    );
  }
  return raw as Record<string, unknown>;
}

export function createWorkspaceGitFetchHandler(
  serviceOrOptions: WorkspaceGitService | WorkspaceGitServiceOptions = {},
): (request: Request) => Promise<Response> {
  const service =
    serviceOrOptions instanceof WorkspaceGitService
      ? serviceOrOptions
      : new WorkspaceGitService(serviceOrOptions);
  const handlerEnv =
    serviceOrOptions instanceof WorkspaceGitService
      ? undefined
      : serviceOrOptions.env;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    try {
      if (pathname === WORKSPACE_GIT_PATH) {
        if (method !== "GET") {
          return jsonResponse(
            {
              ok: false,
              error: "method-not-allowed",
              code: "METHOD_NOT_ALLOWED",
            },
            405,
            {
              allow: "GET",
            },
          );
        }
        const rawCwdParam = url.searchParams.get("cwd")?.trim();
        if (!rawCwdParam) {
          return jsonResponse(
            { ok: false, error: "missing-cwd", code: "MISSING_CWD" },
            400,
          );
        }
        const rawCwd = expandHostCwd(rawCwdParam, handlerEnv);
        if (rawCwd.includes("\0") || !isAbsolute(rawCwd)) {
          return jsonResponse(
            { ok: false, error: "invalid-cwd", code: "INVALID_CWD" },
            400,
          );
        }
        const rawMode = url.searchParams.get("mode")?.trim().toLowerCase();
        if (rawMode && rawMode !== "head" && rawMode !== "full") {
          return jsonResponse(
            { ok: false, error: "invalid-mode", code: "INVALID_MODE" },
            400,
          );
        }
        const mode: "head" | "full" = rawMode === "full" ? "full" : "head";
        const rawIncludeBranches = url.searchParams
          .get("includeBranches")
          ?.trim()
          .toLowerCase();
        const includeBranches =
          rawIncludeBranches === "1" || rawIncludeBranches === "true";
        const payload = await service.getWorkspaceGit(rawCwd, {
          mode,
          includeBranches,
        });
        return jsonResponse(payload, 200);
      }

      if (pathname === WORKSPACE_GIT_CHECKOUT_PATH) {
        if (method !== "POST") {
          return jsonResponse(
            {
              ok: false,
              error: "method-not-allowed",
              code: "METHOD_NOT_ALLOWED",
            },
            405,
            {
              allow: "POST",
            },
          );
        }
        const body = await parseJsonObjectBody(request);
        if (typeof body.cwd !== "string" || typeof body.branch !== "string") {
          return jsonResponse(
            {
              ok: false,
              error: "cwd and branch must be strings",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (body.create !== undefined && typeof body.create !== "boolean") {
          return jsonResponse(
            {
              ok: false,
              error: "create must be a boolean",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (body.baseRef !== undefined && typeof body.baseRef !== "string") {
          return jsonResponse(
            {
              ok: false,
              error: "baseRef must be a string",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        const payload = await service.checkoutBranch({
          cwd: expandHostCwd(body.cwd, handlerEnv),
          branch: body.branch,
          ...(body.create !== undefined ? { create: body.create } : {}),
          ...(body.baseRef !== undefined ? { baseRef: body.baseRef } : {}),
        });
        return jsonResponse(payload, 200);
      }

      if (pathname === WORKSPACE_GIT_WORKTREE_PATH) {
        if (method !== "POST") {
          return jsonResponse(
            {
              ok: false,
              error: "method-not-allowed",
              code: "METHOD_NOT_ALLOWED",
            },
            405,
            {
              allow: "POST",
            },
          );
        }
        const body = await parseJsonObjectBody(request);
        if (typeof body.cwd !== "string") {
          return jsonResponse(
            {
              ok: false,
              error: "cwd must be a string",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (body.baseRef !== undefined && typeof body.baseRef !== "string") {
          return jsonResponse(
            {
              ok: false,
              error: "baseRef must be a string",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (
          body.branchName !== undefined &&
          typeof body.branchName !== "string"
        ) {
          return jsonResponse(
            {
              ok: false,
              error: "branchName must be a string",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (
          body.existingBranch !== undefined &&
          typeof body.existingBranch !== "string"
        ) {
          return jsonResponse(
            {
              ok: false,
              error: "existingBranch must be a string",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (
          body.metisHome !== undefined &&
          typeof body.metisHome !== "string"
        ) {
          return jsonResponse(
            {
              ok: false,
              error: "metisHome must be a string",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        const payload = await service.createWorktree({
          cwd: expandHostCwd(body.cwd, handlerEnv),
          ...(body.baseRef !== undefined ? { baseRef: body.baseRef } : {}),
          ...(body.branchName !== undefined
            ? { branchName: body.branchName }
            : {}),
          ...(body.existingBranch !== undefined
            ? { existingBranch: body.existingBranch }
            : {}),
          ...(body.metisHome !== undefined
            ? { metisHome: body.metisHome }
            : {}),
        });
        return jsonResponse(payload, 200);
      }

      if (pathname === WORKSPACE_GIT_WORKTREES_PATH) {
        if (method !== "GET") {
          return jsonResponse(
            {
              ok: false,
              error: "method-not-allowed",
              code: "METHOD_NOT_ALLOWED",
            },
            405,
            {
              allow: "GET",
            },
          );
        }
        const rawCwdParam = url.searchParams.get("cwd")?.trim();
        if (!rawCwdParam) {
          return jsonResponse(
            { ok: false, error: "missing-cwd", code: "MISSING_CWD" },
            400,
          );
        }
        const rawCwd = expandHostCwd(rawCwdParam, handlerEnv);
        if (rawCwd.includes("\0") || !isAbsolute(rawCwd)) {
          return jsonResponse(
            { ok: false, error: "invalid-cwd", code: "INVALID_CWD" },
            400,
          );
        }
        const rawMetisHome = url.searchParams.get("metisHome")?.trim();
        const rawIncludeStatus = url.searchParams
          .get("includeStatus")
          ?.trim()
          .toLowerCase();
        const includeStatus =
          rawIncludeStatus === "0" || rawIncludeStatus === "false"
            ? false
            : true;
        const rawRefresh = url.searchParams
          .get("refresh")
          ?.trim()
          .toLowerCase();
        const bypassCache = rawRefresh === "1" || rawRefresh === "true";
        const payload = await service.listWorktrees(rawCwd, {
          ...(rawMetisHome ? { metisHome: rawMetisHome } : {}),
          includeStatus,
          bypassCache,
        });
        return jsonResponse(payload, 200);
      }

      if (pathname === WORKSPACE_GIT_WORKTREE_REMOVE_PATH) {
        if (method !== "POST") {
          return jsonResponse(
            {
              ok: false,
              error: "method-not-allowed",
              code: "METHOD_NOT_ALLOWED",
            },
            405,
            {
              allow: "POST",
            },
          );
        }
        const body = await parseJsonObjectBody(request);
        if (typeof body.worktreePath !== "string") {
          return jsonResponse(
            {
              ok: false,
              error: "worktreePath must be a string",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (body.cwd !== undefined && typeof body.cwd !== "string") {
          return jsonResponse(
            {
              ok: false,
              error: "cwd must be a string",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (body.force !== undefined && typeof body.force !== "boolean") {
          return jsonResponse(
            {
              ok: false,
              error: "force must be a boolean",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (
          body.deleteBranch !== undefined &&
          typeof body.deleteBranch !== "boolean"
        ) {
          return jsonResponse(
            {
              ok: false,
              error: "deleteBranch must be a boolean",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (
          body.allowExternal !== undefined &&
          typeof body.allowExternal !== "boolean"
        ) {
          return jsonResponse(
            {
              ok: false,
              error: "allowExternal must be a boolean",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (
          body.metisHome !== undefined &&
          typeof body.metisHome !== "string"
        ) {
          return jsonResponse(
            {
              ok: false,
              error: "metisHome must be a string",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        const payload = await service.removeWorktree({
          worktreePath: expandHostCwd(body.worktreePath, handlerEnv),
          ...(body.cwd !== undefined
            ? { cwd: expandHostCwd(body.cwd, handlerEnv) }
            : {}),
          ...(body.force !== undefined ? { force: body.force } : {}),
          ...(body.deleteBranch !== undefined
            ? { deleteBranch: body.deleteBranch }
            : {}),
          ...(body.allowExternal !== undefined
            ? { allowExternal: body.allowExternal }
            : {}),
          ...(body.metisHome !== undefined
            ? { metisHome: body.metisHome }
            : {}),
        });
        return jsonResponse(payload, 200);
      }

      if (pathname === WORKSPACE_PATHS_CHECK_PATH) {
        if (method !== "POST") {
          return jsonResponse(
            {
              ok: false,
              error: "method-not-allowed",
              code: "METHOD_NOT_ALLOWED",
            },
            405,
            {
              allow: "POST",
            },
          );
        }
        const body = await parseJsonObjectBody(request);
        if (!Array.isArray(body.paths)) {
          return jsonResponse(
            {
              ok: false,
              error: "paths must be an array",
              code: "INVALID_REQUEST",
            },
            400,
          );
        }
        if (body.paths.length > MAX_CHECK_PATHS) {
          return jsonResponse(
            {
              ok: false,
              error: `paths exceeds limit of ${MAX_CHECK_PATHS}`,
              code: "TOO_MANY_PATHS",
            },
            400,
          );
        }
        const validatedPaths: string[] = [];
        for (const item of body.paths) {
          if (typeof item !== "string" || item.trim().length === 0) {
            return jsonResponse(
              {
                ok: false,
                error: "every path must be a non-empty string",
                code: "INVALID_PATH_ENTRY",
              },
              400,
            );
          }
          validatedPaths.push(item);
        }
        const payload = await service.checkPaths(validatedPaths);
        return jsonResponse(payload, 200);
      }

      return jsonResponse(
        { ok: false, error: "not-found", code: "NOT_FOUND" },
        404,
      );
    } catch (error) {
      if (error instanceof WorkspaceGitError) {
        return jsonResponse(
          {
            ok: false,
            code: error.code,
            ...(error.details ?? {}),
            error: error.message,
          },
          error.status,
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      return jsonResponse(
        { ok: false, code: "INTERNAL_ERROR", error: message },
        500,
      );
    }
  };
}

// ---------------------------------------------------------------------------
// Work OS v2.1 Controlled Git Settlement & Integration Primitives
// (Always GIT_TERMINAL_PROMPT=0, timeout-protected, NEVER git push / reset --hard)
// ---------------------------------------------------------------------------

const INTEGRATION_GIT_TIMEOUT_MS = 20_000;
const MAX_MERGE_BASE_DIFF_BYTES = 64 * 1024;

export interface WorkspaceGitHygieneFinding {
  readonly file: string
  readonly rule: string
  readonly message: string
  readonly line?: number
}

export interface CommitScopedChangesOptions {
  readonly message: string;
  readonly paths?: readonly string[];
  readonly allowEmpty?: boolean;
  readonly enforceHygieneGate?: boolean;
  readonly timeoutMs?: number;
}

export interface CommitScopedChangesResult {
  readonly committed: boolean;
  readonly commitSha: string | null;
  readonly filesCommitted: readonly string[];
  readonly reason?: "nothing_to_commit" | "git_error" | "hygiene_blocked";
  readonly stderr?: string;
  readonly findings?: readonly WorkspaceGitHygieneFinding[];
}

const CONVENTIONAL_COMMIT_ALLOWED_TYPES = new Set([
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "revert",
]);

const CONVENTIONAL_COMMIT_HEADER_RE = /^([a-z]+)(?:\(([a-z0-9-]+)\))?(!)?: (.+)$/;
const CONVENTIONAL_COMMIT_MAX_HEADER_LENGTH = 100;
const GIT_EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const HYGIENE_SECRET_RULES: ReadonlyArray<{
  readonly id: string;
  readonly pattern: RegExp;
  readonly message: string;
}> = [
  {
    id: "private-key",
    pattern: /-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY-----/,
    message: "private key material detected",
  },
  {
    id: "github-token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/,
    message: "GitHub personal/app token detected",
  },
  {
    id: "provider-api-key",
    pattern: /\bsk-(?:live-|proj-|ant-)?[A-Za-z0-9_-]{24,}\b/,
    message: "API secret key (`sk-...`) detected",
  },
  {
    id: "env-secret-assignment",
    pattern:
      /^\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PRIVATE_KEY|PASSWORD)[A-Z0-9_]*\s*=\s*['"]?[A-Za-z0-9/+_.-]{20,}['"]?\s*$/,
    message: "hardcoded secret environment assignment detected",
  },
];

/**
 * Validate a Conventional Commit message aligned with `scripts/check-commit.mjs`.
 */
export function validateConventionalCommitMessage(rawMessage: string): {
  readonly ok: boolean;
  readonly errors: readonly string[];
} {
  const errors: string[] = [];
  const normalized = rawMessage.replace(/\r\n/g, "\n").trimEnd();
  const lines = normalized.split("\n");
  const header = (lines[0] ?? "").trim();

  if (!header) {
    return { ok: false, errors: ["commit header is empty"] };
  }
  if (header.length > CONVENTIONAL_COMMIT_MAX_HEADER_LENGTH) {
    errors.push(
      `header exceeds ${CONVENTIONAL_COMMIT_MAX_HEADER_LENGTH} chars (${header.length})`,
    );
  }

  const headerCore = header.replace(/ \(#\d+\)$/, "");
  const match = CONVENTIONAL_COMMIT_HEADER_RE.exec(headerCore);
  if (!match) {
    errors.push(
      "header must match `type(scope)!: subject` (lowercase type/scope, optional scope/!)",
    );
  } else {
    const [, type, , , subject] = match;
    if (!type || !CONVENTIONAL_COMMIT_ALLOWED_TYPES.has(type)) {
      errors.push(
        `unsupported commit type \`${type ?? ""}\` (allowed: ${[...CONVENTIONAL_COMMIT_ALLOWED_TYPES].join(", ")})`,
      );
    }
    if (subject && /[^\x20-\x7E]/.test(subject)) {
      errors.push(
        "commit header subject must be pure-ASCII English (use the body for Chinese details)",
      );
    }
    if (subject && subject.endsWith(".")) {
      errors.push("commit subject should not end with a trailing period");
    }
  }

  if (lines.length > 1 && (lines[1] ?? "").trim() !== "") {
    errors.push("second line must be blank between header and body");
  }

  let inCodeFence = false;
  for (const [idx, line] of lines.slice(2).entries()) {
    const lineNo = idx + 3;
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    if (line.includes("<!--") || line.includes("-->")) {
      errors.push(`line ${lineNo}: remove HTML template comments from commit body`);
    }
    if (
      /^(?:Co-Authored-By|Generated-with|Generated by):/i.test(line.trim()) &&
      /(?:claude|chatgpt|openai|gemini|deepseek|copilot|cursor|ai|bot)/i.test(line)
    ) {
      errors.push(`line ${lineNo}: agent attribution trailers are not allowed`);
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Build a Conventional-Commit-compliant commit message for a Work item:
 * prefers an explicit message or valid `traits.commitDraft`; when synthesizing,
 * guarantees a pure-ASCII English header and places non-ASCII titles in the body.
 */
export function buildSafeWorkCommitMessage(
  work: {
    readonly id: string;
    readonly title: string;
    readonly traits?: Readonly<Record<string, unknown>>;
  },
  explicit?: string,
): string {
  const custom = explicit?.trim();
  if (custom) return custom;

  const rawDraft =
    typeof work.traits?.commitDraft === "string"
      ? work.traits.commitDraft.trim()
      : "";
  if (rawDraft && validateConventionalCommitMessage(rawDraft).ok) {
    return rawDraft;
  }

  const rawTitle = work.title.replace(/\r?\n/g, " ").trim();
  const hasNonAscii = /[^\x20-\x7E]/.test(rawTitle);
  const asciiSubject = rawTitle
    .replace(/[^\x20-\x7E]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\.+$/g, "")
    .trim();
  const safeId = work.id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "item";
  const prefix = "feat(work): ";
  const suffix = ` (${safeId})`;
  const maxSubjectLen = Math.max(
    8,
    CONVENTIONAL_COMMIT_MAX_HEADER_LENGTH - prefix.length - suffix.length,
  );
  const trimmedAscii = asciiSubject
    .slice(0, maxSubjectLen)
    .replace(/[\s.]+$/g, "")
    .trim();

  const header =
    trimmedAscii.length >= 4 && /[A-Za-z]{2}/.test(trimmedAscii)
      ? `${prefix}${trimmedAscii}${suffix}`
      : `${prefix}complete work ${safeId}`;

  if (hasNonAscii && rawTitle.length > 0) {
    const safeBody = rawTitle.replace(/<!--|-->/g, "");
    return `${header}\n\n${safeBody}`;
  }
  return header;
}

function isSensitiveStagedFilename(relPath: string): WorkspaceGitHygieneFinding | null {
  const norm = relPath.replace(/\\/g, "/");
  const name = basename(norm);
  const lowerName = name.toLowerCase();
  if (
    /^\.env(?:\..+)?$/i.test(name) &&
    !lowerName.endsWith(".example") &&
    !lowerName.endsWith(".sample") &&
    !lowerName.endsWith(".template") &&
    !lowerName.endsWith(".dist")
  ) {
    return {
      file: norm,
      rule: "sensitive-filename",
      message: "environment secret file (`.env*`) cannot be auto-committed",
    };
  }
  if (/\.(?:pem|key|p12|pfx)$/i.test(name)) {
    return {
      file: norm,
      rule: "sensitive-filename",
      message: "private key/certificate file cannot be auto-committed",
    };
  }
  if (/^id_(?:rsa|dsa|ecdsa|ed25519)$/i.test(name)) {
    return {
      file: norm,
      rule: "sensitive-filename",
      message: "SSH private key file cannot be auto-committed",
    };
  }
  if (lowerName === "credentials.json") {
    return {
      file: norm,
      rule: "sensitive-filename",
      message: "credentials.json file cannot be auto-committed",
    };
  }
  return null;
}

/**
 * 0-Token hygiene scanner for staged files & unified diff (aligned with `scripts/pr-guard.mjs`).
 */
export function scanStagedChangesForHygiene(input: {
  readonly stagedFiles: readonly string[];
  readonly stagedDiff: string;
}): {
  readonly ok: boolean;
  readonly findings: readonly WorkspaceGitHygieneFinding[];
} {
  const findings: WorkspaceGitHygieneFinding[] = [];
  for (const file of input.stagedFiles) {
    const fileFinding = isSensitiveStagedFilename(file);
    if (fileFinding) {
      findings.push(fileFinding);
    }
  }

  let currentFile = "<diff>";
  let currentLine = 0;
  for (const rawLine of input.stagedDiff.replace(/\r\n/g, "\n").split("\n")) {
    if (rawLine.startsWith("+++ b/")) {
      currentFile = rawLine.slice(6).replace(/\t$/, "");
      continue;
    }
    if (rawLine.startsWith('+++ "b/')) {
      const unquoted = rawLine
        .slice(7)
        .replace(/"\t?$/, "")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
      currentFile = unquoted;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (hunk) {
      currentLine = Number(hunk[1]) - 1;
      continue;
    }
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      currentLine += 1;
      const text = rawLine.slice(1);
      if (text.includes("pr-guard:allow")) continue;
      for (const rule of HYGIENE_SECRET_RULES) {
        if (rule.pattern.test(text)) {
          findings.push({
            file: currentFile,
            line: currentLine,
            rule: rule.id,
            message: rule.message,
          });
        }
      }
    } else if (!rawLine.startsWith("-")) {
      currentLine += 1;
    }
  }

  return { ok: findings.length === 0, findings };
}

export interface MergeBaseDiffResult {
  readonly mergeBase: string;
  readonly stat: string;
  readonly statusShort: string;
  readonly unifiedDiff: string;
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly changedPaths: readonly string[];
}

export interface SquashAndRebaseOptions {
  readonly baseRef: string;
  readonly targetBranch: string;
  readonly commitMessage: string;
  readonly timeoutMs?: number;
}

export type SquashAndRebaseResult =
  | {
      readonly ok: true;
      readonly empty: boolean;
      readonly commitSha: string;
      readonly mergeBaseSha?: string;
      /** Exact commit SHA of `targetBranch` that this branch was anchored/rebased onto. */
      readonly targetHeadSha?: string;
      readonly changedPaths: readonly string[];
      readonly rebased: boolean;
    }
  | {
      readonly ok: false;
      readonly conflicts: readonly string[];
      readonly stderr?: string;
    };

export interface FastForwardTargetBranchOptions {
  readonly targetBranch: string;
  readonly sourceCommitSha: string;
  readonly changedPaths: readonly string[];
  readonly timeoutMs?: number;
}

export type FastForwardTargetBranchResult =
  | {
      readonly landed: true;
      readonly mergeCommitSha: string;
      readonly targetRef: string;
      readonly method: "ff_merge" | "update_ref";
    }
  | {
      readonly landed: false;
      readonly reason: "main_dirty_overlap" | "not_fast_forward";
      readonly targetRef: string;
      readonly overlappingPaths?: readonly string[];
      readonly stderr?: string;
    };

function parseGitShortStatCounts(shortStat: string): {
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
} {
  const filesMatch = /(\d+)\s+files?\s+changed/i.exec(shortStat);
  const insMatch = /(\d+)\s+insertions?\(\+\)/i.exec(shortStat);
  const delMatch = /(\d+)\s+deletions?\(-\)/i.exec(shortStat);
  return {
    filesChanged: filesMatch ? Number(filesMatch[1]) : 0,
    insertions: insMatch ? Number(insMatch[1]) : 0,
    deletions: delMatch ? Number(delMatch[1]) : 0,
  };
}

function parseNulSeparatedPaths(stdout: string): readonly string[] {
  if (!stdout) return [];
  return stdout
    .split("\0")
    .map((entry) => entry.replace(/\\/g, "/"))
    .filter((entry) => entry.length > 0);
}

function parsePorcelainZRelativePaths(stdout: string): readonly string[] {
  const entries = stdout.split("\0");
  const out = new Set<string>();
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] ?? "";
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const relPath = entry.slice(3).replace(/\\/g, "/");
    if (relPath) out.add(relPath);
    if (status.includes("R") || status.includes("C")) {
      const origPath = (entries[i + 1] ?? "").replace(/\\/g, "/");
      if (origPath) out.add(origPath);
      i += 1;
    }
  }
  return [...out].sort();
}

function sanitizeSafeScopedPaths(paths: readonly string[]): readonly string[] {
  const clean: string[] = [];
  for (const raw of paths) {
    const normalized = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (
      !normalized ||
      normalized === "." ||
      normalized.includes("\0") ||
      normalized.startsWith("/") ||
      /^[A-Za-z]:\//.test(normalized) ||
      isAbsolute(normalized)
    ) {
      continue;
    }
    const segments = normalized.split("/");
    if (segments.some((seg) => seg === ".." || seg === ".")) {
      continue;
    }
    clean.push(normalized);
  }
  return [...new Set(clean)];
}

function toLiteralGitPathspec(relPath: string): string {
  return `:(literal)${relPath}`;
}

async function resolveGitCommitIdentityArgs(
  cwd: string,
  timeoutMs: number,
): Promise<readonly string[]> {
  const [nameRes, emailRes] = await Promise.all([
    defaultRunGit(cwd, ["config", "--get", "user.name"], timeoutMs),
    defaultRunGit(cwd, ["config", "--get", "user.email"], timeoutMs),
  ]);
  const args: string[] = [];
  if (!nameRes.ok || nameRes.stdout.trim().length === 0) {
    args.push("-c", "user.name=Metis");
  }
  if (!emailRes.ok || emailRes.stdout.trim().length === 0) {
    args.push("-c", "user.email=metis@local");
  }
  return args;
}

export async function resolveGitRefSha(
  cwd: string,
  ref: string,
  timeoutMs = INTEGRATION_GIT_TIMEOUT_MS,
): Promise<string | null> {
  const clean = ref.trim();
  if (!clean || !isValidGitRef(clean)) return null;
  const res = await defaultRunGit(
    cwd,
    ["rev-parse", "--verify", "--quiet", `${clean}^{commit}`],
    timeoutMs,
  );
  const sha = res.ok ? res.stdout.trim() : "";
  return FULL_HEX_SHA_RE.test(sha) ? sha : null;
}

export async function resolveDefaultTargetBranch(
  mainRepoRoot: string,
  timeoutMs = INTEGRATION_GIT_TIMEOUT_MS,
): Promise<string | null> {
  const headRes = await defaultRunGit(
    mainRepoRoot,
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
    timeoutMs,
  );
  if (headRes.ok && isValidGitBranchName(headRes.stdout.trim())) {
    return headRes.stdout.trim();
  }
  for (const fallback of ["main", "master"]) {
    const check = await defaultRunGit(
      mainRepoRoot,
      ["rev-parse", "--verify", "--quiet", `refs/heads/${fallback}`],
      timeoutMs,
    );
    if (check.ok) return fallback;
  }
  return null;
}

/**
 * Safely stage and commit changes in `cwd` (either scoped to `paths` for explicit
 * `in_place` human commit, or full worktree for isolated checkpoint commit).
 * Never executes `git push` or destructive resets.
 */
export async function commitScopedChanges(
  cwd: string,
  options: CommitScopedChangesOptions,
): Promise<CommitScopedChangesResult> {
  const timeoutMs = options.timeoutMs ?? INTEGRATION_GIT_TIMEOUT_MS;
  const message = options.message.trim();
  if (!message) {
    return {
      committed: false,
      commitSha: null,
      filesCommitted: [],
      reason: "git_error",
      stderr: "Commit message must be non-empty",
    };
  }

  if (options.enforceHygieneGate === true) {
    const msgCheck = validateConventionalCommitMessage(message);
    if (!msgCheck.ok) {
      const detail = msgCheck.errors.join("; ");
      return {
        committed: false,
        commitSha: null,
        filesCommitted: [],
        reason: "hygiene_blocked",
        stderr: `Commit message failed Conventional Commit validation: ${detail}`,
        findings: [
          {
            file: "<commit-message>",
            rule: "commit-format",
            message: detail,
          },
        ],
      };
    }
  }

  if (options.paths !== undefined) {
    const safePaths = sanitizeSafeScopedPaths(options.paths);
    if (safePaths.length === 0 && !options.allowEmpty) {
      return {
        committed: false,
        commitSha: null,
        filesCommitted: [],
        reason: "nothing_to_commit",
      };
    }

    // Refuse raw plumbing (`read-tree`/`commit-tree`/`update-ref`) while an active merge,
    // rebase, cherry-pick, or revert is in progress so we NEVER advance HEAD out from under
    // an in-progress human Git operation.
    const probedHead = await probeWorkspaceGitHeadInternal(cwd).catch(() => null);
    if (probedHead?.response.mergeState) {
      return {
        committed: false,
        commitSha: null,
        filesCommitted: [],
        reason: "git_error",
        stderr: `Repository has an active Git ${probedHead.response.mergeState} in progress; refusing to advance HEAD via scoped commit`,
      };
    }

    // Isolate scoped commits onto a temporary GIT_INDEX_FILE initialized from HEAD
    // so unrelated pre-staged human files in `.git/index` are NEVER swept into the commit
    // and remain intact in the user's index.
    const tmpIdxDir = await mkdtemp(join(tmpdir(), "metis-git-idx-"));
    const tmpIndexPath = join(tmpIdxDir, "index");
    const tmpIndexEnv = {
      baseEnv: { ...process.env, GIT_INDEX_FILE: tmpIndexPath },
    };
    try {
      const headRes = await defaultRunGit(
        cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        timeoutMs,
      );
      const parentSha =
        headRes.ok && headRes.stdout.trim() ? headRes.stdout.trim() : null;

      if (parentSha) {
        const readTreeRes = await defaultRunGit(
          cwd,
          ["read-tree", parentSha],
          timeoutMs,
          tmpIndexEnv,
        );
        if (!readTreeRes.ok) {
          return {
            committed: false,
            commitSha: null,
            filesCommitted: [],
            reason: "git_error",
            stderr: readTreeRes.stderr || "git read-tree HEAD failed",
          };
        }
      }

      if (safePaths.length > 0) {
        const addRes = await defaultRunGit(
          cwd,
          ["add", "-A", "--", ...safePaths.map(toLiteralGitPathspec)],
          timeoutMs,
          tmpIndexEnv,
        );
        if (!addRes.ok) {
          return {
            committed: false,
            commitSha: null,
            filesCommitted: [],
            reason: "git_error",
            stderr: addRes.stderr,
          };
        }
      }

      const cachedNamesRes = await defaultRunGit(
        cwd,
        parentSha
          ? ["diff", "--cached", "--name-only", "-z"]
          : ["ls-files", "--cached", "-z"],
        timeoutMs,
        tmpIndexEnv,
      );
      if (!cachedNamesRes.ok) {
        return {
          committed: false,
          commitSha: null,
          filesCommitted: [],
          reason: "git_error",
          stderr: cachedNamesRes.stderr,
        };
      }
      const stagedFiles = parseNulSeparatedPaths(cachedNamesRes.stdout);
      if (stagedFiles.length === 0 && !options.allowEmpty) {
        return {
          committed: false,
          commitSha: null,
          filesCommitted: [],
          reason: "nothing_to_commit",
        };
      }

      if (options.enforceHygieneGate === true && stagedFiles.length > 0) {
        const diffPrefixArgs = [
          "-c",
          "core.quotePath=false",
          "-c",
          "diff.noprefix=false",
          "-c",
          "diff.mnemonicPrefix=false",
        ];
        const stagedDiffRes = await defaultRunGit(
          cwd,
          parentSha
            ? [...diffPrefixArgs, "diff", "--cached", "--unified=0"]
            : [...diffPrefixArgs, "diff", "--cached", "--unified=0", GIT_EMPTY_TREE_SHA],
          timeoutMs,
          tmpIndexEnv,
        );
        if (!stagedDiffRes.ok) {
          return {
            committed: false,
            commitSha: null,
            filesCommitted: [],
            reason: "git_error",
            stderr: stagedDiffRes.stderr || "git diff --cached failed during hygiene scan",
          };
        }
        const hygiene = scanStagedChangesForHygiene({
          stagedFiles,
          stagedDiff: stagedDiffRes.stdout,
        });
        if (!hygiene.ok) {
          const summary = hygiene.findings
            .slice(0, 4)
            .map((f) => `${f.file}${f.line ? `:${f.line}` : ""} [${f.rule}] ${f.message}`)
            .join("; ");
          return {
            committed: false,
            commitSha: null,
            filesCommitted: [],
            reason: "hygiene_blocked",
            stderr: `Staged changes blocked by hygiene gate: ${summary}`,
            findings: hygiene.findings,
          };
        }
      }

      const writeTreeRes = await defaultRunGit(
        cwd,
        ["write-tree"],
        timeoutMs,
        tmpIndexEnv,
      );
      const treeSha = writeTreeRes.ok ? writeTreeRes.stdout.trim() : "";
      if (!writeTreeRes.ok || !treeSha) {
        return {
          committed: false,
          commitSha: null,
          filesCommitted: [],
          reason: "git_error",
          stderr: writeTreeRes.stderr || "git write-tree failed",
        };
      }

      const identityArgs = await resolveGitCommitIdentityArgs(cwd, timeoutMs);
      const commitTreeArgs = [
        ...identityArgs,
        "commit-tree",
        treeSha,
        ...(parentSha ? ["-p", parentSha] : []),
        "-m",
        message,
      ];
      const commitTreeRes = await defaultRunGit(
        cwd,
        commitTreeArgs,
        timeoutMs,
        tmpIndexEnv,
      );
      const newCommitSha = commitTreeRes.ok ? commitTreeRes.stdout.trim() : "";
      if (!commitTreeRes.ok || !newCommitSha) {
        return {
          committed: false,
          commitSha: null,
          filesCommitted: [],
          reason: "git_error",
          stderr: commitTreeRes.stderr || "git commit-tree failed",
        };
      }

      const updateRefArgs = parentSha
        ? ["update-ref", "HEAD", newCommitSha, parentSha]
        : ["update-ref", "HEAD", newCommitSha];
      const updateRefRes = await defaultRunGit(cwd, updateRefArgs, timeoutMs);
      if (!updateRefRes.ok) {
        return {
          committed: false,
          commitSha: null,
          filesCommitted: [],
          reason: "git_error",
          stderr: updateRefRes.stderr || "git update-ref HEAD failed",
        };
      }

      // Sync ONLY the committed paths in the user's real `.git/index` so committed paths
      // become clean while unrelated pre-staged human files remain staged untouched.
      if (stagedFiles.length > 0) {
        const resetRes = await defaultRunGit(
          cwd,
          ["reset", "--", ...stagedFiles.map(toLiteralGitPathspec)],
          timeoutMs,
        );
        if (!resetRes.ok) {
          return {
            committed: false,
            commitSha: newCommitSha,
            filesCommitted: stagedFiles,
            reason: "git_error",
            stderr:
              resetRes.stderr ||
              "Committed to HEAD but failed to synchronize committed paths in .git/index",
          };
        }
      }

      return {
        committed: true,
        commitSha: newCommitSha,
        filesCommitted: stagedFiles,
      };
    } finally {
      await unlink(tmpIndexPath).catch(() => {});
      await rmdir(tmpIdxDir).catch(() => {});
    }
  }

  const addRes = await defaultRunGit(cwd, ["add", "-A"], timeoutMs);
  if (!addRes.ok) {
    return {
      committed: false,
      commitSha: null,
      filesCommitted: [],
      reason: "git_error",
      stderr: addRes.stderr,
    };
  }

  const cachedNamesRes = await defaultRunGit(
    cwd,
    ["diff", "--cached", "--name-only", "-z"],
    timeoutMs,
  );
  const stagedFiles = cachedNamesRes.ok
    ? parseNulSeparatedPaths(cachedNamesRes.stdout)
    : [];
  if (stagedFiles.length === 0 && !options.allowEmpty) {
    return {
      committed: false,
      commitSha: null,
      filesCommitted: [],
      reason: "nothing_to_commit",
    };
  }

  const identityArgs = await resolveGitCommitIdentityArgs(cwd, timeoutMs);
  const commitArgs = [
    ...identityArgs,
    "commit",
    ...(options.allowEmpty ? ["--allow-empty"] : []),
    "-m",
    message,
  ];
  const commitRes = await defaultRunGit(cwd, commitArgs, timeoutMs);
  if (!commitRes.ok) {
    return {
      committed: false,
      commitSha: null,
      filesCommitted: [],
      reason: "git_error",
      stderr: commitRes.stderr || commitRes.stdout,
    };
  }

  const shaRes = await defaultRunGit(cwd, ["rev-parse", "HEAD"], timeoutMs);
  return {
    committed: true,
    commitSha: shaRes.ok ? shaRes.stdout.trim() : null,
    filesCommitted: stagedFiles,
  };
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const buf = Buffer.from(text, "utf8");
  let end = Math.min(buf.length, maxBytes);
  // Step back past any UTF-8 continuation bytes (10xxxxxx) so we never split a multibyte sequence.
  while (end > 0 && end < buf.length && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function normalizeGitRelPathForCompare(relPath: string): string {
  const norm = relPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

/**
 * Collect the complete net diff from `merge-base(baseRef, HEAD)` to the working
 * tree (including both branch commits and uncommitted/untracked changes).
 */
export async function collectMergeBaseDiff(
  cwd: string,
  baseRef: string,
  attributedPaths?: readonly string[],
  timeoutMs = INTEGRATION_GIT_TIMEOUT_MS,
): Promise<MergeBaseDiffResult | null> {
  if (attributedPaths !== undefined && attributedPaths.length === 0) {
    return null;
  }
  const safeBaseRef = isValidGitRef(baseRef) ? baseRef.trim() : "HEAD";
  const mbRes =
    safeBaseRef !== "HEAD"
      ? await defaultRunGit(cwd, ["merge-base", "--", safeBaseRef, "HEAD"], timeoutMs)
      : { ok: false, stdout: "", stderr: "" };
  const mergeBase = mbRes.ok && mbRes.stdout.trim() ? mbRes.stdout.trim() : "HEAD";
  const safePaths =
    attributedPaths !== undefined ? sanitizeSafeScopedPaths(attributedPaths) : undefined;
  if (safePaths !== undefined && safePaths.length === 0) {
    return null;
  }
  const pathspecArgs = safePaths && safePaths.length > 0 ? ["--", ...safePaths] : [];

  const [statusShortRes, shortStatRes, diffStatRes, unifiedRes, nameOnlyRes] =
    await Promise.all([
      defaultRunGit(cwd, ["-c", "core.quotePath=false", "status", "--short", ...pathspecArgs], timeoutMs),
      defaultRunGit(cwd, ["diff", "--shortstat", mergeBase, ...pathspecArgs], timeoutMs),
      defaultRunGit(cwd, ["-c", "core.quotePath=false", "diff", "--stat", mergeBase, ...pathspecArgs], timeoutMs),
      defaultRunGit(cwd, ["-c", "core.quotePath=false", "diff", mergeBase, ...pathspecArgs], timeoutMs),
      defaultRunGit(cwd, ["diff", "--name-only", "-z", mergeBase, ...pathspecArgs], timeoutMs),
    ]);

  const statusShort = statusShortRes.ok ? statusShortRes.stdout.trim() : "";
  const shortStat = shortStatRes.ok ? shortStatRes.stdout.trim() : "";
  const diffStat = diffStatRes.ok ? diffStatRes.stdout.trim() : "";
  const unifiedDiff = truncateUtf8Bytes(
    unifiedRes.ok ? unifiedRes.stdout : "",
    MAX_MERGE_BASE_DIFF_BYTES,
  );
  if (!statusShort && !diffStat && !unifiedDiff) {
    return null;
  }

  const changedSet = new Set<string>();
  if (nameOnlyRes.ok) {
    for (const clean of parseNulSeparatedPaths(nameOnlyRes.stdout)) {
      changedSet.add(clean);
    }
  }
  let untrackedCount = 0;
  for (const rawLine of statusShort.split(/\r?\n/)) {
    if (rawLine.startsWith("?? ")) {
      untrackedCount += 1;
      const p = rawLine.slice(3).trim().replace(/^"+|"+$/g, "");
      if (p) changedSet.add(p);
    }
  }

  const parsed = parseGitShortStatCounts(shortStat);
  const changedPaths = [...changedSet].sort();
  const filesChanged = Math.max(
    parsed.filesChanged + untrackedCount,
    changedPaths.length,
  );

  return {
    mergeBase,
    stat: diffStat || statusShort,
    statusShort,
    unifiedDiff,
    filesChanged,
    insertions: parsed.insertions,
    deletions: parsed.deletions,
    changedPaths,
  };
}

/**
 * Inside an isolated `git_worktree`, checkpoint any dirty state, squash all
 * branch commits since `merge-base(baseRef, HEAD)` into a single clean commit,
 * and rebase onto `targetBranch`. On conflict, immediately runs `git rebase --abort`
 * so the worktree stays clean and returns `{ ok: false, conflicts }`.
 */
export async function squashAndRebaseOntoTarget(
  worktreePath: string,
  options: SquashAndRebaseOptions,
): Promise<SquashAndRebaseResult> {
  const timeoutMs = options.timeoutMs ?? INTEGRATION_GIT_TIMEOUT_MS;
  const targetBranch = options.targetBranch.trim();
  const commitMessage = options.commitMessage.trim();
  if (!isValidGitRef(targetBranch)) {
    return {
      ok: false,
      conflicts: [],
      stderr: `Invalid targetBranch: ${targetBranch}`,
    };
  }
  if (!commitMessage) {
    return {
      ok: false,
      conflicts: [],
      stderr: "Commit message must be non-empty",
    };
  }
  const baseRef = isValidGitRef(options.baseRef) ? options.baseRef.trim() : targetBranch;

  // 1. Checkpoint uncommitted edits in isolated worktree so nothing is lost
  const statusRes = await defaultRunGit(worktreePath, ["status", "--porcelain"], timeoutMs);
  if (!statusRes.ok) {
    return {
      ok: false,
      conflicts: [],
      stderr: statusRes.stderr || "git status --porcelain failed before integration",
    };
  }
  if (statusRes.stdout.trim().length > 0) {
    const ck = await commitScopedChanges(worktreePath, {
      message: "wip(work): checkpoint before integration",
      timeoutMs,
    });
    if (!ck.committed && ck.reason === "git_error") {
      return { ok: false, conflicts: [], stderr: ck.stderr };
    }
  }

  const headRes = await defaultRunGit(worktreePath, ["rev-parse", "HEAD"], timeoutMs);
  if (!headRes.ok || !headRes.stdout.trim()) {
    return { ok: false, conflicts: [], stderr: headRes.stderr };
  }
  const origHead = headRes.stdout.trim();

  // 2. Find merge-base against targetBranch FIRST so branches already rebased onto an
  // advanced targetBranch (`A -> B -> C`) squash strictly `B..HEAD` without erasing `B`
  // from ancestry; fall back to `baseRef` only if `targetBranch` has no common ancestor.
  let mbRes = await defaultRunGit(
    worktreePath,
    ["merge-base", "--", targetBranch, "HEAD"],
    timeoutMs,
  );
  if ((!mbRes.ok || !mbRes.stdout.trim()) && baseRef !== targetBranch) {
    mbRes = await defaultRunGit(
      worktreePath,
      ["merge-base", "--", baseRef, "HEAD"],
      timeoutMs,
    );
  }
  if (!mbRes.ok || !mbRes.stdout.trim()) {
    return { ok: false, conflicts: [], stderr: mbRes.stderr || "Unable to find merge-base" };
  }
  const mergeBase = mbRes.stdout.trim();

  const countRes = await defaultRunGit(
    worktreePath,
    ["rev-list", "--count", `${mergeBase}..HEAD`],
    timeoutMs,
  );
  const aheadCount = countRes.ok ? Number(countRes.stdout.trim()) : 0;
  if (!Number.isFinite(aheadCount) || aheadCount <= 0) {
    return {
      ok: true,
      empty: true,
      commitSha: origHead,
      mergeBaseSha: mergeBase,
      targetHeadSha: mergeBase,
      changedPaths: [],
      rebased: false,
    };
  }

  const namesRes = await defaultRunGit(
    worktreePath,
    ["diff", "--name-only", "-z", `${mergeBase}..HEAD`],
    timeoutMs,
  );
  const initialChangedPaths = namesRes.ok
    ? parseNulSeparatedPaths(namesRes.stdout)
    : [];

  // 3. Soft-reset to mergeBase and create 1 clean squashed commit
  const softResetRes = await defaultRunGit(
    worktreePath,
    ["reset", "--soft", mergeBase],
    timeoutMs,
  );
  if (!softResetRes.ok) {
    return { ok: false, conflicts: [], stderr: softResetRes.stderr };
  }

  const identityArgs = await resolveGitCommitIdentityArgs(worktreePath, timeoutMs);
  const commitRes = await defaultRunGit(
    worktreePath,
    [...identityArgs, "commit", "-m", commitMessage],
    timeoutMs,
  );
  if (!commitRes.ok) {
    // Restore original HEAD on commit failure (e.g., empty tree diff after edits reverted)
    await defaultRunGit(worktreePath, ["reset", "--soft", origHead], timeoutMs);
    const diffTreeRes = await defaultRunGit(
      worktreePath,
      ["diff", "--quiet", mergeBase, origHead],
      timeoutMs,
    );
    if (diffTreeRes.ok) {
      return {
        ok: true,
        empty: true,
        commitSha: origHead,
        mergeBaseSha: mergeBase,
        targetHeadSha: mergeBase,
        changedPaths: [],
        rebased: false,
      };
    }
    return {
      ok: false,
      conflicts: [],
      stderr: commitRes.stderr || commitRes.stdout,
    };
  }

  const squashedHeadRes = await defaultRunGit(worktreePath, ["rev-parse", "HEAD"], timeoutMs);
  const squashedSha = squashedHeadRes.ok ? squashedHeadRes.stdout.trim() : origHead;

  // 4. Pin targetBranch to its exact commit SHA BEFORE ancestry check / rebase so an
  // external commit advancing `refs/heads/<targetBranch>` mid-flight never shifts what
  // this branch was actually verified/rebased onto (eliminates drift-verification TOCTOU).
  const pinnedTargetSha =
    (await resolveGitRefSha(worktreePath, `refs/heads/${targetBranch}`, timeoutMs)) ??
    (await resolveGitRefSha(worktreePath, targetBranch, timeoutMs));
  const rebaseTargetRef = pinnedTargetSha ?? targetBranch;

  const ancestorRes = await defaultRunGit(
    worktreePath,
    ["merge-base", "--is-ancestor", rebaseTargetRef, "HEAD"],
    timeoutMs,
  );
  if (ancestorRes.ok) {
    return {
      ok: true,
      empty: false,
      commitSha: squashedSha,
      mergeBaseSha: mergeBase,
      targetHeadSha: pinnedTargetSha ?? mergeBase,
      changedPaths: initialChangedPaths,
      rebased: false,
    };
  }

  const rebaseRes = await defaultRunGit(
    worktreePath,
    [...identityArgs, "rebase", rebaseTargetRef],
    timeoutMs,
  );
  if (!rebaseRes.ok) {
    const conflictRes = await defaultRunGit(
      worktreePath,
      ["diff", "--name-only", "-z", "--diff-filter=U"],
      timeoutMs,
    );
    const conflicts = conflictRes.ok
      ? parseNulSeparatedPaths(conflictRes.stdout)
      : [];
    await defaultRunGit(worktreePath, ["rebase", "--abort"], timeoutMs);
    return {
      ok: false,
      conflicts,
      stderr: rebaseRes.stderr || rebaseRes.stdout,
    };
  }

  const rebasedHeadRes = await defaultRunGit(worktreePath, ["rev-parse", "HEAD"], timeoutMs);
  const rebasedSha = rebasedHeadRes.ok ? rebasedHeadRes.stdout.trim() : squashedSha;
  if (pinnedTargetSha && rebasedSha === pinnedTargetSha) {
    return {
      ok: true,
      empty: true,
      commitSha: rebasedSha,
      mergeBaseSha: mergeBase,
      targetHeadSha: pinnedTargetSha,
      changedPaths: [],
      rebased: true,
    };
  }
  const rebasedTargetSha =
    pinnedTargetSha ?? (await resolveGitRefSha(worktreePath, "HEAD^", timeoutMs)) ?? undefined;
  const rebasedNamesRes = await defaultRunGit(
    worktreePath,
    ["diff", "--name-only", "-z", `${rebaseTargetRef}..HEAD`],
    timeoutMs,
  );
  const rebasedPaths = rebasedNamesRes.ok
    ? parseNulSeparatedPaths(rebasedNamesRes.stdout)
    : initialChangedPaths;

  return {
    ok: true,
    empty: false,
    commitSha: rebasedSha,
    mergeBaseSha: mergeBase,
    ...(rebasedTargetSha ? { targetHeadSha: rebasedTargetSha } : {}),
    changedPaths: rebasedPaths.length > 0 ? rebasedPaths : initialChangedPaths,
    rebased: true,
  };
}

/**
 * Safely fast-forward `targetBranch` in `mainRepoRoot` to `sourceCommitSha`.
 * - If `mainRepoRoot` is currently checked out on `targetBranch`, inspects uncommitted
 *   files FIRST; if ANY dirty file overlaps with `changedPaths`, aborts with zero
 *   modifications and returns `{ landed: false, reason: 'main_dirty_overlap', overlappingPaths }`.
 * - If `mainRepoRoot` is checked out on another branch, updates the ref atomically via
 *   CAS `git update-ref refs/heads/<targetBranch> <sourceCommitSha> <oldTargetSha>`.
 */
export async function fastForwardTargetBranch(
  mainRepoRoot: string,
  options: FastForwardTargetBranchOptions,
): Promise<FastForwardTargetBranchResult> {
  const timeoutMs = options.timeoutMs ?? INTEGRATION_GIT_TIMEOUT_MS;
  const targetBranch = options.targetBranch.trim();
  const sourceCommitSha = options.sourceCommitSha.trim();
  if (!isValidGitBranchName(targetBranch) || !isValidGitRef(sourceCommitSha)) {
    return {
      landed: false,
      reason: "not_fast_forward",
      targetRef: targetBranch,
      stderr: "Invalid targetBranch or sourceCommitSha",
    };
  }

  const targetFullRef = `refs/heads/${targetBranch}`;
  const oldTargetRes = await defaultRunGit(
    mainRepoRoot,
    ["rev-parse", "--verify", "--quiet", targetFullRef],
    timeoutMs,
  );
  if (!oldTargetRes.ok || !oldTargetRes.stdout.trim()) {
    return {
      landed: false,
      reason: "not_fast_forward",
      targetRef: targetBranch,
      stderr: `Target branch ${targetBranch} does not exist`,
    };
  }
  const oldTargetSha = oldTargetRes.stdout.trim();

  const ancestorRes = await defaultRunGit(
    mainRepoRoot,
    ["merge-base", "--is-ancestor", oldTargetSha, sourceCommitSha],
    timeoutMs,
  );
  if (!ancestorRes.ok) {
    return {
      landed: false,
      reason: "not_fast_forward",
      targetRef: targetBranch,
      stderr: "sourceCommitSha is not a fast-forward descendant of targetBranch",
    };
  }

  const currentBranchRes = await defaultRunGit(
    mainRepoRoot,
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
    timeoutMs,
  );
  const currentBranch = currentBranchRes.ok ? currentBranchRes.stdout.trim() : null;

  if (currentBranch === targetBranch) {
    const statusRes = await defaultRunGit(
      mainRepoRoot,
      ["status", "--porcelain=v1", "-uall", "-z"],
      timeoutMs,
    );
    if (!statusRes.ok) {
      return {
        landed: false,
        reason: "not_fast_forward",
        targetRef: targetBranch,
        stderr: statusRes.stderr,
      };
    }
    const dirtyPaths = new Set(
      parsePorcelainZRelativePaths(statusRes.stdout).map(normalizeGitRelPathForCompare),
    );
    const normalizedChanged = options.changedPaths.map((p) =>
      p.trim().replace(/\\/g, "/").replace(/^\.\//, ""),
    );
    const overlappingPaths = normalizedChanged.filter((p) =>
      dirtyPaths.has(normalizeGitRelPathForCompare(p)),
    );
    if (overlappingPaths.length > 0) {
      return {
        landed: false,
        reason: "main_dirty_overlap",
        targetRef: targetBranch,
        overlappingPaths: [...new Set(overlappingPaths)].sort(),
      };
    }

    const ffRes = await defaultRunGit(
      mainRepoRoot,
      ["merge", "--ff-only", sourceCommitSha],
      timeoutMs,
    );
    if (!ffRes.ok) {
      const combined = `${ffRes.stderr}\n${ffRes.stdout}`;
      if (
        /would be overwritten by merge/i.test(combined) ||
        /please commit your changes or stash them before you merge/i.test(combined)
      ) {
        return {
          landed: false,
          reason: "main_dirty_overlap",
          targetRef: targetBranch,
          overlappingPaths: normalizedChanged,
          stderr: ffRes.stderr,
        };
      }
      return {
        landed: false,
        reason: "not_fast_forward",
        targetRef: targetBranch,
        stderr: ffRes.stderr || ffRes.stdout,
      };
    }
    return {
      landed: true,
      mergeCommitSha: sourceCommitSha,
      targetRef: targetBranch,
      method: "ff_merge",
    };
  }

  // Never move a ref out from under another linked worktree that currently has targetBranch checked out!
  const wtListRes = await defaultRunGit(
    mainRepoRoot,
    ["worktree", "list", "--porcelain"],
    timeoutMs,
  );
  if (!wtListRes.ok) {
    return {
      landed: false,
      reason: "not_fast_forward",
      targetRef: targetBranch,
      stderr: wtListRes.stderr || "git worktree list --porcelain failed",
    };
  }
  const worktrees = parseGitWorktreeListPorcelain(wtListRes.stdout);
  const checkedOutElsewhere = worktrees.find(
    (entry) => !entry.bare && !entry.detached && entry.branch === targetBranch,
  );
  if (checkedOutElsewhere) {
    return {
      landed: false,
      reason: "main_dirty_overlap",
      targetRef: targetBranch,
      overlappingPaths: [],
      stderr: `Target branch ${targetBranch} is currently checked out in another worktree (${checkedOutElsewhere.path})`,
    };
  }

  // Main worktree is on a different branch or detached HEAD -> CAS ref update
  const updateRes = await defaultRunGit(
    mainRepoRoot,
    ["update-ref", targetFullRef, sourceCommitSha, oldTargetSha],
    timeoutMs,
  );
  if (!updateRes.ok) {
    return {
      landed: false,
      reason: "not_fast_forward",
      targetRef: targetBranch,
      stderr: updateRes.stderr,
    };
  }
  return {
    landed: true,
    mergeCommitSha: sourceCommitSha,
    targetRef: targetBranch,
    method: "update_ref",
  };
}
