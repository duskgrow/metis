import {
  createMetisRuntimeClient,
  type RuntimeJsonTransport,
} from "@metis/client-core";
import type { MetisNodeHandle } from "@metis/dsh-adapter";
import {
  parseHostPermissionMode,
  parseMetisElicitationAction,
  parseQuotaErrorCode,
  parseQuotaMeterStatus,
  parseQuotaPoolState,
  parseQuotaSnapshotStatus,
  parseQuotaSourceKind,
  type HostPermissionMode,
  type HostQuotasResponse,
  type ProviderQuotaSnapshot,
  type QuotaMeter,
  type QuotaPool,
  type QuotaSnapshotStatus,
} from "@metis/protocol";
import type {
  IpcResult,
  WorkspaceDiffSubagentTurnRef,
} from "./ipc-contract.js";
import {
  ALLOWED_RASTER_IMAGE_MEDIA_TYPES,
  buildPromptContent,
  compactObj,
  fetchWorkspaceDiff,
  fetchWorkspaceFilesViaHttp,
  fetchWorkspaceGit,
  fetchWorkspaceGitWorktrees,
  fetchWorkspacePathsCheck,
  finiteNum,
  invalid,
  isRecord,
  ok,
  parseHttpErrorPayload,
  parseIntOpt,
  readWorkspaceFileViaHttp,
  resolveWorkspaceCwd,
  strTrim,
  toAcpHttpError,
  toNodeRpcError,
  toWorkspaceHttpError,
  unwrapWorkspaceHttpResult,
} from "./node-rpc-helpers.js";
import {
  buildSessionAddress,
  normalizeSubagentRef,
  readFirstStreamFrame,
  type NodeStreamManager,
} from "./node-rpc-streams.js";
import type { NodeWaterfallRegistry } from "./node-rpc-waterfall.js";

export { toNodeRpcError } from "./node-rpc-helpers.js";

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

function isRuntimeRouteNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const parsed = parseHttpErrorPayload(error.message);
  if (parsed.status !== 404) return false;
  return parsed.code === undefined || parsed.code === "NOT_FOUND";
}

function clampQuotaPercent(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)) * 100) / 100;
}

function safeHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? raw : undefined;
  } catch {
    return undefined;
  }
}

function normalizeLegacyQuotaMeter(raw: unknown): QuotaMeter | undefined {
  if (!isRecord(raw)) return undefined;
  const meterId = strTrim(raw, "meterId") ?? strTrim(raw, "id");
  if (!meterId) return undefined;

  const label = strTrim(raw, "label");
  const window = strTrim(raw, "window");
  const rawUsedPct = finiteNum(raw, "usedPercent");
  const rawRemainingPct = finiteNum(raw, "remainingPercent");
  const usedPercent =
    rawUsedPct !== undefined
      ? clampQuotaPercent(rawUsedPct)
      : rawRemainingPct !== undefined
        ? clampQuotaPercent(100 - rawRemainingPct)
        : undefined;
  const remainingPercent =
    rawRemainingPct !== undefined
      ? clampQuotaPercent(rawRemainingPct)
      : rawUsedPct !== undefined
        ? clampQuotaPercent(100 - rawUsedPct)
        : undefined;
  const usedAmount = finiteNum(raw, "usedAmount") ?? finiteNum(raw, "used");
  const limitAmount = finiteNum(raw, "limitAmount") ?? finiteNum(raw, "limit");
  const remainingAmount =
    finiteNum(raw, "remainingAmount") ?? finiteNum(raw, "remaining");
  const unit = strTrim(raw, "unit");
  const resetsAt = strTrim(raw, "resetsAt");
  const status = parseQuotaMeterStatus(raw.status);

  return {
    meterId,
    ...(label ? { label } : {}),
    ...(window ? { window } : {}),
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(usedAmount !== undefined ? { usedAmount } : {}),
    ...(limitAmount !== undefined ? { limitAmount } : {}),
    ...(remainingAmount !== undefined ? { remainingAmount } : {}),
    ...(unit ? { unit } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(status ? { status } : {}),
  };
}

function normalizeLegacyQuotaPool(raw: unknown): QuotaPool | undefined {
  if (!isRecord(raw)) return undefined;
  const poolId = strTrim(raw, "poolId") ?? strTrim(raw, "id");
  if (!poolId) return undefined;

  const label = strTrim(raw, "label");
  const description = strTrim(raw, "description");
  const url = safeHttpsUrl(raw.url);
  const informational = raw.informational === true ? true : undefined;
  const models = Array.isArray(raw.models)
    ? raw.models
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean)
    : undefined;
  const meters = Array.isArray(raw.meters)
    ? raw.meters
        .map((m) => normalizeLegacyQuotaMeter(m))
        .filter((m): m is QuotaMeter => m !== undefined)
    : [];
  const state =
    parseQuotaPoolState(raw.state) ??
    (informational || meters.length === 0
      ? "unavailable"
      : meters.some((m) => m.status === "exceeded")
        ? "exhausted"
        : meters.every((m) => m.status === "unavailable")
          ? "unavailable"
          : "available");

  return {
    poolId,
    ...(label ? { label } : {}),
    ...(description ? { description } : {}),
    ...(url ? { url } : {}),
    ...(informational ? { informational } : {}),
    state,
    ...(models && models.length > 0 ? { models } : {}),
    meters,
  };
}

function convertLegacyAcpQuotaSnapshot(
  driverId: string,
  rawQuota: Record<string, unknown> | null,
  engine?: Record<string, unknown>,
): ProviderQuotaSnapshot | undefined {
  if (!rawQuota && !engine) return undefined;
  const pools: QuotaPool[] =
    rawQuota && Array.isArray(rawQuota.pools)
      ? rawQuota.pools
          .map((pool) => normalizeLegacyQuotaPool(pool))
          .filter((pool): pool is QuotaPool => pool !== undefined)
      : [];

  const engineStatus = engine ? strTrim(engine, "status") : undefined;
  const rawStatus = rawQuota ? parseQuotaSnapshotStatus(rawQuota.status) : undefined;
  const status: QuotaSnapshotStatus =
    rawStatus ??
    (engineStatus === "auth_required"
      ? "auth_required"
      : engineStatus === "ineligible"
        ? "ineligible"
        : rawQuota
          ? "ok"
          : "unavailable");

  const capturedAtMs = rawQuota ? finiteNum(rawQuota, "capturedAtMs") : undefined;
  const fetchedAt =
    (rawQuota ? finiteNum(rawQuota, "fetchedAt") : undefined) ??
    capturedAtMs ??
    Date.now();
  const displayName =
    (engine ? strTrim(engine, "displayName") : undefined) ??
    (rawQuota ? strTrim(rawQuota, "displayName") : undefined) ??
    driverId;
  const source =
    (rawQuota ? parseQuotaSourceKind(rawQuota.source) : undefined) ??
    "cli_probe";

  const rawTier =
    (engine && isRecord(engine.tier) ? engine.tier : undefined) ??
    (rawQuota && isRecord(rawQuota.tier) ? rawQuota.tier : undefined);
  const tierId = rawTier ? strTrim(rawTier, "id") : undefined;
  const tierName = rawTier ? strTrim(rawTier, "name") : undefined;
  const tierUpgrade = rawTier ? safeHttpsUrl(rawTier.upgradeUri) : undefined;
  const tier =
    tierId && tierName
      ? { id: tierId, name: tierName, ...(tierUpgrade ? { upgradeUri: tierUpgrade } : {}) }
      : undefined;

  const errorCode =
    status !== "ok"
      ? (rawQuota ? parseQuotaErrorCode(rawQuota.errorCode) : undefined) ??
        (status === "auth_required"
          ? "AUTH_REQUIRED"
          : status === "ineligible"
            ? "INELIGIBLE"
            : undefined)
      : undefined;
  const errorMessage =
    status !== "ok"
      ? (rawQuota ? strTrim(rawQuota, "errorMessage") : undefined) ??
        (engine ? strTrim(engine, "reason") : undefined)
      : undefined;
  const verificationUrl =
    status !== "ok"
      ? (rawQuota ? safeHttpsUrl(rawQuota.verificationUrl) : undefined) ??
        (engine ? safeHttpsUrl(engine.verificationUrl) : undefined)
      : undefined;

  return {
    sourceKey: `acp:${driverId}`,
    engineId: driverId,
    displayName,
    source,
    status,
    fetchedAt,
    ...(capturedAtMs !== undefined ? { capturedAtMs } : {}),
    pools,
    ...(tier ? { tier } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(verificationUrl ? { verificationUrl } : {}),
  };
}

function legacyAcpEnginesToQuotasResponse(raw: unknown): HostQuotasResponse {
  if (!isRecord(raw) || !Array.isArray(raw.engines)) {
    return { quotas: [], revision: 0 };
  }
  const quotas: ProviderQuotaSnapshot[] = [];
  for (const item of raw.engines) {
    if (!isRecord(item)) continue;
    const driverId = strTrim(item, "id");
    if (!driverId) continue;
    if (isRecord(item.quota)) {
      const snap = convertLegacyAcpQuotaSnapshot(driverId, item.quota, item);
      if (snap) quotas.push(snap);
    } else if (
      item.enabled === true &&
      (item.status === "auth_required" || item.status === "ineligible")
    ) {
      const snap = convertLegacyAcpQuotaSnapshot(driverId, null, item);
      if (snap) quotas.push(snap);
    }
  }
  return { quotas, revision: 0 };
}

function legacyAcpQuotaRefreshToResponse(raw: unknown): HostQuotasResponse {
  if (!isRecord(raw)) {
    return { quotas: [], revision: 0 };
  }
  const engineById = new Map<string, Record<string, unknown>>();
  if (Array.isArray(raw.engines)) {
    for (const item of raw.engines) {
      if (!isRecord(item)) continue;
      const id = strTrim(item, "id");
      if (id) engineById.set(id, item);
    }
  }
  const quotas: ProviderQuotaSnapshot[] = [];
  const seen = new Set<string>();
  if (isRecord(raw.quotas)) {
    for (const [driverId, val] of Object.entries(raw.quotas)) {
      const id = driverId.trim();
      if (!id) continue;
      const engine = engineById.get(id);
      if (isRecord(val)) {
        const snap = convertLegacyAcpQuotaSnapshot(id, val, engine);
        if (snap) {
          quotas.push(snap);
          seen.add(id);
        }
      } else if (
        engine &&
        (engine.status === "auth_required" || engine.status === "ineligible")
      ) {
        const snap = convertLegacyAcpQuotaSnapshot(id, null, engine);
        if (snap) {
          quotas.push(snap);
          seen.add(id);
        }
      }
    }
  }
  for (const [id, engine] of engineById) {
    if (seen.has(id)) continue;
    if (isRecord(engine.quota)) {
      const snap = convertLegacyAcpQuotaSnapshot(id, engine.quota, engine);
      if (snap) quotas.push(snap);
    } else if (
      engine.enabled === true &&
      (engine.status === "auth_required" || engine.status === "ineligible")
    ) {
      const snap = convertLegacyAcpQuotaSnapshot(id, null, engine);
      if (snap) quotas.push(snap);
    }
  }
  const revision = parseIntOpt(raw.quotaRevision) ?? 0;
  return { quotas, revision };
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

async function dispatchAcp(
  handle: MetisNodeHandle,
  method: string,
  p: Record<string, unknown>,
  sessionId: string | undefined,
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
    case "acp:quota": {
      const driverId = strTrim(p, "driverId");
      const mode =
        p.mode === "manual" || p.mode === "auto" ? p.mode : undefined;
      const q = new URLSearchParams();
      if (driverId) q.set("driverId", driverId);
      if (mode) q.set("mode", mode);
      const qs = q.toString();
      return ok(
        await handle.fetchJson(`/api/metis/acp/quota${qs ? `?${qs}` : ""}`),
      );
    }
    case "acp:sessionsList":
      return ok(await handle.fetchJson("/api/metis/acp/sessions"));
    case "acp:sessionCreate": {
      const driverId = strTrim(p, "driverId");
      const cwd = strTrim(p, "cwd");
      if (!driverId || !cwd) return invalid("missing_driver_or_cwd");
      return ok(
        await handle.fetchJson(
          "/api/metis/acp/sessions",
          jsonPostInit(
            compactObj({
              driverId,
              cwd,
              additionalDirectories: Array.isArray(p.additionalDirectories)
                ? p.additionalDirectories
                : undefined,
              mcpServers: Array.isArray(p.mcpServers)
                ? p.mcpServers
                : undefined,
            }),
          ),
        ),
      );
    }
    case "acp:sessionEvents": {
      if (!sessionId) return invalid("missing_session_id");
      const sinceSeq = parseIntOpt(p.sinceSeq);
      const q = new URLSearchParams({ sessionId });
      if (sinceSeq !== undefined) q.set("sinceSeq", String(sinceSeq));
      return ok(
        await handle.fetchJson(
          `/api/metis/acp/sessions/events?${q.toString()}`,
        ),
      );
    }
    case "acp:sessionPrompt": {
      if (!sessionId) return invalid("missing_session_id");
      try {
        return ok(
          await handle.fetchJson(
            "/api/metis/acp/sessions/prompt",
            jsonPostInit(
              compactObj({
                sessionId,
                text: typeof p.text === "string" ? p.text : undefined,
                blocks: Array.isArray(p.blocks) ? p.blocks : undefined,
                idempotencyKey: strTrim(p, "idempotencyKey"),
                async: p.async === true ? true : undefined,
              }),
            ),
          ),
        );
      } catch (error) {
        return toAcpHttpError(error);
      }
    }
    case "acp:sessionConfig": {
      const configId = strTrim(p, "configId");
      const value =
        typeof p.value === "boolean" ? p.value : strTrim(p, "value");
      if (!sessionId || !configId || value === undefined)
        return invalid("missing_config_fields");
      try {
        return ok(
          await handle.fetchJson(
            "/api/metis/acp/sessions/config",
            jsonPostInit({ sessionId, configId, value }),
          ),
        );
      } catch (error) {
        return toAcpHttpError(error);
      }
    }
    case "acp:sessionCancel": {
      if (!sessionId) return invalid("missing_session_id");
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
    case "acp:sessionPermission": {
      const requestId = strTrim(p, "requestId");
      if (!sessionId || !requestId) return invalid("missing_permission_fields");
      return ok(
        await handle.fetchJson(
          "/api/metis/acp/sessions/permission",
          jsonPostInit(
            compactObj({
              sessionId,
              requestId,
              optionId: strTrim(p, "optionId"),
              cancel: p.cancel === true ? true : undefined,
              rememberSession: p.rememberSession === true ? true : undefined,
            }),
          ),
        ),
      );
    }
    case "acp:sessionElicitation": {
      const requestId = strTrim(p, "requestId");
      const action = parseMetisElicitationAction(p.action);
      if (!sessionId || !requestId || !action) {
        return invalid("missing_elicitation_fields");
      }
      const content = isRecord(p.content) ? p.content : undefined;
      try {
        return ok(
          await handle.fetchJson(
            "/api/metis/acp/sessions/elicitation",
            jsonPostInit(
              compactObj({
                sessionId,
                requestId,
                action,
                content,
              }),
            ),
          ),
        );
      } catch (error) {
        return toAcpHttpError(error);
      }
    }
    case "acp:sessionClose": {
      if (!sessionId) return invalid("missing_session_id");
      try {
        return unwrapWorkspaceHttpResult(
          await handle.fetchJson(
            "/api/metis/acp/sessions/close",
            jsonPostInit({ sessionId }),
          ),
        );
      } catch (error) {
        return toAcpHttpError(error);
      }
    }
    case "acp:sessionArchive": {
      if (!sessionId) return invalid("missing_session_id");
      try {
        return unwrapWorkspaceHttpResult(
          await handle.fetchJson(
            "/api/metis/acp/sessions/archive",
            jsonPostInit(
              compactObj({
                sessionId,
                force: typeof p.force === "boolean" ? p.force : undefined,
              }),
            ),
          ),
        );
      } catch (error) {
        return toAcpHttpError(error);
      }
    }
    case "acp:sessionRestore": {
      if (!sessionId) return invalid("missing_session_id");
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
    case "acp:sessionDelete": {
      if (!sessionId) return invalid("missing_session_id");
      try {
        return unwrapWorkspaceHttpResult(
          await handle.fetchJson(
            "/api/metis/acp/sessions/delete",
            jsonPostInit(
              compactObj({
                sessionId,
                force: typeof p.force === "boolean" ? p.force : undefined,
              }),
            ),
          ),
        );
      } catch (error) {
        return toAcpHttpError(error);
      }
    }
    default:
      return undefined;
  }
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
      if (!sessionId || !provider || !model)
        return invalid("missing_model_select_fields");
      if (!sessionId.startsWith("draft:")) {
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.setSessionConfig({
              sessionId,
              provider,
              model,
              ...(reasoningEffort ? { reasoningEffort } : {}),
            }),
          );
        } catch (error) {
          if (!isRuntimeRouteNotFound(error)) {
            return toAcpHttpError(error);
          }
          if (sessionId.startsWith("acp-")) {
            return await selectAcpModelLegacy(
              handle,
              sessionId,
              model,
              reasoningEffort,
            );
          }
        }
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
      const hasLiveDshSession = Boolean(
        sessionId &&
          !sessionId.startsWith("draft:") &&
          !sessionId.startsWith("acp-"),
      );
      const useHttpDirectly = Boolean(explicitCwd) || !hasLiveDshSession;
      if (useHttpDirectly) {
        const cwd = await resolveWorkspaceCwd(handle, sessionId, explicitCwd);
        if (!cwd) return invalid("missing_workspace_cwd");
        try {
          return ok(await fetchWorkspaceFilesViaHttp(handle, cwd, dir));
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
          return ok(await fetchWorkspaceFilesViaHttp(handle, cwd, dir));
        } catch (httpError) {
          return toWorkspaceHttpError(httpError);
        }
      }
    }
    case "workspace:readFile": {
      const filePath = strTrim(p, "path");
      if (!filePath) return invalid("missing_path");
      const rawOffset = finiteNum(p, "offset");
      const rawLimit = finiteNum(p, "limit");
      const startLine = finiteNum(p, "startLine");
      const endLine = finiteNum(p, "endLine");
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
      };
      const explicitCwd = strTrim(p, "cwd");
      const hasLiveDshSession = Boolean(
        sessionId &&
          !sessionId.startsWith("draft:") &&
          !sessionId.startsWith("acp-"),
      );
      const useHttpDirectly = Boolean(explicitCwd) || !hasLiveDshSession;
      if (useHttpDirectly) {
        const cwd = await resolveWorkspaceCwd(handle, sessionId, explicitCwd);
        if (!cwd) return invalid("missing_workspace_cwd");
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
    const acpRes = await dispatchAcp(handle, method, p, sessionId);
    if (acpRes !== undefined) return acpRes;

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
        return ok({
          items: Array.isArray(base.items) ? base.items : [],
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
        return ok(
          await handle.invoke("session", "list", [cursor ? { cursor } : {}]),
        );
      }
      case "sessions:create": {
        const workspaceId = strTrim(p, "workspaceId");
        const cwd = workspaceId ? undefined : strTrim(p, "cwd");
        const req = compactObj({
          workspaceId,
          cwd,
          sessionId,
          agentPreset: strTrim(p, "agentPreset"),
        });
        return ok(await handle.invoke("session", "create", [req]));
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
            if (sessionId.startsWith("acp-")) {
              return (
                (await dispatchAcp(
                  handle,
                  "acp:sessionArchive",
                  {
                    ...p,
                    ...(stopActivity !== undefined
                      ? { force: stopActivity }
                      : {}),
                  },
                  sessionId,
                )) ?? toAcpHttpError(error)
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
            if (sessionId.startsWith("acp-")) {
              return (
                (await dispatchAcp(
                  handle,
                  "acp:sessionRestore",
                  p,
                  sessionId,
                )) ?? toAcpHttpError(error)
              );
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
            if (sessionId.startsWith("acp-")) {
              return (
                (await dispatchAcp(
                  handle,
                  "acp:sessionDelete",
                  p,
                  sessionId,
                )) ?? toAcpHttpError(error)
              );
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
        const itemId = strTrim(p, "itemId");
        const action = isRecord(p.action) ? p.action : null;
        const kind = action ? strTrim(action, "kind") : undefined;
        if (
          !sessionId ||
          !itemId ||
          !action ||
          (kind !== "remove" && kind !== "steer" && kind !== "edit")
        ) {
          return invalid("missing_update_queue_fields");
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
            return sessionId.startsWith("acp-")
              ? setAcpPermissionMode(handle, sessionId, mode)
              : setDshPermissionMode(handle, sessionId, mode);
          }
          return toAcpHttpError(error);
        }
      }
      case "sessions:attachment": {
        const rawAtt = isRecord(p.attachment) ? p.attachment : undefined;
        const attachmentId = rawAtt
          ? strTrim(rawAtt, "attachmentId")
          : undefined;
        const mediaType = rawAtt ? strTrim(rawAtt, "mediaType") : undefined;
        const bytes = rawAtt ? finiteNum(rawAtt, "bytes") : undefined;
        const width = rawAtt ? finiteNum(rawAtt, "width") : undefined;
        const height = rawAtt ? finiteNum(rawAtt, "height") : undefined;
        const engine = strTrim(p, "engine");
        const isAcpAttachment =
          engine === "acp" ||
          (engine !== "dsh" &&
            Boolean(
              sessionId &&
                (sessionId.startsWith("acp:") || sessionId.startsWith("acp-")),
            ));
        if (isAcpAttachment) {
          if (!sessionId || !attachmentId) {
            return invalid("missing_attachment_fields");
          }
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
                    mediaType,
                    bytes,
                    width,
                    height,
                    name: rawAtt ? strTrim(rawAtt, "name") : undefined,
                  });
              return ok({ attachment: resAtt, data: res.data });
            }
            return ok(res);
          } catch (error) {
            return toAcpHttpError(error);
          }
        }
        if (
          !sessionId ||
          !rawAtt ||
          !attachmentId ||
          !mediaType ||
          bytes === undefined ||
          width === undefined ||
          height === undefined
        ) {
          return invalid("missing_attachment_fields");
        }
        const normalizedMediaType = mediaType.toLowerCase();
        if (!ALLOWED_RASTER_IMAGE_MEDIA_TYPES.has(normalizedMediaType)) {
          return invalid("unsupported_attachment_media_type");
        }
        const rawOrig = isRecord(rawAtt.originalDimensions)
          ? rawAtt.originalDimensions
          : undefined;
        const origW = rawOrig ? finiteNum(rawOrig, "width") : undefined;
        const origH = rawOrig ? finiteNum(rawOrig, "height") : undefined;
        const attachment = compactObj({
          attachmentId,
          mediaType: normalizedMediaType,
          bytes,
          width,
          height,
          name: strTrim(rawAtt, "name"),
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
      case "runtime:sessionEvents": {
        if (!sessionId) return invalid("missing_session_id");
        const sinceSeq = parseIntOpt(p.sinceSeq);
        const limit = parseIntOpt(p.limit);
        try {
          const runtimeClient = createHandleRuntimeClient(handle);
          return ok(
            await runtimeClient.getSessionEvents({
              sessionId,
              ...(sinceSeq !== undefined ? { sinceSeq } : {}),
              ...(limit !== undefined && limit > 0 ? { limit } : {}),
            }),
          );
        } catch (error) {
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
              return (
                (await dispatchAcp(
                  handle,
                  "acp:sessionConfig",
                  { sessionId, configId, value },
                  sessionId,
                )) ?? toAcpHttpError(error)
              );
            }
            if (sessionId.startsWith("acp-") && model) {
              return await selectAcpModelLegacy(
                handle,
                sessionId,
                model,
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
            return (
              (await dispatchAcp(
                handle,
                "acp:sessionElicitation",
                compactObj({
                  sessionId,
                  requestId,
                  action: fallbackAction,
                  content: fallbackContent,
                }),
                sessionId,
              )) ?? toAcpHttpError(error)
            );
          }
          return toAcpHttpError(error);
        }
      }
      case "sessions:fork": {
        if (!sessionId) return invalid("missing_session_id");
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
            if (sessionId.startsWith("acp-")) {
              return (
                (await dispatchAcp(
                  handle,
                  "acp:sessionCancel",
                  p,
                  sessionId,
                )) ?? toAcpHttpError(error)
              );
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
        const req = compactObj({
          address: buildSessionAddress(
            sessionId,
            normalizeSubagentRef(p.subagent),
          ),
          beforeSeq: parseIntOpt(p.beforeSeq) ?? parseIntOpt(p.cursor),
          throughSeq: parseIntOpt(p.throughSeq),
          maxMessages: finiteNum(p, "limit"),
        });
        return ok(await handle.invoke("session", "events", [req]));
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
        const content = buildPromptContent(rawText ?? "", p.attachments);
        const hasAttachments = content.some(
          (part) => isRecord(part) && part.type !== "text",
        );
        if (!sessionId || (rawText === undefined && !hasAttachments))
          return invalid("missing_session_or_text");
        if (p.isSubagent === true) {
          if (p.subagentMode === "one-shot") {
            return {
              ok: false,
              error: "该子代理为一次性任务，仅支持只读查看",
              code: "SUBAGENT_NOT_RESUMABLE",
            };
          }
          const req = compactObj({
            requestId: strTrim(p, "requestId") ?? nextId(),
            childSessionId: sessionId,
            delivery: method === "chat:steer" ? "steer" : "queue",
            content,
            clientTimeZone: strTrim(p, "clientTimeZone"),
          });
          return ok(await handle.invoke("subagents", "prompt", [req]));
        }
        const req = compactObj({
          requestId: strTrim(p, "requestId") ?? nextId(),
          sessionId,
          mode: method === "chat:steer" ? "steer" : "queue",
          content,
          clientTimeZone: strTrim(p, "clientTimeZone"),
        });
        return ok(await handle.invoke("session", "prompt", [req]));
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
        const approvalId = strTrim(p, "approvalId") ?? strTrim(p, "callId");
        const decision = strTrim(p, "decision");
        return !approvalId || !decision
          ? invalid("missing_approval_fields")
          : waterfalls.respondApproval(approvalId, decision);
      }
      case "attention:respondQuestion": {
        const questionId = strTrim(p, "questionId") ?? strTrim(p, "callId");
        return !sessionId || !questionId
          ? invalid("missing_question_fields")
          : await waterfalls.respondQuestion(
              handle,
              sessionId,
              questionId,
              p.answer,
            );
      }
      case "terminal:open": {
        const id = strTrim(p, "terminalId") ?? strTrim(p, "id") ?? nextId();
        return await streams.openTerminal(
          handle,
          sessionId ?? "",
          id,
          finiteNum(p, "cols") ?? 80,
          finiteNum(p, "rows") ?? 24,
          strTrim(p, "shellPath"),
          strTrim(p, "title"),
        );
      }
      case "terminal:list":
        return ok(await handle.invoke("terminal", "list", [sessionId ?? ""]));
      case "terminal:attach": {
        const terminalId = strTrim(p, "terminalId");
        return !terminalId
          ? invalid("missing_terminal_id")
          : streams.attachTerminal(
              handle,
              sessionId ?? "",
              terminalId,
              finiteNum(p, "cols"),
              finiteNum(p, "rows"),
            );
      }
      case "terminal:retain": {
        const terminalId = strTrim(p, "terminalId");
        return !terminalId || typeof p.retained !== "boolean"
          ? invalid("missing_terminal_retain_fields")
          : streams.retainTerminal(
              handle,
              sessionId ?? "",
              terminalId,
              p.retained,
            );
      }
      case "terminal:shells":
        return ok(await handle.invoke("terminal", "shells", [sessionId ?? ""]));
      case "terminal:rename": {
        const terminalId = strTrim(p, "terminalId");
        const title = strTrim(p, "title");
        return !terminalId || !title
          ? invalid("missing_terminal_rename_fields")
          : ok(
              await handle.invoke("terminal", "rename", [
                sessionId ?? "",
                terminalId,
                title,
              ]),
            );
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
        return !terminalId
          ? invalid("missing_terminal_id")
          : await streams.closeTerminal(handle, sessionId, terminalId);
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
