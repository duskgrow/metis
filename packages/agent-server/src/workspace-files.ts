import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { expandHostCwd } from "./host-runtime-env.ts";

export const WORKSPACE_FILES_PATH = "/api/metis/workspace-files";
export const WORKSPACE_FILE_PATH = "/api/metis/workspace-file";
export const HOST_FILES_PATH = "/api/metis/host-files";
export const HOST_FILE_PATH = "/api/metis/host-file";

const DEFAULT_MAX_LIST_ENTRIES = 2_000;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024; // 1 MiB
export const MAX_WORKSPACE_FILE_WRITE_BYTES = 2 * 1024 * 1024; // 2 MiB
const BINARY_SNIFF_BYTES = 8_192;
const STAT_CONCURRENCY = 16;

export type WorkspaceFileEntryType = "directory" | "file";

export interface WorkspaceFileListEntry {
  readonly name: string;
  readonly path: string;
  readonly type: WorkspaceFileEntryType;
  readonly size?: number;
  readonly externalSymlink?: boolean;
  readonly resolvedPath?: string;
}

export interface WorkspaceFilesListWireResponse {
  readonly path: string;
  readonly entries: readonly WorkspaceFileListEntry[];
  readonly truncated: boolean;
}

export interface WorkspaceFileReadWireResponse {
  readonly path: string;
  readonly text: string | null;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly totalLines: number;
  readonly lines: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly eof: boolean;
  readonly size: number;
}

export interface HostFileListEntry {
  readonly name: string;
  readonly path: string;
  readonly type: WorkspaceFileEntryType;
  readonly size?: number;
  readonly symlink?: boolean;
  readonly resolvedPath?: string;
}

export interface HostFilesListWireResponse {
  readonly dir: string;
  readonly parentDir: string | null;
  readonly home: string;
  readonly entries: readonly HostFileListEntry[];
  readonly truncated: boolean;
}

export interface HostFileReadWireResponse {
  readonly path: string;
  readonly parentDir: string;
  readonly text: string | null;
  readonly binary: boolean;
  readonly truncated: boolean;
  readonly totalLines: number;
  readonly lines: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly eof: boolean;
  readonly size: number;
  readonly mtimeMs?: number;
}

export interface ListWorkspaceFilesOptions {
  readonly maxEntries?: number;
  readonly includeExternalSymlinks?: boolean;
}

export interface ReadWorkspaceFileOptions {
  readonly startLine?: number;
  readonly endLine?: number;
  readonly maxBytes?: number;
}

export interface WriteWorkspaceFileOptions {
  readonly expectedMtimeMs?: number;
  readonly expectedSha256?: string;
  readonly maxBytes?: number;
}

export interface WorkspaceFileWriteWireResponse {
  readonly ok: true;
  readonly path: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

export interface ListHostFilesOptions {
  readonly maxEntries?: number;
  readonly homeDir?: string;
}

export interface ReadHostFileOptions {
  readonly cwd?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly maxBytes?: number;
  readonly homeDir?: string;
}

export interface WorkspaceFilesFetchHandlerOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxWriteBytes?: number;
  readonly homeDir?: string;
}

export class WorkspaceFilesError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "WorkspaceFilesError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function getErrnoCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { readonly code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function normalizePathForCompare(targetPath: string): string {
  const resolved = resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameCanonicalPath(a: string, b: string): boolean {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

function isPathEqualOrInside(
  canonicalRoot: string,
  canonicalTarget: string,
): boolean {
  const rootCmp = normalizePathForCompare(canonicalRoot);
  const targetCmp = normalizePathForCompare(canonicalTarget);
  if (rootCmp === targetCmp) return true;
  const rel = relative(rootCmp, targetCmp);
  if (!rel) return true;
  if (
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

async function resolveCanonicalPath(targetPath: string): Promise<string> {
  const normalized = resolve(targetPath);
  try {
    return await realpath(normalized);
  } catch {
    // Walk up to the nearest existing ancestor so symlinked ancestors escaping
    // the workspace are caught even when the leaf entry does not exist.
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

function isAbsoluteOrDrivePath(rawPath: string): boolean {
  return (
    isAbsolute(rawPath) ||
    rawPath.startsWith("/") ||
    rawPath.startsWith("\\") ||
    /^[A-Za-z]:/u.test(rawPath)
  );
}

function toPosixRelativePath(rootPath: string, targetPath: string): string {
  const rel = relative(rootPath, targetPath);
  if (!rel || rel === ".") return "";
  return rel.split(sep).join("/");
}

async function validateAndResolveCwd(rawCwdInput: string): Promise<string> {
  const rawCwd = expandHostCwd(rawCwdInput);
  if (!rawCwd) {
    throw new WorkspaceFilesError(400, "MISSING_CWD", "missing-cwd");
  }
  if (rawCwd.includes("\0") || !isAbsolute(rawCwd)) {
    throw new WorkspaceFilesError(400, "INVALID_CWD", "invalid-cwd");
  }

  let info;
  try {
    info = await stat(rawCwd);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "EACCES" || code === "EPERM") {
      throw new WorkspaceFilesError(403, "PERMISSION_DENIED", "permission-denied");
    }
    throw new WorkspaceFilesError(400, "CWD_NOT_FOUND", "cwd-not-found");
  }

  if (!info.isDirectory()) {
    throw new WorkspaceFilesError(400, "CWD_NOT_DIRECTORY", "cwd-not-directory");
  }

  try {
    return await realpath(rawCwd);
  } catch {
    throw new WorkspaceFilesError(400, "CWD_NOT_FOUND", "cwd-not-found");
  }
}

async function resolveContainedTarget(
  realCwd: string,
  normalizedRel: string,
  notFoundCode: "DIR_NOT_FOUND" | "FILE_NOT_FOUND",
  options: { readonly forbidGitSegment?: boolean } = {},
): Promise<{ readonly candidatePath: string; readonly realTarget: string }> {
  const forbidGit = options.forbidGitSegment === true;
  if (forbidGit && containsGitSegment(realCwd.replace(/\\/g, "/"))) {
    throw new WorkspaceFilesError(
      403,
      "GIT_PATH_FORBIDDEN",
      "git-path-forbidden",
    );
  }

  const candidatePath = normalizedRel
    ? resolve(realCwd, normalizedRel)
    : realCwd;

  if (!isPathEqualOrInside(realCwd, candidatePath)) {
    throw new WorkspaceFilesError(
      403,
      "PATH_OUTSIDE_WORKSPACE",
      "path-outside-workspace",
    );
  }

  if (forbidGit && containsGitSegment(candidatePath.replace(/\\/g, "/"))) {
    throw new WorkspaceFilesError(
      403,
      "GIT_PATH_FORBIDDEN",
      "git-path-forbidden",
    );
  }

  try {
    const realTarget = await realpath(candidatePath);
    if (!isPathEqualOrInside(realCwd, realTarget)) {
      throw new WorkspaceFilesError(
        403,
        "PATH_OUTSIDE_WORKSPACE",
        "path-outside-workspace",
      );
    }
    if (forbidGit && containsGitSegment(realTarget.replace(/\\/g, "/"))) {
      throw new WorkspaceFilesError(
        403,
        "GIT_PATH_FORBIDDEN",
        "git-path-forbidden",
      );
    }
    return { candidatePath, realTarget };
  } catch (error) {
    if (error instanceof WorkspaceFilesError) throw error;

    // Even when realpath fails (e.g. ENOENT), verify that no existing ancestor
    // symlink already escapes the workspace root.
    const canonicalFallback = await resolveCanonicalPath(candidatePath);
    if (!isPathEqualOrInside(realCwd, canonicalFallback)) {
      throw new WorkspaceFilesError(
        403,
        "PATH_OUTSIDE_WORKSPACE",
        "path-outside-workspace",
      );
    }
    if (forbidGit && containsGitSegment(canonicalFallback.replace(/\\/g, "/"))) {
      throw new WorkspaceFilesError(
        403,
        "GIT_PATH_FORBIDDEN",
        "git-path-forbidden",
      );
    }

    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new WorkspaceFilesError(
        404,
        notFoundCode,
        "workspace-file/not-found",
      );
    }
    if (code === "ELOOP") {
      throw new WorkspaceFilesError(400, "SYMLINK_LOOP", "symlink-loop");
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new WorkspaceFilesError(
        403,
        "PERMISSION_DENIED",
        "permission-denied",
      );
    }
    throw error;
  }
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await worker(items[index] as T, index);
      }
    }),
  );
  return results;
}

function compareEntries(
  a: { readonly name: string; readonly type: WorkspaceFileEntryType },
  b: { readonly name: string; readonly type: WorkspaceFileEntryType },
): number {
  if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
  const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  if (cmp !== 0) return cmp;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  // Walk back up to 3 continuation bytes (10xxxxxx) to find the leading byte.
  let leadIdx = buf.length - 1;
  let scanned = 0;
  while (leadIdx > 0 && scanned < 3 && (buf[leadIdx]! & 0xc0) === 0x80) {
    leadIdx -= 1;
    scanned += 1;
  }
  const lead = buf[leadIdx]!;
  let expectedLen = 1;
  if ((lead & 0x80) === 0x00) {
    expectedLen = 1;
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLen = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLen = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLen = 4;
  } else {
    return buf;
  }
  const available = buf.length - leadIdx;
  if (available < expectedLen) {
    return buf.subarray(0, leadIdx);
  }
  return buf;
}

function splitLogicalLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const withoutFinalNewline = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  return withoutFinalNewline.split("\n");
}

function parsePositiveIntParam(
  raw: string | null,
): number | undefined | null {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (!/^[1-9]\d*$/u.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return parsed;
}

export async function listWorkspaceFiles(
  cwd: string,
  dir?: string,
  options: ListWorkspaceFilesOptions = {},
): Promise<WorkspaceFilesListWireResponse> {
  const maxEntries = Math.max(
    1,
    Math.floor(options.maxEntries ?? DEFAULT_MAX_LIST_ENTRIES),
  );
  const realCwd = await validateAndResolveCwd(cwd);

  const rawDir = typeof dir === "string" ? dir.trim() : "";
  let normalizedDir = "";
  if (rawDir.length > 0 && rawDir !== "." && rawDir !== "./") {
    if (rawDir.includes("\0") || isAbsoluteOrDrivePath(rawDir)) {
      throw new WorkspaceFilesError(400, "INVALID_PATH", "invalid-path");
    }
    normalizedDir = rawDir.replace(/\\/g, "/");
  }

  const { candidatePath, realTarget } = await resolveContainedTarget(
    realCwd,
    normalizedDir,
    "DIR_NOT_FOUND",
  );

  let targetStat;
  try {
    targetStat = await stat(realTarget);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new WorkspaceFilesError(
        404,
        "DIR_NOT_FOUND",
        "workspace-file/not-found",
      );
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new WorkspaceFilesError(
        403,
        "PERMISSION_DENIED",
        "permission-denied",
      );
    }
    throw error;
  }

  if (!targetStat.isDirectory()) {
    throw new WorkspaceFilesError(400, "NOT_A_DIRECTORY", "not-a-directory");
  }

  let dirents;
  try {
    dirents = await readdir(realTarget, { withFileTypes: true });
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "EACCES" || code === "EPERM") {
      throw new WorkspaceFilesError(
        403,
        "PERMISSION_DENIED",
        "permission-denied",
      );
    }
    throw error;
  }

  const baseRelPath = toPosixRelativePath(realCwd, candidatePath);

  const includeExternalSymlinks = options.includeExternalSymlinks === true;

  interface ClassifiedEntry {
    readonly name: string;
    readonly type: WorkspaceFileEntryType;
    readonly resolvedPath: string;
    readonly size?: number;
    readonly externalSymlink?: boolean;
  }

  const classified: ClassifiedEntry[] = [];
  const symlinks: string[] = [];

  for (const dirent of dirents) {
    const entryName = dirent.name;
    if (entryName === ".git") continue;

    if (dirent.isDirectory()) {
      classified.push({
        name: entryName,
        type: "directory",
        resolvedPath: join(realTarget, entryName),
      });
    } else if (dirent.isFile()) {
      classified.push({
        name: entryName,
        type: "file",
        resolvedPath: join(realTarget, entryName),
      });
    } else if (dirent.isSymbolicLink()) {
      symlinks.push(entryName);
    }
  }

  if (symlinks.length > 0) {
    const resolvedSymlinks = await runWithConcurrency(
      symlinks,
      STAT_CONCURRENCY,
      async (entryName): Promise<ClassifiedEntry | null> => {
        const linkPath = join(realTarget, entryName);
        try {
          const linkTarget = await realpath(linkPath);
          const isInside = isPathEqualOrInside(realCwd, linkTarget);
          if (!isInside && !includeExternalSymlinks) {
            return null;
          }
          const info = await stat(linkTarget);
          if (info.isDirectory()) {
            return {
              name: entryName,
              type: "directory",
              resolvedPath: linkTarget,
              ...(isInside ? {} : { externalSymlink: true }),
            };
          }
          if (info.isFile()) {
            return {
              name: entryName,
              type: "file",
              resolvedPath: linkTarget,
              size: info.size,
              ...(isInside ? {} : { externalSymlink: true }),
            };
          }
          return null;
        } catch {
          // Skip broken or unreadable symlinks.
          return null;
        }
      },
    );
    for (const item of resolvedSymlinks) {
      if (item) classified.push(item);
    }
  }

  classified.sort(compareEntries);

  const truncated = classified.length > maxEntries;
  const kept = truncated ? classified.slice(0, maxEntries) : classified;

  const entries = await runWithConcurrency(
    kept,
    STAT_CONCURRENCY,
    async (item): Promise<WorkspaceFileListEntry | null> => {
      const entryPath = baseRelPath ? `${baseRelPath}/${item.name}` : item.name;
      const symlinkMeta = item.externalSymlink
        ? { externalSymlink: true as const, resolvedPath: item.resolvedPath }
        : {};
      if (item.type === "directory") {
        return {
          name: item.name,
          path: entryPath,
          type: "directory",
          ...symlinkMeta,
        };
      }
      if (item.size !== undefined) {
        return {
          name: item.name,
          path: entryPath,
          type: "file",
          size: item.size,
          ...symlinkMeta,
        };
      }
      try {
        const info = await stat(item.resolvedPath);
        return {
          name: item.name,
          path: entryPath,
          type: "file",
          size: info.size,
          ...symlinkMeta,
        };
      } catch {
        // File vanished between readdir and stat; omit it cleanly.
        return null;
      }
    },
  );

  return {
    path: baseRelPath,
    entries: entries.filter(
      (entry): entry is WorkspaceFileListEntry => entry !== null,
    ),
    truncated,
  };
}

function validateLineRange(
  startLine?: number,
  endLine?: number,
): void {
  if (
    (startLine !== undefined &&
      (!Number.isSafeInteger(startLine) || startLine < 1)) ||
    (endLine !== undefined &&
      (!Number.isSafeInteger(endLine) || endLine < 1)) ||
    (startLine !== undefined && endLine !== undefined && endLine < startLine)
  ) {
    throw new WorkspaceFilesError(
      400,
      "INVALID_LINE_RANGE",
      "invalid-line-range",
    );
  }
}

async function readRegularFileSafe(
  realTarget: string,
  maxBytes: number,
  notFoundCode: "FILE_NOT_FOUND" | "NOT_FOUND",
  notFoundMessage: string,
): Promise<{
  readonly buf: Buffer;
  readonly fileSize: number;
  readonly byteTruncated: boolean;
  readonly mtimeMs: number;
}> {
  // Pre-stat before open() so non-regular files (FIFOs, sockets, block/char
  // devices such as /dev/zero, directories) are rejected immediately without
  // blocking indefinitely in open().
  let preInfo;
  try {
    preInfo = await stat(realTarget);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new WorkspaceFilesError(404, notFoundCode, notFoundMessage);
    }
    if (code === "ELOOP") {
      throw new WorkspaceFilesError(400, "SYMLINK_LOOP", "symlink-loop");
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new WorkspaceFilesError(
        403,
        "PERMISSION_DENIED",
        "permission-denied",
      );
    }
    throw error;
  }

  if (!preInfo.isFile()) {
    throw new WorkspaceFilesError(400, "NOT_A_FILE", "not-a-file");
  }

  const openFlags: number | string =
    typeof fsConstants.O_NONBLOCK === "number"
      ? fsConstants.O_RDONLY | fsConstants.O_NONBLOCK
      : "r";
  let fh;
  try {
    fh = await open(realTarget, openFlags);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new WorkspaceFilesError(404, notFoundCode, notFoundMessage);
    }
    if (code === "EISDIR") {
      throw new WorkspaceFilesError(400, "NOT_A_FILE", "not-a-file");
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new WorkspaceFilesError(
        403,
        "PERMISSION_DENIED",
        "permission-denied",
      );
    }
    throw error;
  }

  let fileSize = 0;
  let mtimeMs = preInfo.mtimeMs;
  let buf: Buffer;
  let byteTruncated = false;

  try {
    const info = await fh.stat();
    if (!info.isFile()) {
      throw new WorkspaceFilesError(400, "NOT_A_FILE", "not-a-file");
    }
    fileSize = info.size;
    mtimeMs = info.mtimeMs;
    const bytesToRead = Math.min(fileSize, maxBytes);
    byteTruncated = fileSize > maxBytes;
    buf = Buffer.allocUnsafe(bytesToRead);

    let offset = 0;
    while (offset < bytesToRead) {
      const { bytesRead } = await fh.read(
        buf,
        offset,
        bytesToRead - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset < bytesToRead) {
      buf = buf.subarray(0, offset);
      byteTruncated = false;
    }
  } finally {
    await fh.close();
  }

  return { buf, fileSize, byteTruncated, mtimeMs };
}

function formatReadFileBody(
  displayPath: string,
  buf: Buffer,
  fileSize: number,
  byteTruncated: boolean,
  startLine?: number,
  endLine?: number,
): WorkspaceFileReadWireResponse {
  const sniffLen = Math.min(buf.length, BINARY_SNIFF_BYTES);
  if (sniffLen > 0 && buf.subarray(0, sniffLen).includes(0)) {
    return {
      path: displayPath,
      text: null,
      binary: true,
      truncated: false,
      totalLines: 0,
      lines: 0,
      eof: true,
      size: fileSize,
    };
  }

  const decodedBuf = byteTruncated ? trimIncompleteUtf8Tail(buf) : buf;
  const rawText = decodedBuf.toString("utf8");
  const allLines = splitLogicalLines(rawText);
  const totalLines = allLines.length;

  const hasRange = startLine !== undefined || endLine !== undefined;
  if (!hasRange) {
    return {
      path: displayPath,
      text: rawText,
      binary: false,
      truncated: byteTruncated,
      totalLines,
      lines: totalLines,
      startLine: 1,
      endLine: totalLines,
      eof: !byteTruncated,
      size: fileSize,
    };
  }

  const effectiveStart = startLine ?? 1;
  const effectiveEnd =
    endLine !== undefined ? Math.min(endLine, totalLines) : totalLines;

  if (totalLines === 0 || effectiveStart > totalLines) {
    return {
      path: displayPath,
      text: "",
      binary: false,
      truncated: byteTruncated,
      totalLines,
      lines: 0,
      startLine: effectiveStart,
      endLine: Math.min(effectiveEnd, totalLines),
      eof: !byteTruncated,
      size: fileSize,
    };
  }

  const sliced = allLines.slice(effectiveStart - 1, effectiveEnd);
  const reachedEndOfLoaded = effectiveEnd >= totalLines;
  return {
    path: displayPath,
    text: sliced.join("\n"),
    binary: false,
    truncated: byteTruncated,
    totalLines,
    lines: sliced.length,
    startLine: effectiveStart,
    endLine: effectiveStart + sliced.length - 1,
    eof: !byteTruncated && reachedEndOfLoaded,
    size: fileSize,
  };
}

export async function readWorkspaceFile(
  cwd: string,
  filePath: string,
  options: ReadWorkspaceFileOptions = {},
): Promise<WorkspaceFileReadWireResponse> {
  const maxBytes = Math.max(
    1,
    Math.floor(options.maxBytes ?? DEFAULT_MAX_FILE_BYTES),
  );
  const { startLine, endLine } = options;
  validateLineRange(startLine, endLine);

  const realCwd = await validateAndResolveCwd(cwd);

  if (!filePath || filePath.trim().length === 0) {
    throw new WorkspaceFilesError(400, "MISSING_PATH", "missing-path");
  }
  if (filePath.includes("\0") || isAbsoluteOrDrivePath(filePath)) {
    throw new WorkspaceFilesError(400, "INVALID_PATH", "invalid-path");
  }

  const normalizedRel = filePath.replace(/\\/g, "/");
  const { candidatePath, realTarget } = await resolveContainedTarget(
    realCwd,
    normalizedRel,
    "FILE_NOT_FOUND",
  );

  if (isSameCanonicalPath(realCwd, realTarget)) {
    throw new WorkspaceFilesError(400, "NOT_A_FILE", "not-a-file");
  }

  const { buf, fileSize, byteTruncated } = await readRegularFileSafe(
    realTarget,
    maxBytes,
    "FILE_NOT_FOUND",
    "workspace-file/not-found",
  );

  const relPosix = toPosixRelativePath(realCwd, candidatePath);
  return formatReadFileBody(
    relPosix,
    buf,
    fileSize,
    byteTruncated,
    startLine,
    endLine,
  );
}

function containsGitSegment(posixPath: string): boolean {
  if (!posixPath) return false;
  return posixPath
    .split("/")
    .some((segment) => segment.toLowerCase() === ".git");
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export async function writeWorkspaceFile(
  cwd: string,
  filePath: string,
  content: string,
  options: WriteWorkspaceFileOptions = {},
): Promise<WorkspaceFileWriteWireResponse> {
  const maxBytes = Math.max(
    1,
    Math.floor(options.maxBytes ?? MAX_WORKSPACE_FILE_WRITE_BYTES),
  );
  const realCwd = await validateAndResolveCwd(cwd);

  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    throw new WorkspaceFilesError(400, "MISSING_PATH", "missing-path");
  }
  if (filePath.includes("\0") || isAbsoluteOrDrivePath(filePath)) {
    throw new WorkspaceFilesError(400, "INVALID_PATH", "invalid-path");
  }
  if (typeof content !== "string") {
    throw new WorkspaceFilesError(400, "INVALID_CONTENT", "invalid-content");
  }
  if (content.includes("\0")) {
    throw new WorkspaceFilesError(
      400,
      "BINARY_CONTENT_NOT_ALLOWED",
      "nul-bytes-not-allowed",
    );
  }

  const contentBuf = Buffer.from(content, "utf8");
  if (contentBuf.byteLength > maxBytes) {
    throw new WorkspaceFilesError(
      413,
      "PAYLOAD_TOO_LARGE",
      "workspace-file-too-large",
    );
  }

  if (
    options.expectedMtimeMs !== undefined &&
    (typeof options.expectedMtimeMs !== "number" ||
      !Number.isFinite(options.expectedMtimeMs))
  ) {
    throw new WorkspaceFilesError(
      400,
      "INVALID_EXPECTED_MTIME",
      "invalid-expected-mtime",
    );
  }

  if (
    options.expectedSha256 !== undefined &&
    (typeof options.expectedSha256 !== "string" ||
      options.expectedSha256.trim().length === 0)
  ) {
    throw new WorkspaceFilesError(
      400,
      "INVALID_EXPECTED_SHA256",
      "invalid-expected-sha256",
    );
  }

  const normalizedRel = filePath.replace(/\\/g, "/");
  if (
    containsGitSegment(normalizedRel) ||
    containsGitSegment(realCwd.replace(/\\/g, "/"))
  ) {
    throw new WorkspaceFilesError(
      403,
      "GIT_PATH_FORBIDDEN",
      "git-path-forbidden",
    );
  }

  const { candidatePath, realTarget } = await resolveContainedTarget(
    realCwd,
    normalizedRel,
    "FILE_NOT_FOUND",
    { forbidGitSegment: true },
  );

  if (isSameCanonicalPath(realCwd, realTarget)) {
    throw new WorkspaceFilesError(400, "NOT_A_FILE", "not-a-file");
  }

  const relPosix = toPosixRelativePath(realCwd, candidatePath);
  const realRelPosix = toPosixRelativePath(realCwd, realTarget);
  if (
    containsGitSegment(relPosix) ||
    containsGitSegment(realRelPosix) ||
    containsGitSegment(realCwd.replace(/\\/g, "/")) ||
    containsGitSegment(realTarget.replace(/\\/g, "/"))
  ) {
    throw new WorkspaceFilesError(
      403,
      "GIT_PATH_FORBIDDEN",
      "git-path-forbidden",
    );
  }

  const { buf: existingBuf, byteTruncated, mtimeMs: currentMtimeMs } =
    await readRegularFileSafe(
      realTarget,
      maxBytes,
      "FILE_NOT_FOUND",
      "workspace-file/not-found",
    );

  const sniffLen = Math.min(existingBuf.length, BINARY_SNIFF_BYTES);
  if (sniffLen > 0 && existingBuf.subarray(0, sniffLen).includes(0)) {
    throw new WorkspaceFilesError(
      400,
      "BINARY_FILE_NOT_EDITABLE",
      "binary-file-not-editable",
    );
  }
  if (byteTruncated) {
    throw new WorkspaceFilesError(
      413,
      "PAYLOAD_TOO_LARGE",
      "existing-file-too-large",
    );
  }

  const currentSha256 = sha256Hex(existingBuf);
  if (
    options.expectedSha256 !== undefined &&
    options.expectedSha256.trim().toLowerCase() !== currentSha256
  ) {
    throw new WorkspaceFilesError(
      409,
      "FILE_CONFLICT",
      "file-modified-on-disk",
      {
        currentMtimeMs,
        currentSha256,
      },
    );
  }
  if (
    options.expectedMtimeMs !== undefined &&
    Math.abs(currentMtimeMs - options.expectedMtimeMs) > 0.001
  ) {
    throw new WorkspaceFilesError(
      409,
      "FILE_CONFLICT",
      "file-modified-on-disk",
      {
        currentMtimeMs,
        currentSha256,
      },
    );
  }

  let existingMode = 0o644;
  try {
    const info = await stat(realTarget);
    existingMode = info.mode & 0o777;
  } catch {
    // Fallback to default file mode if stat races.
  }

  const targetDir = dirname(realTarget);
  const tmpPath = join(
    targetDir,
    `.metis-edit-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tmpPath, contentBuf, { mode: existingMode || 0o644 });
    renameSync(tmpPath, realTarget);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup.
    }
    const code = getErrnoCode(error);
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
      throw new WorkspaceFilesError(
        403,
        "PERMISSION_DENIED",
        "permission-denied",
      );
    }
    throw error;
  }

  const finalStat = await stat(realTarget);
  return {
    ok: true,
    path: relPosix,
    sizeBytes: contentBuf.byteLength,
    mtimeMs: finalStat.mtimeMs,
    sha256: sha256Hex(contentBuf),
  };
}

async function readBoundedUtf8Body(
  request: Request,
  maxBytes: number,
): Promise<string> {
  const declaredLen = request.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new WorkspaceFilesError(
        413,
        "PAYLOAD_TOO_LARGE",
        "request-body-too-large",
      );
    }
  }

  let rawBytes: Uint8Array;
  if (!request.body) {
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new WorkspaceFilesError(
        413,
        "PAYLOAD_TOO_LARGE",
        "request-body-too-large",
      );
    }
    rawBytes = buf;
  } else {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new WorkspaceFilesError(
              413,
              "PAYLOAD_TOO_LARGE",
              "request-body-too-large",
            );
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    rawBytes = Buffer.concat(chunks);
  }

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    throw new WorkspaceFilesError(400, "INVALID_UTF8", "invalid-utf8");
  }
}

export async function handleWorkspaceFileWriteRequest(
  request: Request,
  options: { readonly maxBytes?: number } = {},
): Promise<Response> {
  const maxBytes = Math.max(
    1,
    Math.floor(options.maxBytes ?? MAX_WORKSPACE_FILE_WRITE_BYTES),
  );
  const rawText = await readBoundedUtf8Body(request, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new WorkspaceFilesError(400, "INVALID_JSON", "invalid-json");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new WorkspaceFilesError(
      400,
      "INVALID_JSON",
      "json-body-must-be-object",
    );
  }

  const body = parsed as Record<string, unknown>;
  const cwd = typeof body.cwd === "string" ? body.cwd : "";
  const filePath = typeof body.path === "string" ? body.path : "";
  const content = body.content as string;
  const expectedMtimeMs =
    body.expectedMtimeMs === undefined
      ? undefined
      : (body.expectedMtimeMs as number);
  const expectedSha256 =
    body.expectedSha256 === undefined
      ? undefined
      : (body.expectedSha256 as string);

  const result = await writeWorkspaceFile(cwd, filePath, content, {
    ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
    ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
    maxBytes,
  });
  return jsonResponse(result, 200);
}

export async function readHostFile(
  filePath: string,
  options: ReadHostFileOptions = {},
): Promise<HostFileReadWireResponse> {
  const maxBytes = Math.max(
    1,
    Math.floor(options.maxBytes ?? DEFAULT_MAX_FILE_BYTES),
  );
  const { startLine, endLine } = options;
  validateLineRange(startLine, endLine);

  const trimmedPath = typeof filePath === "string" ? filePath.trim() : "";
  if (!trimmedPath) {
    throw new WorkspaceFilesError(400, "MISSING_PATH", "missing-path");
  }
  if (trimmedPath.includes("\0")) {
    throw new WorkspaceFilesError(400, "INVALID_PATH", "invalid-path");
  }

  const resolvedHome = options.homeDir?.trim() || homedir();
  const expandedPath = expandHostCwd(trimmedPath, resolvedHome);
  if (!expandedPath || expandedPath.includes("\0")) {
    throw new WorkspaceFilesError(400, "INVALID_PATH", "invalid-path");
  }

  let candidatePath: string;
  if (isAbsolute(expandedPath)) {
    candidatePath = resolve(expandedPath);
  } else {
    const rawCwd = typeof options.cwd === "string" ? options.cwd.trim() : "";
    if (!rawCwd) {
      throw new WorkspaceFilesError(400, "INVALID_PATH", "invalid-path");
    }
    const expandedCwd = expandHostCwd(rawCwd, resolvedHome);
    if (
      !expandedCwd ||
      expandedCwd.includes("\0") ||
      !isAbsolute(expandedCwd)
    ) {
      throw new WorkspaceFilesError(400, "INVALID_CWD", "invalid-cwd");
    }
    candidatePath = resolve(expandedCwd, expandedPath);
  }

  let realTarget: string;
  try {
    realTarget = await realpath(candidatePath);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new WorkspaceFilesError(404, "NOT_FOUND", "host-file/not-found");
    }
    if (code === "ELOOP") {
      throw new WorkspaceFilesError(400, "SYMLINK_LOOP", "symlink-loop");
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new WorkspaceFilesError(
        403,
        "PERMISSION_DENIED",
        "permission-denied",
      );
    }
    throw error;
  }

  const { buf, fileSize, byteTruncated, mtimeMs } = await readRegularFileSafe(
    realTarget,
    maxBytes,
    "NOT_FOUND",
    "host-file/not-found",
  );

  const formatted = formatReadFileBody(
    realTarget,
    buf,
    fileSize,
    byteTruncated,
    startLine,
    endLine,
  );
  return {
    ...formatted,
    path: realTarget,
    parentDir: dirname(realTarget),
    mtimeMs,
  };
}

export async function listHostFiles(
  rawDir?: string,
  options: ListHostFilesOptions = {},
): Promise<HostFilesListWireResponse> {
  const maxEntries = Math.max(
    1,
    Math.floor(options.maxEntries ?? DEFAULT_MAX_LIST_ENTRIES),
  );
  const resolvedHome = options.homeDir?.trim() || homedir();
  const trimmedDir = typeof rawDir === "string" ? rawDir.trim() : "";
  const expanded = trimmedDir
    ? expandHostCwd(trimmedDir, resolvedHome)
    : resolvedHome;

  if (!expanded || expanded.includes("\0") || !isAbsolute(expanded)) {
    throw new WorkspaceFilesError(400, "INVALID_PATH", "invalid-path");
  }

  let targetStat;
  try {
    targetStat = await stat(expanded);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new WorkspaceFilesError(404, "NOT_FOUND", "host-files/not-found");
    }
    if (code === "ELOOP") {
      throw new WorkspaceFilesError(400, "SYMLINK_LOOP", "symlink-loop");
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new WorkspaceFilesError(
        403,
        "PERMISSION_DENIED",
        "permission-denied",
      );
    }
    throw error;
  }

  if (!targetStat.isDirectory()) {
    throw new WorkspaceFilesError(400, "NOT_A_DIRECTORY", "not-a-directory");
  }

  let realDir: string;
  try {
    realDir = await realpath(expanded);
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new WorkspaceFilesError(404, "NOT_FOUND", "host-files/not-found");
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new WorkspaceFilesError(
        403,
        "PERMISSION_DENIED",
        "permission-denied",
      );
    }
    throw error;
  }

  let dirents;
  try {
    dirents = await readdir(realDir, { withFileTypes: true });
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "EACCES" || code === "EPERM") {
      throw new WorkspaceFilesError(
        403,
        "PERMISSION_DENIED",
        "permission-denied",
      );
    }
    throw error;
  }

  interface ClassifiedHostEntry {
    readonly name: string;
    readonly type: WorkspaceFileEntryType;
    readonly entryPath: string;
    readonly resolvedPath: string;
    readonly size?: number;
    readonly symlink?: boolean;
  }

  const classified: ClassifiedHostEntry[] = [];
  const symlinks: string[] = [];

  for (const dirent of dirents) {
    const entryName = dirent.name;
    if (entryName === ".git") continue;

    if (dirent.isDirectory()) {
      const entryPath = join(realDir, entryName);
      classified.push({
        name: entryName,
        type: "directory",
        entryPath,
        resolvedPath: entryPath,
      });
    } else if (dirent.isFile()) {
      const entryPath = join(realDir, entryName);
      classified.push({
        name: entryName,
        type: "file",
        entryPath,
        resolvedPath: entryPath,
      });
    } else if (dirent.isSymbolicLink()) {
      symlinks.push(entryName);
    }
  }

  if (symlinks.length > 0) {
    const resolvedSymlinks = await runWithConcurrency(
      symlinks,
      STAT_CONCURRENCY,
      async (entryName): Promise<ClassifiedHostEntry | null> => {
        const entryPath = join(realDir, entryName);
        try {
          const linkTarget = await realpath(entryPath);
          const info = await stat(linkTarget);
          if (info.isDirectory()) {
            return {
              name: entryName,
              type: "directory",
              entryPath,
              resolvedPath: linkTarget,
              symlink: true,
            };
          }
          if (info.isFile()) {
            return {
              name: entryName,
              type: "file",
              entryPath,
              resolvedPath: linkTarget,
              size: info.size,
              symlink: true,
            };
          }
          return null;
        } catch {
          // Skip broken, looping, or unreadable symlinks.
          return null;
        }
      },
    );
    for (const item of resolvedSymlinks) {
      if (item) classified.push(item);
    }
  }

  classified.sort(compareEntries);

  const truncated = classified.length > maxEntries;
  const kept = truncated ? classified.slice(0, maxEntries) : classified;

  const entries = await runWithConcurrency(
    kept,
    STAT_CONCURRENCY,
    async (item): Promise<HostFileListEntry | null> => {
      const symlinkMeta = item.symlink
        ? { symlink: true as const, resolvedPath: item.resolvedPath }
        : {};
      if (item.type === "directory") {
        return {
          name: item.name,
          path: item.entryPath,
          type: "directory",
          ...symlinkMeta,
        };
      }
      if (item.size !== undefined) {
        return {
          name: item.name,
          path: item.entryPath,
          type: "file",
          size: item.size,
          ...symlinkMeta,
        };
      }
      try {
        const info = await stat(item.resolvedPath);
        return {
          name: item.name,
          path: item.entryPath,
          type: "file",
          size: info.size,
          ...symlinkMeta,
        };
      } catch {
        return null;
      }
    },
  );

  const rawParent = dirname(realDir);
  const parentDir = rawParent === realDir ? null : rawParent;

  return {
    dir: realDir,
    parentDir,
    home: resolvedHome,
    entries: entries.filter(
      (entry): entry is HostFileListEntry => entry !== null,
    ),
    truncated,
  };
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

export function createWorkspaceFilesFetchHandler(
  options: WorkspaceFilesFetchHandlerOptions = {},
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();

    try {
      if (pathname === WORKSPACE_FILES_PATH) {
        if (method !== "GET") {
          return jsonResponse(
            {
              ok: false,
              code: "METHOD_NOT_ALLOWED",
              error: "method-not-allowed",
            },
            405,
            { allow: "GET" },
          );
        }
        const rawCwd = url.searchParams.get("cwd")?.trim() ?? "";
        const rawDir = url.searchParams.get("dir") ?? undefined;
        const rawIncExt = url.searchParams.get("includeExternalSymlinks");
        const includeExternalSymlinks =
          rawIncExt === "1" || rawIncExt === "true";
        const payload = await listWorkspaceFiles(rawCwd, rawDir, {
          ...(options.maxEntries !== undefined
            ? { maxEntries: options.maxEntries }
            : {}),
          ...(includeExternalSymlinks ? { includeExternalSymlinks: true } : {}),
        });
        return jsonResponse(payload, 200);
      }

      if (pathname === WORKSPACE_FILE_PATH) {
        if (method === "PUT") {
          return await handleWorkspaceFileWriteRequest(request, {
            ...(options.maxWriteBytes !== undefined
              ? { maxBytes: options.maxWriteBytes }
              : {}),
          });
        }
        if (method !== "GET") {
          return jsonResponse(
            {
              ok: false,
              code: "METHOD_NOT_ALLOWED",
              error: "method-not-allowed",
            },
            405,
            { allow: "GET, PUT" },
          );
        }
        const rawCwd = url.searchParams.get("cwd")?.trim() ?? "";
        const rawPath = url.searchParams.get("path") ?? "";
        const startLine = parsePositiveIntParam(
          url.searchParams.get("startLine"),
        );
        const endLine = parsePositiveIntParam(url.searchParams.get("endLine"));
        if (startLine === null || endLine === null) {
          return jsonResponse(
            {
              ok: false,
              code: "INVALID_LINE_RANGE",
              error: "invalid-line-range",
            },
            400,
          );
        }
        const payload = await readWorkspaceFile(rawCwd, rawPath, {
          ...(startLine !== undefined ? { startLine } : {}),
          ...(endLine !== undefined ? { endLine } : {}),
          ...(options.maxBytes !== undefined
            ? { maxBytes: options.maxBytes }
            : {}),
        });
        return jsonResponse(payload, 200);
      }

      if (pathname === HOST_FILES_PATH) {
        if (method !== "GET") {
          return jsonResponse(
            {
              ok: false,
              code: "METHOD_NOT_ALLOWED",
              error: "method-not-allowed",
            },
            405,
            { allow: "GET" },
          );
        }
        const rawDir = url.searchParams.get("dir") ?? undefined;
        const payload = await listHostFiles(rawDir, {
          ...(options.maxEntries !== undefined
            ? { maxEntries: options.maxEntries }
            : {}),
          ...(options.homeDir !== undefined
            ? { homeDir: options.homeDir }
            : {}),
        });
        return jsonResponse(payload, 200);
      }

      if (pathname === HOST_FILE_PATH) {
        if (method !== "GET") {
          return jsonResponse(
            {
              ok: false,
              code: "METHOD_NOT_ALLOWED",
              error: "method-not-allowed",
            },
            405,
            { allow: "GET" },
          );
        }
        const rawPath = url.searchParams.get("path") ?? "";
        const rawCwd = url.searchParams.get("cwd")?.trim() || undefined;
        const startLine = parsePositiveIntParam(
          url.searchParams.get("startLine"),
        );
        const endLine = parsePositiveIntParam(url.searchParams.get("endLine"));
        if (startLine === null || endLine === null) {
          return jsonResponse(
            {
              ok: false,
              code: "INVALID_LINE_RANGE",
              error: "invalid-line-range",
            },
            400,
          );
        }
        const payload = await readHostFile(rawPath, {
          ...(rawCwd ? { cwd: rawCwd } : {}),
          ...(startLine !== undefined ? { startLine } : {}),
          ...(endLine !== undefined ? { endLine } : {}),
          ...(options.maxBytes !== undefined
            ? { maxBytes: options.maxBytes }
            : {}),
          ...(options.homeDir !== undefined
            ? { homeDir: options.homeDir }
            : {}),
        });
        return jsonResponse(payload, 200);
      }

      return jsonResponse(
        { ok: false, code: "NOT_FOUND", error: "not-found" },
        404,
      );
    } catch (error) {
      if (error instanceof WorkspaceFilesError) {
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
