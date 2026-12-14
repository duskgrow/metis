import {
  MetisRemoteInvokeError,
  type MetisNodeHandle,
} from "@metis/dsh-adapter";
import type { IpcResult } from "./ipc-contract.js";
import { readFirstStreamFrame } from "./node-rpc-streams.js";

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const strTrim = (
  r: Record<string, unknown>,
  k: string,
): string | undefined =>
  typeof r[k] === "string" && (r[k] as string).trim().length > 0
    ? (r[k] as string).trim()
    : undefined;
export const finiteNum = (
  r: Record<string, unknown>,
  k: string,
): number | undefined =>
  typeof r[k] === "number" && Number.isFinite(r[k])
    ? (r[k] as number)
    : undefined;
export const parseIntOpt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v)
    ? v
    : typeof v === "string" && /^\d+$/u.test(v.trim())
      ? Number(v.trim())
      : undefined;

export const ok = <T>(data: T): IpcResult<T> => ({ ok: true, data });
export const invalid = (error: string): IpcResult<never> => ({
  ok: false,
  error,
  code: "INVALID_REQUEST",
});
export const compactObj = (
  entries: Record<string, unknown>,
): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(entries).filter(([, v]) => v !== undefined),
  );

const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);
const isUnavailable = (e: unknown): boolean =>
  (e instanceof MetisRemoteInvokeError &&
    (e.code === "METHOD_NOT_FOUND" || e.code === "UNSUPPORTED_METHOD")) ||
  (e instanceof Error && /remote method .* is not available/iu.test(e.message));
const isHttp404 = (e: unknown): boolean =>
  e instanceof Error && /\bHTTP 404\b/u.test(e.message);

export function toNodeRpcError(error: unknown): {
  readonly ok: false;
  readonly error: string;
  readonly code: string;
} {
  if (error instanceof MetisRemoteInvokeError)
    return { ok: false, error: error.message, code: error.code };
  if (isUnavailable(error))
    return {
      ok: false,
      error: errorMessage(error),
      code: "UNSUPPORTED_METHOD",
    };
  return { ok: false, error: errorMessage(error), code: "RPC_ERROR" };
}

export function buildPromptContent(
  text: string,
  attachments: unknown,
): unknown[] {
  const parts: unknown[] = [];
  const typedParts: Record<string, unknown>[] = [];
  if (Array.isArray(attachments)) {
    for (const item of attachments) {
      if (
        isRecord(item) &&
        typeof item.type === "string" &&
        item.type.trim().length > 0
      ) {
        typedParts.push(item);
      }
    }
  }
  if (text.length > 0 || typedParts.length === 0)
    parts.push({ type: "text", text });
  parts.push(...typedParts);
  return parts;
}

export interface FetchWorkspaceDiffOptions {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly seq?: number;
  readonly pathFilter?: string;
  readonly oldPathFilter?: string;
  readonly mode?: "working-tree" | "turn";
  readonly summaryOnly?: boolean;
  readonly fileIndex?: number;
}

const EMPTY_WORKING_TREE_DIFF = {
  scope: "working-tree",
  isGitRepo: false,
  total: 0,
  added: 0,
  deleted: 0,
  files: [],
} as const;

function extractSessionCwd(row: Record<string, unknown>): string | undefined {
  const direct = strTrim(row, "cwd") ?? strTrim(row, "workingDirectory");
  if (direct) return direct;
  const projections =
    isRecord(row.projections) && isRecord(row.projections.values)
      ? row.projections.values
      : undefined;
  if (!projections) return undefined;
  return (
    strTrim(projections, "cwd") ?? strTrim(projections, "workingDirectory")
  );
}

async function resolveWorkspaceDiffCwd(
  handle: MetisNodeHandle,
  sessionId: string | undefined,
  explicitCwd?: string,
): Promise<string | undefined> {
  const trimmedExplicit = explicitCwd?.trim();
  if (trimmedExplicit) return trimmedExplicit;

  // 1. Look up session cwd from session/list (bounded pagination if sessionId is specified).
  try {
    let cursor: string | undefined;
    let firstAvailableCwd: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const res = await handle.invoke("session", "list", [
        cursor ? { cursor } : {},
      ]);
      const rows = Array.isArray(res)
        ? res
        : isRecord(res) && Array.isArray(res.items)
          ? res.items
          : isRecord(res) && Array.isArray(res.sessions)
            ? res.sessions
            : [];
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const cwd = extractSessionCwd(row);
        if (!cwd) continue;
        if (!sessionId) return cwd;
        const rowId = strTrim(row, "sessionId") ?? strTrim(row, "id");
        if (rowId === sessionId) return cwd;
        if (!firstAvailableCwd) firstAvailableCwd = cwd;
      }
      const nextCursor = isRecord(res)
        ? (strTrim(res, "nextCursor") ?? strTrim(res, "cursor"))
        : undefined;
      if (!sessionId || !nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }
    if (!sessionId && firstAvailableCwd) return firstAvailableCwd;
  } catch {
    // Fall through to workspace list fallback.
  }

  // 2. Fallback to workspace/follow baseline snapshot.
  try {
    const frame = await readFirstStreamFrame(
      handle.openStream("workspace", "follow", []),
    );
    const base =
      isRecord(frame) && frame.type === "baseline" && isRecord(frame.value)
        ? frame.value
        : isRecord(frame)
          ? frame
          : {};
    const items = Array.isArray(base.items)
      ? base.items
      : Array.isArray(base.workspaces)
        ? base.workspaces
        : [];
    for (const item of items) {
      if (!isRecord(item)) continue;
      const wsPath = strTrim(item, "path") ?? strTrim(item, "cwd");
      if (!wsPath) continue;
      if (!sessionId) return wsPath;
      if (Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
        return wsPath;
    }
  } catch {
    // Ignore fallback failures and return undefined.
  }

  return undefined;
}

const TURN_DIFF_CONCURRENCY = 6;

async function fetchTurnFileDiff(
  handle: MetisNodeHandle,
  qBase: string,
  index: number,
  file: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let diff: unknown;
  try {
    diff = await handle.fetchJson(
      `/api/changes.diff?${qBase}&index=${String(index)}`,
    );
  } catch (error) {
    if (!isHttp404(error)) throw error;
  }
  return diff !== undefined
    ? { ...file, fileIndex: index, hunksLoaded: true, diff }
    : { ...file, fileIndex: index, hunksLoaded: true };
}

export async function fetchWorkspaceDiff(
  handle: MetisNodeHandle,
  options: FetchWorkspaceDiffOptions = {},
): Promise<unknown> {
  const { sessionId, seq, pathFilter, oldPathFilter, summaryOnly, fileIndex } =
    options;
  const mode = options.mode ?? "working-tree";

  if (mode === "turn" && sessionId && seq !== undefined) {
    const qBase = `sessionId=${encodeURIComponent(sessionId)}&seq=${encodeURIComponent(String(seq))}`;
    let summary: unknown;
    try {
      summary = await handle.fetchJson(`/api/changes.summary?${qBase}`);
    } catch (error) {
      if (isHttp404(error)) {
        return { scope: "turn", turnSeq: seq, expired: true, files: [] };
      }
      throw error;
    }
    if (!isRecord(summary) || !Array.isArray(summary.files)) {
      return { scope: "turn", turnSeq: seq, expired: true, files: [] };
    }

    const envelopeBase = {
      scope: "turn" as const,
      turnSeq: seq,
      turn: summary.turn,
      total: summary.total,
      added: summary.added,
      deleted: summary.deleted,
    };

    if (summaryOnly) {
      const files: unknown[] = [];
      for (let index = 0; index < summary.files.length; index += 1) {
        const file = summary.files[index];
        if (!isRecord(file)) continue;
        if (
          pathFilter &&
          file.path !== pathFilter &&
          file.display !== pathFilter
        )
          continue;
        files.push({ ...file, fileIndex: index, hunksLoaded: false });
      }
      return { ...envelopeBase, files };
    }

    if (fileIndex !== undefined || pathFilter) {
      let matchIndex: number | undefined;
      let matchFile: Record<string, unknown> | undefined;

      if (
        fileIndex !== undefined &&
        fileIndex >= 0 &&
        fileIndex < summary.files.length
      ) {
        const candidate = summary.files[fileIndex];
        if (
          isRecord(candidate) &&
          (!pathFilter ||
            candidate.path === pathFilter ||
            candidate.display === pathFilter)
        ) {
          matchIndex = fileIndex;
          matchFile = candidate;
        }
      }

      if (matchFile === undefined && pathFilter) {
        for (let index = 0; index < summary.files.length; index += 1) {
          const candidate = summary.files[index];
          if (!isRecord(candidate)) continue;
          if (
            candidate.path === pathFilter ||
            candidate.display === pathFilter
          ) {
            matchIndex = index;
            matchFile = candidate;
            break;
          }
        }
      }

      if (matchFile === undefined || matchIndex === undefined) {
        return { ...envelopeBase, files: [] };
      }

      const resolved = await fetchTurnFileDiff(
        handle,
        qBase,
        matchIndex,
        matchFile,
      );
      return { ...envelopeBase, files: [resolved] };
    }

    const targets: Array<{ index: number; file: Record<string, unknown> }> = [];
    for (let index = 0; index < summary.files.length; index += 1) {
      const file = summary.files[index];
      if (isRecord(file)) targets.push({ index, file });
    }

    const files: unknown[] = [];
    for (
      let offset = 0;
      offset < targets.length;
      offset += TURN_DIFF_CONCURRENCY
    ) {
      const chunk = targets.slice(offset, offset + TURN_DIFF_CONCURRENCY);
      const resolved = await Promise.all(
        chunk.map(({ index, file }) =>
          fetchTurnFileDiff(handle, qBase, index, file),
        ),
      );
      files.push(...resolved);
    }

    return { ...envelopeBase, files };
  }

  const cwd = await resolveWorkspaceDiffCwd(handle, sessionId, options.cwd);
  if (!cwd) return { ...EMPTY_WORKING_TREE_DIFF, files: [] };

  const query = new URLSearchParams({ cwd });
  if (summaryOnly) query.set("summary", "1");
  if (pathFilter) query.set("path", pathFilter);
  if (oldPathFilter) query.set("oldPath", oldPathFilter);
  try {
    return await handle.fetchJson(
      `/api/metis/workspace-diff?${query.toString()}`,
    );
  } catch (error) {
    if (isHttp404(error)) return { ...EMPTY_WORKING_TREE_DIFF, files: [] };
    throw error;
  }
}
