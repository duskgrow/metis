import { isMetisWorkSidecarPath } from "@metis/dsh-adapter";
import {
  parseHostEngineAuthState,
  parseHostPermissionDecision,
  parseHostPermissionMode,
  parseHostPromptDeliveryMode,
  parseHostSessionConfigOptionType,
  parseHostSessionState,
  parseHostSessionSubagentSource,
  parseMetisCompactionStatus,
  parseMetisElicitationAction,
  parseMetisNoticeSeverity,
  parseMetisPlanEntryPriority,
  parseMetisPlanEntryStatus,
  parseMetisPromptContentParts,
  parseMetisQuestionMode,
  parseMetisSessionArtifactKind,
  parseMetisSessionArtifactSource,
  parseQuotaErrorCode,
  parseQuotaMeterStatus,
  parseQuotaPoolState,
  parseQuotaSnapshotStatus,
  parseQuotaSourceKind,
  sanitizeExternalElicitationUrl,
  type HostElicitationFieldSchema,
  type HostElicitationFormSchema,
  type HostEngineAuthAccount,
  type HostEngineAuthMethod,
  type HostEngineAuthStatus,
  type HostPendingPermissionSummary,
  type HostPendingQuestion,
  type HostPermissionDecision,
  type HostPermissionMode,
  type HostQuotasResponse,
  type HostRuntimeCapabilities,
  type HostSessionConfigOption,
  type HostSessionConfigOptionChoice,
  type HostSessionEventsEngineSummary,
  type HostSessionEventsResponse,
  type HostSessionSubagentMode,
  type HostSessionSummary,
  type HostSessionTelemetrySummary,
  type HostSessionUsageSummary,
  type HostSubagentChildSummary,
  type HostSubagentTimingSummary,
  type MetisMessageAttachment,
  type MetisPermissionRequestOption,
  type MetisPlanEntry,
  type MetisPlanSnapshot,
  type MetisPromptAttachment,
  type MetisPromptResourceLink,
  type MetisSessionArtifact,
  type MetisSessionEvent,
  type MetisSessionEventBase,
  type MetisTurnTelemetry,
  type ProviderQuotaSnapshot,
  type QuotaMeter,
  type QuotaPool,
  type QuotaSnapshotStatus,
  type SlashCommandDescriptor,
  type WorkLensKind,
  type WorkStatus,
} from "@metis/protocol";
import type { HostSessionOrigin } from "@metis/protocol/runtime";
import type {
  IpcResult,
  WorkAutopilotIpcResponse,
  WorkBridgeIpcResponse,
  WorkCoordinatorIpcResponse,
  WorkDigestIpcResponse,
  WorkEventsIpcResponse,
  WorkGraphIpcResponse,
  WorkLensIpcResponse,
  WorkListIpcResponse,
  WorkPacksIpcResponse,
  WorkRecallIpcResponse,
  WorkSidecarEventsIpcResponse,
  WorkSidecarThreadsIpcResponse,
  WorkStreamIpcResponse,
} from "./ipc-contract.js";
import {
  ALLOWED_RASTER_IMAGE_MEDIA_TYPES,
  MAX_PROMPT_ATTACHMENTS,
  finiteNum,
  isRecord,
  parseIntOpt,
  strTrim,
} from "./node-rpc-helpers.js";

const LEGACY_DSH_CAPABILITIES: HostRuntimeCapabilities = {
  supportsQueue: true,
  supportsSteer: true,
  supportsFork: true,
  supportsCursorFork: true,
  supportsRewind: false,
  supportsDelete: false,
  supportsResume: true,
  supportsQuestions: true,
  supportsPermissionModes: true,
  supportsTurnDiff: true,
  supportsSubagentCancel: true,
  supportsCompact: true,
  imageInput: true,
  fileUpload: true,
};

const LEGACY_ACP_CAPABILITIES: HostRuntimeCapabilities = {
  supportsQueue: false,
  supportsSteer: false,
  supportsFork: false,
  supportsDelete: true,
  supportsResume: true,
  supportsQuestions: false,
  supportsPermissionModes: true,
  supportsTurnDiff: false,
  supportsSubagentCancel: true,
  supportsCompact: false,
  imageInput: true,
  fileUpload: false,
};

function mergeLegacyRuntimeCapabilities(
  base: HostRuntimeCapabilities,
  raw: unknown,
): HostRuntimeCapabilities {
  if (!isRecord(raw)) return base;
  return {
    supportsQueue:
      typeof raw.supportsQueue === "boolean"
        ? raw.supportsQueue
        : base.supportsQueue,
    supportsSteer:
      typeof raw.supportsSteer === "boolean"
        ? raw.supportsSteer
        : base.supportsSteer,
    supportsFork:
      typeof raw.supportsFork === "boolean"
        ? raw.supportsFork
        : base.supportsFork,
    supportsDelete:
      typeof raw.supportsDelete === "boolean"
        ? raw.supportsDelete
        : base.supportsDelete,
    supportsResume:
      typeof raw.supportsResume === "boolean"
        ? raw.supportsResume
        : base.supportsResume,
    supportsQuestions:
      typeof raw.supportsQuestions === "boolean"
        ? raw.supportsQuestions
        : base.supportsQuestions,
    supportsPermissionModes:
      typeof raw.supportsPermissionModes === "boolean"
        ? raw.supportsPermissionModes
        : base.supportsPermissionModes,
    supportsTurnDiff:
      typeof raw.supportsTurnDiff === "boolean"
        ? raw.supportsTurnDiff
        : base.supportsTurnDiff,
    supportsSubagentCancel:
      typeof raw.supportsSubagentCancel === "boolean"
        ? raw.supportsSubagentCancel
        : base.supportsSubagentCancel,
    supportsCompact:
      typeof raw.supportsCompact === "boolean"
        ? raw.supportsCompact
        : base.supportsCompact,
    ...(typeof raw.imageInput === "boolean"
      ? { imageInput: raw.imageInput }
      : base.imageInput !== undefined
        ? { imageInput: base.imageInput }
        : {}),
    ...(typeof raw.fileUpload === "boolean"
      ? { fileUpload: raw.fileUpload }
      : base.fileUpload !== undefined
        ? { fileUpload: base.fileUpload }
        : {}),
    ...(typeof raw.supportsRewind === "boolean"
      ? { supportsRewind: raw.supportsRewind }
      : {}),
    ...(typeof raw.supportsCursorFork === "boolean"
      ? { supportsCursorFork: raw.supportsCursorFork }
      : {}),
    ...(typeof raw.rewindsFiles === "boolean"
      ? { rewindsFiles: raw.rewindsFiles }
      : {}),
    ...(typeof raw.supportsAuthStatus === "boolean"
      ? { supportsAuthStatus: raw.supportsAuthStatus }
      : {}),
    ...(typeof raw.supportsLogout === "boolean"
      ? { supportsLogout: raw.supportsLogout }
      : {}),
    ...(typeof raw.supportsSessionOptions === "boolean"
      ? { supportsSessionOptions: raw.supportsSessionOptions }
      : {}),
    ...(typeof raw.supportsAdditionalDirectories === "boolean"
      ? { supportsAdditionalDirectories: raw.supportsAdditionalDirectories }
      : {}),
    ...(typeof raw.supportsStdioMcp === "boolean"
      ? { supportsStdioMcp: raw.supportsStdioMcp }
      : {}),
    ...(typeof raw.supportsHttpMcp === "boolean"
      ? { supportsHttpMcp: raw.supportsHttpMcp }
      : {}),
  };
}

function normalizeLegacyEngineAuthStatus(
  raw: unknown,
  fallbackEngineId?: string,
): HostEngineAuthStatus | undefined {
  if (!isRecord(raw)) return undefined;
  const engineId = strTrim(raw, "engineId") ?? fallbackEngineId;
  if (!engineId) return undefined;
  const supported = typeof raw.supported === "boolean" ? raw.supported : true;
  const state = parseHostEngineAuthState(raw.state) ?? "unknown";
  const accounts: HostEngineAuthAccount[] = [];
  if (Array.isArray(raw.accounts)) {
    for (const item of raw.accounts) {
      if (!isRecord(item)) continue;
      const id = strTrim(item, "id");
      const email = strTrim(item, "email");
      const label = strTrim(item, "label") ?? email ?? id;
      if (!label) continue;
      const plan = strTrim(item, "plan");
      const active =
        typeof item.active === "boolean" ? item.active : undefined;
      accounts.push({
        ...(id ? { id } : {}),
        label,
        ...(email ? { email } : {}),
        ...(plan ? { plan } : {}),
        ...(active !== undefined ? { active } : {}),
      });
    }
  }
  const authMethods: HostEngineAuthMethod[] = [];
  if (Array.isArray(raw.authMethods)) {
    for (const item of raw.authMethods) {
      if (!isRecord(item)) continue;
      const id = strTrim(item, "id");
      if (!id) continue;
      const name = strTrim(item, "name") ?? id;
      const description = strTrim(item, "description");
      const type = strTrim(item, "type");
      const args = Array.isArray(item.args)
        ? item.args.filter((v): v is string => typeof v === "string")
        : undefined;
      authMethods.push({
        id,
        name,
        ...(description ? { description } : {}),
        ...(type ? { type } : {}),
        ...(args && args.length > 0 ? { args } : {}),
      });
    }
  }
  const checkedAtMs = finiteNum(raw, "checkedAtMs") ?? 0;
  const errorMessage = strTrim(raw, "errorMessage");
  return {
    engineId,
    supported,
    state,
    accounts,
    authMethods,
    checkedAtMs,
    ...(errorMessage ? { errorMessage } : {}),
  };
}

const VALID_SUBAGENT_MODES: ReadonlySet<string> =
  new Set<HostSessionSubagentMode>([
    "one-shot",
    "continuable",
    "external",
    "unknown",
  ]);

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

function nonNegInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

function parseSubagentMode(raw: unknown): HostSessionSubagentMode | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  return VALID_SUBAGENT_MODES.has(normalized)
    ? (normalized as HostSessionSubagentMode)
    : undefined;
}

function mapDshPresetToPermissionMode(
  preset: string | undefined,
): HostPermissionMode | undefined {
  switch (preset?.trim().toLowerCase()) {
    case "plan":
    case "read-only":
      return "plan";
    case "default":
    case "workspace-write":
      return "default";
    case "auto-edit":
      return "auto-edit";
    case "full-access":
    case "danger-full-access":
      return "full-access";
    default:
      return undefined;
  }
}

function mapAcpStateToHostState(
  rawState: string | undefined,
  archived: boolean,
  hasPendingPermissions: boolean,
  hasPendingQuestions = false,
): HostSessionSummary["state"] {
  if (archived) return "archived";
  if (hasPendingPermissions) return "approval";
  if (hasPendingQuestions) return "question";
  switch (rawState?.trim().toLowerCase()) {
    case "running":
    case "active":
    case "busy":
    case "streaming":
      return "running";
    case "requires_action":
    case "waiting_permission":
    case "approval":
      return "approval";
    case "waiting_elicitation":
    case "question":
      return "question";
    case "archived":
      return "archived";
    case "error":
    case "failed":
      return "error";
    default:
      return "idle";
  }
}

export function mapToHostPermissionDecision(
  decision: string,
  rememberSession?: boolean,
): HostPermissionDecision | undefined {
  const canonical = parseHostPermissionDecision(decision);
  if (canonical) {
    if (canonical === "allow_once" && rememberSession === true) {
      return "allow_session";
    }
    return canonical;
  }
  switch (decision.trim().toLowerCase()) {
    case "allow":
    case "approve":
    case "allowed-once":
      return rememberSession === true ? "allow_session" : "allow_once";
    case "always":
      return "allow_session";
    case "deny":
    case "rejected":
      return "reject";
    case "cancelled":
      return "cancel";
    default:
      return undefined;
  }
}

export function sanitizeUnifiedPromptAttachments(
  raw: unknown,
): MetisPromptAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: MetisPromptAttachment[] = [];
  for (const item of raw) {
    if (out.length >= MAX_PROMPT_ATTACHMENTS) break;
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
      out.push({
        type: "image",
        mediaType,
        data,
        ...(name ? { name } : {}),
      });
    } else if (item.type === "file") {
      const receiptId = strTrim(item, "receiptId");
      const data =
        typeof item.data === "string" && item.data.length > 0
          ? item.data
          : undefined;
      if (!receiptId && !data) continue;
      const name = strTrim(item, "name");
      const mediaType = strTrim(item, "mediaType");
      out.push({
        type: "file",
        ...(receiptId ? { receiptId } : {}),
        ...(name ? { name } : {}),
        ...(mediaType ? { mediaType } : {}),
        ...(data ? { data } : {}),
      });
    }
  }
  return out;
}

export function sanitizePromptResourceLinks(
  raw: unknown,
): MetisPromptResourceLink[] {
  if (!Array.isArray(raw)) return [];
  const out: MetisPromptResourceLink[] = [];
  for (const item of raw) {
    if (out.length >= MAX_PROMPT_ATTACHMENTS) break;
    if (!isRecord(item)) continue;
    const uri = strTrim(item, "uri");
    if (!uri) continue;
    const name = strTrim(item, "name");
    const mediaType = strTrim(item, "mediaType") ?? strTrim(item, "mimeType");
    out.push({
      uri,
      ...(name ? { name } : {}),
      ...(mediaType ? { mediaType } : {}),
    });
  }
  return out;
}

function isAcpTextCompatibleMime(mediaType: string | undefined): boolean {
  if (!mediaType) return false;
  const base = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    base.startsWith("text/") ||
    base === "application/json" ||
    base === "application/xml"
  );
}

export function buildLegacyAcpPromptBlocks(
  text: string,
  attachments: readonly MetisPromptAttachment[],
  resourceLinks: readonly MetisPromptResourceLink[],
): Record<string, unknown>[] | undefined {
  if (attachments.length === 0 && resourceLinks.length === 0) {
    return undefined;
  }
  const extraBlocks: Record<string, unknown>[] = [];
  for (const att of attachments) {
    if (att.type === "image") {
      extraBlocks.push({
        type: "image",
        mimeType: att.mediaType,
        data: att.data,
        ...(att.name ? { name: att.name } : {}),
      });
    } else if (
      att.type === "file" &&
      typeof att.data === "string" &&
      att.data.length > 0 &&
      isAcpTextCompatibleMime(att.mediaType)
    ) {
      try {
        const decodedText = new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.from(att.data, "base64"),
        );
        const fileName = att.name?.trim() || "file.txt";
        extraBlocks.push({
          type: "resource",
          resource: {
            uri: `file:///uploaded/${encodeURIComponent(fileName)}`,
            mimeType: att.mediaType ?? "text/plain",
            text: decodedText,
          },
        });
      } catch {
        // Ignore undecodable binary files in legacy fallback.
      }
    }
  }
  for (const link of resourceLinks) {
    extraBlocks.push({
      type: "resource_link",
      uri: link.uri,
      ...(link.name ? { name: link.name } : {}),
      ...(link.mediaType ? { mimeType: link.mediaType } : {}),
    });
  }
  if (extraBlocks.length === 0) return undefined;
  return text.trim().length > 0
    ? [{ type: "text", text }, ...extraBlocks]
    : extraBlocks;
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

export function convertLegacyAcpQuotaSnapshot(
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
  const rawStatus = rawQuota
    ? parseQuotaSnapshotStatus(rawQuota.status)
    : undefined;
  const status: QuotaSnapshotStatus =
    rawStatus ??
    (engineStatus === "auth_required"
      ? "auth_required"
      : engineStatus === "ineligible"
        ? "ineligible"
        : rawQuota
          ? "ok"
          : "unavailable");

  const capturedAtMs = rawQuota
    ? finiteNum(rawQuota, "capturedAtMs")
    : undefined;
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
      ? {
          id: tierId,
          name: tierName,
          ...(tierUpgrade ? { upgradeUri: tierUpgrade } : {}),
        }
      : undefined;

  const errorCode =
    status !== "ok"
      ? ((rawQuota ? parseQuotaErrorCode(rawQuota.errorCode) : undefined) ??
        (status === "auth_required"
          ? "AUTH_REQUIRED"
          : status === "ineligible"
            ? "INELIGIBLE"
            : undefined))
      : undefined;
  const errorMessage =
    status !== "ok"
      ? ((rawQuota ? strTrim(rawQuota, "errorMessage") : undefined) ??
        (engine ? strTrim(engine, "reason") : undefined))
      : undefined;
  const verificationUrl =
    status !== "ok"
      ? ((rawQuota ? safeHttpsUrl(rawQuota.verificationUrl) : undefined) ??
        (engine ? safeHttpsUrl(engine.verificationUrl) : undefined))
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

export function legacyAcpEnginesToQuotasResponse(
  raw: unknown,
): HostQuotasResponse {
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

export function legacyAcpQuotaRefreshToResponse(
  raw: unknown,
): HostQuotasResponse {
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

function normalizePermissionOptions(
  raw: unknown,
): MetisPermissionRequestOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: MetisPermissionRequestOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const optionId = strTrim(item, "optionId") ?? strTrim(item, "id");
    const label =
      strTrim(item, "label") ?? strTrim(item, "name") ?? optionId;
    if (!optionId || !label) continue;
    const kind = strTrim(item, "kind");
    out.push({ optionId, label, ...(kind ? { kind } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

function normalizePendingPermissions(
  raw: unknown,
): HostPendingPermissionSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: HostPendingPermissionSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const requestId = strTrim(item, "requestId") ?? strTrim(item, "id");
    if (!requestId) continue;
    const title = strTrim(item, "title");
    const toolName = strTrim(item, "toolName") ?? title ?? "tool";
    const callId = strTrim(item, "callId") ?? strTrim(item, "toolCallId");
    const reason = strTrim(item, "reason");
    const command = typeof item.command === "string" ? item.command : undefined;
    const options = normalizePermissionOptions(item.options);
    const createdAtMs = finiteNum(item, "createdAtMs");
    out.push({
      requestId,
      toolName,
      ...(callId ? { callId } : {}),
      ...(title ? { title } : {}),
      ...(reason ? { reason } : {}),
      ...(command !== undefined ? { command } : {}),
      ...(item.rawInput !== undefined ? { rawInput: item.rawInput } : {}),
      ...(options ? { options } : {}),
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    });
  }
  return out;
}

function normalizeConfigOptions(
  raw: unknown,
): HostSessionConfigOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: HostSessionConfigOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = strTrim(item, "id");
    if (!id) continue;
    const name = strTrim(item, "name") ?? id;
    const description = strTrim(item, "description");
    const category = strTrim(item, "category");
    const currentValue =
      typeof item.currentValue === "boolean"
        ? item.currentValue
        : (strTrim(item, "currentValue") ?? "");
    const defaultValue =
      typeof item.defaultValue === "boolean"
        ? item.defaultValue
        : strTrim(item, "defaultValue");
    const type =
      parseHostSessionConfigOptionType(item.type) ??
      (typeof currentValue === "boolean" ? "boolean" : "select");
    let options: HostSessionConfigOptionChoice[] | undefined;
    if (Array.isArray(item.options)) {
      const choices: HostSessionConfigOptionChoice[] = [];
      for (const c of item.options) {
        if (!isRecord(c)) continue;
        if (Array.isArray(c.options)) {
          const groupLabel = strTrim(c, "name") ?? strTrim(c, "group");
          for (const sub of c.options) {
            if (!isRecord(sub)) continue;
            const subVal = strTrim(sub, "value") ?? strTrim(sub, "id");
            if (!subVal) continue;
            const subName =
              strTrim(sub, "name") ?? strTrim(sub, "label") ?? subVal;
            const subDesc = strTrim(sub, "description");
            choices.push({
              value: subVal,
              name: subName,
              ...(subDesc ? { description: subDesc } : {}),
              ...(groupLabel ? { group: groupLabel } : {}),
            });
          }
          continue;
        }
        const val = strTrim(c, "value") ?? strTrim(c, "id");
        if (!val) continue;
        const choiceName = strTrim(c, "name") ?? strTrim(c, "label") ?? val;
        const choiceDesc = strTrim(c, "description");
        const group = strTrim(c, "group");
        choices.push({
          value: val,
          name: choiceName,
          ...(choiceDesc ? { description: choiceDesc } : {}),
          ...(group ? { group } : {}),
        });
      }
      options = choices;
    }
    out.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(category ? { category } : {}),
      type,
      currentValue,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(options ? { options } : {}),
    });
  }
  return out;
}

function normalizePlanEntries(rawEntries: unknown): MetisPlanEntry[] {
  if (!Array.isArray(rawEntries)) return [];
  const out: MetisPlanEntry[] = [];
  for (const item of rawEntries) {
    if (!isRecord(item)) continue;
    const content =
      strTrim(item, "content") ??
      strTrim(item, "title") ??
      strTrim(item, "text");
    if (!content) continue;
    const id = strTrim(item, "id");
    const status = parseMetisPlanEntryStatus(item.status) ?? "pending";
    const priority = parseMetisPlanEntryPriority(item.priority);
    out.push({
      ...(id ? { id } : {}),
      content,
      ...(priority ? { priority } : {}),
      status,
    });
  }
  return out;
}

function normalizeLegacyPlanSnapshot(
  raw: unknown,
): MetisPlanSnapshot | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  if (raw.removed === true) return null;
  const entries = normalizePlanEntries(raw.entries);
  if (entries.length === 0) return null;
  const planId = strTrim(raw, "planId");
  const title = strTrim(raw, "title");
  const updatedAtMs = finiteNum(raw, "updatedAtMs");
  return {
    ...(planId ? { planId } : {}),
    ...(title ? { title } : {}),
    entries,
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  };
}

function normalizeLegacyElicitationFieldSchema(
  raw: unknown,
): HostElicitationFieldSchema | undefined {
  if (!isRecord(raw)) return undefined;
  const rawType = strTrim(raw, "type")?.toLowerCase();
  const type: HostElicitationFieldSchema["type"] =
    rawType === "string" ||
    rawType === "number" ||
    rawType === "integer" ||
    rawType === "boolean" ||
    rawType === "array"
      ? rawType
      : "string";
  const title = strTrim(raw, "title");
  const description = strTrim(raw, "description");
  const format = strTrim(raw, "format");
  const enumVals = Array.isArray(raw.enum)
    ? raw.enum.filter((v): v is string => typeof v === "string")
    : undefined;
  const enumNames = Array.isArray(raw.enumNames)
    ? raw.enumNames.filter((v): v is string => typeof v === "string")
    : undefined;
  const minLength = finiteNum(raw, "minLength");
  const maxLength = finiteNum(raw, "maxLength");
  const minimum = finiteNum(raw, "minimum");
  const maximum = finiteNum(raw, "maximum");
  const defaultVal =
    typeof raw.default === "string" ||
    typeof raw.default === "number" ||
    typeof raw.default === "boolean"
      ? raw.default
      : Array.isArray(raw.default)
        ? raw.default.filter((v): v is string => typeof v === "string")
        : undefined;
  let items: HostElicitationFieldSchema["items"];
  if (isRecord(raw.items)) {
    const itemEnum = Array.isArray(raw.items.enum)
      ? raw.items.enum.filter((v): v is string => typeof v === "string")
      : undefined;
    const itemEnumNames = Array.isArray(raw.items.enumNames)
      ? raw.items.enumNames.filter((v): v is string => typeof v === "string")
      : undefined;
    items = {
      ...(raw.items.type === "string" ? { type: "string" as const } : {}),
      ...(itemEnum && itemEnum.length > 0 ? { enum: itemEnum } : {}),
      ...(itemEnumNames && itemEnumNames.length > 0
        ? { enumNames: itemEnumNames }
        : {}),
    };
  }
  return {
    type,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(format ? { format } : {}),
    ...(enumVals && enumVals.length > 0 ? { enum: enumVals } : {}),
    ...(enumNames && enumNames.length > 0 ? { enumNames } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...(defaultVal !== undefined ? { default: defaultVal } : {}),
    ...(items ? { items } : {}),
  };
}

function normalizeLegacyElicitationFormSchema(
  raw: unknown,
): HostElicitationFormSchema | undefined {
  if (!isRecord(raw) || !isRecord(raw.properties)) return undefined;
  const properties: Record<string, HostElicitationFieldSchema> = {};
  for (const [key, value] of Object.entries(raw.properties)) {
    const field = normalizeLegacyElicitationFieldSchema(value);
    if (field) properties[key] = field;
  }
  const title = strTrim(raw, "title");
  const description = strTrim(raw, "description");
  const required = Array.isArray(raw.required)
    ? raw.required.filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      )
    : undefined;
  return {
    type: "object",
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  };
}

function normalizeLegacyPendingQuestions(
  raw: unknown,
  fallbackSessionId: string,
): HostPendingQuestion[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: HostPendingQuestion[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const requestId =
      strTrim(item, "requestId") ??
      strTrim(item, "elicitationId") ??
      strTrim(item, "id");
    if (!requestId) continue;
    const mode =
      parseMetisQuestionMode(item.mode) ?? (strTrim(item, "url") ? "url" : "form");
    const title = strTrim(item, "title");
    const message = typeof item.message === "string" ? item.message : undefined;
    const prompt = typeof item.prompt === "string" ? item.prompt : message;
    let safeUrl: string | undefined;
    if (typeof item.url === "string" && item.url.trim().length > 0) {
      const check = sanitizeExternalElicitationUrl(item.url);
      if (check.safe && check.url) {
        safeUrl = check.url;
      }
    }
    if (mode === "url" && !safeUrl) continue;
    const schema = normalizeLegacyElicitationFormSchema(item.schema);
    const awaitingExternal =
      typeof item.awaitingExternal === "boolean"
        ? item.awaitingExternal
        : mode === "url"
          ? true
          : undefined;
    const createdAtMs = finiteNum(item, "createdAtMs");
    const source =
      item.source === "dsh" || item.source === "acp" ? item.source : "acp";
    out.push({
      requestId,
      sessionId: strTrim(item, "sessionId") ?? fallbackSessionId,
      mode,
      ...(title ? { title } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(safeUrl ? { url: safeUrl } : {}),
      ...(schema ? { schema } : {}),
      ...(awaitingExternal !== undefined ? { awaitingExternal } : {}),
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      source,
    });
  }
  return out;
}

function sanitizeLegacyActionUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const check = sanitizeExternalElicitationUrl(value);
  return check.safe && check.url ? check.url : undefined;
}

function normalizeLegacyTurnTelemetry(
  raw: unknown,
): MetisTurnTelemetry | undefined {
  if (!isRecord(raw)) return undefined;
  const tokPerSec =
    finiteNum(raw, "tokPerSec") ?? finiteNum(raw, "estimatedTokPerSec");
  const ttftMs = finiteNum(raw, "ttftMs");
  const llmMs = finiteNum(raw, "llmMs");
  const toolMs = finiteNum(raw, "toolMs") ?? finiteNum(raw, "toolDurationMs");
  const totalMs = finiteNum(raw, "totalMs") ?? finiteNum(raw, "durationMs");
  const usageRec = isRecord(raw.usage) ? raw.usage : undefined;
  const outputTokens =
    finiteNum(raw, "outputTokens") ??
    (usageRec ? finiteNum(usageRec, "outputTokens") : undefined);
  const thinkingMs = finiteNum(raw, "thinkingMs");
  if (
    tokPerSec === undefined &&
    ttftMs === undefined &&
    llmMs === undefined &&
    toolMs === undefined &&
    totalMs === undefined &&
    outputTokens === undefined &&
    thinkingMs === undefined
  ) {
    return undefined;
  }
  return {
    ...(tokPerSec !== undefined ? { tokPerSec } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(llmMs !== undefined ? { llmMs } : {}),
    ...(toolMs !== undefined ? { toolMs } : {}),
    ...(totalMs !== undefined ? { totalMs } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thinkingMs !== undefined ? { thinkingMs } : {}),
  };
}

function normalizeUsageSummary(
  raw: unknown,
): HostSessionUsageSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const contextUsedTokens =
    finiteNum(raw, "contextUsedTokens") ?? finiteNum(raw, "contextUsed");
  const contextWindowTokens =
    finiteNum(raw, "contextWindowTokens") ?? finiteNum(raw, "contextWindow");
  const inputTokens =
    finiteNum(raw, "inputTokens") ?? finiteNum(raw, "uncachedInputTokens");
  const outputTokens = finiteNum(raw, "outputTokens");
  const cacheReadTokens =
    finiteNum(raw, "cacheReadTokens") ?? finiteNum(raw, "cachedReadTokens");
  const cacheWriteTokens =
    finiteNum(raw, "cacheWriteTokens") ?? finiteNum(raw, "cachedWriteTokens");
  let cacheHitPct = finiteNum(raw, "cacheHitPct");
  if (
    cacheHitPct === undefined &&
    (cacheReadTokens !== undefined || cacheWriteTokens !== undefined)
  ) {
    const totalIn =
      (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
    cacheHitPct =
      totalIn > 0 ? Math.round(((cacheReadTokens ?? 0) / totalIn) * 100) : 0;
  }
  const thoughtTokens =
    finiteNum(raw, "thoughtTokens") ?? finiteNum(raw, "reasoningTokens");
  const totalTokens = finiteNum(raw, "totalTokens");
  const rawCurrency = strTrim(raw, "costCurrency");
  const costCurrency = rawCurrency ? rawCurrency.toUpperCase() : undefined;
  const rawCostUsd = finiteNum(raw, "costUsd");
  const costUsd =
    rawCostUsd !== undefined &&
    rawCostUsd >= 0 &&
    (costCurrency === undefined || costCurrency === "USD")
      ? rawCostUsd
      : undefined;
  const systemTokens = finiteNum(raw, "systemTokens");
  const toolsTokens = finiteNum(raw, "toolsTokens");
  const messageTokens = finiteNum(raw, "messageTokens");
  if (
    contextUsedTokens === undefined &&
    contextWindowTokens === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    cacheHitPct === undefined &&
    thoughtTokens === undefined &&
    totalTokens === undefined &&
    costUsd === undefined &&
    !costCurrency &&
    systemTokens === undefined &&
    toolsTokens === undefined &&
    messageTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheHitPct !== undefined ? { cacheHitPct } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(costCurrency ? { costCurrency } : {}),
    ...(systemTokens !== undefined ? { systemTokens } : {}),
    ...(toolsTokens !== undefined ? { toolsTokens } : {}),
    ...(messageTokens !== undefined ? { messageTokens } : {}),
  };
}

function normalizeTelemetrySummary(
  raw: unknown,
): HostSessionTelemetrySummary | undefined {
  if (!isRecord(raw)) return undefined;
  const turnId = strTrim(raw, "turnId");
  const startedAtMs = finiteNum(raw, "startedAtMs");
  const completedAtMs = finiteNum(raw, "completedAtMs");
  const tokPerSec =
    finiteNum(raw, "tokPerSec") ?? finiteNum(raw, "estimatedTokPerSec");
  const ttftMs = finiteNum(raw, "ttftMs");
  const llmMs = finiteNum(raw, "llmMs");
  const toolMs = finiteNum(raw, "toolMs") ?? finiteNum(raw, "toolDurationMs");
  const durationMs =
    finiteNum(raw, "durationMs") ?? finiteNum(raw, "totalMs");
  const toolCallCount = finiteNum(raw, "toolCallCount");
  const outputChars = finiteNum(raw, "outputChars");
  const stopReason = strTrim(raw, "stopReason");
  const usage = normalizeUsageSummary(raw.usage);
  if (
    !turnId &&
    startedAtMs === undefined &&
    completedAtMs === undefined &&
    tokPerSec === undefined &&
    ttftMs === undefined &&
    llmMs === undefined &&
    toolMs === undefined &&
    durationMs === undefined &&
    toolCallCount === undefined &&
    outputChars === undefined &&
    !stopReason &&
    !usage
  ) {
    return undefined;
  }
  return {
    ...(turnId ? { turnId } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    ...(tokPerSec !== undefined ? { tokPerSec } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(llmMs !== undefined ? { llmMs } : {}),
    ...(toolMs !== undefined ? { toolMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(toolCallCount !== undefined ? { toolCallCount } : {}),
    ...(outputChars !== undefined ? { outputChars } : {}),
    ...(stopReason ? { stopReason } : {}),
    ...(usage ? { usage } : {}),
  };
}

function normalizeSubagentTiming(
  raw: unknown,
): HostSubagentTimingSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const settledMs = finiteNum(raw, "settledMs");
  let active: { readonly since: number; readonly through: number } | undefined;
  if (isRecord(raw.active)) {
    const since = finiteNum(raw.active, "since");
    const through = finiteNum(raw.active, "through");
    if (since !== undefined && through !== undefined) {
      active = { since, through };
    }
  }
  const lastTurnCompleted =
    typeof raw.lastTurnCompleted === "boolean"
      ? raw.lastTurnCompleted
      : undefined;
  if (
    settledMs === undefined &&
    active === undefined &&
    lastTurnCompleted === undefined
  ) {
    return undefined;
  }
  return {
    settledMs: settledMs ?? 0,
    ...(active ? { active } : {}),
    ...(lastTurnCompleted !== undefined ? { lastTurnCompleted } : {}),
  };
}

function normalizeSubagentChildren(
  raw: unknown,
): HostSubagentChildSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: HostSubagentChildSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = strTrim(item, "id");
    if (!id) continue;
    const createdAt = finiteNum(item, "createdAt");
    const mode = parseSubagentMode(item.mode) ?? "unknown";
    const label = strTrim(item, "label");
    const name = strTrim(item, "name");
    out.push({
      id,
      ...(createdAt !== undefined ? { createdAt } : {}),
      mode,
      ...(label ? { label } : {}),
      ...(name ? { name } : {}),
    });
  }
  return out;
}

function normalizeLegacyAcpCommands(
  raw: unknown,
): SlashCommandDescriptor[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SlashCommandDescriptor[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const rawName = strTrim(item, "name")?.replace(/^\/+/u, "").trim();
    if (!rawName) continue;
    const description =
      typeof item.description === "string" ? item.description.trim() : "";
    const inputRec = isRecord(item.input) ? item.input : undefined;
    const inputHint =
      strTrim(item, "inputHint") ??
      (inputRec ? strTrim(inputRec, "hint") : undefined);
    out.push({
      name: rawName,
      description,
      source: "engine",
      ...(inputHint ? { inputHint } : {}),
      executionKind: "prompt",
    });
  }
  return out;
}

function normalizeLegacySessionArtifact(
  raw: unknown,
  fallbackSessionId: string,
): MetisSessionArtifact | undefined {
  if (!isRecord(raw)) return undefined;
  const id = strTrim(raw, "id");
  const name = strTrim(raw, "name");
  const relativePath = strTrim(raw, "relativePath");
  const mimeType = strTrim(raw, "mimeType");
  const revision = strTrim(raw, "revision");
  const kind = parseMetisSessionArtifactKind(raw.kind);
  const source = parseMetisSessionArtifactSource(raw.source);
  const bytes = nonNegInt(raw.bytes);
  const updatedAtMs = finiteNum(raw, "updatedAtMs");
  if (
    !id ||
    !name ||
    !relativePath ||
    !mimeType ||
    !revision ||
    !kind ||
    !source ||
    bytes === undefined ||
    updatedAtMs === undefined
  ) {
    return undefined;
  }
  const sessionId = strTrim(raw, "sessionId") ?? fallbackSessionId;
  const title = strTrim(raw, "title");
  const summary = strTrim(raw, "summary");
  const artifactType = strTrim(raw, "artifactType");
  return {
    id,
    sessionId,
    name,
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(artifactType ? { artifactType } : {}),
    kind,
    relativePath,
    mimeType,
    bytes,
    updatedAtMs,
    revision,
    source,
  };
}

function normalizeLegacySessionArtifactsList(
  raw: unknown,
  fallbackSessionId: string,
): MetisSessionArtifact[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: MetisSessionArtifact[] = [];
  for (const item of raw) {
    const normalized = normalizeLegacySessionArtifact(item, fallbackSessionId);
    if (normalized) out.push(normalized);
  }
  return out;
}

export function convertLegacyAcpSessionSummary(
  raw: unknown,
): HostSessionSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const sessionId = strTrim(raw, "sessionId") ?? strTrim(raw, "id");
  if (!sessionId) return undefined;

  const rawDriverId = strTrim(raw, "driverId");
  const rawEngineId = strTrim(raw, "engineId");
  const engineId =
    rawEngineId ??
    (rawDriverId
      ? rawDriverId.startsWith("acp:")
        ? rawDriverId
        : `acp:${rawDriverId}`
      : "acp");
  const engineDisplayName =
    strTrim(raw, "engineDisplayName") ?? strTrim(raw, "driverName");
  const cwd = typeof raw.cwd === "string" ? raw.cwd : "";
  const title = strTrim(raw, "title");
  const archived = raw.archived === true;
  const archivedAtMs = finiteNum(raw, "archivedAtMs");
  const cwdExists =
    typeof raw.cwdExists === "boolean" ? raw.cwdExists : undefined;
  const isWorktree =
    typeof raw.isWorktree === "boolean" ? raw.isWorktree : undefined;
  const mainRepoRoot = strTrim(raw, "mainRepoRoot");
  const branch = strTrim(raw, "branch");
  const createdAtMs = finiteNum(raw, "createdAtMs");
  const lastActivityMs = finiteNum(raw, "lastActivityMs");
  const model = strTrim(raw, "model");
  const effort = strTrim(raw, "effort") ?? strTrim(raw, "thoughtLevel");
  const permissionMode = parseHostPermissionMode(raw.permissionMode);
  const lastSeq = nonNegInt(raw.lastSeq);
  const tier =
    strTrim(raw, "tier") ??
    (isRecord(raw.tier) ? strTrim(raw.tier, "name") : undefined);
  const configOptions = normalizeConfigOptions(raw.configOptions);
  const plan = normalizeLegacyPlanSnapshot(raw.plan);
  const availableCommands = normalizeLegacyAcpCommands(raw.availableCommands);
  const pendingPermissions = normalizePendingPermissions(
    raw.pendingPermissions,
  );
  const pendingQuestions = normalizeLegacyPendingQuestions(
    raw.pendingQuestions ?? raw.pendingElicitations,
    sessionId,
  );
  const usage = normalizeUsageSummary(raw.usage);
  const lastTelemetry = normalizeTelemetrySummary(raw.lastTelemetry);
  const roleId = strTrim(raw, "roleId");
  const parentSessionId = strTrim(raw, "parentSessionId");
  const origin: HostSessionOrigin | undefined =
    raw.origin === "subagent"
      ? "subagent"
      : raw.origin === "sidecar" ||
          (!parentSessionId && Boolean(cwd && isMetisWorkSidecarPath(cwd)))
        ? "sidecar"
        : raw.origin === "user"
          ? "user"
          : undefined;
  const subagentMode = parseSubagentMode(raw.subagentMode);
  const subagentSource = parseHostSessionSubagentSource(raw.subagentSource);
  const subagentLabel = strTrim(raw, "subagentLabel");
  const subagentName = strTrim(raw, "subagentName");
  const subagentCanCancel =
    typeof raw.subagentCanCancel === "boolean"
      ? raw.subagentCanCancel
      : undefined;
  const subagentTiming = normalizeSubagentTiming(raw.subagentTiming);
  const subagentChildren = normalizeSubagentChildren(raw.subagentChildren);
  const forkedFromSessionId = strTrim(raw, "forkedFromSessionId");
  const forkedAtSeq = nonNegInt(raw.forkedAtSeq);
  const forkedAtCursorId = strTrim(raw, "forkedAtCursorId");
  const latestCursorId = strTrim(raw, "latestCursorId");
  const normalizeStrList = (value: unknown): string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of value) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out.length > 0 ? out : undefined;
  };
  const additionalDirectories = normalizeStrList(raw.additionalDirectories);
  const mcpServerNames = normalizeStrList(raw.mcpServerNames);
  const artifacts = normalizeLegacySessionArtifactsList(raw.artifacts, sessionId);
  const artifactCount =
    nonNegInt(raw.artifactCount) ??
    (artifacts !== undefined ? artifacts.length : undefined);
  const state = mapAcpStateToHostState(
    strTrim(raw, "state"),
    archived,
    Boolean(pendingPermissions && pendingPermissions.length > 0),
    Boolean(pendingQuestions && pendingQuestions.length > 0),
  );

  return {
    sessionId,
    engineId,
    ...(engineDisplayName ? { engineDisplayName } : {}),
    protocol: "acp",
    cwd,
    ...(title ? { title } : {}),
    state,
    archived,
    ...(archivedAtMs !== undefined ? { archivedAtMs } : {}),
    ...(cwdExists !== undefined ? { cwdExists } : {}),
    ...(isWorktree !== undefined ? { isWorktree } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    ...(branch ? { branch } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(lastActivityMs !== undefined ? { lastActivityMs } : {}),
    provider: engineId,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(lastSeq !== undefined ? { lastSeq } : {}),
    ...(tier ? { tier } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(configOptions ? { configOptions } : {}),
    ...(availableCommands ? { availableCommands } : {}),
    ...(pendingPermissions ? { pendingPermissions } : {}),
    ...(pendingQuestions && pendingQuestions.length > 0
      ? { pendingQuestions }
      : {}),
    ...(usage ? { usage } : {}),
    ...(lastTelemetry ? { lastTelemetry } : {}),
    ...(origin ? { origin } : {}),
    ...(roleId ? { roleId } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(subagentMode ? { subagentMode } : {}),
    ...(subagentSource ? { subagentSource } : {}),
    ...(subagentLabel ? { subagentLabel } : {}),
    ...(subagentName ? { subagentName } : {}),
    ...(subagentCanCancel !== undefined ? { subagentCanCancel } : {}),
    ...(subagentTiming ? { subagentTiming } : {}),
    ...(subagentChildren ? { subagentChildren } : {}),
    ...(forkedFromSessionId ? { forkedFromSessionId } : {}),
    ...(forkedAtSeq !== undefined ? { forkedAtSeq } : {}),
    ...(forkedAtCursorId ? { forkedAtCursorId } : {}),
    ...(latestCursorId ? { latestCursorId } : {}),
    ...(additionalDirectories ? { additionalDirectories } : {}),
    ...(mcpServerNames ? { mcpServerNames } : {}),
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(artifactCount !== undefined ? { artifactCount } : {}),
    capabilities: mergeLegacyRuntimeCapabilities(
      LEGACY_ACP_CAPABILITIES,
      raw.capabilities,
    ),
  };
}

export function convertLegacyDshSessionSummary(
  raw: unknown,
  archivedIds: ReadonlySet<string>,
  pinnedIds: ReadonlySet<string>,
  workspaceIdBySessionId?: ReadonlyMap<string, string>,
  workspaceIdByPath?: ReadonlyMap<string, string>,
): HostSessionSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const sessionId = strTrim(raw, "sessionId") ?? strTrim(raw, "id");
  if (!sessionId) return undefined;

  const proj = isRecord(raw.projections) ? raw.projections : undefined;
  const values =
    proj && isRecord(proj.values) ? proj.values : undefined;
  const listMeta =
    values && isRecord(values.sessionListMetadata)
      ? values.sessionListMetadata
      : undefined;

  const cwd =
    strTrim(raw, "cwd") ??
    strTrim(raw, "workingDirectory") ??
    (values ? strTrim(values, "cwd") ?? strTrim(values, "workingDirectory") : undefined) ??
    "";
  const workspaceId =
    strTrim(raw, "workspaceId") ??
    (values ? strTrim(values, "workspaceId") : undefined) ??
    (listMeta ? strTrim(listMeta, "workspaceId") : undefined) ??
    workspaceIdBySessionId?.get(sessionId) ??
    (cwd ? workspaceIdByPath?.get(cwd) : undefined);
  const title =
    strTrim(raw, "title") ??
    (values ? strTrim(values, "title") ?? strTrim(values, "sessionTitle") : undefined) ??
    (listMeta ? strTrim(listMeta, "title") : undefined);
  const archived = raw.archived === true || archivedIds.has(sessionId);
  const archivedAtMs =
    finiteNum(raw, "archivedAtMs") ??
    (values ? finiteNum(values, "archivedAtMs") : undefined) ??
    (listMeta ? finiteNum(listMeta, "archivedAtMs") : undefined);
  const pinned =
    typeof raw.pinned === "boolean"
      ? raw.pinned
      : pinnedIds.has(sessionId)
        ? true
        : undefined;
  const blank =
    typeof raw.blank === "boolean"
      ? raw.blank
      : typeof listMeta?.blank === "boolean"
        ? listMeta.blank
        : typeof values?.blank === "boolean"
          ? values.blank
          : undefined;
  const agentAvailable =
    typeof raw.agentAvailable === "boolean" ? raw.agentAvailable : undefined;
  const agentPreset =
    strTrim(raw, "agentPreset") ??
    (values ? strTrim(values, "agentPreset") : undefined);
  const isWorktree =
    typeof raw.isWorktree === "boolean"
      ? raw.isWorktree
      : typeof values?.isWorktree === "boolean"
        ? values.isWorktree
        : undefined;
  const mainRepoRoot =
    strTrim(raw, "mainRepoRoot") ??
    (values ? strTrim(values, "mainRepoRoot") ?? strTrim(values, "repoRoot") : undefined);
  const branch =
    strTrim(raw, "branch") ??
    (values ? strTrim(values, "gitBranch") ?? strTrim(values, "branch") : undefined);
  const createdAtMs =
    finiteNum(raw, "createdAtMs") ?? finiteNum(raw, "createdAt");
  const lastActivityMs =
    finiteNum(raw, "lastActivityMs") ?? finiteNum(raw, "updatedAt");
  const asOfSeq = proj ? nonNegInt(proj.asOfSeq) : undefined;
  const queuedCount =
    nonNegInt(raw.queuedCount) ??
    (values ? nonNegInt(values.queuedCount) : undefined) ??
    (listMeta ? nonNegInt(listMeta.queuedCount) : undefined);

  const modelSel =
    values && isRecord(values.modelSelection)
      ? values.modelSelection
      : undefined;
  const activeSel =
    modelSel && isRecord(modelSel.next)
      ? modelSel.next
      : modelSel && isRecord(modelSel.lastUsed)
        ? modelSel.lastUsed
        : modelSel;
  const provider =
    strTrim(raw, "provider") ??
    (activeSel ? strTrim(activeSel, "provider") : undefined);
  const model =
    strTrim(raw, "model") ??
    (activeSel ? strTrim(activeSel, "model") : undefined);
  const effort =
    strTrim(raw, "effort") ??
    (activeSel
      ? strTrim(activeSel, "reasoningEffort") ?? strTrim(activeSel, "effort")
      : undefined);

  const permObj =
    values && isRecord(values.permissions) ? values.permissions : undefined;
  const permissionMode =
    mapDshPresetToPermissionMode(strTrim(raw, "permissionPreset")) ??
    mapDshPresetToPermissionMode(
      permObj ? strTrim(permObj, "currentValue") : undefined,
    ) ??
    (values && isRecord(values.plan) && values.plan.active === true
      ? "plan"
      : undefined);

  const subagentRec =
    values && isRecord(values.subagent) ? values.subagent : undefined;
  const roleId = strTrim(raw, "roleId");
  const parentSessionId =
    strTrim(raw, "parentSessionId") ??
    (subagentRec ? strTrim(subagentRec, "parentSessionId") : undefined);
  const origin: HostSessionOrigin | undefined =
    raw.origin === "sidecar" ||
    (!parentSessionId &&
      raw.origin !== "subagent" &&
      Boolean(cwd && isMetisWorkSidecarPath(cwd)))
      ? "sidecar"
      : raw.origin === "subagent" || parentSessionId
        ? "subagent"
        : undefined;
  const subagentMode =
    parseSubagentMode(raw.subagentMode) ??
    (subagentRec ? parseSubagentMode(subagentRec.mode) : undefined);
  const subagentSource =
    parseHostSessionSubagentSource(raw.subagentSource) ??
    (origin === "subagent" ? "dsh-native" : undefined);
  const subagentLabel =
    strTrim(raw, "subagentLabel") ??
    (subagentRec ? strTrim(subagentRec, "label") : undefined);
  const subagentName =
    strTrim(raw, "subagentName") ??
    (subagentRec ? strTrim(subagentRec, "name") : undefined);

  const state: HostSessionSummary["state"] = archived
    ? "archived"
    : raw.running === true
      ? "running"
      : "idle";

  return {
    sessionId,
    engineId: "dsh",
    engineDisplayName: "Metis 内置运行时",
    protocol: "dsh",
    cwd,
    ...(workspaceId ? { workspaceId } : {}),
    ...(title ? { title } : {}),
    state,
    archived,
    ...(archivedAtMs !== undefined ? { archivedAtMs } : {}),
    ...(pinned !== undefined ? { pinned } : {}),
    ...(blank !== undefined ? { blank } : {}),
    ...(agentAvailable !== undefined ? { agentAvailable } : {}),
    ...(agentPreset ? { agentPreset } : {}),
    ...(isWorktree !== undefined ? { isWorktree } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    ...(branch ? { branch } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(lastActivityMs !== undefined ? { lastActivityMs } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(asOfSeq !== undefined ? { lastSeq: asOfSeq, asOfSeq } : {}),
    ...(queuedCount !== undefined ? { queuedCount } : {}),
    ...(origin ? { origin } : {}),
    ...(roleId ? { roleId } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(subagentMode ? { subagentMode } : {}),
    ...(subagentSource ? { subagentSource } : {}),
    ...(subagentLabel ? { subagentLabel } : {}),
    ...(subagentName ? { subagentName } : {}),
    capabilities: mergeLegacyRuntimeCapabilities(
      LEGACY_DSH_CAPABILITIES,
      raw.capabilities,
    ),
  };
}

function normalizeLegacyAcpAttachments(
  raw: unknown,
): MetisMessageAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: MetisMessageAttachment[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const type =
      item.type === "image" || item.type === "file" ? item.type : "image";
    const attachmentId = strTrim(item, "attachmentId");
    const mediaType = strTrim(item, "mediaType") ?? strTrim(item, "mimeType");
    const name = strTrim(item, "name");
    const bytes = finiteNum(item, "bytes");
    const width = finiteNum(item, "width");
    const height = finiteNum(item, "height");
    const data =
      typeof item.data === "string" && item.data.length > 0
        ? item.data
        : undefined;
    out.push({
      type,
      ...(attachmentId ? { attachmentId } : {}),
      ...(mediaType ? { mediaType } : {}),
      ...(name ? { name } : {}),
      ...(bytes !== undefined ? { bytes } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(data ? { data } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function mapLegacyToolStatus(raw: unknown): "running" | "done" | "error" {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "completed" || s === "done" || s === "success") return "done";
  if (s === "failed" || s === "error" || s === "cancelled") return "error";
  return "running";
}

interface LegacyAcpEventContext {
  readonly driverId?: string;
  readonly origin?: HostSessionOrigin;
  readonly parentSessionId?: string;
  readonly rawEngine?: Record<string, unknown>;
  seenMessage: boolean;
}

function extractLegacyConfigOptionFields(rawOptions: unknown): {
  readonly model?: string;
  readonly effort?: string;
  readonly permissionMode?: HostPermissionMode;
} {
  if (!Array.isArray(rawOptions)) return {};
  let model: string | undefined;
  let effort: string | undefined;
  let permissionMode: HostPermissionMode | undefined;
  for (const item of rawOptions) {
    if (!isRecord(item)) continue;
    const id = strTrim(item, "id")?.toLowerCase() ?? "";
    const category = strTrim(item, "category")?.toLowerCase() ?? "";
    const value = strTrim(item, "currentValue") ?? strTrim(item, "value");
    if (!value) continue;
    if (id === "model" || category === "model") {
      model = value;
    } else if (
      id === "thought_level" ||
      id === "thoughtlevel" ||
      id === "reasoning_effort" ||
      id === "thinking_level" ||
      id === "effort" ||
      id === "variant" ||
      category.includes("thought") ||
      category.includes("reason") ||
      category.includes("think") ||
      category.includes("effort")
    ) {
      effort = value;
    } else if (
      id === "mode" ||
      id === "permission_mode" ||
      id === "approval_mode" ||
      category === "mode"
    ) {
      const parsed = parseHostPermissionMode(value);
      if (parsed) permissionMode = parsed;
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  };
}

function convertLegacyAcpEventEnvelope(
  sessionId: string,
  eventCtx: LegacyAcpEventContext,
  envelope: unknown,
  fallbackSeq: number,
): MetisSessionEvent | undefined {
  const { driverId } = eventCtx;
  if (!isRecord(envelope)) return undefined;
  const seq = nonNegInt(envelope.seq) ?? fallbackSeq;
  const timestampMs =
    finiteNum(envelope, "timestampMs") ??
    finiteNum(envelope, "timestamp") ??
    0;
  const ev = isRecord(envelope.event) ? envelope.event : envelope;
  const kind = strTrim(ev, "kind");
  if (!kind) return undefined;

  const base: MetisSessionEventBase = {
    seq,
    sessionId,
    protocol: "acp",
    timestampMs,
  };

  switch (kind) {
    case "user_message": {
      const contentParts = parseMetisPromptContentParts(ev.contentParts);
      if (typeof ev.text !== "string" && !contentParts?.length) return undefined;
      const id = strTrim(ev, "id") ?? strTrim(ev, "messageId");
      const mode = parseHostPromptDeliveryMode(ev.mode);
      const attachments = normalizeLegacyAcpAttachments(ev.attachments);
      eventCtx.seenMessage = true;
      return {
        ...base,
        kind: "user_message",
        ...(id ? { id } : {}),
        text: typeof ev.text === "string" ? ev.text : "",
        ...(attachments ? { attachments } : {}),
        ...(contentParts ? { contentParts } : {}),
        ...(mode ? { mode } : {}),
      };
    }
    case "message_delta":
    case "message_chunk": {
      const messageId = strTrim(ev, "messageId") ?? strTrim(ev, "id");
      if (ev.role === "user") {
        const text = typeof ev.text === "string" ? ev.text : "";
        const attachments = normalizeLegacyAcpAttachments(ev.attachments);
        const contentParts = parseMetisPromptContentParts(ev.contentParts);
        if (
          typeof ev.text !== "string" &&
          !attachments?.length &&
          !contentParts?.length
        ) {
          return undefined;
        }
        eventCtx.seenMessage = true;
        return {
          ...base,
          kind: "user_message",
          ...(messageId ? { id: messageId } : {}),
          text,
          ...(attachments ? { attachments } : {}),
          ...(contentParts ? { contentParts } : {}),
        };
      }
      if (typeof ev.text !== "string") return undefined;
      eventCtx.seenMessage = true;
      return {
        ...base,
        kind: "assistant_delta",
        ...(messageId ? { messageId } : {}),
        text: ev.text,
      };
    }
    case "assistant_delta": {
      if (typeof ev.text !== "string") return undefined;
      const messageId = strTrim(ev, "messageId") ?? strTrim(ev, "id");
      eventCtx.seenMessage = true;
      return {
        ...base,
        kind: "assistant_delta",
        ...(messageId ? { messageId } : {}),
        text: ev.text,
      };
    }
    case "assistant_message": {
      if (typeof ev.text !== "string") return undefined;
      const id = strTrim(ev, "id") ?? strTrim(ev, "messageId");
      const thinking =
        typeof ev.thinking === "string" ? ev.thinking : undefined;
      const reasoningTokens = finiteNum(ev, "reasoningTokens");
      const turnNumber = finiteNum(ev, "turnNumber");
      eventCtx.seenMessage = true;
      return {
        ...base,
        kind: "assistant_message",
        ...(id ? { id } : {}),
        text: ev.text,
        ...(thinking !== undefined ? { thinking } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(turnNumber !== undefined ? { turnNumber } : {}),
      };
    }
    case "thought_delta":
    case "thought_chunk":
    case "thinking_delta": {
      if (typeof ev.text !== "string") return undefined;
      const messageId = strTrim(ev, "messageId") ?? strTrim(ev, "id");
      return {
        ...base,
        kind: "thinking_delta",
        ...(messageId ? { messageId } : {}),
        text: ev.text,
      };
    }
    case "tool_call":
    case "tool_call_update": {
      const tool = isRecord(ev.tool) ? ev.tool : ev;
      const callId =
        strTrim(tool, "toolCallId") ??
        strTrim(tool, "callId") ??
        strTrim(ev, "callId") ??
        `tool-${seq}`;
      const name =
        strTrim(tool, "name") ??
        strTrim(tool, "kind") ??
        strTrim(tool, "title") ??
        strTrim(ev, "name") ??
        "tool";
      const toolKind = strTrim(tool, "kind") ?? strTrim(ev, "toolKind");
      const summary = strTrim(tool, "title") ?? strTrim(ev, "summary");
      const status = mapLegacyToolStatus(tool.status ?? ev.status);
      const rawInput = tool.rawInput !== undefined ? tool.rawInput : ev.rawInput;
      const rawOutput =
        tool.rawOutput !== undefined ? tool.rawOutput : ev.rawOutput;
      const durationMs =
        finiteNum(tool, "durationMs") ?? finiteNum(ev, "durationMs");
      const exitCode = finiteNum(tool, "exitCode") ?? finiteNum(ev, "exitCode");
      const isSubagent =
        tool.isSubagentTool === true || ev.isSubagent === true
          ? true
          : undefined;
      const childSessionId =
        strTrim(tool, "originChildDriverSessionId") ??
        strTrim(ev, "childSessionId");
      return {
        ...base,
        kind: "tool_call",
        callId,
        name,
        ...(toolKind ? { toolKind } : {}),
        ...(summary ? { summary } : {}),
        status,
        ...(rawInput !== undefined ? { rawInput } : {}),
        ...(rawOutput !== undefined ? { rawOutput } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(isSubagent !== undefined ? { isSubagent } : {}),
        ...(childSessionId ? { childSessionId } : {}),
      };
    }
    case "permission_request": {
      const requestId =
        strTrim(ev, "requestId") ?? strTrim(ev, "id") ?? `perm-${seq}`;
      const toolName = strTrim(ev, "toolName") ?? strTrim(ev, "toolKind");
      const title = strTrim(ev, "title");
      const command = typeof ev.command === "string" ? ev.command : undefined;
      const options = normalizePermissionOptions(ev.options);
      return {
        ...base,
        kind: "permission_request",
        requestId,
        ...(toolName ? { toolName } : {}),
        ...(title ? { title } : {}),
        ...(command !== undefined ? { command } : {}),
        ...(options ? { options } : {}),
      };
    }
    case "permission_resolved": {
      const requestId =
        strTrim(ev, "requestId") ?? strTrim(ev, "id") ?? `perm-${seq}`;
      const decision =
        strTrim(ev, "decision") ?? strTrim(ev, "outcome") ?? "resolved";
      const note = typeof ev.note === "string" ? ev.note : undefined;
      return {
        ...base,
        kind: "permission_resolved",
        requestId,
        decision,
        ...(note !== undefined ? { note } : {}),
      };
    }
    case "available_commands": {
      return {
        ...base,
        kind: "available_commands",
        commands: normalizeLegacyAcpCommands(ev.commands) ?? [],
      };
    }
    case "plan":
    case "plan_update": {
      const removed = ev.removed === true;
      const rawPlan = isRecord(ev.plan) ? ev.plan : undefined;
      const rawEntries = Array.isArray(ev.entries)
        ? ev.entries
        : rawPlan && Array.isArray(rawPlan.entries)
          ? rawPlan.entries
          : [];
      const entries = removed ? [] : normalizePlanEntries(rawEntries);
      const planId =
        strTrim(ev, "planId") ??
        (rawPlan ? strTrim(rawPlan, "planId") : undefined);
      const title =
        strTrim(ev, "title") ??
        (rawPlan ? strTrim(rawPlan, "title") : undefined);
      const updatedAtMs =
        (rawPlan ? finiteNum(rawPlan, "updatedAtMs") : undefined) ??
        timestampMs;
      const plan: MetisPlanSnapshot | null = removed
        ? null
        : {
            ...(planId ? { planId } : {}),
            ...(title ? { title } : {}),
            entries,
            updatedAtMs,
          };
      return {
        ...base,
        kind: "plan_update",
        plan,
        entries,
        ...(planId ? { planId } : {}),
        ...(removed ? { removed: true } : {}),
      };
    }
    case "question_request": {
      const requestId =
        strTrim(ev, "requestId") ??
        strTrim(ev, "elicitationId") ??
        `question-${seq}`;
      const mode = parseMetisQuestionMode(ev.mode) ?? "form";
      const title = strTrim(ev, "title");
      const message = typeof ev.message === "string" ? ev.message : undefined;
      const prompt = typeof ev.prompt === "string" ? ev.prompt : message;
      const safeUrl = sanitizeLegacyActionUrl(ev.url);
      const schema = normalizeLegacyElicitationFormSchema(ev.schema);
      const awaitingExternal =
        typeof ev.awaitingExternal === "boolean"
          ? ev.awaitingExternal
          : undefined;
      const source =
        ev.source === "dsh" || ev.source === "acp" ? ev.source : "acp";
      return {
        ...base,
        kind: "question_request",
        requestId,
        mode,
        ...(title ? { title } : {}),
        ...(message !== undefined ? { message } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(safeUrl ? { url: safeUrl } : {}),
        ...(schema ? { schema } : {}),
        ...(awaitingExternal !== undefined ? { awaitingExternal } : {}),
        source,
      };
    }
    case "question_resolved": {
      const requestId =
        strTrim(ev, "requestId") ??
        strTrim(ev, "elicitationId") ??
        `question-${seq}`;
      const action = parseMetisElicitationAction(ev.action);
      const rawStatus = strTrim(ev, "status")?.toLowerCase();
      const status =
        rawStatus === "resolved" ||
        rawStatus === "cancelled" ||
        rawStatus === "declined" ||
        rawStatus === "completed"
          ? rawStatus
          : undefined;
      const content = isRecord(ev.content) ? ev.content : undefined;
      const note = typeof ev.note === "string" ? ev.note : undefined;
      return {
        ...base,
        kind: "question_resolved",
        requestId,
        ...(action ? { action } : {}),
        ...(status ? { status } : {}),
        ...(content ? { content } : {}),
        ...(note !== undefined ? { note } : {}),
      };
    }
    case "elicitation_complete": {
      const requestId =
        strTrim(ev, "elicitationId") ??
        strTrim(ev, "requestId") ??
        `question-${seq}`;
      return {
        ...base,
        kind: "question_resolved",
        requestId,
        status: "completed",
      };
    }
    case "state_change":
    case "config_options":
    case "config_update":
    case "session_info":
    case "session_info_update": {
      const rawOptions = ev.options ?? ev.configOptions;
      const fromOptions = extractLegacyConfigOptionFields(rawOptions);
      const configOptions = normalizeConfigOptions(rawOptions);
      const state = parseHostSessionState(ev.state);
      const permissionMode =
        parseHostPermissionMode(ev.permissionMode) ??
        fromOptions.permissionMode;
      const model = strTrim(ev, "model") ?? fromOptions.model;
      const effort =
        strTrim(ev, "effort") ??
        strTrim(ev, "reasoningEffort") ??
        strTrim(ev, "thoughtLevel") ??
        fromOptions.effort;
      const title = strTrim(ev, "title");
      return {
        ...base,
        kind: "state_change",
        ...(state ? { state } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(title ? { title } : {}),
        ...(configOptions && configOptions.length > 0 ? { configOptions } : {}),
      };
    }
    case "state_update": {
      const stopReason = strTrim(ev, "stopReason");
      const errorText = isRecord(ev.error)
        ? strTrim(ev.error, "message")
        : typeof ev.error === "string"
          ? strTrim(ev, "error")
          : undefined;
      if (ev.state === "idle" && (stopReason || errorText)) {
        return {
          ...base,
          kind: "turn_complete",
          ...(stopReason ? { stopReason } : {}),
          ...(errorText ? { error: errorText } : {}),
        };
      }
      return {
        ...base,
        kind: "state_change",
        state: mapAcpStateToHostState(strTrim(ev, "state"), false, false),
      };
    }
    case "usage": {
      const usage = isRecord(ev.usage) ? ev.usage : ev;
      const telemetry = isRecord(ev.telemetry) ? ev.telemetry : undefined;
      const normalizedUsage = normalizeUsageSummary(usage);
      const cachedReadTokens =
        finiteNum(usage, "cachedReadTokens") ??
        finiteNum(usage, "cacheReadTokens");
      const cachedWriteTokens =
        finiteNum(usage, "cachedWriteTokens") ??
        finiteNum(usage, "cacheWriteTokens");
      const explicitCacheHitPct =
        finiteNum(usage, "cacheHitPct") ??
        (telemetry ? finiteNum(telemetry, "cacheHitPct") : undefined) ??
        finiteNum(ev, "cacheHitPct");
      const tokPerSec =
        finiteNum(usage, "tokPerSec") ??
        finiteNum(usage, "estimatedTokPerSec") ??
        (telemetry
          ? (finiteNum(telemetry, "tokPerSec") ??
            finiteNum(telemetry, "estimatedTokPerSec"))
          : undefined) ??
        finiteNum(ev, "tokPerSec") ??
        finiteNum(ev, "estimatedTokPerSec");
      const ttftMs =
        finiteNum(usage, "ttftMs") ??
        (telemetry ? finiteNum(telemetry, "ttftMs") : undefined) ??
        finiteNum(ev, "ttftMs");
      const llmMs =
        finiteNum(usage, "llmMs") ??
        (telemetry ? finiteNum(telemetry, "llmMs") : undefined) ??
        finiteNum(ev, "llmMs");
      const toolMs =
        finiteNum(usage, "toolMs") ??
        finiteNum(usage, "toolDurationMs") ??
        (telemetry
          ? (finiteNum(telemetry, "toolMs") ??
            finiteNum(telemetry, "toolDurationMs"))
          : undefined) ??
        finiteNum(ev, "toolMs") ??
        finiteNum(ev, "toolDurationMs");
      const durationMs =
        finiteNum(usage, "durationMs") ??
        finiteNum(usage, "totalMs") ??
        (telemetry
          ? (finiteNum(telemetry, "durationMs") ??
            finiteNum(telemetry, "totalMs"))
          : undefined) ??
        finiteNum(ev, "durationMs") ??
        finiteNum(ev, "totalMs");
      const stopReason =
        strTrim(usage, "stopReason") ??
        (telemetry ? strTrim(telemetry, "stopReason") : undefined) ??
        strTrim(ev, "stopReason");
      return {
        ...base,
        kind: "usage",
        ...(normalizedUsage ?? {}),
        ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
        ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
        ...(explicitCacheHitPct !== undefined
          ? { cacheHitPct: explicitCacheHitPct }
          : {}),
        ...(tokPerSec !== undefined ? { tokPerSec } : {}),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        ...(llmMs !== undefined ? { llmMs } : {}),
        ...(toolMs !== undefined ? { toolMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(stopReason ? { stopReason } : {}),
      };
    }
    case "turn_complete": {
      const stopReason = strTrim(ev, "stopReason");
      const error = isRecord(ev.error)
        ? strTrim(ev.error, "message")
        : typeof ev.error === "string"
          ? ev.error
          : undefined;
      return {
        ...base,
        kind: "turn_complete",
        ...(stopReason ? { stopReason } : {}),
        ...(error !== undefined ? { error } : {}),
      };
    }
    case "subagent": {
      const rawChildId = strTrim(ev, "childSessionId");
      const payloadRec = isRecord(ev.payload) ? ev.payload : undefined;
      const explicitMetisId =
        strTrim(ev, "childMetisSessionId") ??
        (payloadRec ? strTrim(payloadRec, "childMetisSessionId") : undefined);
      if (!explicitMetisId && !rawChildId) return undefined;
      const childSessionId =
        explicitMetisId ??
        (driverId && rawChildId && !rawChildId.startsWith("acp-")
          ? `acp-${driverId}-sub-${rawChildId}`
          : rawChildId!);
      const driverChildSessionId =
        rawChildId && rawChildId !== childSessionId ? rawChildId : undefined;
      const title = strTrim(ev, "title");
      const description = strTrim(ev, "description");
      const cwd = strTrim(ev, "cwd");
      const rawState = strTrim(ev, "state");
      const state = rawState
        ? (parseHostSessionState(rawState) ??
          mapAcpStateToHostState(rawState, false, false))
        : undefined;
      const subagentMode = parseSubagentMode(
        ev.subagentMode ?? payloadRec?.subagentMode ?? payloadRec?.mode,
      );
      const stopReason = strTrim(ev, "stopReason");
      const errorMessage = strTrim(ev, "errorMessage");
      const canCancel =
        typeof ev.canCancel === "boolean" ? ev.canCancel : undefined;
      const source = strTrim(ev, "source");
      const model = strTrim(ev, "model");
      const effort = strTrim(ev, "effort");
      const usage = normalizeUsageSummary(ev.usage);
      return {
        ...base,
        kind: "subagent",
        childSessionId,
        ...(driverChildSessionId ? { driverChildSessionId } : {}),
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(cwd ? { cwd } : {}),
        ...(state ? { state } : {}),
        ...(subagentMode ? { subagentMode } : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        ...(canCancel !== undefined ? { canCancel } : {}),
        ...(source ? { source } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(usage ? { usage } : {}),
        ...(ev.payload !== undefined ? { payload: ev.payload } : {}),
      };
    }
    case "session_message": {
      const text = typeof ev.text === "string" ? ev.text : "";
      const attachments = normalizeLegacyAcpAttachments(ev.attachments);
      if (!text && !attachments?.length) return undefined;
      const messageId = strTrim(ev, "messageId") ?? strTrim(ev, "id");
      const senderSessionId = strTrim(ev, "senderSessionId");
      const isChunk = ev.isChunk === true;
      const rawRole = strTrim(ev, "role");
      const senderMatchesParent = Boolean(
        senderSessionId &&
          eventCtx.parentSessionId &&
          (senderSessionId === eventCtx.parentSessionId ||
            eventCtx.parentSessionId.endsWith(senderSessionId)),
      );
      const effectiveRole: "delegated_task" | "child_reply" | "system" =
        rawRole === "delegated_task" ||
        rawRole === "child_reply" ||
        rawRole === "system"
          ? rawRole
          : eventCtx.origin === "subagent" && !eventCtx.seenMessage
            ? "delegated_task"
            : senderMatchesParent
              ? "delegated_task"
              : eventCtx.origin === "subagent"
                ? "child_reply"
                : "system";
      eventCtx.seenMessage = true;

      if (effectiveRole === "system") {
        return {
          ...base,
          kind: "system_notice",
          ...(messageId ? { id: messageId } : {}),
          label: "system",
          detail: text,
          subagentRole: "system",
          ...(isChunk ? { isChunk: true } : {}),
          ...(senderSessionId ? { senderSessionId } : {}),
        };
      }
      if (effectiveRole === "delegated_task") {
        return {
          ...base,
          kind: "user_message",
          ...(messageId ? { id: messageId } : {}),
          text,
          ...(attachments ? { attachments } : {}),
          subagentRole: "delegated_task",
          ...(isChunk ? { isChunk: true } : {}),
          ...(senderSessionId ? { senderSessionId } : {}),
        };
      }
      if (isChunk) {
        return {
          ...base,
          kind: "assistant_delta",
          ...(messageId ? { messageId } : {}),
          text,
          subagentRole: "child_reply",
          ...(senderSessionId ? { senderSessionId } : {}),
        };
      }
      return {
        ...base,
        kind: "assistant_message",
        ...(messageId ? { id: messageId } : {}),
        text,
        subagentRole: "child_reply",
        ...(senderSessionId ? { senderSessionId } : {}),
      };
    }
    case "notice": {
      const severity = parseMetisNoticeSeverity(ev.severity) ?? "info";
      const title = strTrim(ev, "title");
      const code = strTrim(ev, "code");
      const rawMessage =
        typeof ev.message === "string" && ev.message.trim().length > 0
          ? ev.message.trim()
          : typeof ev.detail === "string" && ev.detail.trim().length > 0
            ? ev.detail.trim()
            : undefined;
      const detail = rawMessage ?? title ?? "";
      const label = strTrim(ev, "label") ?? title ?? code ?? severity;
      const form = strTrim(ev, "form");
      const actionUrl = sanitizeLegacyActionUrl(ev.actionUrl);
      return {
        ...base,
        kind: "system_notice",
        label,
        detail,
        ...(form ? { form } : {}),
        severity,
        ...(title ? { title } : {}),
        ...(code ? { code } : {}),
        ...(actionUrl ? { actionUrl } : {}),
      };
    }
    case "system_notice": {
      const label = strTrim(ev, "label") ?? "system";
      const detail = typeof ev.detail === "string" ? ev.detail : "";
      const form = strTrim(ev, "form");
      const severity =
        parseMetisNoticeSeverity(ev.severity) ?? parseMetisNoticeSeverity(form);
      const title = strTrim(ev, "title");
      const code = strTrim(ev, "code");
      const actionUrl = sanitizeLegacyActionUrl(ev.actionUrl);
      return {
        ...base,
        kind: "system_notice",
        label,
        detail,
        ...(form ? { form } : {}),
        ...(severity ? { severity } : {}),
        ...(title ? { title } : {}),
        ...(code ? { code } : {}),
        ...(actionUrl ? { actionUrl } : {}),
      };
    }
    case "compaction_update": {
      const status = parseMetisCompactionStatus(ev.status);
      if (!status) return undefined;
      const compactionId = strTrim(ev, "compactionId");
      const beforeTokens = finiteNum(ev, "beforeTokens");
      const afterTokens = finiteNum(ev, "afterTokens");
      const summary =
        typeof ev.summary === "string" && ev.summary.trim().length > 0
          ? ev.summary
          : undefined;
      const errorMessage = strTrim(ev, "errorMessage");
      return {
        ...base,
        kind: "compaction_update",
        ...(compactionId ? { compactionId } : {}),
        status,
        ...(beforeTokens !== undefined ? { beforeTokens } : {}),
        ...(afterTokens !== undefined ? { afterTokens } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(errorMessage ? { errorMessage } : {}),
      };
    }
    case "ineligible_detected": {
      const detail = strTrim(ev, "reason") ?? "Engine account ineligible";
      return {
        ...base,
        kind: "system_notice",
        label: "ineligible",
        detail,
      };
    }
    case "quota_update": {
      const resolvedDriver =
        driverId ??
        strTrim(ev, "driverId") ??
        strTrim(ev, "engineId")?.replace(/^acp:/u, "").trim();
      if (!resolvedDriver) return undefined;
      const rawQuota = isRecord(ev.quota)
        ? ev.quota
        : Array.isArray(ev.pools)
          ? ev
          : null;
      const quota = convertLegacyAcpQuotaSnapshot(
        resolvedDriver,
        rawQuota,
        eventCtx.rawEngine,
      );
      if (!quota) return undefined;
      return {
        ...base,
        kind: "quota_update",
        quota,
      };
    }
    case "cursor_update": {
      const cursorId = strTrim(ev, "cursorId") ?? strTrim(ev, "cursor");
      if (!cursorId) return undefined;
      const messageId = strTrim(ev, "messageId") ?? strTrim(ev, "id");
      const turnIndex = parseIntOpt(ev.turnIndex);
      return {
        ...base,
        kind: "cursor_update",
        cursorId,
        ...(messageId ? { messageId } : {}),
        ...(turnIndex !== undefined ? { turnIndex } : {}),
      };
    }
    case "artifact_update": {
      const artifacts = normalizeLegacySessionArtifactsList(
        ev.artifacts,
        sessionId,
      );
      if (artifacts === undefined) return undefined;
      const changedIds = Array.isArray(ev.changedIds)
        ? ev.changedIds
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter(Boolean)
        : undefined;
      return {
        ...base,
        kind: "artifact_update",
        artifacts,
        ...(changedIds && changedIds.length > 0 ? { changedIds } : {}),
      };
    }
    default:
      return undefined;
  }
}

export function convertLegacyAcpSessionEventsResponse(
  sessionId: string,
  raw: unknown,
  sinceSeq?: number,
  limit?: number,
): HostSessionEventsResponse {
  if (!isRecord(raw)) {
    return {
      sessionId,
      protocol: "acp",
      events: [],
      lastSeq: nonNegInt(sinceSeq) ?? 0,
      hasMore: false,
    };
  }
  const rawSession = isRecord(raw.session) ? raw.session : undefined;
  const driverId = rawSession ? strTrim(rawSession, "driverId") : undefined;
  const session = rawSession
    ? convertLegacyAcpSessionSummary(rawSession)
    : undefined;
  const resetRequired = raw.resetRequired === true;
  const effectiveSince = nonNegInt(sinceSeq) ?? 0;

  const eventCtx: LegacyAcpEventContext = {
    ...(driverId ? { driverId } : {}),
    ...(session?.origin ? { origin: session.origin } : {}),
    ...(session?.parentSessionId
      ? { parentSessionId: session.parentSessionId }
      : {}),
    ...(isRecord(raw.engine) ? { rawEngine: raw.engine } : {}),
    seenMessage: effectiveSince > 0 && !resetRequired,
  };

  const events: MetisSessionEvent[] = [];
  let prevSeq = 0;
  if (Array.isArray(raw.events)) {
    for (const item of raw.events) {
      const converted = convertLegacyAcpEventEnvelope(
        sessionId,
        eventCtx,
        item,
        prevSeq + 1,
      );
      if (!converted) continue;
      events.push(converted);
      if (converted.seq > prevSeq) prevSeq = converted.seq;
    }
  }
  const filtered =
    effectiveSince > 0 && !resetRequired
      ? events.filter((e) => e.seq > effectiveSince)
      : events;
  const effectiveLimit =
    limit !== undefined && Number.isInteger(limit) && limit > 0
      ? limit
      : undefined;
  const sliced =
    effectiveLimit !== undefined && filtered.length > effectiveLimit
      ? filtered.slice(0, effectiveLimit)
      : filtered;
  const hasMore =
    effectiveLimit !== undefined && filtered.length > effectiveLimit;
  const sessionLastSeq = Math.max(session?.lastSeq ?? 0, prevSeq);
  const lastSeq = hasMore
    ? sliced[sliced.length - 1]!.seq
    : resetRequired || session?.lastSeq !== undefined || prevSeq > 0
      ? sessionLastSeq
      : effectiveSince;

  let engine: HostSessionEventsEngineSummary | undefined;
  if (isRecord(raw.engine)) {
    const rawId = strTrim(raw.engine, "engineId") ?? strTrim(raw.engine, "id") ?? driverId;
    if (rawId) {
      const engineId = rawId.startsWith("acp:") ? rawId : `acp:${rawId}`;
      const displayName = strTrim(raw.engine, "displayName");
      const rawTier = isRecord(raw.engine.tier) ? raw.engine.tier : undefined;
      const tierId = rawTier ? strTrim(rawTier, "id") : undefined;
      const tierName = rawTier ? strTrim(rawTier, "name") : undefined;
      const upgradeUri = rawTier ? safeHttpsUrl(rawTier.upgradeUri) : undefined;
      const tier =
        tierId && tierName
          ? {
              id: tierId,
              name: tierName,
              ...(upgradeUri ? { upgradeUri } : {}),
            }
          : undefined;
      const quota = isRecord(raw.engine.quota)
        ? convertLegacyAcpQuotaSnapshot(
            rawId.replace(/^acp:/u, ""),
            raw.engine.quota,
            raw.engine,
          )
        : undefined;
      const quotaCooldownUntilMs = finiteNum(
        raw.engine,
        "quotaCooldownUntilMs",
      );
      const engineCapabilities = isRecord(raw.engine.capabilities)
        ? mergeLegacyRuntimeCapabilities(
            LEGACY_ACP_CAPABILITIES,
            raw.engine.capabilities,
          )
        : undefined;
      const engineAuthStatus = normalizeLegacyEngineAuthStatus(
        raw.engine.authStatus,
        engineId,
      );
      engine = {
        engineId,
        ...(displayName ? { displayName } : {}),
        protocol: "acp",
        ...(tier ? { tier } : {}),
        ...(quota ? { quota } : {}),
        ...(quotaCooldownUntilMs !== undefined ? { quotaCooldownUntilMs } : {}),
        ...(engineCapabilities ? { capabilities: engineCapabilities } : {}),
        ...(engineAuthStatus ? { authStatus: engineAuthStatus } : {}),
      };
    }
  }

  const responsePlan =
    raw.plan !== undefined
      ? normalizeLegacyPlanSnapshot(raw.plan)
      : session?.plan;
  const responseConfigOptions =
    normalizeConfigOptions(raw.configOptions) ?? session?.configOptions;
  const responsePendingQuestions =
    normalizeLegacyPendingQuestions(
      raw.pendingQuestions ?? raw.pendingElicitations,
      sessionId,
    ) ?? session?.pendingQuestions;
  const responseTurnTelemetry =
    normalizeLegacyTurnTelemetry(raw.turnTelemetry) ??
    normalizeLegacyTurnTelemetry(rawSession?.lastTelemetry);
  const quotaDriverId =
    driverId ??
    (isRecord(raw.quota)
      ? (strTrim(raw.quota, "engineId") ??
          strTrim(raw.quota, "sourceKey")?.replace(/^acp:/u, "").trim())
      : undefined);
  const responseQuota =
    isRecord(raw.quota) && quotaDriverId
      ? convertLegacyAcpQuotaSnapshot(
          quotaDriverId,
          raw.quota,
          isRecord(raw.engine) ? raw.engine : undefined,
        )
      : engine?.quota;

  const responseCapabilities = isRecord(raw.capabilities)
    ? mergeLegacyRuntimeCapabilities(
        session?.capabilities ?? LEGACY_ACP_CAPABILITIES,
        raw.capabilities,
      )
    : session?.capabilities;
  const responseArtifacts =
    normalizeLegacySessionArtifactsList(raw.artifacts, sessionId) ??
    session?.artifacts;
  const responseArtifactCount =
    nonNegInt(raw.artifactCount) ??
    session?.artifactCount ??
    (responseArtifacts !== undefined ? responseArtifacts.length : undefined);

  return {
    sessionId,
    protocol: "acp",
    events: sliced,
    lastSeq,
    hasMore,
    ...(resetRequired ? { truncated: true } : {}),
    ...(session?.state ? { state: session.state } : {}),
    ...(session?.permissionMode
      ? { permissionMode: session.permissionMode }
      : {}),
    ...(session?.model ? { model: session.model } : {}),
    ...(session?.effort ? { effort: session.effort } : {}),
    ...(session?.title ? { title: session.title } : {}),
    ...(responsePlan !== undefined ? { plan: responsePlan } : {}),
    ...(responsePendingQuestions && responsePendingQuestions.length > 0
      ? { pendingQuestions: responsePendingQuestions }
      : {}),
    ...(session?.availableCommands
      ? { availableCommands: session.availableCommands }
      : {}),
    ...(session?.pendingPermissions
      ? { pendingPermissions: session.pendingPermissions }
      : {}),
    ...(responseConfigOptions ? { configOptions: responseConfigOptions } : {}),
    ...(session?.usage ? { usage: session.usage } : {}),
    ...(session?.lastTelemetry ? { lastTelemetry: session.lastTelemetry } : {}),
    ...(responseTurnTelemetry ? { turnTelemetry: responseTurnTelemetry } : {}),
    ...(responseQuota ? { quota: responseQuota } : {}),
    ...(session?.subagentChildren
      ? { subagentChildren: session.subagentChildren }
      : {}),
    ...(session?.subagentTiming
      ? { subagentTiming: session.subagentTiming }
      : {}),
    ...(session?.subagentLabel ? { subagentLabel: session.subagentLabel } : {}),
    ...(session?.subagentName ? { subagentName: session.subagentName } : {}),
    ...(session?.subagentCanCancel !== undefined
      ? { subagentCanCancel: session.subagentCanCancel }
      : {}),
    ...(responseArtifacts !== undefined ? { artifacts: responseArtifacts } : {}),
    ...(responseArtifactCount !== undefined
      ? { artifactCount: responseArtifactCount }
      : {}),
    ...(responseCapabilities ? { capabilities: responseCapabilities } : {}),
    ...(session ? { session } : {}),
    ...(engine ? { engine } : {}),
    ...(strTrim(raw, "metaVersion")
      ? { metaVersion: strTrim(raw, "metaVersion") }
      : {}),
  };
}

export const EMPTY_WORK_STATUS_COUNTS: Readonly<Record<WorkStatus, number>> = {
  shaping: 0,
  plan_review: 0,
  ready: 0,
  active: 0,
  blocked: 0,
  review: 0,
  done: 0,
  superseded: 0,
  composted: 0,
};

export function buildUnsupportedWorkDigest(): WorkDigestIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    generatedAt: new Date().toISOString(),
    attentionLevel: "L2",
    backpressure: {
      backpressured: false,
      pendingReviews: 0,
      maxPendingReviews: 0,
      recommendedAction: "dispatch_execute",
    },
    counts: { ...EMPTY_WORK_STATUS_COUNTS },
    topReady: [],
    pendingReviewCards: [],
    conflictCards: [],
    staleWorkIds: [],
    activeRuns: [],
    pool: {
      maxWorkers: 0,
      humanPrioritySlots: 0,
      activeBackground: 0,
      activeHuman: 0,
      availableBackground: 0,
      availableHuman: 0,
    },
    schemaVersion: 0,
  };
}

export function buildUnsupportedWorkList(): WorkListIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    works: [],
    cardsByWorkId: {},
    total: 0,
  };
}

export function buildUnsupportedWorkGraph(): WorkGraphIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    works: [],
    edges: [],
    readyFrontier: [],
    mermaid: "",
    counts: { ...EMPTY_WORK_STATUS_COUNTS },
  };
}

export function buildUnsupportedWorkEvents(): WorkEventsIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    events: [],
  };
}

export function buildUnsupportedWorkRecall(query: string): WorkRecallIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    query,
    onlyFresh: true,
    hits: [],
  };
}

export function buildUnsupportedWorkLens(kind: WorkLensKind): WorkLensIpcResponse {
  const generatedAt = new Date().toISOString();
  if (kind === "learning") {
    return {
      supported: false,
      reason: "NODE_WORK_UNSUPPORTED",
      kind: "learning",
      view: {
        lens: "learning",
        generatedAt,
        dueNow: [],
        tide: { within24h: [], within7d: [], within14d: [], stable: [] },
        stats: { total: 0, mastered: 0, dueNowCount: 0, averageRetention: 0 },
        prerequisiteFrontier: [],
      },
    };
  }
  if (kind === "life") {
    return {
      supported: false,
      reason: "NODE_WORK_UNSUPPORTED",
      kind: "life",
      view: {
        lens: "life",
        generatedAt,
        rhythms: [],
        gentleNudges: [],
        pillarSummary: [],
        stats: {
          totalRhythms: 0,
          dueForGentleNudgeCount: 0,
          totalCheckIns7d: 0,
        },
      },
    };
  }
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    kind: "evolution",
    view: {
      lens: "evolution",
      generatedAt,
      windowDays: 30,
      minOccurrences: 2,
      clusters: [],
      openMetaWorks: [],
      unaddressedClusters: [],
      stats: {
        clusterCount: 0,
        openMetaWorkCount: 0,
        unaddressedClusterCount: 0,
        totalFrictionEvents: 0,
      },
    },
  };
}

export function buildUnsupportedWorkBridge(): WorkBridgeIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    schemaVersion: 0,
    telemetry: {
      runningSessions: 0,
      runningSubagents: 0,
      pendingBlockingCount: 0,
      pendingAsyncCount: 0,
      autoCompletedRecentCount: 0,
      activeWorkspacesCount: 0,
      generatedAt: new Date().toISOString(),
    },
    pendingInteractions: [],
    connectedClusters: [],
    standaloneWorks: [],
    recentAutonomousFeed: [],
    sessionBindings: {},
    coordinatorSessions: {},
    installedPacks: [],
  };
}

export function buildUnsupportedWorkCoordinator(
  scopeKey?: string,
): WorkCoordinatorIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    ...(scopeKey ? { scopeKey, sessionId: null } : {}),
    coordinatorSessions: {},
  };
}

export function buildUnsupportedWorkPacks(): WorkPacksIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    installedPacks: [],
  };
}

export function buildUnsupportedWorkStream(): WorkStreamIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    events: [],
    latestStreamSeq: 0,
  };
}

export function buildUnsupportedWorkAutopilot(): WorkAutopilotIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    autopilot: {
      enabled: false,
      paused: false,
      pausedReason: null,
      pausedAt: null,
      activeAutoRuns: 0,
      maxAutoConcurrency: 0,
      lastHygieneAt: null,
      lastSchedulerTickAt: null,
    },
  };
}

export function buildUnsupportedWorkSidecarThreads(): WorkSidecarThreadsIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    threads: [],
    total: 0,
  };
}

export function buildUnsupportedWorkSidecarEvents(): WorkSidecarEventsIpcResponse {
  return {
    supported: false,
    reason: "NODE_WORK_UNSUPPORTED",
    events: [],
    latestSeq: 0,
  };
}

export function buildUnsupportedWorkWriteError(): IpcResult<never> {
  return {
    ok: false,
    code: "WORK_UNSUPPORTED",
    error: "当前节点版本暂不支持 Metis Work OS，请升级节点服务端",
  };
}
