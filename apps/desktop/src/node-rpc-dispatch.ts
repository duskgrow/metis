import {
  MetisWorkClientError,
  createMetisRuntimeClient,
  createMetisWorkClient,
  writeWorkspaceFile,
  type RuntimeJsonTransport,
} from "@metis/client-core";
import {
  isMetisInternalControlPath,
  isMetisWorkSidecarPath,
  type MetisNodeHandle,
  type MetisRemoteStream,
} from "@metis/dsh-adapter";
import { resolveMetisHome } from "./config-store.js";
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  createDefaultFastModelConfig,
  formatMetisInlineContextPart,
  parseCapabilityPackId,
  parseHostPermissionMode,
  parseHostPromptDeliveryMode,
  parseMetisElicitationAction,
  parseMetisOnAskPolicy,
  parseMetisPromptContentParts,
  parseMetisPromptImageAttachments,
  PROMPT_IMAGE_ATTACHMENT_LIMITS,
  parseWorkActionType,
  parseWorkArtifactKind,
  parseWorkArtifactLayer,
  parseWorkAutonomyLevel,
  parseWorkCadence,
  parseWorkConflictResolution,
  parseWorkDecayingReviewRating,
  parseWorkDispatchIsolationMode,
  parseWorkDispatchRoleId,
  parseWorkEdgeKind,
  parseWorkEdgeSource,
  parseWorkIntakeMode,
  parseWorkLensKind,
  parseWorkLifeCheckInOutcome,
  parseWorkModelTier,
  parseWorkSizingTier,
  parseWorkStatus,
  parseWorkTriageAction,
  parseWorkWorkspaceDriverKind,
  type FastModelConfigUpdateRequest,
  type FastSlotsRequest,
  type HostDefaultModelSelection,
  type HostDefaultModelUpdateRequest,
  type HostPermissionMode,
  type HostPromptDeliveryMode,
  type HostSessionQueueAction,
  type HostSessionSummary,
  type MetisGlobalPermissionBaseline,
  type MetisOnAskPolicy,
  type MetisPromptContentPart,
  type MetisRoleOverridePatch,
  type MetisRoleSpec,
  type MetisSessionGrant,
  type MetisUpdateEnvSettingsRequest,
  type RuntimeSkillAuditRequest,
  type RuntimeSkillCheckUpdatesRequest,
  type RuntimeSkillDiscoverLocalRequest,
  type RuntimeSkillInstallApplyRequest,
  type RuntimeSkillInstallPreviewRequest,
  type RuntimeSkillMutateRequest,
  type RuntimeSkillUpdateApplyRequest,
  type RuntimeSkillUpdatePreviewRequest,
  type SidecarAskRequest,
  type SidecarCancelRequest,
  type SidecarPromoteRequest,
  type SidecarViewportHintDto,
  type WorkActionArtifactInputDto,
  type WorkActionRequest,
  type WorkArtifactId,
  type WorkArtifactKind,
  type WorkAskPromoteRequest,
  type WorkAskQuoteContextDto,
  type WorkAskRequest,
  type WorkAutopilotUpdateRequest,
  type WorkCreateRequest,
  type WorkDecompositionProposalDto,
  type WorkDispatchRequest,
  type WorkEdgeMutateRequest,
  type WorkEvolveRequest,
  type WorkExpectedOutputDto,
  type WorkFrictionAckDto,
  type WorkGuardOverrideDto,
  type WorkId,
  type WorkLifeCheckInRequest,
  type WorkMountId,
  type WorkMountRequest,
  type WorkRealityAnchorDto,
  type WorkRunId,
  type WorkSessionBindRequest,
  type WorkStatus,
  type WorkTriageRequest,
  type WorkUpdateRequest,
} from "@metis/protocol";
import type {
  IpcResult,
  WorkspaceDiffSubagentTurnRef,
} from "./ipc-contract.js";
import {
  ALLOWED_RASTER_IMAGE_MEDIA_TYPES,
  buildPromptContent,
  compactObj,
  fetchHostFilesViaHttp,
  fetchWorkspaceDiff,
  fetchWorkspaceFilesViaHttp,
  fetchWorkspaceGit,
  fetchWorkspaceGitWorktrees,
  fetchWorkspacePathsCheck,
  finiteNum,
  invalid,
  isInvalidDshTerminalSessionId,
  isRecord,
  isSubagentRoutingError,
  ok,
  parseHttpErrorPayload,
  parseIntOpt,
  readHostFileViaHttp,
  readWorkspaceFileViaHttp,
  resolveTerminalOwnerSessionId,
  resolveWorkspaceCwd,
  strTrim,
  toAcpHttpError,
  toNodeRpcError,
  toWorkspaceHttpError,
  unwrapWorkspaceHttpResult,
} from "./node-rpc-helpers.js";
import {
  buildLegacyAcpPromptBlocks,
  buildUnsupportedWorkAutopilot,
  buildUnsupportedWorkBridge,
  buildUnsupportedWorkCoordinator,
  buildUnsupportedWorkDigest,
  buildUnsupportedWorkEvents,
  buildUnsupportedWorkGraph,
  buildUnsupportedWorkLens,
  buildUnsupportedWorkList,
  buildUnsupportedWorkPacks,
  buildUnsupportedWorkRecall,
  buildUnsupportedWorkSidecarEvents,
  buildUnsupportedWorkSidecarThreads,
  buildUnsupportedWorkStream,
  buildUnsupportedWorkWriteError,
  convertLegacyAcpSessionEventsResponse,
  convertLegacyAcpSessionSummary,
  convertLegacyDshSessionSummary,
  legacyAcpEnginesToQuotasResponse,
  legacyAcpQuotaRefreshToResponse,
  mapToHostPermissionDecision,
  sanitizePromptResourceLinks,
  sanitizeUnifiedPromptAttachments,
} from "./node-rpc-runtime-fallback.js";
import {
  buildSessionAddress,
  isDshSubagentParentMismatchError,
  isDshSubagentRequiresParentAddressError,
  normalizeSubagentRef,
  readFirstStreamFrame,
  type NodeStreamManager,
} from "./node-rpc-streams.js";
import type { NodeWaterfallRegistry } from "./node-rpc-waterfall.js";

export { toNodeRpcError } from "./node-rpc-helpers.js";

const activeWorkStreamPolls = new Map<string, AbortController>();
const activeSessionCatalogPolls = new Map<string, AbortController>();

/** Aborts any in-flight `work:stream` long-poll for the given nodeId (used on disconnect/dispose). */
export function abortWorkStreamPoll(nodeId: string): void {
  const active = activeWorkStreamPolls.get(nodeId);
  if (active) {
    activeWorkStreamPolls.delete(nodeId);
    active.abort();
  }
}

/** Aborts any in-flight `runtime:sessions` catalog long-poll for the given nodeId (used on disconnect/dispose). */
export function abortSessionCatalogPoll(nodeId: string): void {
  const active = activeSessionCatalogPolls.get(nodeId);
  if (active) {
    activeSessionCatalogPolls.delete(nodeId);
    active.abort();
  }
}

export interface DispatchNodeRpcContext {
  readonly handle: MetisNodeHandle;
  readonly streams: NodeStreamManager;
  readonly waterfalls: NodeWaterfallRegistry;
  readonly nextId: () => string;
}

function jsonPostInit(body: Record<string, unknown>): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

type SessionPermissionMode = HostPermissionMode;

const DSH_PERMISSION_PRESETS: Readonly<
  Record<SessionPermissionMode, readonly string[]>
> = {
  plan: ["plan", "read-only"],
  default: ["default", "workspace-write"],
  "auto-edit": ["auto-edit", "workspace-write"],
  "full-access": ["full-access", "danger-full-access"],
};

function createHandleRuntimeClient(handle: MetisNodeHandle) {
  const transport: RuntimeJsonTransport = {
    fetchJson: (path, init) => handle.fetchJson(path, init),
  };
  return createMetisRuntimeClient(transport);
}

function createHandleWorkClient(handle: MetisNodeHandle) {
  const transport: RuntimeJsonTransport = {
    fetchJson: (path, init) => handle.fetchJson(path, init),
  };
  return createMetisWorkClient(transport);
}

function parseRawHttpJsonBody(
  message: string,
): Record<string, unknown> | undefined {
  const statusMatch = /\bHTTP (\d{3})\b/u.exec(message);
  if (!statusMatch) return undefined;
  const afterStatus = message.slice(statusMatch.index + statusMatch[0].length);
  const jsonStart = afterStatus.indexOf("{");
  if (jsonStart === -1) return undefined;
  try {
    const parsed: unknown = JSON.parse(afterStatus.slice(jsonStart).trim());
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function extractWorkErrorDetails(
  raw: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const details: Record<string, unknown> = {};
  if (isRecord(raw.details)) Object.assign(details, raw.details);
  for (const key of [
    "requiredChecklist",
    "missingChecklistItems",
    "requiresConfirmation",
    "dispatched",
    "recallHits",
    "bootContext",
    "currentMtimeMs",
    "currentSha256",
  ]) {
    if (raw[key] !== undefined) details[key] = raw[key];
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function toWorkHttpError(error: unknown): IpcResult<never> {
  if (error instanceof MetisWorkClientError) {
    const details = extractWorkErrorDetails(
      error.payload as unknown as Record<string, unknown>,
    );
    return {
      ok: false,
      code: error.code,
      error: error.payload.error,
      ...(details ? { details } : {}),
    };
  }
  if (error instanceof Error) {
    const rawBody = parseRawHttpJsonBody(error.message);
    if (rawBody) {
      const code = strTrim(rawBody, "code");
      const errMsg =
        strTrim(rawBody, "error") ?? strTrim(rawBody, "message") ?? error.message;
      const details = extractWorkErrorDetails(rawBody);
      if (code) {
        return {
          ok: false,
          code,
          error: errMsg,
          ...(details ? { details } : {}),
        };
      }
    }
  }
  return toAcpHttpError(error);
}

function isAcpLegacyTextMime(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    base.startsWith("text/") ||
    base === "application/json" ||
    base === "application/xml"
  );
}

function appendOrderedFallbackSegment(
  buf: { text: string; lastKind?: "raw_text" | "inline_tag" | "block_tag" },
  segment: string,
  kind: "raw_text" | "inline_tag" | "block_tag",
): void {
  if (segment.length === 0) return;
  if (buf.text.length === 0) {
    buf.text = segment;
    buf.lastKind = kind;
    return;
  }
  let sep = "";
  if (buf.lastKind === "raw_text" && kind === "raw_text") {
    sep = "";
  } else if (buf.lastKind === "block_tag" || kind === "block_tag") {
    sep = buf.text.endsWith("\n") || segment.startsWith("\n") ? "" : "\n";
  } else {
    sep = /\s$/.test(buf.text) || /^\s/.test(segment) ? "" : " ";
  }
  buf.text += sep + segment;
  buf.lastKind = kind;
}

function buildLegacyAcpBlocksFromContentParts(
  contentParts: readonly MetisPromptContentPart[],
): unknown[] {
  const out: unknown[] = [];
  const buf: { text: string; lastKind?: "raw_text" | "inline_tag" | "block_tag" } =
    { text: "" };
  const flush = (): void => {
    if (buf.text.trim().length > 0) {
      out.push({ type: "text", text: buf.text });
    }
    buf.text = "";
    buf.lastKind = undefined;
  };
  for (const part of contentParts) {
    if (part.type === "text") {
      appendOrderedFallbackSegment(buf, part.text, "raw_text");
    } else if (
      part.type === "file_ref" ||
      part.type === "pasted_text" ||
      part.type === "quote"
    ) {
      const kind =
        part.type === "pasted_text" ||
        part.type === "quote" ||
        (part.type === "file_ref" && Boolean(part.snippet))
          ? "block_tag"
          : "inline_tag";
      appendOrderedFallbackSegment(buf, formatMetisInlineContextPart(part), kind);
    } else if (part.type === "image") {
      flush();
      const mimeType = part.mimeType.trim().toLowerCase();
      if (
        ALLOWED_RASTER_IMAGE_MEDIA_TYPES.has(mimeType) &&
        part.dataBase64 &&
        part.dataBase64.length > 0
      ) {
        out.push({
          type: "image",
          mimeType,
          data: part.dataBase64,
          ...(part.name ? { name: part.name } : {}),
        });
      }
    } else if (part.type === "resource_link") {
      flush();
      out.push({
        type: "resource_link",
        uri: part.uri,
        ...(part.name ? { name: part.name } : {}),
        ...(part.mimeType ? { mimeType: part.mimeType } : {}),
      });
    } else if (part.type === "file") {
      flush();
      if (part.dataBase64 && isAcpLegacyTextMime(part.mimeType)) {
        try {
          const decodedBytes = Buffer.from(part.dataBase64, "base64");
          if (decodedBytes.includes(0)) continue;
          const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
            decodedBytes,
          );
          out.push({
            type: "resource",
            resource: {
              uri: `file:///uploaded/${encodeURIComponent(part.name || "file.txt")}`,
              mimeType: part.mimeType || "text/plain",
              text: decoded,
            },
          });
        } catch {
          // ignore non-utf8 fallback
        }
      }
    }
  }
  flush();
  return out;
}

function buildLegacyDshContentFromContentParts(
  contentParts: readonly MetisPromptContentPart[],
  fallbackText: string,
): unknown[] {
  const out: unknown[] = [];
  const buf: { text: string; lastKind?: "raw_text" | "inline_tag" | "block_tag" } =
    { text: "" };
  const flush = (): void => {
    if (buf.text.trim().length > 0) {
      out.push({ type: "text", text: buf.text });
    }
    buf.text = "";
    buf.lastKind = undefined;
  };
  for (const part of contentParts) {
    if (part.type === "text") {
      appendOrderedFallbackSegment(buf, part.text, "raw_text");
    } else if (
      part.type === "file_ref" ||
      part.type === "pasted_text" ||
      part.type === "quote" ||
      part.type === "resource_link"
    ) {
      const kind =
        part.type === "pasted_text" ||
        part.type === "quote" ||
        (part.type === "file_ref" && Boolean(part.snippet)) ||
        (part.type === "resource_link" && Boolean(part.description))
          ? "block_tag"
          : "inline_tag";
      appendOrderedFallbackSegment(buf, formatMetisInlineContextPart(part), kind);
    } else if (part.type === "image") {
      flush();
      const mimeType = part.mimeType.trim().toLowerCase();
      if (part.receiptId) {
        out.push({
          type: "image",
          receiptId: part.receiptId,
          ...(mimeType ? { mediaType: mimeType } : {}),
          ...(part.name ? { name: part.name } : {}),
        });
      } else if (
        ALLOWED_RASTER_IMAGE_MEDIA_TYPES.has(mimeType) &&
        part.dataBase64 &&
        part.dataBase64.length > 0
      ) {
        out.push({
          type: "image",
          mediaType: mimeType,
          data: part.dataBase64,
          ...(part.name ? { name: part.name } : {}),
        });
      }
    } else if (part.type === "file") {
      if (part.receiptId) {
        flush();
        out.push({ type: "file", receiptId: part.receiptId });
      }
    }
  }
  flush();
  return out.length > 0 ? out : [{ type: "text", text: fallbackText }];
}

function isRuntimeRouteNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const parsed = parseHttpErrorPayload(error.message);
  if (parsed.status !== 404) return false;
  return parsed.code === undefined || parsed.code === "NOT_FOUND";
}

function isAcpSessionIdHint(sessionId: string): boolean {
  return sessionId.startsWith("acp-") || sessionId.startsWith("acp:");
}

async function readOptionalFirstStreamFrame<T = unknown>(
  stream: MetisRemoteStream<T, unknown>,
  timeoutMs = 2_000,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const framePromise = readFirstStreamFrame(stream).catch(() => undefined);
  try {
    return await Promise.race([
      framePromise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          try {
            stream.dispose();
          } catch {
            // ignore
          }
          resolve(undefined);
        }, timeoutMs);
        if (typeof timer === "object" && timer !== null && "unref" in timer) {
          (timer as { unref?: () => void }).unref?.();
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function listSessionsLegacyFallback(
  handle: MetisNodeHandle,
): Promise<IpcResult<{ readonly sessions: readonly HostSessionSummary[] }>> {
  const [dshListRes, wsFrameRes, acpRes] = await Promise.allSettled([
    handle.invoke("session", "list", [{}]),
    readOptionalFirstStreamFrame(handle.openStream("workspace", "follow", [])),
    handle.fetchJson("/api/metis/acp/sessions"),
  ]);

  const archivedIds = new Set<string>();
  const pinnedIds = new Set<string>();
  const workspaceIdBySessionId = new Map<string, string>();
  const workspaceIdByPath = new Map<string, string>();
  if (wsFrameRes.status === "fulfilled" && wsFrameRes.value !== undefined) {
    const frame = wsFrameRes.value;
    const base =
      isRecord(frame) && frame.type === "baseline" && isRecord(frame.value)
        ? frame.value
        : isRecord(frame)
          ? frame
          : {};
    if (Array.isArray(base.archivedSessionIds)) {
      for (const id of base.archivedSessionIds) {
        if (typeof id === "string" && id.trim()) archivedIds.add(id.trim());
      }
    }
    if (Array.isArray(base.pinnedSessionIds)) {
      for (const id of base.pinnedSessionIds) {
        if (typeof id === "string" && id.trim()) pinnedIds.add(id.trim());
      }
    }
    const wsItems = Array.isArray(base.items)
      ? base.items
      : Array.isArray(base.workspaces)
        ? base.workspaces
        : [];
    for (const item of wsItems) {
      if (!isRecord(item)) continue;
      const wsId = strTrim(item, "workspaceId") ?? strTrim(item, "id");
      if (!wsId) continue;
      const wsPath = strTrim(item, "path") ?? strTrim(item, "cwd");
      if (wsPath) workspaceIdByPath.set(wsPath, wsId);
      if (Array.isArray(item.sessionIds)) {
        for (const sid of item.sessionIds) {
          if (typeof sid === "string" && sid.trim()) {
            workspaceIdBySessionId.set(sid.trim(), wsId);
          }
        }
      }
    }
  }

  const sessions: HostSessionSummary[] = [];
  const seen = new Set<string>();
  const metisHome = resolveMetisHome();
  const isSidecarInternalSummary = (summary: HostSessionSummary): boolean =>
    summary.origin === "sidecar" ||
    (summary.origin !== "subagent" &&
      !summary.parentSessionId &&
      Boolean(summary.cwd && isMetisWorkSidecarPath(summary.cwd, metisHome)));
  let anySourceSucceeded = false;

  if (dshListRes.status === "fulfilled") {
    anySourceSucceeded = true;
    const rawDsh = dshListRes.value;
    const rows = Array.isArray(rawDsh)
      ? rawDsh
      : isRecord(rawDsh) && Array.isArray(rawDsh.items)
        ? rawDsh.items
        : isRecord(rawDsh) && Array.isArray(rawDsh.sessions)
          ? rawDsh.sessions
          : [];
    for (const row of rows) {
      const summary = convertLegacyDshSessionSummary(
        row,
        archivedIds,
        pinnedIds,
        workspaceIdBySessionId,
        workspaceIdByPath,
      );
      if (!summary || seen.has(summary.sessionId) || isSidecarInternalSummary(summary)) {
        continue;
      }
      seen.add(summary.sessionId);
      sessions.push(summary);
    }
  }

  if (acpRes.status === "fulfilled") {
    anySourceSucceeded = true;
    const rawAcp = acpRes.value;
    const rows = Array.isArray(rawAcp)
      ? rawAcp
      : isRecord(rawAcp) && Array.isArray(rawAcp.sessions)
        ? rawAcp.sessions
        : isRecord(rawAcp) && Array.isArray(rawAcp.items)
          ? rawAcp.items
          : [];
    for (const row of rows) {
      const summary = convertLegacyAcpSessionSummary(row);
      if (!summary || seen.has(summary.sessionId) || isSidecarInternalSummary(summary)) {
        continue;
      }
      seen.add(summary.sessionId);
      sessions.push(summary);
    }
  } else if (isRuntimeRouteNotFound(acpRes.reason)) {
    anySourceSucceeded = true;
  }

  if (!anySourceSucceeded) {
    if (dshListRes.status === "rejected") {
      return toNodeRpcError(dshListRes.reason);
    }
    if (acpRes.status === "rejected") {
      return toAcpHttpError(acpRes.reason);
    }
  }

  sessions.sort((a, b) => (b.lastActivityMs ?? 0) - (a.lastActivityMs ?? 0));
  return ok({ sessions });
}

async function setAcpPermissionMode(
  handle: MetisNodeHandle,
  sessionId: string,
  mode: SessionPermissionMode,
): Promise<IpcResult<unknown>> {
  try {
    const res = await handle.fetchJson(
      "/api/metis/acp/sessions/permission-mode",
      jsonPostInit({ sessionId, mode }),
    );
    return ok(res);
  } catch (error) {
    return toAcpHttpError(error);
  }
}

async function selectAcpModelLegacy(
  handle: MetisNodeHandle,
  sessionId: string,
  model: string,
  reasoningEffort?: string,
): Promise<IpcResult<unknown>> {
  try {
    let lastRes: unknown = { ok: true, sessionId, model };
    if (model && model !== "default") {
      lastRes = await handle.fetchJson(
        "/api/metis/acp/sessions/config",
        jsonPostInit({ sessionId, configId: "model", value: model }),
      );
    }
    if (reasoningEffort) {
      lastRes = await handle.fetchJson(
        "/api/metis/acp/sessions/config",
        jsonPostInit({
          sessionId,
          configId: "thought_level",
          value: reasoningEffort,
        }),
      );
    }
    return ok(lastRes);
  } catch (error) {
    return toAcpHttpError(error);
  }
}

async function setDshPermissionMode(
  handle: MetisNodeHandle,
  sessionId: string,
  mode: SessionPermissionMode,
): Promise<IpcResult<unknown>> {
  let lastError = "切换权限模式失败";
  const presets = DSH_PERMISSION_PRESETS[mode];
  for (const preset of presets) {
    try {
      const res = await handle.invoke("commands", "execute", [
        sessionId,
        `/permission ${preset}`,
        [],
      ]);
      if (res === undefined) {
        lastError = "当前宿主未提供 /permission 命令";
        continue;
      }
      if (isRecord(res) && isRecord(res.result)) {
        if (res.result.kind === "error") {
          lastError = strTrim(res.result, "text") ?? lastError;
          continue;
        }
      }
      return ok({ mode, preset });
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  return { ok: false, error: lastError, code: "PERMISSION_MODE_FAILED" };
}

async function cancelAcpSessionLegacy(
  handle: MetisNodeHandle,
  sessionId: string,
): Promise<IpcResult<unknown>> {
  try {
    return ok(
      await handle.fetchJson(
        "/api/metis/acp/sessions/cancel",
        jsonPostInit({ sessionId }),
      ),
    );
  } catch (error) {
    return toAcpHttpError(error);
  }
}

async function archiveAcpSessionLegacy(
  handle: MetisNodeHandle,
  sessionId: string,
  force?: boolean,
): Promise<IpcResult<unknown>> {
  try {
    return unwrapWorkspaceHttpResult(
      await handle.fetchJson(
        "/api/metis/acp/sessions/archive",
        jsonPostInit(compactObj({ sessionId, force })),
      ),
    );
  } catch (error) {
    return toAcpHttpError(error);
  }
}

async function restoreAcpSessionLegacy(
  handle: MetisNodeHandle,
  sessionId: string,
): Promise<IpcResult<unknown>> {
  try {
    return unwrapWorkspaceHttpResult(
      await handle.fetchJson(
        "/api/metis/acp/sessions/restore",
        jsonPostInit({ sessionId }),
      ),
    );
  } catch (error) {
    return toAcpHttpError(error);
  }
}

async function dispatchRuntimeSessionFork(
  handle: MetisNodeHandle,
  sessionId: string,
  p: Record<string, unknown>,
): Promise<IpcResult<unknown>> {
  const cursorId = strTrim(p, "cursorId");
  const atSeq = parseIntOpt(p.atSeq) ?? parseIntOpt(p.messageId);
  const allowMigration =
    typeof p.allowMigration === "boolean" ? p.allowMigration : undefined;
  const title = strTrim(p, "title");
  const cwd = strTrim(p, "cwd");
  const additionalDirectories = Array.isArray(p.additionalDirectories)
    ? p.additionalDirectories
        .filter(
          (item): item is string =>
            typeof item === "string" && item.trim().length > 0,
        )
        .map((item) => item.trim())
    : undefined;
  const mcpServers = Array.isArray(p.mcpServers) ? p.mcpServers : undefined;

  try {
    const runtimeClient = createHandleRuntimeClient(handle);
    return ok(
      await runtimeClient.forkSession({
        sessionId,
        ...(cursorId ? { cursorId } : {}),
        ...(atSeq !== undefined ? { atSeq } : {}),
        ...(allowMigration !== undefined ? { allowMigration } : {}),
        ...(title ? { title } : {}),
        ...(cwd ? { cwd } : {}),
        ...(additionalDirectories && additionalDirectories.length > 0
          ? { additionalDirectories }
          : {}),
        ...(mcpServers && mcpServers.length > 0 ? { mcpServers } : {}),
      }),
    );
  } catch (error) {
    if (isRuntimeRouteNotFound(error)) {
      if (isAcpSessionIdHint(sessionId)) {
        return ok({
          ok: false,
          supported: false,
          message: "远端节点版本过旧，暂不支持 ACP 会话分叉",
        });
      }
      const raw = await handle.invoke("session", "fork", [
        compactObj({
          sessionId,
          atSeq,
          allowMigration,
        }),
      ]);
      const forkedSessionId = isRecord(raw)
        ? (strTrim(raw, "sessionId") ?? strTrim(raw, "id"))
        : undefined;
      return ok({
        ...(isRecord(raw) ? raw : {}),
        ok: true,
        supported: true,
        ...(forkedSessionId ? { sessionId: forkedSessionId } : {}),
        forkedFromSessionId: sessionId,
        ...(atSeq !== undefined ? { forkedAtSeq: atSeq } : {}),
      });
    }
    return toAcpHttpError(error);
  }
}

async function deleteAcpSessionLegacy(
  handle: MetisNodeHandle,
  sessionId: string,
  force?: boolean,
): Promise<IpcResult<unknown>> {
  try {
    return unwrapWorkspaceHttpResult(
      await handle.fetchJson(
        "/api/metis/acp/sessions/delete",
        jsonPostInit(compactObj({ sessionId, force })),
      ),
    );
  } catch (error) {
    return toAcpHttpError(error);
  }
}

async function dispatchAcp(
  handle: MetisNodeHandle,
  method: string,
  p: Record<string, unknown>,
): Promise<IpcResult<unknown> | undefined> {
  switch (method) {
    case "acp:enginesList": {
      const qs = p.probe === true ? "?probe=1" : "";
      return ok(await handle.fetchJson(`/api/metis/acp/engines${qs}`));
    }
    case "acp:engineConnect": {
      const driverId = strTrim(p, "driverId");
      if (!driverId) return invalid("missing_driver_id");
      return ok(
        await handle.fetchJson(
          "/api/metis/acp/engines/connect",
          jsonPostInit(
            compactObj({
              driverId,
              commandOverride:
                typeof p.commandOverride === "string"
                  ? p.commandOverride
                  : undefined,
            }),
          ),
        ),
      );
    }
    case "acp:engineDisconnect": {
      const driverId = strTrim(p, "driverId");
      if (!driverId) return invalid("missing_driver_id");
      return ok(
        await handle.fetchJson(
          "/api/metis/acp/engines/disconnect",
          jsonPostInit({ driverId }),
        ),
      );
    }
    case "acp:engineCustom":
      return ok(
        await handle.fetchJson(
          "/api/metis/acp/engines/custom",
          jsonPostInit(
            compactObj({
              action: strTrim(p, "action"),
              id: strTrim(p, "id"),
              driverId: strTrim(p, "driverId"),
              displayName: strTrim(p, "displayName"),
              command: strTrim(p, "command"),
              args:
                Array.isArray(p.args) || typeof p.args === "string"
                  ? p.args
                  : undefined,
            }),
          ),
        ),
      );
    default:
      return undefined;
  }
}

function parseOptionalStringList(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseOptionalWorkStatusList(
  raw: unknown,
): WorkStatus | readonly WorkStatus[] | undefined {
  if (typeof raw === "string") {
    const parts = raw
      .split(",")
      .map((s) => parseWorkStatus(s))
      .filter((s): s is WorkStatus => s !== undefined);
    if (parts.length === 0) return undefined;
    return parts.length === 1 ? parts[0] : parts;
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .map((s) => parseWorkStatus(s))
      .filter((s): s is WorkStatus => s !== undefined);
    return parts.length > 0 ? parts : undefined;
  }
  return undefined;
}

function parseOptionalArtifactKindList(
  raw: unknown,
): readonly WorkArtifactKind[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed = raw
    .map((k) => parseWorkArtifactKind(k))
    .filter((k): k is WorkArtifactKind => k !== undefined);
  return parsed.length > 0 ? parsed : undefined;
}

async function dispatchWork(
  handle: MetisNodeHandle,
  method: string,
  p: Record<string, unknown>,
): Promise<IpcResult<unknown> | undefined> {
  if (!method.startsWith("work:")) return undefined;
  const workClient = createHandleWorkClient(handle);

  switch (method) {
    case "work:digest": {
      const project = strTrim(p, "project") ?? strTrim(p, "projectKey");
      const limit = parseIntOpt(p.limit);
      try {
        const res = await workClient.getDigest({
          ...(project ? { project } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkDigest());
        }
        return toWorkHttpError(error);
      }
    }
    case "work:list": {
      const status = parseOptionalWorkStatusList(p.status);
      const projectKey = strTrim(p, "projectKey") ?? strTrim(p, "project");
      const cadence = parseWorkCadence(p.cadence);
      const lens = strTrim(p, "lens");
      const stale = typeof p.stale === "boolean" ? p.stale : undefined;
      const q = strTrim(p, "q");
      const limit = parseIntOpt(p.limit);
      const includeCards =
        typeof p.includeCards === "boolean" ? p.includeCards : undefined;
      try {
        const res = await workClient.listItems({
          ...(status !== undefined ? { status } : {}),
          ...(projectKey ? { projectKey } : {}),
          ...(cadence ? { cadence } : {}),
          ...(lens ? { lens } : {}),
          ...(stale !== undefined ? { stale } : {}),
          ...(q ? { q } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(includeCards !== undefined ? { includeCards } : {}),
        });
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkList());
        }
        return toWorkHttpError(error);
      }
    }
    case "work:get": {
      const id = (strTrim(p, "workId") ?? strTrim(p, "id")) as
        | WorkId
        | undefined;
      if (!id) return invalid("missing_work_id");
      const includeContextPreview =
        typeof p.includeContextPreview === "boolean"
          ? p.includeContextPreview
          : undefined;
      const previewRoleId = strTrim(p, "previewRoleId");
      try {
        return ok(
          await workClient.getItem({
            id,
            ...(includeContextPreview !== undefined
              ? { includeContextPreview }
              : {}),
            ...(previewRoleId ? { previewRoleId } : {}),
          }),
        );
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:create": {
      const title = strTrim(p, "title");
      if (!title) return invalid("missing_work_title");
      const status = parseWorkStatus(p.status);
      const cadence = parseWorkCadence(p.cadence);
      const autonomy = parseWorkAutonomyLevel(p.autonomy);
      const acceptance = parseOptionalStringList(p.acceptance);
      const blockedByIds = parseOptionalStringList(p.blockedByIds) as
        | readonly WorkId[]
        | undefined;
      const edgeSource = parseWorkEdgeSource(p.edgeSource);
      const sizingTier =
        p.sizingTier === null
          ? null
          : parseWorkSizingTier(p.sizingTier);
      const req: WorkCreateRequest = {
        title,
        ...(typeof p.summary === "string" ? { summary: p.summary } : {}),
        ...(typeof p.livingSpec === "string"
          ? { livingSpec: p.livingSpec }
          : {}),
        ...(status ? { status } : {}),
        ...(cadence ? { cadence } : {}),
        ...(isRecord(p.cadenceState) ? { cadenceState: p.cadenceState } : {}),
        ...(autonomy ? { autonomy } : {}),
        ...(typeof p.prototypeMode === "boolean"
          ? { prototypeMode: p.prototypeMode }
          : {}),
        ...(p.workspaceMountId === null || typeof p.workspaceMountId === "string"
          ? { workspaceMountId: p.workspaceMountId as WorkMountId | null }
          : {}),
        ...(p.projectKey === null || typeof p.projectKey === "string"
          ? {
              projectKey:
                typeof p.projectKey === "string"
                  ? p.projectKey.trim() || null
                  : null,
            }
          : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(Array.isArray(p.anchors)
          ? { anchors: p.anchors as readonly WorkRealityAnchorDto[] }
          : {}),
        ...(isRecord(p.traits) ? { traits: p.traits } : {}),
        ...(Array.isArray(p.expectedOutputs)
          ? {
              expectedOutputs:
                p.expectedOutputs as readonly WorkExpectedOutputDto[],
            }
          : {}),
        ...(sizingTier !== undefined ? { sizingTier } : {}),
        ...(finiteNum(p, "priorityScore") !== undefined
          ? { priorityScore: finiteNum(p, "priorityScore") }
          : {}),
        ...(p.ttlAt === null || typeof p.ttlAt === "string"
          ? { ttlAt: p.ttlAt }
          : {}),
        ...(strTrim(p, "parentId")
          ? { parentId: strTrim(p, "parentId") as WorkId }
          : {}),
        ...(blockedByIds && blockedByIds.length > 0 ? { blockedByIds } : {}),
        ...(typeof p.skipShaping === "boolean"
          ? { skipShaping: p.skipShaping }
          : {}),
        ...(edgeSource ? { edgeSource } : {}),
        ...(strTrim(p, "runId")
          ? { runId: strTrim(p, "runId") as WorkRunId }
          : {}),
        ...(typeof p.crossesBoundary === "boolean"
          ? { crossesBoundary: p.crossesBoundary }
          : {}),
        ...(finiteNum(p, "estimatedRuns") !== undefined
          ? { estimatedRuns: finiteNum(p, "estimatedRuns") }
          : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
        ...(isRecord(p.override)
          ? { override: p.override as unknown as WorkGuardOverrideDto }
          : {}),
        ...(typeof p.skipDedup === "boolean" ? { skipDedup: p.skipDedup } : {}),
        ...(parseWorkIntakeMode(p.intakeMode)
          ? { intakeMode: parseWorkIntakeMode(p.intakeMode) }
          : {}),
        ...(strTrim(p, "clientRequestId")
          ? { clientRequestId: strTrim(p, "clientRequestId") }
          : {}),
      };
      try {
        return ok(await workClient.createItem(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:update": {
      const workId = (strTrim(p, "workId") ?? strTrim(p, "id")) as
        | WorkId
        | undefined;
      if (!workId) return invalid("missing_work_id");
      const status = parseWorkStatus(p.status);
      const cadence = parseWorkCadence(p.cadence);
      const autonomy = parseWorkAutonomyLevel(p.autonomy);
      const acceptance = parseOptionalStringList(p.acceptance);
      const req: WorkUpdateRequest = {
        workId,
        ...(typeof p.title === "string" ? { title: p.title } : {}),
        ...(typeof p.summary === "string" ? { summary: p.summary } : {}),
        ...(typeof p.livingSpec === "string"
          ? { livingSpec: p.livingSpec }
          : {}),
        ...(status ? { status } : {}),
        ...(cadence ? { cadence } : {}),
        ...(isRecord(p.cadenceState) ? { cadenceState: p.cadenceState } : {}),
        ...(autonomy ? { autonomy } : {}),
        ...(typeof p.prototypeMode === "boolean"
          ? { prototypeMode: p.prototypeMode }
          : {}),
        ...(p.projectKey === null || typeof p.projectKey === "string"
          ? {
              projectKey:
                typeof p.projectKey === "string"
                  ? p.projectKey.trim() || null
                  : null,
            }
          : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(Array.isArray(p.anchors)
          ? { anchors: p.anchors as readonly WorkRealityAnchorDto[] }
          : {}),
        ...(isRecord(p.traits) ? { traits: p.traits } : {}),
        ...(Array.isArray(p.expectedOutputs)
          ? {
              expectedOutputs:
                p.expectedOutputs as readonly WorkExpectedOutputDto[],
            }
          : {}),
        ...(p.sizingTier === null
          ? { sizingTier: null }
          : parseWorkSizingTier(p.sizingTier) !== undefined
            ? { sizingTier: parseWorkSizingTier(p.sizingTier) }
            : {}),
        ...(finiteNum(p, "priorityScore") !== undefined
          ? { priorityScore: finiteNum(p, "priorityScore") }
          : {}),
        ...(p.ttlAt === null || typeof p.ttlAt === "string"
          ? { ttlAt: p.ttlAt }
          : {}),
        ...(parseIntOpt(p.expectedRevision) !== undefined
          ? { expectedRevision: parseIntOpt(p.expectedRevision) }
          : {}),
        ...(typeof p.lockSpec === "boolean" ? { lockSpec: p.lockSpec } : {}),
        ...(parseOptionalStringList(p.workspaces)
          ? { workspaces: parseOptionalStringList(p.workspaces) }
          : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
        ...(isRecord(p.override)
          ? { override: p.override as unknown as WorkGuardOverrideDto }
          : {}),
      };
      try {
        return ok(await workClient.updateItem(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:action": {
      const workId = (strTrim(p, "workId") ?? strTrim(p, "id")) as
        | WorkId
        | undefined;
      const action = parseWorkActionType(p.action);
      if (!action) return invalid("missing_work_action_fields");
      const artifactId = strTrim(p, "artifactId") as WorkArtifactId | undefined;
      const sessionId = strTrim(p, "sessionId");
      const sessionArtifactId = strTrim(p, "sessionArtifactId");
      const isStandalonePromote =
        action === "promote_artifact" && Boolean(sessionId && sessionArtifactId);
      if (!workId && !isStandalonePromote) {
        return invalid("missing_work_action_fields");
      }
      let targetPath: string | undefined;
      if (p.targetPath !== undefined) {
        if (
          typeof p.targetPath !== "string" ||
          /[\x00-\x1f\x7f]/.test(p.targetPath)
        ) {
          return invalid("invalid_target_path");
        }
        const trimmedTargetPath = p.targetPath.trim();
        if (!trimmedTargetPath || trimmedTargetPath.length > 512) {
          return invalid("invalid_target_path");
        }
        targetPath = trimmedTargetPath;
      }
      if (action === "promote_artifact") {
        if (!targetPath) return invalid("invalid_target_path");
        const hasWorkTarget = Boolean(workId && artifactId);
        const hasSessionTarget = Boolean(sessionId && sessionArtifactId);
        if (!hasWorkTarget && !hasSessionTarget) {
          return invalid("missing_promote_artifact_target");
        }
      }
      const toStatus = parseWorkStatus(p.toStatus);
      const rating = parseWorkDecayingReviewRating(p.rating);
      const resolution = parseWorkConflictResolution(p.resolution);
      const checkedItems = parseOptionalStringList(p.checkedItems);
      let commitPaths: readonly string[] | undefined;
      if (p.commitPaths !== undefined) {
        if (!Array.isArray(p.commitPaths) || p.commitPaths.length > 500) {
          return invalid("invalid_commit_paths");
        }
        const cleanedPaths: string[] = [];
        const seenPaths = new Set<string>();
        for (const item of p.commitPaths) {
          if (typeof item !== "string") return invalid("invalid_commit_paths");
          const norm = item
            .trim()
            .replace(/^"+|"+$/g, "")
            .replace(/\\/g, "/")
            .replace(/^\.\//, "");
          if (
            !norm ||
            norm.includes("\0") ||
            /[\x00-\x1f\x7f]/.test(norm) ||
            norm === "." ||
            norm === ".." ||
            norm.startsWith("/") ||
            /^[A-Za-z]:\//.test(norm) ||
            norm.split("/").some((seg) => seg === ".." || seg === ".")
          ) {
            return invalid("invalid_commit_paths");
          }
          if (!seenPaths.has(norm)) {
            seenPaths.add(norm);
            cleanedPaths.push(norm);
          }
        }
        commitPaths = cleanedPaths;
      }
      let commitMessage: string | undefined;
      if (p.commitMessage !== undefined) {
        if (
          typeof p.commitMessage !== "string" ||
          /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.commitMessage)
        ) {
          return invalid("invalid_commit_message");
        }
        const trimmedMsg = p.commitMessage.trim();
        if (trimmedMsg.length > 4096) {
          return invalid("invalid_commit_message");
        }
        commitMessage = trimmedMsg.length > 0 ? trimmedMsg : undefined;
      }
      const req: WorkActionRequest = {
        ...(workId ? { workId } : {}),
        action,
        ...(artifactId ? { artifactId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(sessionArtifactId ? { sessionArtifactId } : {}),
        ...(targetPath ? { targetPath } : {}),
        ...(typeof p.overwrite === "boolean" ? { overwrite: p.overwrite } : {}),
        ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
        ...(typeof p.note === "string" ? { note: p.note } : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
        ...(parseIntOpt(p.expectedRevision) !== undefined
          ? { expectedRevision: parseIntOpt(p.expectedRevision) }
          : {}),
        ...(isRecord(p.override)
          ? { override: p.override as unknown as WorkGuardOverrideDto }
          : {}),
        ...(isRecord(p.frictionAck)
          ? { frictionAck: p.frictionAck as unknown as WorkFrictionAckDto }
          : {}),
        ...(checkedItems ? { checkedItems } : {}),
        ...(typeof p.skipFrictionWithinUndoGrace === "boolean"
          ? { skipFrictionWithinUndoGrace: p.skipFrictionWithinUndoGrace }
          : {}),
        ...(toStatus ? { toStatus } : {}),
        ...(strTrim(p, "targetWorkId")
          ? { targetWorkId: strTrim(p, "targetWorkId") as WorkId }
          : {}),
        ...(strTrim(p, "sourceWorkId")
          ? { sourceWorkId: strTrim(p, "sourceWorkId") as WorkId }
          : {}),
        ...(strTrim(p, "newWorkId")
          ? { newWorkId: strTrim(p, "newWorkId") as WorkId }
          : {}),
        ...(p.supersedeMode === "replace_self" ||
        p.supersedeMode === "replace_target"
          ? { supersedeMode: p.supersedeMode }
          : {}),
        ...(typeof p.cascade === "boolean" ? { cascade: p.cascade } : {}),
        ...(p.edgeKind === "discovered_from" || p.edgeKind === "supersedes"
          ? { edgeKind: p.edgeKind }
          : {}),
        ...(typeof p.includeDescendants === "boolean"
          ? { includeDescendants: p.includeDescendants }
          : {}),
        ...(rating ? { rating } : {}),
        ...(resolution ? { resolution } : {}),
        ...(isRecord(p.artifact)
          ? { artifact: p.artifact as unknown as WorkActionArtifactInputDto }
          : {}),
        ...(p.ttlAt === null || typeof p.ttlAt === "string"
          ? { ttlAt: p.ttlAt }
          : {}),
        ...(finiteNum(p, "priorityScore") !== undefined
          ? { priorityScore: finiteNum(p, "priorityScore") }
          : {}),
        ...(strTrim(p, "blockerWorkId")
          ? { blockerWorkId: strTrim(p, "blockerWorkId") as WorkId }
          : {}),
        ...(isRecord(p.proposal)
          ? { proposal: p.proposal as unknown as WorkDecompositionProposalDto }
          : {}),
        ...(typeof p.criterion === "string" && p.criterion.trim()
          ? { criterion: p.criterion.trim() }
          : {}),
        ...(typeof p.dispatchFollowup === "boolean"
          ? { dispatchFollowup: p.dispatchFollowup }
          : {}),
        ...(typeof p.commitInPlace === "boolean"
          ? { commitInPlace: p.commitInPlace }
          : {}),
        ...(commitPaths !== undefined ? { commitPaths } : {}),
        ...(commitMessage !== undefined ? { commitMessage } : {}),
        ...(typeof p.keepBranchOnly === "boolean"
          ? { keepBranchOnly: p.keepBranchOnly }
          : {}),
      };
      try {
        return ok(await workClient.performAction(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:graph": {
      const workId = strTrim(p, "workId") as WorkId | undefined;
      const project = strTrim(p, "project") ?? strTrim(p, "projectKey");
      const includeTerminal = p.includeTerminal === true;
      const direction =
        p.direction === "LR" || p.direction === "TD" ? p.direction : undefined;
      const limit = parseIntOpt(p.limit);
      try {
        const res = await workClient.getGraph({
          ...(workId ? { workId } : {}),
          ...(project ? { project } : {}),
          ...(includeTerminal ? { includeTerminal: true } : {}),
          ...(direction ? { direction } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkGraph());
        }
        return toWorkHttpError(error);
      }
    }
    case "work:edge": {
      const op = p.op === "add" || p.op === "remove" ? p.op : undefined;
      const fromId = strTrim(p, "fromId") as WorkId | undefined;
      const toId = strTrim(p, "toId") as WorkId | undefined;
      const kind = parseWorkEdgeKind(p.kind);
      if (!op || !fromId || !toId || !kind) {
        return invalid("missing_work_edge_fields");
      }
      let source: WorkEdgeMutateRequest["source"];
      if (p.source !== undefined) {
        const parsed = parseWorkEdgeSource(p.source);
        if (!parsed) return invalid("invalid_work_edge_source");
        source = parsed;
      }
      const req: WorkEdgeMutateRequest = {
        op,
        fromId,
        toId,
        kind,
        ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
        ...(source ? { source } : {}),
        ...(strTrim(p, "runId")
          ? { runId: strTrim(p, "runId") as WorkRunId }
          : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
        ...(isRecord(p.override)
          ? { override: p.override as unknown as WorkGuardOverrideDto }
          : {}),
      };
      try {
        return ok(await workClient.mutateEdge(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:artifactRead": {
      const artifactId = (strTrim(p, "artifactId") ?? strTrim(p, "id")) as
        | WorkArtifactId
        | undefined;
      if (!artifactId) return invalid("missing_artifact_id");
      const layer = parseWorkArtifactLayer(p.layer);
      const maxBytes = parseIntOpt(p.maxBytes);
      const offset = parseIntOpt(p.offset);
      if (p.offset !== undefined && (offset === undefined || offset < 0)) {
        return invalid("invalid_artifact_offset");
      }
      try {
        return ok(
          await workClient.readArtifact({
            artifactId,
            ...(layer ? { layer } : {}),
            ...(maxBytes !== undefined ? { maxBytes } : {}),
            ...(offset !== undefined && offset >= 0 ? { offset } : {}),
          }),
        );
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:events": {
      const workId = strTrim(p, "workId") as WorkId | undefined;
      const runId = strTrim(p, "runId") as WorkRunId | undefined;
      const type = strTrim(p, "type");
      const afterSeq = parseIntOpt(p.afterSeq);
      const order =
        p.order === "asc" || p.order === "desc" ? p.order : undefined;
      const limit = parseIntOpt(p.limit);
      try {
        const res = await workClient.listEvents({
          ...(workId ? { workId } : {}),
          ...(runId ? { runId } : {}),
          ...(type ? { type } : {}),
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(order ? { order } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkEvents());
        }
        return toWorkHttpError(error);
      }
    }
    case "work:ask": {
      const workId = (strTrim(p, "workId") ?? strTrim(p, "id")) as
        | WorkId
        | undefined;
      const question = strTrim(p, "question");
      if (!workId || !question) return invalid("missing_work_ask_fields");
      const modelTier = parseWorkModelTier(p.modelTier);
      const req: WorkAskRequest = {
        workId,
        question,
        ...(isRecord(p.quoteContext)
          ? { quoteContext: p.quoteContext as unknown as WorkAskQuoteContextDto }
          : {}),
        ...(strTrim(p, "threadKey")
          ? { threadKey: strTrim(p, "threadKey") }
          : {}),
        ...(modelTier ? { modelTier } : {}),
        ...(strTrim(p, "executorId")
          ? { executorId: strTrim(p, "executorId") }
          : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
      };
      try {
        return ok(await workClient.askWork(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:askStatus": {
      const runId = strTrim(p, "runId") as WorkRunId | undefined;
      if (!runId) return invalid("missing_run_id");
      try {
        return ok(await workClient.getAskStatus({ runId }));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:askPromote": {
      const workId = (strTrim(p, "workId") ?? strTrim(p, "id")) as
        | WorkId
        | undefined;
      const title = strTrim(p, "title");
      if (!workId || !title) return invalid("missing_work_ask_promote_fields");
      const mode =
        p.mode === "note" || p.mode === "spawn_work" ? p.mode : undefined;
      const cadence = parseWorkCadence(p.cadence);
      const acceptance = parseOptionalStringList(p.acceptance);
      const req: WorkAskPromoteRequest = {
        workId,
        title,
        ...(strTrim(p, "runId")
          ? { runId: strTrim(p, "runId") as WorkRunId }
          : {}),
        ...(mode ? { mode } : {}),
        ...(typeof p.content === "string" ? { content: p.content } : {}),
        ...(typeof p.summary === "string" ? { summary: p.summary } : {}),
        ...(typeof p.livingSpec === "string"
          ? { livingSpec: p.livingSpec }
          : {}),
        ...(p.projectKey === null || typeof p.projectKey === "string"
          ? {
              projectKey:
                typeof p.projectKey === "string"
                  ? p.projectKey.trim() || null
                  : null,
            }
          : {}),
        ...(typeof p.asChild === "boolean" ? { asChild: p.asChild } : {}),
        ...(cadence ? { cadence } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
        ...(typeof p.skipDedup === "boolean" ? { skipDedup: p.skipDedup } : {}),
        ...(parseWorkIntakeMode(p.intakeMode)
          ? { intakeMode: parseWorkIntakeMode(p.intakeMode) }
          : {}),
        ...(strTrim(p, "clientRequestId")
          ? { clientRequestId: strTrim(p, "clientRequestId") }
          : {}),
      };
      try {
        return ok(await workClient.promoteAsk(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:hygiene": {
      const actor = strTrim(p, "actor");
      try {
        return ok(await workClient.runHygiene(actor ? { actor } : {}));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:mount": {
      const op = p.op === "mount" || p.op === "unmount" ? p.op : undefined;
      const workId = (strTrim(p, "workId") ?? strTrim(p, "id")) as
        | WorkId
        | undefined;
      if (!op || !workId) return invalid("missing_work_mount_fields");
      const driver = parseWorkWorkspaceDriverKind(p.driver);
      const req: WorkMountRequest = {
        op,
        workId,
        ...(driver ? { driver } : {}),
        ...(strTrim(p, "rootPath") ? { rootPath: strTrim(p, "rootPath") } : {}),
        ...(p.projectKey === null
          ? { projectKey: null }
          : strTrim(p, "projectKey")
            ? { projectKey: strTrim(p, "projectKey") }
            : {}),
        ...(typeof p.isolated === "boolean" ? { isolated: p.isolated } : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
      };
      try {
        return ok(await workClient.mutateMount(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:recall": {
      const q = strTrim(p, "q");
      if (!q) return invalid("missing_recall_query");
      const workId = strTrim(p, "workId") as WorkId | undefined;
      const project = strTrim(p, "project") ?? strTrim(p, "projectKey");
      const kinds = parseOptionalArtifactKindList(p.kinds);
      const onlyFresh =
        typeof p.onlyFresh === "boolean" ? p.onlyFresh : undefined;
      const all = typeof p.all === "boolean" ? p.all : undefined;
      const includeWorks =
        typeof p.includeWorks === "boolean" ? p.includeWorks : undefined;
      const limit = parseIntOpt(p.limit);
      try {
        const res = await workClient.recall({
          q,
          ...(workId ? { workId } : {}),
          ...(project ? { project } : {}),
          ...(kinds ? { kinds } : {}),
          ...(onlyFresh !== undefined ? { onlyFresh } : {}),
          ...(all !== undefined ? { all } : {}),
          ...(includeWorks !== undefined ? { includeWorks } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkRecall(q));
        }
        return toWorkHttpError(error);
      }
    }
    case "work:lens": {
      const kind = parseWorkLensKind(p.kind);
      if (!kind) return invalid("invalid_work_lens_kind");
      const windowDays = parseIntOpt(p.windowDays);
      const minOccurrences = parseIntOpt(p.minOccurrences);
      try {
        const res = await workClient.getLens({
          kind,
          ...(windowDays !== undefined ? { windowDays } : {}),
          ...(minOccurrences !== undefined ? { minOccurrences } : {}),
        });
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkLens(kind));
        }
        return toWorkHttpError(error);
      }
    }
    case "work:checkin": {
      const workId = (strTrim(p, "workId") ?? strTrim(p, "id")) as
        | WorkId
        | undefined;
      const outcome = parseWorkLifeCheckInOutcome(p.outcome);
      if (!workId || !outcome) return invalid("missing_work_checkin_fields");
      const req: WorkLifeCheckInRequest = {
        workId,
        outcome,
        ...(typeof p.note === "string" ? { note: p.note } : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
      };
      try {
        return ok(await workClient.recordLifeCheckIn(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:evolve": {
      const propose = typeof p.propose === "boolean" ? p.propose : undefined;
      const windowDays = parseIntOpt(p.windowDays);
      const minOccurrences = parseIntOpt(p.minOccurrences);
      const actor = strTrim(p, "actor");
      const req: WorkEvolveRequest = {
        ...(propose !== undefined ? { propose } : {}),
        ...(windowDays !== undefined ? { windowDays } : {}),
        ...(minOccurrences !== undefined ? { minOccurrences } : {}),
        ...(actor ? { actor } : {}),
      };
      try {
        return ok(await workClient.evolve(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:bridge": {
      const project = strTrim(p, "project") ?? strTrim(p, "projectKey");
      const includeTerminal = p.includeTerminal === true;
      try {
        const res = await workClient.getBridge({
          ...(project ? { project } : {}),
          ...(includeTerminal ? { includeTerminal: true } : {}),
        });
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkBridge());
        }
        return toWorkHttpError(error);
      }
    }
    case "work:bind": {
      const rawAction = p.action ?? p.op;
      const action =
        rawAction === "bind" || rawAction === "unbind" ? rawAction : undefined;
      const sessionId = strTrim(p, "sessionId");
      if (!action || !sessionId) return invalid("missing_work_bind_fields");
      const workId = (strTrim(p, "workId") ?? strTrim(p, "id")) as
        | WorkId
        | undefined;
      if (action === "bind" && !workId) {
        return invalid("missing_work_id");
      }
      const rawMode = strTrim(p, "mode");
      const mode =
        rawMode === "direct" ||
        rawMode === "ask_only" ||
        rawMode === "review_sync"
          ? rawMode
          : undefined;
      const actor = strTrim(p, "actor");
      const req: WorkSessionBindRequest = {
        action,
        sessionId,
        ...(workId ? { workId } : {}),
        ...(mode ? { mode } : {}),
        ...(actor ? { actor } : {}),
      };
      try {
        return ok(await workClient.bindSession(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:coordinator": {
      const scopeKey = strTrim(p, "scopeKey") ?? strTrim(p, "scope");
      const coordSessionId = strTrim(p, "sessionId");
      const isSet = p.op === "set" || coordSessionId !== undefined;
      if (isSet) {
        if (!scopeKey || !coordSessionId) {
          return invalid("missing_work_coordinator_fields");
        }
        const rotate = typeof p.rotate === "boolean" ? p.rotate : undefined;
        const actor = strTrim(p, "actor");
        try {
          const res = await workClient.setCoordinator({
            scopeKey,
            sessionId: coordSessionId,
            ...(rotate !== undefined ? { rotate } : {}),
            ...(actor ? { actor } : {}),
          });
          return ok({ ...res, supported: true as const });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return buildUnsupportedWorkWriteError();
          }
          return toWorkHttpError(error);
        }
      }
      try {
        const res = await workClient.getCoordinator(
          scopeKey ? { scopeKey } : {},
        );
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkCoordinator(scopeKey));
        }
        return toWorkHttpError(error);
      }
    }
    case "work:packs": {
      const rawAction = strTrim(p, "action");
      if (rawAction === "install" || rawAction === "uninstall") {
        const packId = parseCapabilityPackId(p.packId);
        if (!packId) return invalid("invalid_capability_pack_id");
        try {
          const res = await workClient.mutatePack({
            action: rawAction,
            packId,
          });
          return ok({ ...res, supported: true as const });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return buildUnsupportedWorkWriteError();
          }
          return toWorkHttpError(error);
        }
      }
      if (rawAction && rawAction !== "list") {
        return invalid("invalid_capability_pack_action");
      }
      try {
        const res = await workClient.listPacks();
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkPacks());
        }
        return toWorkHttpError(error);
      }
    }
    case "work:stream": {
      const afterSeq = parseIntOpt(p.afterSeq);
      const waitMs = parseIntOpt(p.waitMs);
      const limit = parseIntOpt(p.limit);
      const projectKey = strTrim(p, "projectKey");
      const nodeId = handle.nodeId;
      const prevController = activeWorkStreamPolls.get(nodeId);
      if (prevController) {
        prevController.abort();
      }
      const controller = new AbortController();
      activeWorkStreamPolls.set(nodeId, controller);
      try {
        const res = await workClient.getStream(
          {
            ...(afterSeq !== undefined ? { afterSeq } : {}),
            ...(waitMs !== undefined ? { waitMs } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(projectKey ? { projectKey } : {}),
          },
          { signal: controller.signal },
        );
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (controller.signal.aborted) {
          return ok({
            ok: true,
            events: [],
            latestStreamSeq: afterSeq ?? 0,
            supported: true as const,
          });
        }
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkStream());
        }
        return toWorkHttpError(error);
      } finally {
        if (activeWorkStreamPolls.get(nodeId) === controller) {
          activeWorkStreamPolls.delete(nodeId);
        }
      }
    }
    case "work:dispatch": {
      const title = strTrim(p, "title");
      const cwd = strTrim(p, "cwd");
      const workId = strTrim(p, "workId") as WorkId | undefined;
      if (!title || (!cwd && !workId)) {
        return invalid("missing_work_dispatch_fields");
      }
      let roleId: WorkDispatchRequest["roleId"];
      if (p.roleId !== undefined) {
        const parsed = parseWorkDispatchRoleId(p.roleId);
        if (!parsed) return invalid("invalid_work_dispatch_role");
        roleId = parsed;
      }
      let isolation: WorkDispatchRequest["isolation"];
      if (p.isolation !== undefined) {
        const parsed = parseWorkDispatchIsolationMode(p.isolation);
        if (!parsed) return invalid("invalid_work_dispatch_isolation");
        isolation = parsed;
      }
      const acceptance = parseOptionalStringList(p.acceptance);
      const parsedAttachments = parseMetisPromptImageAttachments(
        p.attachments,
        PROMPT_IMAGE_ATTACHMENT_LIMITS,
      );
      if (!parsedAttachments.ok) return invalid(parsedAttachments.error);
      const handoffFromSessionId = strTrim(p, "handoffFromSessionId");
      const handoffSummary =
        typeof p.handoffSummary === "string" && p.handoffSummary.trim()
          ? p.handoffSummary.trim()
          : undefined;
      const req: WorkDispatchRequest = {
        title,
        ...(cwd ? { cwd } : {}),
        ...(typeof p.prompt === "string" ? { prompt: p.prompt } : {}),
        ...(parsedAttachments.attachments.length > 0
          ? { attachments: parsedAttachments.attachments }
          : {}),
        ...(typeof p.summary === "string" ? { summary: p.summary } : {}),
        ...(typeof p.livingSpec === "string" ? { livingSpec: p.livingSpec } : {}),
        ...(workId ? { workId } : {}),
        ...(p.projectKey === null || typeof p.projectKey === "string"
          ? {
              projectKey:
                typeof p.projectKey === "string"
                  ? p.projectKey.trim() || null
                  : null,
            }
          : {}),
        ...(roleId ? { roleId } : {}),
        ...(isolation ? { isolation } : {}),
        ...(typeof p.planFirst === "boolean" ? { planFirst: p.planFirst } : {}),
        ...(typeof p.createWorktree === "boolean"
          ? { createWorktree: p.createWorktree }
          : {}),
        ...(strTrim(p, "worktreeBranch")
          ? { worktreeBranch: strTrim(p, "worktreeBranch") }
          : {}),
        ...(strTrim(p, "baseBranch")
          ? { baseBranch: strTrim(p, "baseBranch") }
          : {}),
        ...(handoffFromSessionId ? { handoffFromSessionId } : {}),
        ...(handoffSummary ? { handoffSummary } : {}),
        ...(strTrim(p, "provider") ? { provider: strTrim(p, "provider") } : {}),
        ...(strTrim(p, "model") ? { model: strTrim(p, "model") } : {}),
        ...(strTrim(p, "reasoningEffort")
          ? { reasoningEffort: strTrim(p, "reasoningEffort") }
          : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(strTrim(p, "clientRequestId")
          ? { clientRequestId: strTrim(p, "clientRequestId") }
          : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
      };
      try {
        return ok(await workClient.dispatch(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:autopilotGet": {
      try {
        const res = await workClient.getAutopilot();
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkAutopilot());
        }
        return toWorkHttpError(error);
      }
    }
    case "work:autopilotUpdate": {
      if (typeof p.paused !== "boolean") {
        return invalid("missing_work_autopilot_paused");
      }
      const req: WorkAutopilotUpdateRequest = {
        paused: p.paused,
        ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
      };
      try {
        return ok(await workClient.updateAutopilot(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:triage": {
      const workId = (strTrim(p, "workId") ?? strTrim(p, "id")) as
        | WorkId
        | undefined;
      const action = parseWorkTriageAction(p.action);
      if (!workId || !action) return invalid("missing_work_triage_fields");
      const req: WorkTriageRequest = {
        workId,
        action,
        ...(strTrim(p, "targetWorkId")
          ? { targetWorkId: strTrim(p, "targetWorkId") as WorkId }
          : {}),
        ...(p.projectKey === null || typeof p.projectKey === "string"
          ? {
              projectKey:
                typeof p.projectKey === "string"
                  ? p.projectKey.trim() || null
                  : null,
            }
          : {}),
        ...(typeof p.note === "string" ? { note: p.note } : {}),
        ...(parseIntOpt(p.expectedRevision) !== undefined
          ? { expectedRevision: parseIntOpt(p.expectedRevision) }
          : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
      };
      try {
        return ok(await workClient.triage(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:sidecarThreads": {
      const limit = parseIntOpt(p.limit);
      const includePromoted =
        typeof p.includePromoted === "boolean" ? p.includePromoted : undefined;
      try {
        const res = await workClient.listSidecarThreads({
          ...(limit !== undefined ? { limit } : {}),
          ...(includePromoted !== undefined ? { includePromoted } : {}),
        });
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkSidecarThreads());
        }
        return toWorkHttpError(error);
      }
    }
    case "work:sidecarThreadGet": {
      const id = strTrim(p, "id") ?? strTrim(p, "threadId");
      if (!id) return invalid("missing_sidecar_thread_id");
      const limit = parseIntOpt(p.limit);
      try {
        return ok(
          await workClient.getSidecarThread({
            id,
            ...(limit !== undefined ? { limit } : {}),
          }),
        );
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:sidecarThreadDelete": {
      const id = strTrim(p, "id") ?? strTrim(p, "threadId");
      if (!id) return invalid("missing_sidecar_thread_id");
      try {
        return ok(await workClient.deleteSidecarThread({ id }));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:sidecarAsk": {
      const question = strTrim(p, "question");
      if (!question) return invalid("missing_sidecar_question");
      const sidecarAttachments = parseMetisPromptImageAttachments(
        p.attachments,
        PROMPT_IMAGE_ATTACHMENT_LIMITS,
      );
      if (!sidecarAttachments.ok) return invalid(sidecarAttachments.error);
      const viewportHint = sanitizeSidecarViewportHint(p.viewportHint);
      const req: SidecarAskRequest = {
        question,
        ...(sidecarAttachments.attachments.length > 0
          ? { attachments: sidecarAttachments.attachments }
          : {}),
        ...(strTrim(p, "threadId") ? { threadId: strTrim(p, "threadId") } : {}),
        ...(strTrim(p, "title") ? { title: strTrim(p, "title") } : {}),
        ...(viewportHint !== undefined ? { viewportHint } : {}),
        ...(typeof p.includeViewport === "boolean"
          ? { includeViewport: p.includeViewport }
          : {}),
        ...(strTrim(p, "clientRequestId")
          ? { clientRequestId: strTrim(p, "clientRequestId") }
          : {}),
      };
      try {
        return ok(await workClient.askSidecar(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:sidecarCancel": {
      const threadId = strTrim(p, "threadId");
      if (!threadId) return invalid("missing_sidecar_thread_id");
      const req: SidecarCancelRequest = {
        threadId,
        ...(strTrim(p, "turnId") ? { turnId: strTrim(p, "turnId") } : {}),
      };
      try {
        return ok(await workClient.cancelSidecar(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    case "work:sidecarEvents": {
      const threadId = strTrim(p, "threadId");
      const turnId = strTrim(p, "turnId");
      const afterSeq = parseIntOpt(p.afterSeq);
      const waitMs = parseIntOpt(p.waitMs);
      try {
        const res = await workClient.getSidecarEvents({
          ...(threadId ? { threadId } : {}),
          ...(turnId ? { turnId } : {}),
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(waitMs !== undefined ? { waitMs } : {}),
        });
        return ok({ ...res, supported: true as const });
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return ok(buildUnsupportedWorkSidecarEvents());
        }
        return toWorkHttpError(error);
      }
    }
    case "work:sidecarPromote": {
      const threadId = strTrim(p, "threadId");
      if (!threadId) return invalid("missing_sidecar_thread_id");
      const acceptance = parseOptionalStringList(p.acceptance);
      const req: SidecarPromoteRequest = {
        threadId,
        ...(strTrim(p, "title") ? { title: strTrim(p, "title") } : {}),
        ...(typeof p.summary === "string" ? { summary: p.summary } : {}),
        ...(p.projectKey === null || typeof p.projectKey === "string"
          ? {
              projectKey:
                typeof p.projectKey === "string"
                  ? p.projectKey.trim() || null
                  : null,
            }
          : {}),
        ...(typeof p.livingSpec === "string" ? { livingSpec: p.livingSpec } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(strTrim(p, "actor") ? { actor: strTrim(p, "actor") } : {}),
      };
      try {
        return ok(await workClient.promoteSidecar(req));
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return buildUnsupportedWorkWriteError();
        }
        return toWorkHttpError(error);
      }
    }
    default:
      return undefined;
  }
}

function sanitizeSidecarViewportHint(
  raw: unknown,
): SidecarViewportHintDto | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const hostId = strTrim(raw, "hostId");
  const workspace = strTrim(raw, "workspace");
  const cwd = strTrim(raw, "cwd");
  const branch = strTrim(raw, "branch");
  const sessionId = strTrim(raw, "sessionId");
  const sessionTitle = strTrim(raw, "sessionTitle");
  const workId = strTrim(raw, "workId") as WorkId | undefined;
  const workTitle = strTrim(raw, "workTitle");
  const activeFile = strTrim(raw, "activeFile");
  const selectionLabel = strTrim(raw, "selectionLabel");
  const snippet =
    typeof raw.snippet === "string" && raw.snippet.length > 0
      ? raw.snippet
      : undefined;
  return {
    ...(hostId ? { hostId } : {}),
    ...(workspace ? { workspace } : {}),
    ...(cwd ? { cwd } : {}),
    ...(branch ? { branch } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(sessionTitle ? { sessionTitle } : {}),
    ...(workId ? { workId } : {}),
    ...(workTitle ? { workTitle } : {}),
    ...(activeFile ? { activeFile } : {}),
    ...(selectionLabel ? { selectionLabel } : {}),
    ...(snippet ? { snippet } : {}),
  };
}

async function dispatchConfigAndWorkspace(
  handle: MetisNodeHandle,
  method: string,
  p: Record<string, unknown>,
  sessionId: string | undefined,
): Promise<IpcResult<unknown> | undefined> {
  switch (method) {
    case "models:list":
      return ok(await handle.invoke("session", "modelCatalog", []));
    case "models:listConfigurable":
      return ok(await handle.invoke("llm", "listConfigurableProviders", []));
    case "models:discover": {
      const settingsNs = strTrim(p, "settingsNs");
      if (!settingsNs) return invalid("missing_settings_ns");
      const req = compactObj({
        provider: strTrim(p, "provider"),
        baseURL: strTrim(p, "baseURL"),
        api: strTrim(p, "api"),
        apiKey: typeof p.apiKey === "string" ? p.apiKey : undefined,
      });
      return ok(
        await handle.invoke("llm", "discoverModels", [settingsNs, req]),
      );
    }
    case "models:select": {
      const provider = strTrim(p, "provider");
      const model = strTrim(p, "model");
      const reasoningEffort = strTrim(p, "reasoningEffort");
      const configId = strTrim(p, "configId");
      const value = strTrim(p, "value");
      if (
        !sessionId ||
        (!model && !reasoningEffort && !(configId && value))
      ) {
        return invalid("missing_model_select_fields");
      }
      if (!sessionId.startsWith("draft:")) {
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.setSessionConfig({
              sessionId,
              ...(provider ? { provider } : {}),
              ...(model ? { model } : {}),
              ...(reasoningEffort ? { reasoningEffort } : {}),
              ...(configId ? { configId } : {}),
              ...(value ? { value } : {}),
            }),
          );
        } catch (error) {
          if (!isRuntimeRouteNotFound(error)) {
            return toAcpHttpError(error);
          }
          if (isAcpSessionIdHint(sessionId)) {
            if (configId && value) {
              try {
                return ok(
                  await handle.fetchJson(
                    "/api/metis/acp/sessions/config",
                    jsonPostInit({ sessionId, configId, value }),
                  ),
                );
              } catch (legacyError) {
                return toAcpHttpError(legacyError);
              }
            }
            return await selectAcpModelLegacy(
              handle,
              sessionId,
              model ?? "",
              reasoningEffort,
            );
          }
        }
      }
      if (!provider || !model) {
        return invalid("missing_model_select_fields");
      }
      const req = compactObj({
        sessionId,
        provider,
        model,
        reasoningEffort,
      });
      return ok(await handle.invoke("session", "selectModel", [req]));
    }
    case "credentials:describe": {
      const refs = Array.isArray(p.refs)
        ? p.refs.filter(
            (r): r is string => typeof r === "string" && r.trim().length > 0,
          )
        : [];
      return ok(await handle.invoke("credentials", "describe", [refs]));
    }
    case "credentials:set": {
      const ref = strTrim(p, "ref");
      return !ref || typeof p.value !== "string" || p.value.length === 0
        ? invalid("missing_credential_fields")
        : ok(await handle.invoke("credentials", "set", [ref, p.value]));
    }
    case "credentials:unset": {
      const ref = strTrim(p, "ref");
      return !ref
        ? invalid("missing_credential_ref")
        : ok(await handle.invoke("credentials", "unset", [ref]));
    }
    case "settings:describe":
      return ok(await handle.invoke("settings", "describe", []));
    case "settings:update": {
      const ns = strTrim(p, "namespace") ?? "default";
      const patch = isRecord(p.patch) ? p.patch : {};
      const rev = finiteNum(p, "expectedRevision");
      return ok(await handle.invoke("settings", "update", [ns, patch, rev]));
    }
    case "settings:mutate": {
      const ns = strTrim(p, "namespace");
      const ops = Array.isArray(p.ops) ? p.ops : undefined;
      if (!ns || !ops) return invalid("missing_settings_mutate_fields");
      const rev = finiteNum(p, "expectedRevision");
      return ok(await handle.invoke("settings", "mutate", [ns, ops, rev]));
    }
    case "permissions:catalog":
      return ok(await handle.invoke("permissionPresets", "catalog", []));
    case "mcp:status": {
      const name = strTrim(p, "name");
      if (name) return ok(await handle.invoke("mcpManager", "probe", [name]));
      return ok(
        (await readFirstStreamFrame(
          handle.openStream("mcpManager", "watch", []),
        )) ?? [],
      );
    }
    case "workspace:diff": {
      const seq = parseIntOpt(p.seq);
      const mode =
        p.mode === "turn"
          ? "turn"
          : p.mode === "working-tree"
            ? "working-tree"
            : seq !== undefined
              ? "turn"
              : "working-tree";
      const subagentTurns: WorkspaceDiffSubagentTurnRef[] | undefined =
        Array.isArray(p.subagentTurns)
          ? p.subagentTurns.flatMap((entry): WorkspaceDiffSubagentTurnRef[] => {
              if (!isRecord(entry)) return [];
              const childSessionId = strTrim(entry, "sessionId");
              const childSeq = parseIntOpt(entry.seq);
              if (!childSessionId || childSeq === undefined) return [];
              const label = strTrim(entry, "label");
              const childCwd = strTrim(entry, "cwd");
              return [
                {
                  sessionId: childSessionId,
                  seq: childSeq,
                  ...(label ? { label } : {}),
                  ...(childCwd ? { cwd: childCwd } : {}),
                },
              ];
            })
          : undefined;
      return ok(
        await fetchWorkspaceDiff(handle, {
          sessionId,
          cwd: strTrim(p, "cwd"),
          seq,
          pathFilter: strTrim(p, "path"),
          oldPathFilter: strTrim(p, "oldPath"),
          mode,
          summaryOnly: Boolean(p.summaryOnly),
          fingerprintOnly: Boolean(p.fingerprintOnly),
          fileIndex: parseIntOpt(p.fileIndex),
          ...(subagentTurns && subagentTurns.length > 0
            ? { subagentTurns }
            : {}),
          sourceSessionId: strTrim(p, "sourceSessionId"),
          sourceTurnSeq: parseIntOpt(p.sourceTurnSeq),
          sourceFileIndex: parseIntOpt(p.sourceFileIndex),
        }),
      );
    }
    case "workspace:files": {
      const dir = strTrim(p, "dir") ?? ".";
      const explicitCwd = strTrim(p, "cwd");
      const includeExternalSymlinks = p.includeExternalSymlinks === true;
      const recursive = p.recursive === true;
      const query = strTrim(p, "query");
      const limit = finiteNum(p, "limit");
      const filesOnly =
        typeof p.filesOnly === "boolean" ? p.filesOnly : undefined;
      const httpOpts = {
        includeExternalSymlinks,
        ...(recursive ? { recursive: true } : {}),
        ...(query ? { query } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(filesOnly !== undefined ? { filesOnly } : {}),
      };
      const hasLiveDshSession = Boolean(
        sessionId &&
          !sessionId.startsWith("draft:") &&
          !sessionId.startsWith("acp-"),
      );
      const useHttpDirectly =
        Boolean(explicitCwd) ||
        !hasLiveDshSession ||
        includeExternalSymlinks ||
        recursive ||
        Boolean(query) ||
        limit !== undefined ||
        filesOnly !== undefined;
      if (useHttpDirectly) {
        const cwd = await resolveWorkspaceCwd(handle, sessionId, explicitCwd);
        if (!cwd) {
          if (hasLiveDshSession) {
            return ok(
              await handle.invoke("workspaceFiles", "list", [sessionId, dir]),
            );
          }
          return invalid("missing_workspace_cwd");
        }
        try {
          return ok(await fetchWorkspaceFilesViaHttp(handle, cwd, dir, httpOpts));
        } catch (error) {
          const httpErr = toWorkspaceHttpError(error);
          if (httpErr.code === "UNSUPPORTED" && hasLiveDshSession) {
            return ok(
              await handle.invoke("workspaceFiles", "list", [sessionId, dir]),
            );
          }
          return httpErr;
        }
      }
      try {
        return ok(
          await handle.invoke("workspaceFiles", "list", [sessionId, dir]),
        );
      } catch (dshError) {
        const cwd = await resolveWorkspaceCwd(handle, sessionId);
        if (!cwd) throw dshError;
        try {
          return ok(await fetchWorkspaceFilesViaHttp(handle, cwd, dir, httpOpts));
        } catch (httpError) {
          return toWorkspaceHttpError(httpError);
        }
      }
    }
    case "workspace:hostFiles": {
      const dir = strTrim(p, "dir");
      try {
        return ok(await fetchHostFilesViaHttp(handle, dir));
      } catch (error) {
        return toWorkspaceHttpError(error);
      }
    }
    case "workspace:readHostFile": {
      const filePath = strTrim(p, "path");
      if (!filePath) return invalid("missing_path");
      const cwd = strTrim(p, "cwd");
      const startLine = finiteNum(p, "startLine");
      const endLine = finiteNum(p, "endLine");
      const includeMedia = p.includeMedia === true;
      try {
        return ok(
          await readHostFileViaHttp(handle, filePath, {
            ...(cwd ? { cwd } : {}),
            ...(startLine !== undefined ? { startLine } : {}),
            ...(endLine !== undefined ? { endLine } : {}),
            ...(includeMedia ? { includeMedia: true } : {}),
          }),
        );
      } catch (error) {
        return toWorkspaceHttpError(error);
      }
    }
    case "workspace:readFile": {
      const filePath = strTrim(p, "path");
      if (!filePath) return invalid("missing_path");
      const rawOffset = finiteNum(p, "offset");
      const rawLimit = finiteNum(p, "limit");
      const startLine = finiteNum(p, "startLine");
      const endLine = finiteNum(p, "endLine");
      const includeMedia = p.includeMedia === true;
      const range = {
        offset:
          rawOffset !== undefined && rawOffset >= 1
            ? rawOffset
            : startLine !== undefined && startLine >= 1
              ? startLine
              : 1,
        limit:
          rawLimit !== undefined && rawLimit >= 1
            ? rawLimit
            : startLine !== undefined &&
                endLine !== undefined &&
                endLine >= startLine
              ? endLine - startLine + 1
              : 2000,
      };
      const httpRange = {
        offset: rawOffset,
        limit: rawLimit,
        startLine,
        endLine,
        ...(includeMedia ? { includeMedia: true } : {}),
      };
      const explicitCwd = strTrim(p, "cwd");
      const hasLiveDshSession = Boolean(
        sessionId &&
          !sessionId.startsWith("draft:") &&
          !sessionId.startsWith("acp-"),
      );
      const useHttpDirectly =
        Boolean(explicitCwd) || !hasLiveDshSession || includeMedia;
      if (useHttpDirectly) {
        const cwd = await resolveWorkspaceCwd(handle, sessionId, explicitCwd);
        if (!cwd) {
          if (hasLiveDshSession) {
            return ok(
              await handle.invoke("workspaceFiles", "read", [
                sessionId,
                filePath,
                range,
              ]),
            );
          }
          return invalid("missing_workspace_cwd");
        }
        try {
          return ok(
            await readWorkspaceFileViaHttp(handle, cwd, filePath, httpRange),
          );
        } catch (error) {
          const httpErr = toWorkspaceHttpError(error);
          if (httpErr.code === "UNSUPPORTED" && hasLiveDshSession) {
            return ok(
              await handle.invoke("workspaceFiles", "read", [
                sessionId,
                filePath,
                range,
              ]),
            );
          }
          return httpErr;
        }
      }
      try {
        return ok(
          await handle.invoke("workspaceFiles", "read", [
            sessionId,
            filePath,
            range,
          ]),
        );
      } catch (dshError) {
        const cwd = await resolveWorkspaceCwd(handle, sessionId);
        if (!cwd) throw dshError;
        try {
          return ok(
            await readWorkspaceFileViaHttp(handle, cwd, filePath, httpRange),
          );
        } catch (httpError) {
          return toWorkspaceHttpError(httpError);
        }
      }
    }
    case "workspace:writeFile": {
      const filePath = strTrim(p, "path");
      if (!filePath) return invalid("missing_path");
      if (typeof p.content !== "string") return invalid("missing_content");
      const explicitCwd = strTrim(p, "cwd");
      const cwd = await resolveWorkspaceCwd(handle, sessionId, explicitCwd);
      if (!cwd) return invalid("missing_workspace_cwd");
      const expectedMtimeMs = finiteNum(p, "expectedMtimeMs");
      const expectedSha256 = strTrim(p, "expectedSha256");
      const transport: RuntimeJsonTransport = {
        fetchJson: (path, init) => handle.fetchJson(path, init),
      };
      try {
        return ok(
          await writeWorkspaceFile(transport, {
            cwd,
            path: filePath,
            content: p.content,
            ...(expectedMtimeMs !== undefined ? { expectedMtimeMs } : {}),
            ...(expectedSha256 ? { expectedSha256 } : {}),
          }),
        );
      } catch (error) {
        if (isRuntimeRouteNotFound(error)) {
          return {
            ok: false,
            code: "UNSUPPORTED",
            error: "当前节点版本暂不支持在线编辑工作区文件，请升级节点服务端",
          };
        }
        return toWorkHttpError(error);
      }
    }
    case "workspace:git": {
      const mode = p.mode === "head" || p.mode === "full" ? p.mode : undefined;
      try {
        return ok(
          await fetchWorkspaceGit(handle, {
            sessionId,
            cwd: strTrim(p, "cwd"),
            mode,
            includeBranches: p.includeBranches === true,
          }),
        );
      } catch (error) {
        return toWorkspaceHttpError(error);
      }
    }
    case "workspace:gitCheckout": {
      const cwd = strTrim(p, "cwd");
      const branch = strTrim(p, "branch");
      if (!cwd || !branch) return invalid("missing_cwd_or_branch");
      try {
        const res = await handle.fetchJson(
          "/api/metis/workspace-git/checkout",
          jsonPostInit(
            compactObj({
              cwd,
              branch,
              create: typeof p.create === "boolean" ? p.create : undefined,
              baseRef: strTrim(p, "baseRef"),
            }),
          ),
        );
        return unwrapWorkspaceHttpResult(res);
      } catch (error) {
        return toWorkspaceHttpError(error);
      }
    }
    case "workspace:gitWorktreeCreate": {
      const cwd = strTrim(p, "cwd");
      if (!cwd) return invalid("missing_cwd");
      try {
        const res = await handle.fetchJson(
          "/api/metis/workspace-git/worktree",
          jsonPostInit(
            compactObj({
              cwd,
              baseRef: strTrim(p, "baseRef"),
              branchName: strTrim(p, "branchName"),
              existingBranch: strTrim(p, "existingBranch"),
            }),
          ),
        );
        return unwrapWorkspaceHttpResult(res);
      } catch (error) {
        return toWorkspaceHttpError(error);
      }
    }
    case "workspace:gitWorktrees": {
      const cwd = strTrim(p, "cwd");
      if (!cwd) return invalid("missing_cwd");
      try {
        const res = await fetchWorkspaceGitWorktrees(handle, {
          cwd,
          ...(typeof p.includeStatus === "boolean"
            ? { includeStatus: p.includeStatus }
            : {}),
          ...(typeof p.refresh === "boolean" ? { refresh: p.refresh } : {}),
        });
        return unwrapWorkspaceHttpResult(res);
      } catch (error) {
        return toWorkspaceHttpError(error);
      }
    }
    case "workspace:gitWorktreeRemove": {
      const worktreePath = strTrim(p, "worktreePath");
      if (!worktreePath) return invalid("missing_worktree_path");
      try {
        const res = await handle.fetchJson(
          "/api/metis/workspace-git/worktree/remove",
          jsonPostInit(
            compactObj({
              cwd: strTrim(p, "cwd"),
              worktreePath,
              force: typeof p.force === "boolean" ? p.force : undefined,
              deleteBranch:
                typeof p.deleteBranch === "boolean"
                  ? p.deleteBranch
                  : undefined,
              allowExternal:
                typeof p.allowExternal === "boolean"
                  ? p.allowExternal
                  : undefined,
            }),
          ),
        );
        return unwrapWorkspaceHttpResult(res);
      } catch (error) {
        return toWorkspaceHttpError(error);
      }
    }
    default:
      return undefined;
  }
}

export async function dispatchNodeRpc(
  ctx: DispatchNodeRpcContext,
  method: string,
  params: unknown,
): Promise<IpcResult<unknown>> {
  const { handle, streams, waterfalls, nextId } = ctx;
  const p = isRecord(params) ? params : {};
  const sessionId = strTrim(p, "sessionId");

  try {
    const acpRes = await dispatchAcp(handle, method, p);
    if (acpRes !== undefined) return acpRes;

    const workRes = await dispatchWork(handle, method, p);
    if (workRes !== undefined) return workRes;

    const secondary = await dispatchConfigAndWorkspace(
      handle,
      method,
      p,
      sessionId,
    );
    if (secondary !== undefined) return secondary;

    switch (method) {
      case "workspaces:list": {
        const frame = await readFirstStreamFrame(
          handle.openStream("workspace", "follow", []),
        );
        const base =
          isRecord(frame) && frame.type === "baseline" && isRecord(frame.value)
            ? frame.value
            : isRecord(frame)
              ? frame
              : {};
        const metisHome = resolveMetisHome();
        const rawItems = Array.isArray(base.items) ? base.items : [];
        const items = rawItems.filter((item) => {
          if (!isRecord(item)) return true;
          const wsPath = strTrim(item, "path") ?? strTrim(item, "cwd");
          return !wsPath || !isMetisInternalControlPath(wsPath, metisHome);
        });
        return ok({
          items,
          archivedSessionIds: Array.isArray(base.archivedSessionIds)
            ? base.archivedSessionIds
            : [],
          pinnedSessionIds: Array.isArray(base.pinnedSessionIds)
            ? base.pinnedSessionIds
            : [],
        });
      }
      case "workspaces:create": {
        const path = strTrim(p, "path") ?? strTrim(p, "cwd");
        return !path
          ? invalid("missing_path")
          : ok(await handle.invoke("workspace", "create", [{ path }]));
      }
      case "workspaces:delete": {
        const workspaceId = strTrim(p, "workspaceId");
        if (!workspaceId) return invalid("missing_workspace_id");
        const res = await handle.invoke("workspace", "delete", [
          { workspaceId },
        ]);
        if (isRecord(res)) {
          return ok({
            ...res,
            deleted: typeof res.deleted === "boolean" ? res.deleted : true,
            workspaceId: strTrim(res, "workspaceId") ?? workspaceId,
          });
        }
        return ok({ deleted: true, workspaceId });
      }
      case "workspaces:checkPaths": {
        if (!Array.isArray(p.paths)) return invalid("missing_paths");
        const paths = p.paths
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
        try {
          return ok(await fetchWorkspacePathsCheck(handle, paths));
        } catch (error) {
          return toWorkspaceHttpError(error);
        }
      }
      case "workspaces:pickDir":
        return ok(await handle.invoke("directoryPicker", "pick", []));
      case "workspaces:browseDir":
        return ok(
          await handle.invoke("directoryPicker", "list", [strTrim(p, "path")]),
        );
      case "sessions:list": {
        const cursor = strTrim(p, "cursor");
        const rawList = await handle.invoke("session", "list", [
          cursor ? { cursor } : {},
        ]);
        if (isRecord(rawList) && Array.isArray(rawList.items)) {
          const metisHome = resolveMetisHome();
          const filteredItems = rawList.items.filter((item) => {
            if (!isRecord(item)) return true;
            const origin = strTrim(item, "origin");
            if (origin === "sidecar" || origin === "chief") return false;
            const itemCwd = strTrim(item, "cwd");
            if (
              origin !== "subagent" &&
              itemCwd &&
              isMetisInternalControlPath(itemCwd, metisHome)
            ) {
              return false;
            }
            return true;
          });
          return ok({ ...rawList, items: filteredItems });
        }
        return ok(rawList);
      }
      case "sessions:create": {
        const rawProvider = strTrim(p, "provider");
        const rawEngineId = strTrim(p, "engineId");
        const provider =
          rawProvider ??
          (rawEngineId
            ? rawEngineId.toLowerCase() === "dsh" ||
              rawEngineId.startsWith("acp:")
              ? rawEngineId
              : `acp:${rawEngineId}`
            : undefined);
        const isAcpTarget = Boolean(provider && provider.startsWith("acp:"));
        const workspaceId = strTrim(p, "workspaceId");
        const rawCwd = strTrim(p, "cwd");
        const cwd = isAcpTarget ? rawCwd : workspaceId ? undefined : rawCwd;
        const model = strTrim(p, "model");
        const reasoningEffort = strTrim(p, "reasoningEffort");
        const title = strTrim(p, "title");
        const agentPreset = strTrim(p, "agentPreset");
        const mainRepoRoot = strTrim(p, "mainRepoRoot");
        const branch = strTrim(p, "branch");
        const isWorktree =
          typeof p.isWorktree === "boolean" ? p.isWorktree : undefined;
        const additionalDirectories = Array.isArray(p.additionalDirectories)
          ? p.additionalDirectories
              .filter(
                (item): item is string =>
                  typeof item === "string" && item.trim().length > 0,
              )
              .map((item) => item.trim())
          : undefined;
        const mcpServerNames = Array.isArray(p.mcpServerNames)
          ? p.mcpServerNames
              .filter(
                (item): item is string =>
                  typeof item === "string" && item.trim().length > 0,
              )
              .map((item) => item.trim())
          : undefined;
        const mcpServers = Array.isArray(p.mcpServers)
          ? p.mcpServers
          : undefined;
        let permissionMode: SessionPermissionMode | undefined;
        if (p.permissionMode !== undefined) {
          permissionMode = parseHostPermissionMode(p.permissionMode);
          if (!permissionMode) {
            return invalid("invalid_permission_mode");
          }
        }
        const roleId = strTrim(p, "roleId");
        const workId = strTrim(p, "workId");
        let onAsk: MetisOnAskPolicy | undefined;
        if (p.onAsk !== undefined) {
          onAsk = parseMetisOnAskPolicy(p.onAsk);
          if (!onAsk) {
            return invalid("invalid_on_ask_policy");
          }
        }

        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.createSession({
              ...(provider ? { provider } : {}),
              ...(cwd ? { cwd } : {}),
              ...(workspaceId ? { workspaceId } : {}),
              ...(sessionId ? { sessionId } : {}),
              ...(workId ? { workId } : {}),
              ...(agentPreset ? { agentPreset } : {}),
              ...(title ? { title } : {}),
              ...(permissionMode ? { permissionMode } : {}),
              ...(roleId ? { roleId } : {}),
              ...(onAsk ? { onAsk } : {}),
              ...(model ? { model } : {}),
              ...(reasoningEffort ? { reasoningEffort } : {}),
              ...(additionalDirectories && additionalDirectories.length > 0
                ? { additionalDirectories }
                : {}),
              ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
              ...(mcpServers && mcpServers.length > 0 ? { mcpServers } : {}),
              ...(isWorktree !== undefined ? { isWorktree } : {}),
              ...(mainRepoRoot ? { mainRepoRoot } : {}),
              ...(branch ? { branch } : {}),
            }),
          );
        } catch (error) {
          if (!isRuntimeRouteNotFound(error)) {
            return toAcpHttpError(error);
          }
          const tryLegacyWorkBind = async (
            targetSessionId: string,
          ): Promise<boolean> => {
            if (!workId) return false;
            try {
              const workClient = createHandleWorkClient(handle);
              await workClient.bindSession({
                action: "bind",
                sessionId: targetSessionId,
                workId: workId as WorkId,
              });
              return true;
            } catch {
              return false;
            }
          };
          if (isAcpTarget) {
            const driverId = provider!.slice("acp:".length).trim();
            if (!driverId || !rawCwd) {
              return invalid("missing_driver_or_cwd");
            }
            try {
              const legacyRes = await handle.fetchJson(
                "/api/metis/acp/sessions",
                jsonPostInit(
                  compactObj({
                    driverId,
                    cwd: rawCwd,
                    additionalDirectories:
                      additionalDirectories && additionalDirectories.length > 0
                        ? additionalDirectories
                        : undefined,
                    mcpServerNames,
                    mcpServers:
                      mcpServers && mcpServers.length > 0
                        ? mcpServers
                        : undefined,
                    title,
                    isWorktree,
                    mainRepoRoot,
                    branch,
                  }),
                ),
              );
              const legacySessionRaw =
                isRecord(legacyRes) && isRecord(legacyRes.session)
                  ? legacyRes.session
                  : undefined;
              const createdSessionId =
                (legacySessionRaw
                  ? strTrim(legacySessionRaw, "sessionId")
                  : undefined) ??
                (isRecord(legacyRes)
                  ? strTrim(legacyRes, "sessionId")
                  : undefined);
              if (createdSessionId) {
                if (permissionMode) {
                  const permRes = await setAcpPermissionMode(
                    handle,
                    createdSessionId,
                    permissionMode,
                  );
                  if (!permRes.ok) return permRes;
                }
                if (model || reasoningEffort) {
                  const cfgRes = await selectAcpModelLegacy(
                    handle,
                    createdSessionId,
                    model ?? "",
                    reasoningEffort,
                  );
                  if (!cfgRes.ok) return cfgRes;
                }
                const boundWork = await tryLegacyWorkBind(createdSessionId);
                const converted = legacySessionRaw
                  ? {
                      ...convertLegacyAcpSessionSummary({
                        ...legacySessionRaw,
                        driverId:
                          strTrim(legacySessionRaw, "driverId") ?? driverId,
                        ...(permissionMode ? { permissionMode } : {}),
                        ...(model && model !== "default" ? { model } : {}),
                        ...(reasoningEffort
                          ? { effort: reasoningEffort }
                          : {}),
                      }),
                      ...(boundWork && workId ? { workId } : {}),
                    }
                  : undefined;
                return ok({
                  ok: true,
                  sessionId: createdSessionId,
                  ...(converted ? { session: converted } : {}),
                  ...(boundWork && workId ? { workId } : {}),
                });
              }
              return ok(legacyRes);
            } catch (legacyError) {
              return toAcpHttpError(legacyError);
            }
          }
          const req = compactObj({
            workspaceId,
            cwd: workspaceId ? undefined : rawCwd,
            sessionId,
            agentPreset,
          });
          const created = await handle.invoke("session", "create", [req]);
          const createdSessionId = isRecord(created)
            ? strTrim(created, "sessionId")
            : undefined;
          let boundWork = false;
          if (createdSessionId) {
            if (provider && provider.toLowerCase() !== "dsh" && model) {
              await handle.invoke("session", "selectModel", [
                compactObj({
                  sessionId: createdSessionId,
                  provider,
                  model,
                  reasoningEffort,
                }),
              ]);
            }
            if (permissionMode) {
              const permRes = await setDshPermissionMode(
                handle,
                createdSessionId,
                permissionMode,
              );
              if (!permRes.ok) return permRes;
            }
            boundWork = await tryLegacyWorkBind(createdSessionId);
          }
          if (boundWork && workId && isRecord(created)) {
            return ok({ ...created, workId });
          }
          return ok(created);
        }
      }
      case "sessions:rename": {
        const title = strTrim(p, "title");
        return !sessionId || !title
          ? invalid("missing_session_or_title")
          : ok(
              await handle.invoke("session", "rename", [{ sessionId, title }]),
            );
      }
      case "sessions:archive": {
        if (!sessionId) return invalid("missing_session_id");
        const stopActivity =
          typeof p.stopActivity === "boolean"
            ? p.stopActivity
            : typeof p.force === "boolean"
              ? p.force
              : undefined;
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.archiveSession({
              sessionId,
              ...(stopActivity !== undefined ? { stopActivity } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            if (isAcpSessionIdHint(sessionId)) {
              return await archiveAcpSessionLegacy(
                handle,
                sessionId,
                stopActivity,
              );
            }
            return ok(
              await handle.invoke("workspace", "archiveSession", [
                compactObj({ sessionId, stopActivity }),
              ]),
            );
          }
          return toAcpHttpError(error);
        }
      }
      case "sessions:restore": {
        if (!sessionId) return invalid("missing_session_id");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.restoreSession({ sessionId }));
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            if (isAcpSessionIdHint(sessionId)) {
              return await restoreAcpSessionLegacy(handle, sessionId);
            }
            return ok(
              await handle.invoke("workspace", "unarchiveSession", [
                { sessionId },
              ]),
            );
          }
          return toAcpHttpError(error);
        }
      }
      case "sessions:delete": {
        if (!sessionId) return invalid("missing_session_id");
        const force = typeof p.force === "boolean" ? p.force : undefined;
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.deleteSession({
              sessionId,
              ...(force !== undefined ? { force } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            if (isAcpSessionIdHint(sessionId)) {
              return await deleteAcpSessionLegacy(handle, sessionId, force);
            }
          }
          return toAcpHttpError(error);
        }
      }
      case "sessions:pin":
        return !sessionId || typeof p.pinned !== "boolean"
          ? invalid("missing_session_or_pinned")
          : ok(
              await handle.invoke(
                "workspace",
                p.pinned ? "pinSession" : "unpinSession",
                [{ sessionId }],
              ),
            );
      case "sessions:reorder": {
        const workspaceId = strTrim(p, "workspaceId");
        if (!workspaceId || !sessionId)
          return invalid("missing_reorder_fields");
        return ok(
          await handle.invoke("workspace", "insertSessionBefore", [
            compactObj({
              workspaceId,
              sessionId,
              beforeSessionId: strTrim(p, "beforeSessionId"),
            }),
          ]),
        );
      }
      case "sessions:updateQueue": {
        const itemId = strTrim(p, "itemId") ?? "";
        const action = isRecord(p.action) ? p.action : null;
        const kind = action ? strTrim(action, "kind") : undefined;
        const isResumeQueue = kind === "resume_queue";
        if (
          !sessionId ||
          (!isResumeQueue && !itemId) ||
          !action ||
          (kind !== "remove" &&
            kind !== "steer" &&
            kind !== "edit" &&
            kind !== "resume_queue")
        ) {
          return invalid("missing_update_queue_fields");
        }
        const queueAction: HostSessionQueueAction =
          kind === "edit"
            ? {
                kind: "edit",
                text: typeof action.text === "string" ? action.text : "",
              }
            : { kind };
        if (isAcpSessionIdHint(sessionId)) {
          try {
            const runtimeClient = createHandleRuntimeClient(handle);
            return ok(
              await runtimeClient.updateSessionQueue({
                sessionId,
                itemId,
                action: queueAction,
              }),
            );
          } catch (error) {
            if (!isRuntimeRouteNotFound(error)) {
              return toAcpHttpError(error);
            }
            return invalid("unsupported_queue_operation");
          }
        }
        return ok(
          await handle.invoke("session", "updateQueue", [
            { sessionId, itemId, action },
          ]),
        );
      }
      case "sessions:setPermission": {
        const mode = parseHostPermissionMode(strTrim(p, "mode"));
        if (!sessionId || !mode) return invalid("missing_permission_mode");
        if (sessionId.startsWith("draft:")) {
          return invalid("draft_session_not_materialized");
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.setPermissionMode({ sessionId, mode }));
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return isAcpSessionIdHint(sessionId)
              ? setAcpPermissionMode(handle, sessionId, mode)
              : setDshPermissionMode(handle, sessionId, mode);
          }
          return toAcpHttpError(error);
        }
      }
      case "sessions:attachment": {
        const rawAtt = isRecord(p.attachment) ? p.attachment : undefined;
        const attachmentId =
          (rawAtt ? strTrim(rawAtt, "attachmentId") : undefined) ??
          strTrim(p, "attachmentId");
        const mediaType =
          (rawAtt ? strTrim(rawAtt, "mediaType") : undefined) ??
          strTrim(p, "mediaType");
        const bytes =
          (rawAtt ? finiteNum(rawAtt, "bytes") : undefined) ??
          finiteNum(p, "bytes");
        const width =
          (rawAtt ? finiteNum(rawAtt, "width") : undefined) ??
          finiteNum(p, "width");
        const height =
          (rawAtt ? finiteNum(rawAtt, "height") : undefined) ??
          finiteNum(p, "height");
        const name =
          (rawAtt ? strTrim(rawAtt, "name") : undefined) ?? strTrim(p, "name");
        const rawOrig =
          rawAtt && isRecord(rawAtt.originalDimensions)
            ? rawAtt.originalDimensions
            : isRecord(p.originalDimensions)
              ? p.originalDimensions
              : undefined;
        const origW =
          (rawOrig ? finiteNum(rawOrig, "width") : undefined) ??
          finiteNum(p, "originalWidth");
        const origH =
          (rawOrig ? finiteNum(rawOrig, "height") : undefined) ??
          finiteNum(p, "originalHeight");

        if (!sessionId || !attachmentId) {
          return invalid("missing_attachment_fields");
        }
        if (
          attachmentId.includes("..") ||
          attachmentId.includes("/") ||
          attachmentId.includes("\\") ||
          /\s/u.test(attachmentId)
        ) {
          return invalid("invalid_attachment_id");
        }
        const normalizedMediaType = mediaType?.toLowerCase();
        if (
          normalizedMediaType !== undefined &&
          !ALLOWED_RASTER_IMAGE_MEDIA_TYPES.has(normalizedMediaType)
        ) {
          return invalid("unsupported_attachment_media_type");
        }

        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.getSessionAttachment({
              sessionId,
              attachmentId,
              ...(normalizedMediaType ? { mediaType: normalizedMediaType } : {}),
              ...(bytes !== undefined ? { bytes } : {}),
              ...(width !== undefined ? { width } : {}),
              ...(height !== undefined ? { height } : {}),
              ...(name ? { name } : {}),
              ...(origW !== undefined ? { originalWidth: origW } : {}),
              ...(origH !== undefined ? { originalHeight: origH } : {}),
            }),
          );
        } catch (error) {
          if (!isRuntimeRouteNotFound(error)) {
            return toAcpHttpError(error);
          }
          const engine = strTrim(p, "engine");
          const isAcpAttachment =
            engine === "acp" ||
            (engine !== "dsh" && isAcpSessionIdHint(sessionId));
          if (isAcpAttachment) {
            if (!/^[a-f0-9-]{8,64}$/u.test(attachmentId)) {
              return invalid("invalid_attachment_id");
            }
            try {
              const q = new URLSearchParams({ sessionId, attachmentId });
              const res = await handle.fetchJson(
                `/api/metis/acp/sessions/attachment?${q.toString()}`,
              );
              if (isRecord(res) && res.ok === false) {
                return unwrapWorkspaceHttpResult(res);
              }
              if (isRecord(res) && typeof res.data === "string") {
                const resAtt = isRecord(res.attachment)
                  ? res.attachment
                  : compactObj({
                      attachmentId,
                      mediaType: normalizedMediaType,
                      bytes,
                      width,
                      height,
                      name,
                    });
                return ok({ attachment: resAtt, data: res.data });
              }
              return ok(res);
            } catch (legacyError) {
              return toAcpHttpError(legacyError);
            }
          }
          if (
            !normalizedMediaType ||
            bytes === undefined ||
            width === undefined ||
            height === undefined
          ) {
            return invalid("missing_attachment_fields");
          }
          const attachment = compactObj({
            attachmentId,
            mediaType: normalizedMediaType,
            bytes,
            width,
            height,
            name,
            originalDimensions:
              origW !== undefined && origH !== undefined
                ? { width: origW, height: origH }
                : undefined,
          });
          return ok(
            await handle.invoke("session", "attachment", [
              { sessionId, attachment },
            ]),
          );
        }
      }
      case "commands:list": {
        const provider = strTrim(p, "provider");
        const cwd = strTrim(p, "cwd");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.listCommands({
              ...(sessionId ? { sessionId } : {}),
              ...(provider ? { provider } : {}),
              ...(cwd ? { cwd } : {}),
            }),
          );
        } catch (error) {
          return toAcpHttpError(error);
        }
      }
      case "commands:execute": {
        const line =
          typeof p.line === "string" && p.line.trim().length > 0
            ? p.line
            : undefined;
        if (!sessionId || !line) return invalid("missing_command_fields");
        if (sessionId.startsWith("draft:")) {
          return invalid("draft_session_not_materialized");
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.executeCommand({ sessionId, line }));
        } catch (error) {
          return toAcpHttpError(error);
        }
      }
      case "runtime:engines": {
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.listEngines());
        } catch (error) {
          return toAcpHttpError(error);
        }
      }
      case "runtime:quotas": {
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.getQuotas());
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            try {
              const legacy = await handle.fetchJson("/api/metis/acp/engines");
              return ok(legacyAcpEnginesToQuotasResponse(legacy));
            } catch (legacyError) {
              if (isRuntimeRouteNotFound(legacyError)) {
                return ok({ quotas: [], revision: 0 });
              }
              return toAcpHttpError(legacyError);
            }
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:quotaRefresh": {
        const sourceKey = strTrim(p, "sourceKey");
        const mode =
          p.mode === "manual" || p.mode === "auto" ? p.mode : undefined;
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.refreshQuotas({
              ...(sourceKey ? { sourceKey } : {}),
              ...(mode ? { mode } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            if (sourceKey && !sourceKey.startsWith("acp:")) {
              return ok({ quotas: [], revision: 0 });
            }
            const driverId = sourceKey
              ? sourceKey.slice("acp:".length).trim()
              : undefined;
            if (sourceKey && !driverId) {
              return ok({ quotas: [], revision: 0 });
            }
            try {
              const q = new URLSearchParams();
              if (driverId) q.set("driverId", driverId);
              if (mode) q.set("mode", mode);
              const qs = q.toString();
              const legacy = await handle.fetchJson(
                `/api/metis/acp/quota${qs ? `?${qs}` : ""}`,
              );
              return ok(legacyAcpQuotaRefreshToResponse(legacy));
            } catch (legacyError) {
              if (isRuntimeRouteNotFound(legacyError)) {
                return ok({ quotas: [], revision: 0 });
              }
              return toAcpHttpError(legacyError);
            }
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:mcpCatalog": {
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.getMcpCatalog());
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({ servers: [], engines: {} });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:setEngineMcpDefaults": {
        const engineId = strTrim(p, "engineId");
        if (!engineId || !Array.isArray(p.serverNames)) {
          return invalid("missing_engine_mcp_defaults_fields");
        }
        const serverNames = p.serverNames
          .filter(
            (item): item is string =>
              typeof item === "string" && item.trim().length > 0,
          )
          .map((item) => item.trim());
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.setEngineMcpDefaults({
              engineId,
              serverNames,
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              ok: false,
              engineId,
              serverNames,
              message: "远端节点版本过旧，暂不支持引擎默认 MCP 配置",
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:engineAuthStatus": {
        const engineId = strTrim(p, "engineId");
        if (!engineId) return invalid("missing_engine_id");
        const refresh = p.refresh === true ? true : undefined;
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.getEngineAuthStatus({
              engineId,
              ...(refresh ? { refresh } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              supported: false,
              status: {
                engineId,
                supported: false,
                state: "unknown",
                accounts: [],
                authMethods: [],
                checkedAtMs: Date.now(),
              },
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:engineAuthenticate": {
        const engineId = strTrim(p, "engineId");
        const methodId = strTrim(p, "methodId");
        if (!engineId || !methodId) {
          return invalid("missing_engine_auth_fields");
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.authenticateEngine({
              engineId,
              methodId,
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              ok: false,
              supported: false,
              mode: "agent",
              message: "当前宿主节点版本不支持应用内一键登录，请复制命令在终端执行",
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:engineLogout": {
        const engineId = strTrim(p, "engineId");
        if (!engineId) return invalid("missing_engine_id");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.logoutEngine({ engineId }));
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              ok: false,
              supported: false,
              message: "当前宿主节点版本不支持应用内退出登录",
            });
          }
          if (error instanceof Error) {
            const parsed = parseHttpErrorPayload(error.message);
            if (
              parsed.code === "ENGINE_BUSY" ||
              (parsed.status === 409 && !parsed.code)
            ) {
              return {
                ok: false,
                code: "ENGINE_BUSY",
                error: "该引擎有正在运行的会话，请先停止会话后再退出登录",
              };
            }
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:authTerminalPoll": {
        const loginSessionId = strTrim(p, "loginSessionId");
        if (!loginSessionId) return invalid("missing_login_session_id");
        const afterSeq = parseIntOpt(p.afterSeq);
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.pollAuthTerminal({
              loginSessionId,
              ...(afterSeq !== undefined ? { afterSeq } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            const nowMs = Date.now();
            return ok({
              supported: false,
              terminalSession: {
                loginSessionId,
                engineId: "",
                methodId: "",
                state: "failed",
                output: "",
                outputSeq: 0,
                errorMessage: "当前宿主节点版本不支持内置登录终端",
                startedAtMs: 0,
                updatedAtMs: nowMs,
              },
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:authTerminalWrite": {
        const loginSessionId = strTrim(p, "loginSessionId");
        const input =
          typeof p.input === "string" && p.input.length > 0
            ? p.input
            : undefined;
        if (!loginSessionId || input === undefined) {
          return invalid("missing_auth_terminal_write_fields");
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.writeAuthTerminal({
              loginSessionId,
              input,
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            const nowMs = Date.now();
            return ok({
              supported: false,
              terminalSession: {
                loginSessionId,
                engineId: "",
                methodId: "",
                state: "failed",
                output: "",
                outputSeq: 0,
                errorMessage: "当前宿主节点版本不支持内置登录终端",
                startedAtMs: 0,
                updatedAtMs: nowMs,
              },
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:authTerminalCancel": {
        const loginSessionId = strTrim(p, "loginSessionId");
        if (!loginSessionId) return invalid("missing_login_session_id");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.cancelAuthTerminal({
              loginSessionId,
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            const nowMs = Date.now();
            return ok({
              supported: false,
              terminalSession: {
                loginSessionId,
                engineId: "",
                methodId: "",
                state: "cancelled",
                output: "",
                outputSeq: 0,
                errorMessage: "当前宿主节点版本不支持内置登录终端",
                startedAtMs: 0,
                updatedAtMs: nowMs,
              },
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:sessions": {
        const includeSidecar = p.includeSidecar === true;
        const afterCatalogSeq = parseIntOpt(p.afterCatalogSeq);
        const waitMs = parseIntOpt(p.waitMs);
        const isLongPoll = waitMs !== undefined && waitMs > 0;
        const hasQuery =
          includeSidecar || afterCatalogSeq !== undefined || isLongPoll;
        const query = hasQuery
          ? {
              ...(includeSidecar ? { includeSidecar: true } : {}),
              ...(afterCatalogSeq !== undefined ? { afterCatalogSeq } : {}),
              ...(isLongPoll ? { waitMs } : {}),
            }
          : undefined;
        const nodeId = handle.nodeId;
        let controller: AbortController | undefined;
        if (isLongPoll) {
          const prevController = activeSessionCatalogPolls.get(nodeId);
          if (prevController) {
            prevController.abort();
          }
          controller = new AbortController();
          activeSessionCatalogPolls.set(nodeId, controller);
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.listSessions(
              query,
              controller ? { signal: controller.signal } : undefined,
            ),
          );
        } catch (error) {
          if (controller?.signal.aborted) {
            return ok({
              sessions: [],
              ...(afterCatalogSeq !== undefined
                ? { catalogSeq: afterCatalogSeq }
                : {}),
              changed: false,
            });
          }
          if (isRuntimeRouteNotFound(error)) {
            return await listSessionsLegacyFallback(handle);
          }
          return toAcpHttpError(error);
        } finally {
          if (
            controller &&
            activeSessionCatalogPolls.get(nodeId) === controller
          ) {
            activeSessionCatalogPolls.delete(nodeId);
          }
        }
      }
      case "runtime:sessionEvents": {
        if (!sessionId) return invalid("missing_session_id");
        const sinceSeq = parseIntOpt(p.sinceSeq);
        const limit = parseIntOpt(p.limit);
        const waitMs = parseIntOpt(p.waitMs);
        const includeMeta =
          typeof p.includeMeta === "boolean" ? p.includeMeta : undefined;
        const metaVersion = strTrim(p, "metaVersion");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.getSessionEvents({
              sessionId,
              ...(sinceSeq !== undefined ? { sinceSeq } : {}),
              ...(limit !== undefined && limit > 0 ? { limit } : {}),
              ...(waitMs !== undefined && waitMs > 0 ? { waitMs } : {}),
              ...(includeMeta !== undefined ? { includeMeta } : {}),
              ...(metaVersion ? { metaVersion } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error) && isAcpSessionIdHint(sessionId)) {
            try {
              const q = new URLSearchParams({ sessionId });
              if (sinceSeq !== undefined) q.set("sinceSeq", String(sinceSeq));
              if (waitMs !== undefined && waitMs > 0)
                q.set("waitMs", String(waitMs));
              if (includeMeta === false) q.set("includeMeta", "0");
              if (metaVersion) q.set("metaVersion", metaVersion);
              const legacy = await handle.fetchJson(
                `/api/metis/acp/sessions/events?${q.toString()}`,
              );
              return ok(
                convertLegacyAcpSessionEventsResponse(
                  sessionId,
                  legacy,
                  sinceSeq,
                  limit,
                ),
              );
            } catch (legacyError) {
              return toAcpHttpError(legacyError);
            }
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:sessionConfig": {
        if (!sessionId) return invalid("missing_session_id");
        const provider = strTrim(p, "provider");
        const model = strTrim(p, "model");
        const reasoningEffort = strTrim(p, "reasoningEffort");
        const configId = strTrim(p, "configId");
        const value =
          typeof p.value === "boolean" ? p.value : strTrim(p, "value");
        const hasGenericConfig = Boolean(configId && value !== undefined);
        const hasModelConfig = Boolean(model || reasoningEffort);
        if (!hasGenericConfig && !hasModelConfig) {
          return invalid("missing_config_fields");
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.setSessionConfig({
              sessionId,
              ...(provider ? { provider } : {}),
              ...(model ? { model } : {}),
              ...(reasoningEffort ? { reasoningEffort } : {}),
              ...(configId ? { configId } : {}),
              ...(value !== undefined ? { value } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            if (hasGenericConfig) {
              try {
                return ok(
                  await handle.fetchJson(
                    "/api/metis/acp/sessions/config",
                    jsonPostInit({ sessionId, configId, value }),
                  ),
                );
              } catch (legacyError) {
                return toAcpHttpError(legacyError);
              }
            }
            if (isAcpSessionIdHint(sessionId) && (model || reasoningEffort)) {
              return await selectAcpModelLegacy(
                handle,
                sessionId,
                model ?? "",
                reasoningEffort,
              );
            }
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:sessionQuestion": {
        const requestId = strTrim(p, "requestId");
        if (!sessionId || !requestId) {
          return invalid("missing_question_fields");
        }
        const action =
          p.action !== undefined
            ? parseMetisElicitationAction(p.action)
            : undefined;
        if (p.action !== undefined && !action) {
          return invalid("invalid_elicitation_action");
        }
        const content = isRecord(p.content) ? p.content : undefined;
        const answers = isRecord(p.answers) ? p.answers : undefined;
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.replyQuestion({
              sessionId,
              requestId,
              ...(action ? { action } : {}),
              ...(content ? { content } : {}),
              ...(answers ? { answers } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            const fallbackAction = action ?? "accept";
            const fallbackContent = content ?? answers;
            try {
              return ok(
                await handle.fetchJson(
                  "/api/metis/acp/sessions/elicitation",
                  jsonPostInit(
                    compactObj({
                      sessionId,
                      requestId,
                      action: fallbackAction,
                      content: fallbackContent,
                    }),
                  ),
                ),
              );
            } catch (legacyError) {
              return toAcpHttpError(legacyError);
            }
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:sessionFork": {
        if (!sessionId) return invalid("missing_session_id");
        return await dispatchRuntimeSessionFork(handle, sessionId, p);
      }
      case "runtime:sessionRewind": {
        if (!sessionId) return invalid("missing_session_id");
        const cursorId = strTrim(p, "cursorId");
        const messageId = strTrim(p, "messageId");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.rewindSession({
              sessionId,
              ...(cursorId ? { cursorId } : {}),
              ...(messageId ? { messageId } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              ok: false,
              supported: false,
              sessionId,
              message: "远端节点版本过旧，暂不支持会话回退",
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:sessionArtifactsList": {
        if (!sessionId) return invalid("missing_session_id");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.listSessionArtifacts(sessionId));
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({ sessionId, artifacts: [] });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:sessionArtifactRead": {
        if (!sessionId) return invalid("missing_session_id");
        const artifactId = strTrim(p, "artifactId");
        const relativePath = strTrim(p, "relativePath");
        if (!artifactId && !relativePath) {
          return invalid("missing_artifact_target");
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.readSessionArtifact({
              sessionId,
              ...(artifactId ? { artifactId } : {}),
              ...(relativePath ? { relativePath } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({ content: null });
          }
          if (error instanceof Error) {
            const parsed = parseHttpErrorPayload(error.message);
            if (
              parsed.status === 413 ||
              parsed.code === "ARTIFACT_TOO_LARGE" ||
              parsed.code === "PAYLOAD_TOO_LARGE"
            ) {
              return {
                ok: false,
                code: parsed.code ?? "ARTIFACT_TOO_LARGE",
                error:
                  parsed.error ?? "产物文件体积超出预览上限，无法直接读取",
              };
            }
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:rolesList": {
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          const data = await runtimeClient.listRoles();
          return ok({ roles: data.roles, supported: true });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({ roles: [], supported: false });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:roleGet": {
        const id = strTrim(p, "id") ?? strTrim(p, "roleId");
        if (!id) return invalid("missing_role_id");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.getRole(id));
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持读取角色配置",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:roleSave": {
        const spec = isRecord(p.spec)
          ? (p.spec as unknown as MetisRoleSpec)
          : undefined;
        const patch = isRecord(p.patch)
          ? (p.patch as unknown as MetisRoleOverridePatch)
          : undefined;
        const markdown =
          typeof p.markdown === "string" && p.markdown.trim().length > 0
            ? p.markdown
            : undefined;
        if (!spec && !patch && !markdown) {
          return invalid("missing_role_payload");
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.saveRole({
              ...(spec ? { spec } : {}),
              ...(patch ? { patch } : {}),
              ...(markdown ? { markdown } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持保存角色配置",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:roleDelete": {
        const id = strTrim(p, "id") ?? strTrim(p, "roleId");
        if (!id) return invalid("missing_role_id");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.deleteRole(id));
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持删除角色配置",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:skillsList": {
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          const cwd = strTrim(p, "cwd");
          const roleId = strTrim(p, "roleId");
          const includeDisabled =
            typeof p.includeDisabled === "boolean"
              ? p.includeDisabled
              : undefined;
          const data = await runtimeClient.listSkills({
            ...(cwd ? { cwd } : {}),
            ...(roleId ? { roleId } : {}),
            ...(includeDisabled !== undefined ? { includeDisabled } : {}),
          });
          return ok({ ...data, supported: true });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              ok: true as const,
              skills: [],
              shadowed: [],
              diagnostics: [],
              catalogDigest: "",
              supported: false,
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:skillGet": {
        const name = strTrim(p, "name");
        if (!name) return invalid("missing_skill_name");
        const cwd = strTrim(p, "cwd");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.getSkill({
              name,
              ...(cwd ? { cwd } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持读取技能详情",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:skillMutate": {
        const { nodeId: _ignoredNodeId, ...rest } = p;
        void _ignoredNodeId;
        if (!strTrim(p, "action") || !strTrim(p, "name")) {
          return invalid("missing_skill_mutation_fields");
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.mutateSkill(
              rest as unknown as RuntimeSkillMutateRequest,
            ),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持修改技能配置",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:skillDelete": {
        const name = strTrim(p, "name");
        if (!name) return invalid("missing_skill_name");
        const cwd = strTrim(p, "cwd");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.deleteSkill({
              name,
              ...(cwd ? { cwd } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持删除技能",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:skillInstall": {
        const phase = strTrim(p, "phase");
        if (phase !== "preview" && phase !== "apply") {
          return invalid("invalid_skill_install_phase");
        }
        const { nodeId: _ignoredNodeId, ...rest } = p;
        void _ignoredNodeId;
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          if (phase === "preview") {
            return ok(
              await runtimeClient.previewInstallSkill(
                rest as unknown as RuntimeSkillInstallPreviewRequest,
              ),
            );
          }
          return ok(
            await runtimeClient.applyInstallSkill(
              rest as unknown as RuntimeSkillInstallApplyRequest,
            ),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持安装技能",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:skillCheckUpdates": {
        const { nodeId: _ignoredNodeId, ...rest } = p;
        void _ignoredNodeId;
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          const data = await runtimeClient.checkSkillUpdates(
            rest as unknown as RuntimeSkillCheckUpdatesRequest,
          );
          return ok({ ...data, supported: true });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              ok: true as const,
              checkedAt: new Date().toISOString(),
              entries: [],
              supported: false,
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:skillUpdate": {
        const phase = strTrim(p, "phase");
        if (phase !== "preview" && phase !== "apply") {
          return invalid("invalid_skill_update_phase");
        }
        const { nodeId: _ignoredNodeId, ...rest } = p;
        void _ignoredNodeId;
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          if (phase === "preview") {
            return ok(
              await runtimeClient.previewSkillUpdate(
                rest as unknown as RuntimeSkillUpdatePreviewRequest,
              ),
            );
          }
          return ok(
            await runtimeClient.applySkillUpdate(
              rest as unknown as RuntimeSkillUpdateApplyRequest,
            ),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持更新技能",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:skillDiscoverLocal": {
        const { nodeId: _ignoredNodeId, ...rest } = p;
        void _ignoredNodeId;
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          const data = await runtimeClient.discoverLocalSkills(
            rest as unknown as RuntimeSkillDiscoverLocalRequest,
          );
          return ok({ ...data, supported: true });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              ok: true as const,
              candidates: [],
              scannedRoots: [],
              supported: false,
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:skillAudit": {
        const { nodeId: _ignoredNodeId, ...rest } = p;
        void _ignoredNodeId;
        if (!strTrim(p, "name")) return invalid("missing_skill_name");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.auditSkill(
              rest as unknown as RuntimeSkillAuditRequest,
            ),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持执行技能安全审查",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:permissionsGet": {
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          const data = await runtimeClient.getPermissionsBaseline();
          return ok({ baseline: data.baseline, supported: true });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              baseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
              supported: false,
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:permissionsSave": {
        if (!isRecord(p.baseline)) {
          return invalid("missing_permissions_baseline");
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.savePermissionsBaseline(
              p.baseline as unknown as MetisGlobalPermissionBaseline,
            ),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持保存全局权限基线",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:envSettingsGet": {
        const cwd = strTrim(p, "cwd");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          const data = await runtimeClient.getEnvSettings(
            cwd ? { cwd } : undefined,
          );
          return ok({ ...data, supported: true });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              settings: {
                schemaVersion: 1 as const,
                shell: "auto",
                direnv: { enabled: "auto" as const },
              },
              shell: {
                configured: "auto",
                resolved: "",
                dialect: "posix" as const,
                source: "platform-default" as const,
              },
              direnv: {
                available: false,
                mode: "auto" as const,
              },
              ...(cwd ? { cwd } : {}),
              supported: false,
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:envSettingsSave": {
        const cwd = strTrim(p, "cwd");
        const rawPatch = isRecord(p.patch) ? p.patch : p;
        const patch: Record<string, unknown> = {};
        if (rawPatch.shell !== undefined) patch.shell = rawPatch.shell;
        if (isRecord(rawPatch.direnv)) {
          patch.direnv = rawPatch.direnv;
        }
        if (Object.keys(patch).length === 0) {
          return invalid("missing_env_settings_patch");
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.saveEnvSettings(
              patch as MetisUpdateEnvSettingsRequest,
              cwd ? { cwd } : undefined,
            ),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持保存环境设置",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:getDefaultModel": {
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          const data = await runtimeClient.getDefaultModelConfig();
          return ok({ ...data, supported: true });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              ok: true as const,
              defaultModel: null,
              supported: false,
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:saveDefaultModel": {
        if (!Object.prototype.hasOwnProperty.call(p, "defaultModel")) {
          return invalid("missing_default_model");
        }
        const payload: HostDefaultModelUpdateRequest = {
          defaultModel:
            p.defaultModel === null
              ? null
              : (p.defaultModel as HostDefaultModelSelection),
        };
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.saveDefaultModelConfig(payload));
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持保存全局默认模型",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:getFastModel": {
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          const data = await runtimeClient.getFastModelConfig();
          return ok({ ...data, supported: true });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              ok: true as const,
              config: createDefaultFastModelConfig(),
              supported: false,
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:saveFastModel": {
        const rawConfig = isRecord(p.config) ? p.config : p;
        const updatePayload: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rawConfig)) {
          if (k === "nodeId" || k === "config") continue;
          updatePayload[k] = v;
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.saveFastModelConfig(
              updatePayload as FastModelConfigUpdateRequest,
            ),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持保存快捷模型设置",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:suggestFastSlots": {
        const text = typeof p.text === "string" ? p.text : "";
        if (!text.trim()) return invalid("missing_fast_slots_text");
        const req: FastSlotsRequest = {
          text,
          ...(p.currentIntent === "capture" ||
          p.currentIntent === "dispatch" ||
          p.currentIntent === "ask"
            ? { currentIntent: p.currentIntent }
            : {}),
          ...(p.currentProjectKey === null ||
          typeof p.currentProjectKey === "string"
            ? { currentProjectKey: p.currentProjectKey }
            : {}),
          ...(p.currentCwd === null || typeof p.currentCwd === "string"
            ? { currentCwd: p.currentCwd }
            : {}),
          ...(Array.isArray(p.workspaces)
            ? { workspaces: p.workspaces as FastSlotsRequest["workspaces"] }
            : {}),
          ...(Array.isArray(p.availableRoles)
            ? {
                availableRoles: p.availableRoles.filter(
                  (r): r is string => typeof r === "string",
                ),
              }
            : {}),
        };
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(await runtimeClient.suggestFastSlots(req));
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({
              ok: true as const,
              enabled: false,
              degraded: true,
              reason: "NODE_FAST_MODEL_UNSUPPORTED",
              suggestion: null,
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:sessionGrantsList": {
        if (!sessionId) return invalid("missing_session_id");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          const data = await runtimeClient.listSessionGrants(sessionId);
          return ok({ ...data, supported: true });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return ok({ sessionId, grants: [], supported: false });
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:sessionGrantAdd": {
        if (!sessionId) return invalid("missing_session_id");
        if (!isRecord(p.grant)) return invalid("missing_session_grant");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.addSessionGrant(
              sessionId,
              p.grant as unknown as Omit<
                MetisSessionGrant,
                "id" | "createdAt"
              > & {
                readonly id?: string;
                readonly createdAt?: string;
              },
            ),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            return {
              ok: false,
              code: "UNSUPPORTED_OPERATION",
              error: "远端节点版本过旧，暂不支持会话临时授权",
            };
          }
          return toAcpHttpError(error);
        }
      }
      case "runtime:sessionGrantRevoke": {
        if (!sessionId) return invalid("missing_session_id");
        const grantId = strTrim(p, "grantId");
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          const data = await runtimeClient.revokeSessionGrant(
            sessionId,
            grantId,
          );
          waterfalls.clearSessionApprovalGrants(sessionId);
          return ok({ ...data, supported: true });
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            waterfalls.clearSessionApprovalGrants(sessionId);
            return ok({
              sessionId,
              revoked: true,
              grants: [],
              supported: false,
            });
          }
          return toAcpHttpError(error);
        }
      }
      case "sessions:fork": {
        if (!sessionId) return invalid("missing_session_id");
        if (isAcpSessionIdHint(sessionId)) {
          return await dispatchRuntimeSessionFork(handle, sessionId, p);
        }
        const atSeq = parseIntOpt(p.atSeq) ?? parseIntOpt(p.messageId);
        return ok(
          await handle.invoke("session", "fork", [
            compactObj({
              sessionId,
              atSeq,
              allowMigration:
                typeof p.allowMigration === "boolean"
                  ? p.allowMigration
                  : undefined,
            }),
          ]),
        );
      }
      case "sessions:stop":
      case "chat:abort": {
        if (!sessionId) return invalid("missing_session_id");
        const isSubagent = p.isSubagent === true;
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.cancelSession({
              sessionId,
              ...(isSubagent ? { isSubagent: true } : {}),
            }),
          );
        } catch (error) {
          if (isRuntimeRouteNotFound(error)) {
            if (isAcpSessionIdHint(sessionId)) {
              return await cancelAcpSessionLegacy(handle, sessionId);
            }
            if (isSubagent) {
              return ok(
                await handle.invoke("subagents", "interruptByUser", [
                  sessionId,
                ]),
              );
            }
            return ok(
              await handle.invoke("session", "cancel", [{ sessionId }]),
            );
          }
          return toAcpHttpError(error);
        }
      }
      case "sessions:follow":
        return !sessionId
          ? invalid("missing_session_id")
          : streams.followSession(
              handle,
              sessionId,
              normalizeSubagentRef(p.subagent),
            );
      case "sessions:unfollow":
        return streams.unfollowSession(sessionId);
      case "chat:history": {
        if (!sessionId) return invalid("missing_session_id");
        const address = buildSessionAddress(
          sessionId,
          normalizeSubagentRef(p.subagent),
        );
        const req = compactObj({
          address,
          beforeSeq: parseIntOpt(p.beforeSeq) ?? parseIntOpt(p.cursor),
          throughSeq: parseIntOpt(p.throughSeq),
          maxMessages: finiteNum(p, "limit") ?? finiteNum(p, "maxMessages"),
        });
        try {
          return ok(await handle.invoke("session", "events", [req]));
        } catch (error) {
          if (
            address.kind === "subagent" &&
            isDshSubagentParentMismatchError(error)
          ) {
            const plainReq = compactObj({
              ...req,
              address: { kind: "session", sessionId },
            });
            try {
              return ok(await handle.invoke("session", "events", [plainReq]));
            } catch (retryError) {
              if (isDshSubagentRequiresParentAddressError(retryError)) {
                throw error;
              }
              throw retryError;
            }
          }
          throw error;
        }
      }
      case "chat:send":
      case "chat:queue":
      case "chat:steer": {
        const rawText =
          typeof p.text === "string"
            ? p.text
            : typeof p.content === "string"
              ? p.content
              : undefined;
        const attachments = sanitizeUnifiedPromptAttachments(p.attachments);
        const resourceLinks = sanitizePromptResourceLinks(p.resourceLinks);
        const contentParts = parseMetisPromptContentParts(p.contentParts);
        const hasAttachments = attachments.length > 0;
        const hasResourceLinks = resourceLinks.length > 0;
        const hasContentParts =
          contentParts !== undefined &&
          contentParts.some(
            (part) => part.type !== "text" || part.text.trim().length > 0,
          );
        if (
          !sessionId ||
          (rawText === undefined &&
            !hasAttachments &&
            !hasResourceLinks &&
            !hasContentParts)
        ) {
          return invalid("missing_session_or_text");
        }
        if (p.isSubagent === true && p.subagentMode === "one-shot") {
          return {
            ok: false,
            error: "该子代理为一次性任务，仅支持只读查看",
            code: "SUBAGENT_NOT_RESUMABLE",
          };
        }
        let deliveryMode: HostPromptDeliveryMode;
        if (method === "chat:steer") {
          deliveryMode = "steer";
        } else if (method === "chat:queue") {
          deliveryMode = "queue";
        } else if (p.mode !== undefined) {
          const parsedMode = parseHostPromptDeliveryMode(p.mode);
          if (!parsedMode) return invalid("invalid_prompt_mode");
          deliveryMode = parsedMode;
        } else {
          deliveryMode = "send";
        }
        const requestId =
          strTrim(p, "requestId") ?? strTrim(p, "idempotencyKey") ?? nextId();
        const clientTimeZone = strTrim(p, "clientTimeZone");
        const subagentMode = strTrim(p, "subagentMode");

        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.sendPrompt({
              sessionId,
              text: rawText ?? "",
              ...(hasAttachments ? { attachments } : {}),
              ...(hasResourceLinks ? { resourceLinks } : {}),
              ...(hasContentParts && contentParts ? { contentParts } : {}),
              mode: deliveryMode,
              requestId,
              ...(p.isSubagent === true ? { isSubagent: true } : {}),
              ...(subagentMode ? { subagentMode } : {}),
              ...(clientTimeZone ? { clientTimeZone } : {}),
            }),
          );
        } catch (error) {
          if (!isRuntimeRouteNotFound(error)) {
            return toAcpHttpError(error);
          }
          if (isAcpSessionIdHint(sessionId)) {
            const legacyBlocks =
              hasContentParts && contentParts
                ? buildLegacyAcpBlocksFromContentParts(contentParts)
                : (buildLegacyAcpPromptBlocks(
                    rawText ?? "",
                    attachments,
                    resourceLinks,
                  ) ?? (Array.isArray(p.blocks) ? p.blocks : undefined));
            try {
              return ok(
                await handle.fetchJson(
                  "/api/metis/acp/sessions/prompt",
                  jsonPostInit(
                    compactObj({
                      sessionId,
                      text: rawText ?? "",
                      blocks: legacyBlocks,
                      contentParts:
                        hasContentParts && contentParts
                          ? contentParts
                          : undefined,
                      idempotencyKey: requestId,
                      async: p.async === false ? undefined : true,
                    }),
                  ),
                ),
              );
            } catch (legacyError) {
              return toAcpHttpError(legacyError);
            }
          }
          const content =
            hasContentParts && contentParts
              ? buildLegacyDshContentFromContentParts(
                  contentParts,
                  rawText ?? "",
                )
              : buildPromptContent(rawText ?? "", p.attachments);
          if (p.isSubagent === true) {
            const req = compactObj({
              requestId,
              childSessionId: sessionId,
              delivery: deliveryMode === "steer" ? "steer" : "queue",
              content,
              clientTimeZone,
            });
            return ok(await handle.invoke("subagents", "prompt", [req]));
          }
          const req = compactObj({
            requestId,
            sessionId,
            mode: deliveryMode === "steer" ? "steer" : "queue",
            content,
            clientTimeZone,
          });
          return ok(await handle.invoke("session", "prompt", [req]));
        }
      }
      case "chat:uploadFile": {
        const agentId = strTrim(p, "agentId") ?? sessionId;
        const data = typeof p.data === "string" ? p.data : undefined;
        if (!agentId || data === undefined) {
          return invalid("missing_upload_fields");
        }
        if (data.length > 15 * 1024 * 1024) {
          return invalid("file_too_large");
        }
        const request = compactObj({
          data,
          name: strTrim(p, "name"),
        });
        return ok(
          await handle.invoke("fileUploads", "upload", [agentId, request]),
        );
      }
      case "chat:exportMarkdown":
        return !sessionId
          ? invalid("missing_session_id")
          : ok(
              await handle.fetchText(
                `/api/session.markdown?sessionId=${encodeURIComponent(sessionId)}`,
              ),
            );
      case "attention:respondApproval": {
        const requestId =
          strTrim(p, "requestId") ??
          strTrim(p, "approvalId") ??
          strTrim(p, "callId");
        const decision = strTrim(p, "decision");
        if (!requestId || !decision) {
          return invalid("missing_approval_fields");
        }
        const optionId = strTrim(p, "optionId");
        const rememberSession =
          typeof p.rememberSession === "boolean"
            ? p.rememberSession
            : undefined;
        const canonicalDecision = mapToHostPermissionDecision(
          decision,
          rememberSession,
        );
        if (!canonicalDecision) {
          return invalid(`invalid_approval_decision:${decision}`);
        }
        if (waterfalls.hasPendingApproval(requestId)) {
          return waterfalls.respondApproval(
            requestId,
            decision,
            rememberSession,
          );
        }
        if (!sessionId) {
          return invalid("missing_approval_fields");
        }
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.respondPermission({
              sessionId,
              requestId,
              decision: canonicalDecision,
              ...(optionId ? { optionId } : {}),
              ...(rememberSession !== undefined ? { rememberSession } : {}),
            }),
          );
        } catch (error) {
          if (!isRuntimeRouteNotFound(error)) {
            const parsed =
              error instanceof Error ? parseHttpErrorPayload(error.message) : {};
            if (
              !isAcpSessionIdHint(sessionId) &&
              parsed.status === 501 &&
              parsed.code === "UNSUPPORTED_OPERATION"
            ) {
              return ok({ resolved: false });
            }
            return toAcpHttpError(error);
          }
          const legacyCancel =
            canonicalDecision === "cancel" ||
            (canonicalDecision === "reject" && !optionId);
          const legacyOptionId = legacyCancel
            ? undefined
            : (optionId ??
              (canonicalDecision === "allow_once" ||
              canonicalDecision === "allow_session"
                ? "allow_once"
                : undefined));
          const legacyRemember =
            canonicalDecision === "allow_session"
              ? (rememberSession ?? true)
              : canonicalDecision === "allow_once" && rememberSession === true;
          try {
            return ok(
              await handle.fetchJson(
                "/api/metis/acp/sessions/permission",
                jsonPostInit(
                  compactObj({
                    sessionId,
                    requestId,
                    optionId: legacyOptionId,
                    cancel: legacyCancel ? true : undefined,
                    rememberSession: legacyRemember ? true : undefined,
                  }),
                ),
              ),
            );
          } catch (legacyError) {
            if (
              !isAcpSessionIdHint(sessionId) &&
              isRuntimeRouteNotFound(legacyError)
            ) {
              return ok({ resolved: false });
            }
            return toAcpHttpError(legacyError);
          }
        }
      }
      case "attention:respondQuestion": {
        const questionId = strTrim(p, "questionId") ?? strTrim(p, "callId");
        const rawAnswer =
          p.answer !== undefined
            ? p.answer
            : p.answers !== undefined
              ? Array.isArray(p.answers)
                ? { answers: p.answers }
                : p.answers
              : p.selected !== undefined || p.custom !== undefined
                ? { selected: p.selected, custom: p.custom }
                : undefined;
        return !sessionId || !questionId
          ? invalid("missing_question_fields")
          : await waterfalls.respondQuestion(
              handle,
              sessionId,
              questionId,
              rawAnswer,
            );
      }
      case "terminal:open": {
        const id = strTrim(p, "terminalId") ?? strTrim(p, "id") ?? nextId();
        const cols = finiteNum(p, "cols") ?? 80;
        const rows = finiteNum(p, "rows") ?? 24;
        const shellPath = strTrim(p, "shellPath");
        const title = strTrim(p, "title");
        const cwd = strTrim(p, "cwd");
        let targetSessionId = sessionId;
        if (isInvalidDshTerminalSessionId(targetSessionId)) {
          targetSessionId = await resolveTerminalOwnerSessionId(
            handle,
            targetSessionId,
            cwd,
          );
        }
        if (!targetSessionId) {
          return {
            ok: false,
            error:
              "No host session available to open a terminal for this workspace",
            code: "TERMINAL_SESSION_UNAVAILABLE",
          };
        }
        try {
          return await streams.openTerminal(
            handle,
            targetSessionId,
            id,
            cols,
            rows,
            shellPath,
            title,
          );
        } catch (error) {
          if (isSubagentRoutingError(error)) {
            const fallbackSessionId = await resolveTerminalOwnerSessionId(
              handle,
              targetSessionId,
              cwd,
              { excludeSessionId: targetSessionId },
            );
            if (fallbackSessionId && fallbackSessionId !== targetSessionId) {
              return await streams.openTerminal(
                handle,
                fallbackSessionId,
                id,
                cols,
                rows,
                shellPath,
                title,
              );
            }
          }
          throw error;
        }
      }
      case "terminal:list": {
        let targetSessionId = sessionId;
        if (isInvalidDshTerminalSessionId(targetSessionId)) {
          targetSessionId = await resolveTerminalOwnerSessionId(
            handle,
            targetSessionId,
            strTrim(p, "cwd"),
          );
        }
        if (!targetSessionId) return ok([]);
        return ok(await handle.invoke("terminal", "list", [targetSessionId]));
      }
      case "terminal:attach": {
        const terminalId = strTrim(p, "terminalId");
        if (!terminalId) return invalid("missing_terminal_id");
        let targetSessionId =
          streams.getTerminalSessionId(terminalId) ?? sessionId;
        if (isInvalidDshTerminalSessionId(targetSessionId)) {
          targetSessionId = await resolveTerminalOwnerSessionId(
            handle,
            targetSessionId,
            strTrim(p, "cwd"),
          );
        }
        return streams.attachTerminal(
          handle,
          targetSessionId ?? "",
          terminalId,
          finiteNum(p, "cols"),
          finiteNum(p, "rows"),
        );
      }
      case "terminal:retain": {
        const terminalId = strTrim(p, "terminalId");
        if (!terminalId || typeof p.retained !== "boolean") {
          return invalid("missing_terminal_retain_fields");
        }
        const targetSessionId =
          streams.getTerminalSessionId(terminalId) ?? sessionId ?? "";
        return streams.retainTerminal(
          handle,
          targetSessionId,
          terminalId,
          p.retained,
        );
      }
      case "terminal:shells": {
        const cwd = strTrim(p, "cwd");
        let targetSessionId = sessionId;
        if (isInvalidDshTerminalSessionId(targetSessionId)) {
          targetSessionId = await resolveTerminalOwnerSessionId(
            handle,
            targetSessionId,
            cwd,
          );
        }
        if (!targetSessionId) return ok([]);
        try {
          return ok(
            await handle.invoke("terminal", "shells", [targetSessionId]),
          );
        } catch (error) {
          if (isSubagentRoutingError(error)) {
            const fallbackSessionId = await resolveTerminalOwnerSessionId(
              handle,
              targetSessionId,
              cwd,
              { excludeSessionId: targetSessionId },
            );
            if (fallbackSessionId && fallbackSessionId !== targetSessionId) {
              return ok(
                await handle.invoke("terminal", "shells", [fallbackSessionId]),
              );
            }
          }
          throw error;
        }
      }
      case "terminal:rename": {
        const terminalId = strTrim(p, "terminalId");
        const title = strTrim(p, "title");
        if (!terminalId || !title) {
          return invalid("missing_terminal_rename_fields");
        }
        const targetSessionId =
          streams.getTerminalSessionId(terminalId) ?? sessionId ?? "";
        try {
          return ok(
            await handle.invoke("terminal", "rename", [
              targetSessionId,
              terminalId,
              title,
            ]),
          );
        } catch (error) {
          if (isSubagentRoutingError(error) && targetSessionId) {
            const fallbackSessionId = await resolveTerminalOwnerSessionId(
              handle,
              targetSessionId,
              strTrim(p, "cwd"),
              { excludeSessionId: targetSessionId },
            );
            if (fallbackSessionId && fallbackSessionId !== targetSessionId) {
              return ok(
                await handle.invoke("terminal", "rename", [
                  fallbackSessionId,
                  terminalId,
                  title,
                ]),
              );
            }
          }
          throw error;
        }
      }
      case "terminal:write": {
        const terminalId = strTrim(p, "terminalId");
        return !terminalId || typeof p.data !== "string"
          ? invalid("missing_terminal_write_fields")
          : streams.writeTerminal(terminalId, p.data);
      }
      case "terminal:resize": {
        const terminalId = strTrim(p, "terminalId");
        const cols = finiteNum(p, "cols");
        const rows = finiteNum(p, "rows");
        return !terminalId || cols === undefined || rows === undefined
          ? invalid("missing_terminal_resize_fields")
          : streams.resizeTerminal(terminalId, cols, rows);
      }
      case "terminal:close": {
        const terminalId = strTrim(p, "terminalId");
        if (!terminalId) return invalid("missing_terminal_id");
        const targetSessionId =
          streams.getTerminalSessionId(terminalId) ?? sessionId;
        try {
          return await streams.closeTerminal(
            handle,
            targetSessionId,
            terminalId,
          );
        } catch (error) {
          if (isSubagentRoutingError(error) && targetSessionId) {
            const fallbackSessionId = await resolveTerminalOwnerSessionId(
              handle,
              targetSessionId,
              strTrim(p, "cwd"),
              { excludeSessionId: targetSessionId },
            );
            if (fallbackSessionId && fallbackSessionId !== targetSessionId) {
              return await streams.closeTerminal(
                handle,
                fallbackSessionId,
                terminalId,
              );
            }
          }
          throw error;
        }
      }
      default:
        return {
          ok: false,
          error: `unsupported_method:${method}`,
          code: "UNSUPPORTED_METHOD",
        };
    }
  } catch (error) {
    return toNodeRpcError(error);
  }
}
