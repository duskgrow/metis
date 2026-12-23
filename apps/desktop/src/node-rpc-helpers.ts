import {
  MetisRemoteInvokeError,
  type MetisNodeHandle,
} from "@metis/dsh-adapter";
import type {
  HostFileListEntry,
  HostFileReadResult,
  HostFilesListResult,
  IpcResult,
  WorkspaceDiffSubagentTurnRef,
  WorkspaceGitStatusResult,
  WorkspaceGitWorktreesResult,
  WorkspacePathsCheckResult,
} from "./ipc-contract.js";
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
export const isHttp404 = (e: unknown): boolean =>
  e instanceof Error && /\bHTTP 404\b/u.test(e.message);

export function parseHttpErrorPayload(message: string): {
  readonly status?: number;
  readonly code?: string;
  readonly error?: string;
  readonly dirtyCount?: number;
} {
  const statusMatch = /\bHTTP (\d{3})\b/u.exec(message);
  if (!statusMatch) return {};
  const status = Number.parseInt(statusMatch[1] ?? "", 10);
  const afterStatus = message.slice(statusMatch.index + statusMatch[0].length);
  const jsonStart = afterStatus.indexOf("{");
  if (jsonStart !== -1) {
    const rawSnippet = afterStatus.slice(jsonStart).trim();
    try {
      const parsed: unknown = JSON.parse(rawSnippet);
      if (isRecord(parsed)) {
        return {
          status,
          code: strTrim(parsed, "code"),
          error: strTrim(parsed, "error") ?? strTrim(parsed, "message"),
          dirtyCount: finiteNum(parsed, "dirtyCount"),
        };
      }
    } catch {
      const codeMatch = /"code"\s*:\s*"([^"]+)"/u.exec(rawSnippet);
      const errorMatch = /"(?:error|message)"\s*:\s*"([^"]+)"/u.exec(
        rawSnippet,
      );
      const dirtyCountMatch = /"dirtyCount"\s*:\s*(\d+)/u.exec(rawSnippet);
      const dirtyCount = dirtyCountMatch?.[1]
        ? Number.parseInt(dirtyCountMatch[1], 10)
        : undefined;
      if (codeMatch?.[1] || errorMatch?.[1] || dirtyCount !== undefined) {
        return {
          status,
          code: codeMatch?.[1]?.trim() || undefined,
          error: errorMatch?.[1]?.trim() || undefined,
          dirtyCount,
        };
      }
    }
  }
  return { status };
}

function buildWorkspaceHttpError(
  code: string,
  error: string,
  dirtyCount?: number,
): {
  readonly ok: false;
  readonly error: string;
  readonly code: string;
  readonly dirtyCount?: number;
} {
  return dirtyCount !== undefined
    ? { ok: false, error, code, dirtyCount }
    : { ok: false, error, code };
}

export function toWorkspaceHttpError(error: unknown): {
  readonly ok: false;
  readonly error: string;
  readonly code: string;
  readonly dirtyCount?: number;
} {
  if (error instanceof MetisRemoteInvokeError) {
    return { ok: false, error: error.message, code: error.code };
  }
  if (error instanceof Error) {
    const parsed = parseHttpErrorPayload(error.message);
    if (parsed.code) {
      return buildWorkspaceHttpError(
        parsed.code,
        parsed.error ?? error.message,
        parsed.dirtyCount,
      );
    }
    if (parsed.status === 404) {
      return buildWorkspaceHttpError(
        "UNSUPPORTED",
        parsed.error ?? error.message,
        parsed.dirtyCount,
      );
    }
    const errCode = (error as { readonly code?: unknown }).code;
    if (typeof errCode === "string" && errCode.trim().length > 0) {
      return buildWorkspaceHttpError(
        errCode.trim(),
        parsed.error ?? error.message,
        parsed.dirtyCount,
      );
    }
    if (parsed.error) {
      return buildWorkspaceHttpError(
        "RPC_ERROR",
        parsed.error,
        parsed.dirtyCount,
      );
    }
  }
  return toNodeRpcError(error);
}

export function toAcpHttpError(error: unknown): {
  readonly ok: false;
  readonly error: string;
  readonly code: string;
} {
  if (error instanceof MetisRemoteInvokeError) {
    return { ok: false, error: error.message, code: error.code };
  }
  if (error instanceof Error) {
    const parsed = parseHttpErrorPayload(error.message);
    if (parsed.code) {
      return {
        ok: false,
        code: parsed.code,
        error: parsed.error ?? error.message,
      };
    }
    if (parsed.status === 404) {
      return {
        ok: false,
        code: "UNSUPPORTED",
        error: parsed.error ?? error.message,
      };
    }
    const errCode = (error as { readonly code?: unknown }).code;
    if (typeof errCode === "string" && errCode.trim().length > 0) {
      return {
        ok: false,
        code: errCode.trim(),
        error: parsed.error ?? error.message,
      };
    }
    if (parsed.error) {
      return {
        ok: false,
        code: "RPC_ERROR",
        error: parsed.error,
      };
    }
  }
  return toNodeRpcError(error);
}

export function unwrapWorkspaceHttpResult<T>(res: unknown): IpcResult<T> {
  if (isRecord(res) && res.ok === false) {
    return buildWorkspaceHttpError(
      strTrim(res, "code") ?? "RPC_ERROR",
      strTrim(res, "error") ??
        strTrim(res, "message") ??
        "workspace_operation_failed",
      finiteNum(res, "dirtyCount"),
    );
  }
  return ok(res as T);
}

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

export const ALLOWED_RASTER_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
export const MAX_PROMPT_ATTACHMENTS = 16;

export function buildPromptContent(
  text: string,
  attachments: unknown,
): unknown[] {
  const parts: unknown[] = [];
  const typedParts: Record<string, unknown>[] = [];
  if (Array.isArray(attachments)) {
    for (const item of attachments) {
      if (typedParts.length >= MAX_PROMPT_ATTACHMENTS) break;
      if (!isRecord(item) || typeof item.type !== "string") continue;
      if (item.type === "image") {
        const mediaType = strTrim(item, "mediaType")?.toLowerCase();
        const data =
          typeof item.data === "string" && item.data.length > 0
            ? item.data
            : undefined;
        if (
          !mediaType ||
          !ALLOWED_RASTER_IMAGE_MEDIA_TYPES.has(mediaType) ||
          !data
        ) {
          continue;
        }
        const name = strTrim(item, "name");
        typedParts.push({
          type: "image",
          mediaType,
          data,
          ...(name ? { name } : {}),
        });
      } else if (item.type === "file") {
        const receiptId = strTrim(item, "receiptId");
        if (!receiptId) continue;
        typedParts.push({ type: "file", receiptId });
      }
    }
  }
  if (text.trim().length > 0 || typedParts.length === 0)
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
  readonly fingerprintOnly?: boolean;
  readonly fileIndex?: number;
  readonly subagentTurns?: readonly WorkspaceDiffSubagentTurnRef[];
  readonly sourceSessionId?: string;
  readonly sourceTurnSeq?: number;
  readonly sourceFileIndex?: number;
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

function extractMatchingSessionCwd(
  res: unknown,
  sessionId: string,
): string | undefined {
  const rows = Array.isArray(res)
    ? res
    : isRecord(res) && Array.isArray(res.sessions)
      ? res.sessions
      : isRecord(res) && Array.isArray(res.items)
        ? res.items
        : [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const rowId = strTrim(row, "sessionId") ?? strTrim(row, "id");
    if (rowId !== sessionId) continue;
    const cwd = extractSessionCwd(row);
    if (cwd) return cwd;
  }
  return undefined;
}

export async function resolveRuntimeSessionCwd(
  handle: MetisNodeHandle,
  sessionId: string,
): Promise<string | undefined> {
  try {
    const res = await handle.fetchJson("/api/metis/sessions");
    return extractMatchingSessionCwd(res, sessionId);
  } catch (error) {
    const parsed =
      error instanceof Error ? parseHttpErrorPayload(error.message) : {};
    if (
      parsed.status !== 404 ||
      (parsed.code !== undefined && parsed.code !== "NOT_FOUND")
    ) {
      return undefined;
    }
  }
  try {
    const res = await handle.fetchJson("/api/metis/acp/sessions");
    return extractMatchingSessionCwd(res, sessionId);
  } catch {
    // Ignore legacy ACP lookup failures and fall through.
  }
  return undefined;
}

export const resolveAcpSessionCwd = resolveRuntimeSessionCwd;

export async function resolveWorkspaceCwd(
  handle: MetisNodeHandle,
  sessionId: string | undefined,
  explicitCwd?: string,
): Promise<string | undefined> {
  const trimmedExplicit = explicitCwd?.trim();
  if (trimmedExplicit) return trimmedExplicit;
  const effectiveSessionId =
    sessionId && !sessionId.startsWith("draft:") ? sessionId : undefined;

  // Fast-path ACP sessions via unified /api/metis/sessions (404 falls back to /api/metis/acp/sessions).
  if (effectiveSessionId?.startsWith("acp-")) {
    const runtimeCwd = await resolveRuntimeSessionCwd(handle, effectiveSessionId);
    if (runtimeCwd) return runtimeCwd;
  }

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
        if (!effectiveSessionId) return cwd;
        const rowId = strTrim(row, "sessionId") ?? strTrim(row, "id");
        if (rowId === effectiveSessionId) return cwd;
        if (!firstAvailableCwd) firstAvailableCwd = cwd;
      }
      const nextCursor = isRecord(res)
        ? (strTrim(res, "nextCursor") ?? strTrim(res, "cursor"))
        : undefined;
      if (!effectiveSessionId || !nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }
    if (!effectiveSessionId && firstAvailableCwd) return firstAvailableCwd;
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
      if (!effectiveSessionId) return wsPath;
      if (
        Array.isArray(item.sessionIds) &&
        item.sessionIds.includes(effectiveSessionId)
      )
        return wsPath;
    }
  } catch {
    // Ignore fallback failures and fall through.
  }

  // 3. Final fallback for non-`acp-` prefixed runtime session IDs when DSH lookups miss.
  if (effectiveSessionId && !effectiveSessionId.startsWith("acp-")) {
    const runtimeCwd = await resolveRuntimeSessionCwd(handle, effectiveSessionId);
    if (runtimeCwd) return runtimeCwd;
  }

  return undefined;
}

export function isInvalidDshTerminalSessionId(
  sessionId: string | undefined,
): boolean {
  const trimmed = sessionId?.trim();
  if (!trimmed) return true;
  return (
    trimmed.startsWith("draft:") ||
    trimmed.startsWith("acp-") ||
    trimmed.startsWith("acp:")
  );
}

export function isSubagentRoutingError(error: unknown): boolean {
  const msg = errorMessage(error);
  if (/owned\s+by\s+subagent\s+routing|use\s+subagent\s+delivery/iu.test(msg)) {
    return true;
  }
  if (
    error instanceof MetisRemoteInvokeError &&
    error.code === "session/agent-busy" &&
    /subagent/iu.test(msg)
  ) {
    return true;
  }
  return false;
}

interface DshTerminalOwnerCandidate {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly archived: boolean;
  readonly isSubagent: boolean;
  readonly parentSessionId?: string;
}

function collectCatalogSubagentParents(
  rawCatalog: unknown,
  parentId: string,
  out: Map<string, string>,
): void {
  const list = Array.isArray(rawCatalog)
    ? rawCatalog
    : isRecord(rawCatalog)
      ? Array.isArray(rawCatalog.children)
        ? rawCatalog.children
        : Array.isArray(rawCatalog.items)
          ? rawCatalog.items
          : Array.isArray(rawCatalog.entries)
            ? rawCatalog.entries
            : Array.isArray(rawCatalog.subagents)
              ? rawCatalog.subagents
              : null
      : null;

  if (list) {
    for (const entry of list) {
      if (!isRecord(entry)) continue;
      const childId =
        strTrim(entry, "id") ??
        strTrim(entry, "childSessionId") ??
        strTrim(entry, "sessionId");
      if (childId && !out.has(childId)) out.set(childId, parentId);
    }
  } else if (isRecord(rawCatalog)) {
    for (const [key, val] of Object.entries(rawCatalog)) {
      if (!isRecord(val)) continue;
      const childId =
        strTrim(val, "id") ??
        strTrim(val, "childSessionId") ??
        strTrim(val, "sessionId") ??
        key.trim();
      if (childId && !out.has(childId)) out.set(childId, parentId);
    }
  }
}

function pickTerminalOwnerFromCandidates(
  candidates: readonly DshTerminalOwnerCandidate[],
  requestedSessionId: string | undefined,
  requestedCwd: string | undefined,
  excludeSessionIds: ReadonlySet<string>,
): string | undefined {
  if (candidates.length === 0) return undefined;
  const byId = new Map<string, DshTerminalOwnerCandidate>(
    candidates.map((c) => [c.sessionId, c]),
  );
  const requested = requestedSessionId?.trim();
  const requestedRow = requested ? byId.get(requested) : undefined;
  const targetCwd =
    normalizeCwdForCompare(requestedCwd) ??
    normalizeCwdForCompare(requestedRow?.cwd);

  let rootAncestor: DshTerminalOwnerCandidate | undefined;
  if (requestedRow && (requestedRow.isSubagent || excludeSessionIds.has(requestedRow.sessionId))) {
    const visited = new Set<string>([requestedRow.sessionId]);
    let curParentId = requestedRow.parentSessionId?.trim();
    while (curParentId && !visited.has(curParentId)) {
      visited.add(curParentId);
      const parent = byId.get(curParentId);
      if (!parent) break;
      if (!parent.isSubagent && !excludeSessionIds.has(parent.sessionId)) {
        rootAncestor = parent;
        break;
      }
      curParentId = parent.parentSessionId?.trim();
    }
  }

  // 1. Prefer the unarchived ordinary DSH ancestor when its cwd matches.
  if (rootAncestor && !rootAncestor.archived) {
    const ancCwd = normalizeCwdForCompare(rootAncestor.cwd);
    if (!targetCwd || !ancCwd || ancCwd === targetCwd) {
      return rootAncestor.sessionId;
    }
  }

  // 2. Otherwise prefer any unarchived ordinary DSH session in the same workspace cwd.
  if (targetCwd) {
    const byCwd = candidates.find(
      (c) =>
        !c.isSubagent &&
        !c.archived &&
        !excludeSessionIds.has(c.sessionId) &&
        normalizeCwdForCompare(c.cwd) === targetCwd,
    );
    if (byCwd) return byCwd.sessionId;
  }

  // 3. Fall back to the ordinary DSH ancestor (even if archived or different cwd).
  if (rootAncestor) {
    return rootAncestor.sessionId;
  }

  // 4. Last resort: an archived ordinary DSH session matching the exact target cwd.
  if (targetCwd) {
    const archivedByCwd = candidates.find(
      (c) =>
        !c.isSubagent &&
        !excludeSessionIds.has(c.sessionId) &&
        normalizeCwdForCompare(c.cwd) === targetCwd,
    );
    if (archivedByCwd) return archivedByCwd.sessionId;
  }

  return undefined;
}

function extractDshTerminalCandidates(
  rawRows: readonly unknown[],
): DshTerminalOwnerCandidate[] {
  const catalogParentByChildId = new Map<string, string>();
  const parsedRows: Array<{
    readonly sessionId: string;
    readonly cwd?: string;
    readonly archived: boolean;
    readonly directSubagent: boolean;
    readonly directParentId?: string;
  }> = [];
  const seen = new Set<string>();

  for (const row of rawRows) {
    if (!isRecord(row)) continue;
    const protocol = strTrim(row, "protocol");
    if (protocol && protocol !== "dsh") continue;
    const sessionId = strTrim(row, "sessionId") ?? strTrim(row, "id");
    if (!sessionId || seen.has(sessionId)) continue;
    if (
      sessionId.startsWith("draft:") ||
      sessionId.startsWith("acp-") ||
      sessionId.startsWith("acp:")
    ) {
      continue;
    }
    const provider = strTrim(row, "provider");
    if (provider && provider.startsWith("acp:")) continue;
    seen.add(sessionId);

    const projections =
      isRecord(row.projections) && isRecord(row.projections.values)
        ? row.projections.values
        : undefined;
    const subagentRec =
      projections && isRecord(projections.subagent)
        ? projections.subagent
        : undefined;
    if (projections?.subagentCatalog !== undefined) {
      collectCatalogSubagentParents(
        projections.subagentCatalog,
        sessionId,
        catalogParentByChildId,
      );
    }
    if (Array.isArray(row.subagentChildren)) {
      collectCatalogSubagentParents(
        row.subagentChildren,
        sessionId,
        catalogParentByChildId,
      );
    }

    const directSubagent =
      row.origin === "subagent" || subagentRec !== undefined;
    const directParentId =
      strTrim(row, "parentSessionId") ??
      (subagentRec ? strTrim(subagentRec, "parentSessionId") : undefined);
    const archived = row.archived === true || row.state === "archived";

    parsedRows.push({
      sessionId,
      cwd: extractSessionCwd(row),
      archived,
      directSubagent,
      ...(directParentId ? { directParentId } : {}),
    });
  }

  return parsedRows.map((row) => {
    const catalogParentId = catalogParentByChildId.get(row.sessionId);
    return {
      sessionId: row.sessionId,
      ...(row.cwd ? { cwd: row.cwd } : {}),
      archived: row.archived,
      isSubagent: row.directSubagent || catalogParentId !== undefined,
      ...(row.directParentId ?? catalogParentId
        ? { parentSessionId: row.directParentId ?? catalogParentId }
        : {}),
    };
  });
}

/**
 * Resolve an ordinary (non-subagent) DSH session ID on `handle` suitable for
 * DSH `TerminalController` RPCs when the caller supplied a subagent, draft,
 * ACP, or empty session ID. Works passively against both unified and legacy
 * servers without mutating or creating sessions.
 */
export async function resolveTerminalOwnerSessionId(
  handle: MetisNodeHandle,
  requestedSessionId?: string,
  requestedCwd?: string,
  opts?: { readonly excludeSessionId?: string },
): Promise<string | undefined> {
  const exclude = new Set<string>();
  const excluded = opts?.excludeSessionId?.trim();
  if (excluded) exclude.add(excluded);

  // 1. Prefer unified `/api/metis/sessions` (single passive read with archived + origin + parentSessionId).
  try {
    const res = await handle.fetchJson("/api/metis/sessions");
    const rows = Array.isArray(res)
      ? res
      : isRecord(res) && Array.isArray(res.sessions)
        ? res.sessions
        : isRecord(res) && Array.isArray(res.items)
          ? res.items
          : [];
    const candidates = extractDshTerminalCandidates(rows);
    const resolved = pickTerminalOwnerFromCandidates(
      candidates,
      requestedSessionId,
      requestedCwd,
      exclude,
    );
    if (resolved) return resolved;
  } catch {
    // Fall through to legacy DSH `session.list`.
  }

  // 2. Fallback to DSH `session.list` (bounded pagination).
  try {
    const allRows: unknown[] = [];
    let cursor: string | undefined;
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
      allRows.push(...rows);
      const nextCursor = isRecord(res)
        ? (strTrim(res, "nextCursor") ?? strTrim(res, "cursor"))
        : undefined;
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }
    const candidates = extractDshTerminalCandidates(allRows);
    return pickTerminalOwnerFromCandidates(
      candidates,
      requestedSessionId,
      requestedCwd,
      exclude,
    );
  } catch {
    return undefined;
  }
}

const TURN_DIFF_CONCURRENCY = 6;

function buildTurnQueryBase(sessionId: string, seq: number): string {
  return `sessionId=${encodeURIComponent(sessionId)}&seq=${encodeURIComponent(String(seq))}`;
}

function normalizeCwdForCompare(cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  const trimmed = cwd.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
  return trimmed || undefined;
}

function normalizeSubagentTurnRefs(
  refs: readonly WorkspaceDiffSubagentTurnRef[] | undefined,
  parentSessionId: string,
  parentSeq: number,
): WorkspaceDiffSubagentTurnRef[] {
  if (!Array.isArray(refs) || refs.length === 0) return [];
  const seen = new Set<string>();
  const out: WorkspaceDiffSubagentTurnRef[] = [];
  for (const ref of refs) {
    if (!ref || typeof ref.sessionId !== "string") continue;
    const childSessionId = ref.sessionId.trim();
    if (!childSessionId || !Number.isInteger(ref.seq) || ref.seq < 0) continue;
    if (childSessionId === parentSessionId && ref.seq === parentSeq) continue;
    const key = `${childSessionId}:${String(ref.seq)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label =
      typeof ref.label === "string" && ref.label.trim().length > 0
        ? ref.label.trim()
        : undefined;
    const cwd =
      typeof ref.cwd === "string" && ref.cwd.trim().length > 0
        ? ref.cwd.trim()
        : undefined;
    out.push({
      sessionId: childSessionId,
      seq: ref.seq,
      ...(label ? { label } : {}),
      ...(cwd ? { cwd } : {}),
    });
  }
  return out;
}

interface MergedTurnFileTarget {
  readonly mergedIndex: number;
  readonly fetchSessionId: string;
  readonly fetchTurnSeq: number;
  readonly fetchFileIndex: number;
  readonly sourceSessionId?: string;
  readonly file: Record<string, unknown>;
}

async function fetchTurnFileDiff(
  handle: MetisNodeHandle,
  qBase: string,
  fetchIndex: number,
  file: Record<string, unknown>,
  mergedFileIndex = fetchIndex,
): Promise<Record<string, unknown>> {
  let diff: unknown;
  try {
    diff = await handle.fetchJson(
      `/api/changes.diff?${qBase}&index=${String(fetchIndex)}`,
    );
  } catch (error) {
    if (!isHttp404(error)) throw error;
  }
  return diff !== undefined
    ? { ...file, fileIndex: mergedFileIndex, hunksLoaded: true, diff }
    : { ...file, fileIndex: mergedFileIndex, hunksLoaded: true };
}

function buildAttributedChildFile(
  childFile: Record<string, unknown>,
  child: {
    readonly sessionId: string;
    readonly seq: number;
    readonly label?: string;
    readonly cwd?: string;
  },
  childFileIndex: number,
  isIsolatedCwd: boolean,
): Record<string, unknown> {
  const filePath =
    strTrim(childFile, "path") ?? strTrim(childFile, "display") ?? "";
  const entryKey = `${child.sessionId}:${String(child.seq)}:${String(childFileIndex)}:${filePath}`;
  return {
    ...childFile,
    sourceSessionId: child.sessionId,
    ...(child.label ? { sourceLabel: child.label } : {}),
    ...(child.cwd ? { sourceCwd: child.cwd } : {}),
    sourceTurnSeq: child.seq,
    sourceFileIndex: childFileIndex,
    entryKey,
    ...(isIsolatedCwd ? { isolatedCwd: true } : {}),
  };
}

export async function fetchWorkspaceDiff(
  handle: MetisNodeHandle,
  options: FetchWorkspaceDiffOptions = {},
): Promise<unknown> {
  const {
    sessionId,
    seq,
    pathFilter,
    oldPathFilter,
    summaryOnly,
    fingerprintOnly,
    fileIndex,
    sourceSessionId,
    sourceTurnSeq,
    sourceFileIndex,
  } = options;
  const mode = options.mode ?? "working-tree";

  if (mode === "turn" && sessionId && seq !== undefined) {
    const normalizedSubagentTurns = normalizeSubagentTurnRefs(
      options.subagentTurns,
      sessionId,
      seq,
    );

    // Direct fast-path for fetching a single attributed subagent file diff
    if (
      !summaryOnly &&
      sourceSessionId &&
      sourceSessionId !== sessionId &&
      sourceTurnSeq !== undefined &&
      sourceFileIndex !== undefined
    ) {
      const childQBase = buildTurnQueryBase(sourceSessionId, sourceTurnSeq);
      let childSummary: unknown;
      try {
        childSummary = await handle.fetchJson(
          `/api/changes.summary?${childQBase}`,
        );
      } catch (error) {
        if (isHttp404(error)) {
          return { scope: "turn", turnSeq: seq, files: [] };
        }
        throw error;
      }
      if (!isRecord(childSummary) || !Array.isArray(childSummary.files)) {
        return { scope: "turn", turnSeq: seq, files: [] };
      }

      let matchedIndex: number | undefined;
      let matchedFile: Record<string, unknown> | undefined;
      if (sourceFileIndex >= 0 && sourceFileIndex < childSummary.files.length) {
        const candidate = childSummary.files[sourceFileIndex];
        if (
          isRecord(candidate) &&
          (!pathFilter ||
            candidate.path === pathFilter ||
            candidate.display === pathFilter)
        ) {
          matchedIndex = sourceFileIndex;
          matchedFile = candidate;
        }
      }
      if (matchedFile === undefined && pathFilter) {
        for (let idx = 0; idx < childSummary.files.length; idx += 1) {
          const candidate = childSummary.files[idx];
          if (!isRecord(candidate)) continue;
          if (
            candidate.path === pathFilter ||
            candidate.display === pathFilter
          ) {
            matchedIndex = idx;
            matchedFile = candidate;
            break;
          }
        }
      }
      if (matchedFile === undefined || matchedIndex === undefined) {
        return { scope: "turn", turnSeq: seq, files: [] };
      }

      const matchingRef = normalizedSubagentTurns.find(
        (ref) => ref.sessionId === sourceSessionId && ref.seq === sourceTurnSeq,
      );
      const rawChildCwd = matchingRef?.cwd ?? strTrim(childSummary, "cwd");
      const parentCwd = normalizeCwdForCompare(options.cwd);
      const normalizedChildCwd = normalizeCwdForCompare(rawChildCwd);
      const isIsolatedCwd = Boolean(
        parentCwd && normalizedChildCwd && normalizedChildCwd !== parentCwd,
      );
      const attributed = buildAttributedChildFile(
        matchedFile,
        {
          sessionId: sourceSessionId,
          seq: sourceTurnSeq,
          ...(matchingRef?.label ? { label: matchingRef.label } : {}),
          ...(rawChildCwd ? { cwd: rawChildCwd } : {}),
        },
        matchedIndex,
        isIsolatedCwd,
      );
      const resolved = await fetchTurnFileDiff(
        handle,
        childQBase,
        matchedIndex,
        attributed,
        fileIndex ?? matchedIndex,
      );
      return { scope: "turn", turnSeq: seq, files: [resolved] };
    }

    const qBase = buildTurnQueryBase(sessionId, seq);
    if (normalizedSubagentTurns.length === 0) {
      if (seq < 0) {
        return { scope: "turn", turnSeq: seq, expired: true, files: [] };
      }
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

      const targets: Array<{ index: number; file: Record<string, unknown> }> =
        [];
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

    // Aggregated parent + DSH subagent turn diff path
    // Synthetic negative seq (-turn) means parent has no own workspace/changes
    // event for this turn and only subagent changes exist; skip parent HTTP fetch.
    let parentSummary: Record<string, unknown> | undefined;
    const parentPromise =
      seq < 0
        ? Promise.resolve()
        : (async () => {
            try {
              const res = await handle.fetchJson(
                `/api/changes.summary?${qBase}`,
              );
              if (isRecord(res) && Array.isArray(res.files)) {
                parentSummary = res;
              }
            } catch (error) {
              if (!isHttp404(error)) throw error;
            }
          })();

    const childSummaries: Array<{
      readonly ref: WorkspaceDiffSubagentTurnRef;
      readonly summary?: Record<string, unknown>;
    }> = new Array(normalizedSubagentTurns.length);

    const fetchChildrenPromise = (async () => {
      for (
        let offset = 0;
        offset < normalizedSubagentTurns.length;
        offset += TURN_DIFF_CONCURRENCY
      ) {
        const chunk = normalizedSubagentTurns.slice(
          offset,
          offset + TURN_DIFF_CONCURRENCY,
        );
        await Promise.all(
          chunk.map(async (ref, chunkIdx) => {
            const targetIdx = offset + chunkIdx;
            const childQ = buildTurnQueryBase(ref.sessionId, ref.seq);
            try {
              const res = await handle.fetchJson(
                `/api/changes.summary?${childQ}`,
              );
              if (isRecord(res) && Array.isArray(res.files)) {
                childSummaries[targetIdx] = { ref, summary: res };
                return;
              }
            } catch {
              // Gracefully ignore 404 / expired / unavailable subagent turn summaries.
            }
            childSummaries[targetIdx] = { ref };
          }),
        );
      }
    })();

    await Promise.all([parentPromise, fetchChildrenPromise]);

    const anyValidChild = childSummaries.some(
      (entry) => entry?.summary !== undefined,
    );
    if (!parentSummary && !anyValidChild) {
      return { scope: "turn", turnSeq: seq, expired: true, files: [] };
    }

    const parentCwd = normalizeCwdForCompare(
      options.cwd ??
        (parentSummary ? strTrim(parentSummary, "cwd") : undefined),
    );
    const sameCwdBucketKey = parentCwd ?? "__parent__";
    const seenPathsByBucket = new Map<string, Set<string>>();
    const getBucket = (key: string): Set<string> => {
      let bucket = seenPathsByBucket.get(key);
      if (!bucket) {
        bucket = new Set<string>();
        seenPathsByBucket.set(key, bucket);
      }
      return bucket;
    };

    const mergedTargets: MergedTurnFileTarget[] = [];
    const parentFiles = Array.isArray(parentSummary?.files)
      ? parentSummary.files
      : [];
    const sameCwdBucket = getBucket(sameCwdBucketKey);
    for (let idx = 0; idx < parentFiles.length; idx += 1) {
      const file = parentFiles[idx];
      if (!isRecord(file)) continue;
      const filePath = strTrim(file, "path") ?? strTrim(file, "display");
      if (filePath) sameCwdBucket.add(filePath);
      mergedTargets.push({
        mergedIndex: mergedTargets.length,
        fetchSessionId: sessionId,
        fetchTurnSeq: seq,
        fetchFileIndex: idx,
        file: { ...file },
      });
    }

    let mergedChildCount = 0;
    for (const item of childSummaries) {
      if (!item?.summary || !Array.isArray(item.summary.files)) continue;
      const rawChildCwd = item.ref.cwd ?? strTrim(item.summary, "cwd");
      const normalizedChildCwd = normalizeCwdForCompare(rawChildCwd);
      const isIsolatedCwd = Boolean(
        parentCwd && normalizedChildCwd && normalizedChildCwd !== parentCwd,
      );
      const bucket = getBucket(
        isIsolatedCwd && normalizedChildCwd
          ? normalizedChildCwd
          : sameCwdBucketKey,
      );

      for (let idx = 0; idx < item.summary.files.length; idx += 1) {
        const childFile = item.summary.files[idx];
        if (!isRecord(childFile)) continue;
        const filePath =
          strTrim(childFile, "path") ?? strTrim(childFile, "display");
        if (filePath && bucket.has(filePath)) continue;
        if (filePath) bucket.add(filePath);
        const attributed = buildAttributedChildFile(
          childFile,
          {
            sessionId: item.ref.sessionId,
            seq: item.ref.seq,
            ...(item.ref.label ? { label: item.ref.label } : {}),
            ...(rawChildCwd ? { cwd: rawChildCwd } : {}),
          },
          idx,
          isIsolatedCwd,
        );
        mergedTargets.push({
          mergedIndex: mergedTargets.length,
          fetchSessionId: item.ref.sessionId,
          fetchTurnSeq: item.ref.seq,
          fetchFileIndex: idx,
          sourceSessionId: item.ref.sessionId,
          file: attributed,
        });
        mergedChildCount += 1;
      }
    }

    const recomputeTotals = mergedChildCount > 0 || !parentSummary;
    let totalAdded = 0;
    let totalDeleted = 0;
    if (recomputeTotals) {
      for (const target of mergedTargets) {
        totalAdded += finiteNum(target.file, "added") ?? 0;
        totalDeleted +=
          finiteNum(target.file, "deleted") ??
          finiteNum(target.file, "removed") ??
          0;
      }
    }
    const envelopeBase = {
      scope: "turn" as const,
      turnSeq: seq,
      ...(parentSummary?.turn !== undefined ? { turn: parentSummary.turn } : {}),
      total: recomputeTotals ? mergedTargets.length : parentSummary?.total,
      added: recomputeTotals ? totalAdded : parentSummary?.added,
      deleted: recomputeTotals ? totalDeleted : parentSummary?.deleted,
    };

    const matchesFilter = (target: MergedTurnFileTarget): boolean => {
      if (sourceSessionId && target.sourceSessionId !== sourceSessionId) {
        if (
          !(sourceSessionId === sessionId && target.sourceSessionId === undefined)
        ) {
          return false;
        }
      }
      if (!pathFilter) return true;
      return (
        target.file.path === pathFilter ||
        target.file.display === pathFilter ||
        target.file.entryKey === pathFilter
      );
    };

    if (summaryOnly) {
      const files: unknown[] = [];
      for (const target of mergedTargets) {
        if (!matchesFilter(target)) continue;
        files.push({
          ...target.file,
          fileIndex: target.mergedIndex,
          hunksLoaded: false,
        });
      }
      return { ...envelopeBase, files };
    }

    if (fileIndex !== undefined || pathFilter) {
      let matched: MergedTurnFileTarget | undefined;
      if (
        fileIndex !== undefined &&
        fileIndex >= 0 &&
        fileIndex < mergedTargets.length
      ) {
        const candidate = mergedTargets[fileIndex];
        if (candidate && matchesFilter(candidate)) {
          matched = candidate;
        }
      }
      if (!matched && pathFilter) {
        matched = mergedTargets.find((target) => matchesFilter(target));
      }
      if (!matched) {
        return { ...envelopeBase, files: [] };
      }
      const resolved = await fetchTurnFileDiff(
        handle,
        buildTurnQueryBase(matched.fetchSessionId, matched.fetchTurnSeq),
        matched.fetchFileIndex,
        matched.file,
        matched.mergedIndex,
      );
      return { ...envelopeBase, files: [resolved] };
    }

    const files: unknown[] = [];
    for (
      let offset = 0;
      offset < mergedTargets.length;
      offset += TURN_DIFF_CONCURRENCY
    ) {
      const chunk = mergedTargets.slice(offset, offset + TURN_DIFF_CONCURRENCY);
      const resolved = await Promise.all(
        chunk.map((target) =>
          fetchTurnFileDiff(
            handle,
            buildTurnQueryBase(target.fetchSessionId, target.fetchTurnSeq),
            target.fetchFileIndex,
            target.file,
            target.mergedIndex,
          ),
        ),
      );
      files.push(...resolved);
    }

    return { ...envelopeBase, files };
  }

  const cwd = await resolveWorkspaceCwd(handle, sessionId, options.cwd);
  if (!cwd) {
    return {
      ...EMPTY_WORKING_TREE_DIFF,
      ...(fingerprintOnly ? { fingerprintOnly: true } : {}),
      files: [],
    };
  }

  const query = new URLSearchParams({ cwd });
  if (summaryOnly) query.set("summary", "1");
  if (fingerprintOnly) query.set("fingerprintOnly", "1");
  if (pathFilter) query.set("path", pathFilter);
  if (oldPathFilter) query.set("oldPath", oldPathFilter);
  try {
    return await handle.fetchJson(
      `/api/metis/workspace-diff?${query.toString()}`,
    );
  } catch (error) {
    if (isHttp404(error)) {
      return {
        ...EMPTY_WORKING_TREE_DIFF,
        ...(fingerprintOnly ? { fingerprintOnly: true } : {}),
        files: [],
      };
    }
    throw error;
  }
}

export interface FetchWorkspaceGitOptions {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly mode?: "head" | "full";
  readonly includeBranches?: boolean;
  readonly now?: () => number;
}

function fallbackWorkspaceGitStatus(
  cwd: string,
  now: () => number,
): WorkspaceGitStatusResult {
  return {
    cwd,
    pathExists: true,
    isGitRepo: false,
    isWorktree: false,
    branch: "",
    detached: false,
    refreshedAt: now(),
  };
}

export async function fetchWorkspaceGit(
  handle: MetisNodeHandle,
  options: FetchWorkspaceGitOptions = {},
): Promise<WorkspaceGitStatusResult> {
  const now = options.now ?? (() => Date.now());
  const cwd = await resolveWorkspaceCwd(handle, options.sessionId, options.cwd);
  if (!cwd) return fallbackWorkspaceGitStatus("", now);

  const query = new URLSearchParams({ cwd });
  if (options.mode === "head" || options.mode === "full") {
    query.set("mode", options.mode);
  }
  if (options.includeBranches) {
    query.set("includeBranches", "1");
  }
  try {
    return await handle.fetchJson<WorkspaceGitStatusResult>(
      `/api/metis/workspace-git?${query.toString()}`,
    );
  } catch (error) {
    if (isHttp404(error)) return fallbackWorkspaceGitStatus(cwd, now);
    throw error;
  }
}

export interface FetchWorkspaceGitWorktreesOptions {
  readonly cwd: string;
  readonly includeStatus?: boolean;
  readonly refresh?: boolean;
  readonly now?: () => number;
}

function fallbackWorkspaceGitWorktrees(
  now: () => number,
): WorkspaceGitWorktreesResult {
  return {
    repoRoot: "",
    managedRoot: "",
    worktrees: [],
    refreshedAt: now(),
  };
}

export async function fetchWorkspaceGitWorktrees(
  handle: MetisNodeHandle,
  options: FetchWorkspaceGitWorktreesOptions,
): Promise<WorkspaceGitWorktreesResult> {
  const now = options.now ?? (() => Date.now());
  const query = new URLSearchParams({ cwd: options.cwd });
  if (options.includeStatus === false) {
    query.set("includeStatus", "0");
  } else if (options.includeStatus === true) {
    query.set("includeStatus", "1");
  }
  if (options.refresh === true) {
    query.set("refresh", "1");
  }
  try {
    return await handle.fetchJson<WorkspaceGitWorktreesResult>(
      `/api/metis/workspace-git/worktrees?${query.toString()}`,
    );
  } catch (error) {
    if (isHttp404(error)) return fallbackWorkspaceGitWorktrees(now);
    throw error;
  }
}

export interface WorkspaceFileReadRange {
  readonly offset?: number;
  readonly limit?: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly includeMedia?: boolean;
}

export interface FetchWorkspaceFilesViaHttpOptions {
  readonly includeExternalSymlinks?: boolean;
  readonly recursive?: boolean;
  readonly query?: string;
  readonly limit?: number;
  readonly filesOnly?: boolean;
}

export async function fetchWorkspaceFilesViaHttp(
  handle: MetisNodeHandle,
  cwd: string,
  dir?: string,
  opts?: FetchWorkspaceFilesViaHttpOptions,
): Promise<unknown> {
  const query = new URLSearchParams({ cwd });
  const trimmedDir = dir?.trim();
  if (trimmedDir && trimmedDir !== ".") {
    query.set("dir", trimmedDir);
  }
  if (opts?.includeExternalSymlinks === true) {
    query.set("includeExternalSymlinks", "1");
  }
  if (opts?.recursive === true) {
    query.set("recursive", "1");
  }
  const trimmedQuery = opts?.query?.trim();
  if (trimmedQuery) {
    query.set("query", trimmedQuery);
  }
  if (
    opts?.limit !== undefined &&
    Number.isFinite(opts.limit) &&
    opts.limit >= 1
  ) {
    query.set("limit", String(Math.floor(opts.limit)));
  }
  if (opts?.filesOnly === true) {
    query.set("filesOnly", "1");
  } else if (opts?.filesOnly === false) {
    query.set("filesOnly", "0");
  }
  return await handle.fetchJson(
    `/api/metis/workspace-files?${query.toString()}`,
  );
}

export async function readWorkspaceFileViaHttp(
  handle: MetisNodeHandle,
  cwd: string,
  filePath: string,
  range?: WorkspaceFileReadRange,
): Promise<unknown> {
  const query = new URLSearchParams({ cwd, path: filePath });
  const startLine =
    range?.startLine !== undefined && range.startLine >= 1
      ? Math.floor(range.startLine)
      : range?.offset !== undefined && range.offset >= 1
        ? Math.floor(range.offset)
        : undefined;
  const endLine =
    range?.endLine !== undefined && range.endLine >= 1
      ? Math.floor(range.endLine)
      : startLine !== undefined &&
          range?.limit !== undefined &&
          range.limit >= 1
        ? startLine + Math.floor(range.limit) - 1
        : undefined;
  if (startLine !== undefined) query.set("startLine", String(startLine));
  if (endLine !== undefined) query.set("endLine", String(endLine));
  if (range?.includeMedia === true) query.set("includeMedia", "1");
  return await handle.fetchJson(
    `/api/metis/workspace-file?${query.toString()}`,
  );
}

function createCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function isHostEndpointRouteNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const parsed = parseHttpErrorPayload(error.message);
  if (parsed.status !== 404) return false;
  if (
    parsed.error === "host-file/not-found" ||
    parsed.error === "host-files/not-found"
  ) {
    return false;
  }
  return parsed.code === undefined || parsed.code === "NOT_FOUND";
}

function collapseAbsoluteCrossPlatformPath(rawPath: string): string | null {
  const slashed = rawPath.trim().replace(/\\/g, "/");
  let root = "";
  let rest = "";
  const winDrive = /^([A-Za-z]:)(?:\/(.*))?$/u.exec(slashed);
  if (winDrive) {
    root = `${winDrive[1]!}/`;
    rest = winDrive[2] ?? "";
  } else if (/^\/\/[^/]+\/[^/]+/u.test(slashed)) {
    const unc = /^(\/\/[^/]+\/[^/]+)(?:\/(.*))?$/u.exec(slashed);
    root = `${unc![1]!}/`;
    rest = unc![2] ?? "";
  } else if (slashed.startsWith("/")) {
    root = "/";
    rest = slashed.slice(1);
  } else {
    return null;
  }

  const parts: string[] = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0) parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length === 0 ? root : `${root}${parts.join("/")}`;
}

function splitHostParentAndBase(
  absPath: string,
): { readonly parentDir: string; readonly baseName: string; readonly normalizedPath: string } | null {
  const collapsed = collapseAbsoluteCrossPlatformPath(absPath);
  if (!collapsed) return null;
  if (
    collapsed === "/" ||
    /^[A-Za-z]:\/$/u.test(collapsed) ||
    /^\/\/[^/]+\/[^/]+\/$/u.test(collapsed)
  ) {
    return null;
  }
  const lastSlash = collapsed.lastIndexOf("/");
  if (lastSlash < 0) return null;
  const baseName = collapsed.slice(lastSlash + 1);
  if (!baseName) return null;
  let parentDir = collapsed.slice(0, lastSlash);
  if (!parentDir) {
    parentDir = "/";
  } else if (/^[A-Za-z]:$/u.test(parentDir)) {
    parentDir = `${parentDir}/`;
  }
  return { parentDir, baseName, normalizedPath: collapsed };
}

function deriveCrossPlatformParentDir(absDir: string): string | null {
  const split = splitHostParentAndBase(absDir);
  return split ? split.parentDir : null;
}

function resolveAbsoluteForLegacyFallback(
  filePath: string,
  cwd?: string,
):
  | { readonly kind: "abs"; readonly path: string }
  | { readonly kind: "tilde" }
  | { readonly kind: "unresolvable" } {
  const trimmed = filePath.trim();
  if (!trimmed) return { kind: "unresolvable" };
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return { kind: "tilde" };
  }
  const direct = collapseAbsoluteCrossPlatformPath(trimmed);
  if (direct) return { kind: "abs", path: direct };

  const trimmedCwd = cwd?.trim();
  if (
    trimmedCwd &&
    trimmedCwd !== "~" &&
    !trimmedCwd.startsWith("~/") &&
    !trimmedCwd.startsWith("~\\")
  ) {
    const baseCwd = collapseAbsoluteCrossPlatformPath(trimmedCwd);
    if (baseCwd) {
      const joined = baseCwd.endsWith("/")
        ? `${baseCwd}${trimmed.replace(/\\/g, "/")}`
        : `${baseCwd}/${trimmed.replace(/\\/g, "/")}`;
      const collapsed = collapseAbsoluteCrossPlatformPath(joined);
      if (collapsed) return { kind: "abs", path: collapsed };
    }
  }
  return { kind: "unresolvable" };
}

export interface ReadHostFileViaHttpOptions {
  readonly cwd?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly includeMedia?: boolean;
}

export async function readHostFileViaHttp(
  handle: MetisNodeHandle,
  filePath: string,
  opts?: ReadHostFileViaHttpOptions,
): Promise<HostFileReadResult> {
  const query = new URLSearchParams({ path: filePath });
  const trimmedCwd = opts?.cwd?.trim();
  if (trimmedCwd) query.set("cwd", trimmedCwd);
  if (opts?.startLine !== undefined && opts.startLine >= 1) {
    query.set("startLine", String(Math.floor(opts.startLine)));
  }
  if (opts?.endLine !== undefined && opts.endLine >= 1) {
    query.set("endLine", String(Math.floor(opts.endLine)));
  }
  if (opts?.includeMedia === true) {
    query.set("includeMedia", "1");
  }

  try {
    return await handle.fetchJson<HostFileReadResult>(
      `/api/metis/host-file?${query.toString()}`,
    );
  } catch (error) {
    if (!isHostEndpointRouteNotFound(error)) {
      throw error;
    }

    // Graceful backward-compatible fallback for older remote nodes that do not
    // yet serve `/api/metis/host-file`: call `/api/metis/workspace-file` with
    // `cwd=<dirname>&path=<basename>` when the path resolves to an absolute path.
    const resolved = resolveAbsoluteForLegacyFallback(filePath, trimmedCwd);
    if (resolved.kind === "tilde") {
      throw createCodedError(
        "HOST_FILE_UNSUPPORTED",
        "远端节点版本过旧，暂不支持展开 ~ 路径，请升级远端 Metis 节点或使用完整绝对路径。",
      );
    }
    if (resolved.kind !== "abs") {
      throw createCodedError(
        "HOST_FILE_UNSUPPORTED",
        "远端节点版本过旧，暂不支持该外部路径预览，请升级远端 Metis 节点或使用完整绝对路径。",
      );
    }

    const split = splitHostParentAndBase(resolved.path);
    if (!split) {
      throw createCodedError("NOT_A_FILE", "not-a-file");
    }

    try {
      const legacy = await readWorkspaceFileViaHttp(
        handle,
        split.parentDir,
        split.baseName,
        {
          startLine: opts?.startLine,
          endLine: opts?.endLine,
          includeMedia: opts?.includeMedia,
        },
      );
      if (!isRecord(legacy)) {
        throw createCodedError(
          "HOST_FILE_UNSUPPORTED",
          "远端节点版本过旧，暂不支持外部文件预览，请升级远端 Metis 节点。",
        );
      }
      return {
        path: split.normalizedPath,
        parentDir: split.parentDir,
        text: typeof legacy.text === "string" ? legacy.text : null,
        binary: legacy.binary === true,
        truncated: legacy.truncated === true,
        totalLines: typeof legacy.totalLines === "number" ? legacy.totalLines : 0,
        lines: typeof legacy.lines === "number" ? legacy.lines : 0,
        ...(typeof legacy.startLine === "number"
          ? { startLine: legacy.startLine }
          : {}),
        ...(typeof legacy.endLine === "number"
          ? { endLine: legacy.endLine }
          : {}),
        eof: legacy.eof !== false,
        size: typeof legacy.size === "number" ? legacy.size : 0,
        ...(typeof legacy.mtimeMs === "number" ? { mtimeMs: legacy.mtimeMs } : {}),
        ...(typeof legacy.mimeType === "string" ? { mimeType: legacy.mimeType } : {}),
        ...(typeof legacy.imageBase64 === "string"
          ? { imageBase64: legacy.imageBase64 }
          : {}),
        ...(typeof legacy.oversized === "boolean"
          ? { oversized: legacy.oversized }
          : {}),
        ...(typeof legacy.maxImageBytes === "number"
          ? { maxImageBytes: legacy.maxImageBytes }
          : {}),
      };
    } catch (fallbackError) {
      if (fallbackError instanceof Error) {
        const parsed = parseHttpErrorPayload(fallbackError.message);
        if (parsed.status === 404 && !parsed.code) {
          throw createCodedError(
            "HOST_FILE_UNSUPPORTED",
            "远端节点版本过旧，暂不支持外部文件预览，请升级远端 Metis 节点。",
          );
        }
        if (
          parsed.code === "CWD_NOT_FOUND" ||
          parsed.code === "FILE_NOT_FOUND"
        ) {
          throw createCodedError("NOT_FOUND", "host-file/not-found");
        }
        if (parsed.code === "CWD_NOT_DIRECTORY") {
          throw createCodedError("NOT_FOUND", "host-file/not-found");
        }
      }
      throw fallbackError;
    }
  }
}

export async function fetchHostFilesViaHttp(
  handle: MetisNodeHandle,
  dir?: string,
): Promise<HostFilesListResult> {
  const query = new URLSearchParams();
  const trimmedDir = dir?.trim();
  if (trimmedDir) query.set("dir", trimmedDir);
  const qs = query.toString();

  try {
    return await handle.fetchJson<HostFilesListResult>(
      qs ? `/api/metis/host-files?${qs}` : "/api/metis/host-files",
    );
  } catch (error) {
    if (!isHostEndpointRouteNotFound(error)) {
      throw error;
    }

    const absDir = trimmedDir
      ? collapseAbsoluteCrossPlatformPath(trimmedDir)
      : null;
    if (!absDir) {
      throw createCodedError(
        "HOST_FILES_UNSUPPORTED",
        "远端节点版本过旧，暂不支持展开 ~ 或默认主目录，请升级远端 Metis 节点或输入完整绝对路径。",
      );
    }

    try {
      const legacy = await fetchWorkspaceFilesViaHttp(handle, absDir, "");
      if (!isRecord(legacy) || !Array.isArray(legacy.entries)) {
        throw createCodedError(
          "HOST_FILES_UNSUPPORTED",
          "远端节点版本过旧，暂不支持外部目录浏览，请升级远端 Metis 节点。",
        );
      }
      const entries: HostFileListEntry[] = [];
      for (const rawEntry of legacy.entries) {
        if (!isRecord(rawEntry)) continue;
        const name = strTrim(rawEntry, "name");
        const type = rawEntry.type;
        if (!name || (type !== "directory" && type !== "file")) continue;
        const fullPath = absDir.endsWith("/")
          ? `${absDir}${name}`
          : `${absDir}/${name}`;
        entries.push({
          name,
          path: fullPath,
          type,
          ...(typeof rawEntry.size === "number" ? { size: rawEntry.size } : {}),
        });
      }
      return {
        dir: absDir,
        parentDir: deriveCrossPlatformParentDir(absDir),
        home: "",
        entries,
        truncated: legacy.truncated === true,
      };
    } catch (fallbackError) {
      if (fallbackError instanceof Error) {
        const parsed = parseHttpErrorPayload(fallbackError.message);
        if (parsed.status === 404 && !parsed.code) {
          throw createCodedError(
            "HOST_FILES_UNSUPPORTED",
            "远端节点版本过旧，暂不支持外部目录浏览，请升级远端 Metis 节点。",
          );
        }
        if (parsed.code === "CWD_NOT_FOUND") {
          throw createCodedError("NOT_FOUND", "host-files/not-found");
        }
        if (parsed.code === "CWD_NOT_DIRECTORY") {
          throw createCodedError("NOT_A_DIRECTORY", "not-a-directory");
        }
      }
      throw fallbackError;
    }
  }
}

export async function fetchWorkspacePathsCheck(
  handle: MetisNodeHandle,
  paths: readonly string[],
): Promise<WorkspacePathsCheckResult> {
  if (paths.length === 0) return { results: {} };
  try {
    const res = await handle.fetchJson<WorkspacePathsCheckResult>(
      "/api/metis/workspace-paths/check",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paths }),
      },
    );
    return isRecord(res) && isRecord(res.results)
      ? (res as unknown as WorkspacePathsCheckResult)
      : { results: {} };
  } catch (error) {
    if (isHttp404(error)) return { results: {} };
    throw error;
  }
}
