import {
  parseQuotaErrorCode,
  parseQuotaMeterStatus,
  parseQuotaPoolState,
  parseQuotaSnapshotStatus,
  parseQuotaSourceKind,
  type ProviderQuotaSnapshot,
  type QuotaMeter,
  type QuotaPool,
  type QuotaSnapshotStatus,
} from "@metis/protocol/runtime";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  ExternalQuotaSnapshot,
  HostEngineAuthStatus,
  HostNode,
  SessionItem,
} from "./types";

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const optStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
const safeHttpsUrl = (v: unknown): string | undefined => {
  const raw = optStr(v);
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? raw : undefined;
  } catch {
    return undefined;
  }
};
const finiteNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

function clampPct(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)) * 100) / 100;
}

/**
 * Multi-host isolation key for `DesktopSnapshot.quotaByNodeSource`:
 * always `${nodeId}::${sourceKey}` (e.g. `local::acp:agy`).
 */
export function quotaNodeSourceKey(nodeId: string, sourceKey: string): string {
  return `${nodeId}::${sourceKey}`;
}

function extractAcpDriverIdFromSessionId(sessionId: string): string | undefined {
  if (!sessionId.startsWith("acp-")) return undefined;
  const subMatch = /^acp-(.+?)-sub-/.exec(sessionId);
  if (subMatch?.[1]) return subMatch[1];
  const uuidMatch =
    /^acp-(.+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(
      sessionId,
    );
  if (uuidMatch?.[1]) return uuidMatch[1];
  const seg = sessionId.slice("acp-".length).split("-")[0]?.trim();
  return seg || undefined;
}

/**
 * Resolve the matching `sourceKey` for an active session against `quotaByNodeSource`.
 * Generic across any provider key stored in `quotaByNodeSource` (`acp:agy`,
 * `acp:claude`, `openai`, etc.) so future providers work automatically.
 */
export function resolveSessionQuotaSourceKey(
  session: Pick<SessionItem, "id" | "hostId" | "provider"> | null | undefined,
  quotaByNodeSource:
    | Readonly<Record<string, ProviderQuotaSnapshot>>
    | undefined,
): string | undefined {
  if (!session || !session.hostId || !quotaByNodeSource) return undefined;
  const provider = session.provider?.trim();
  if (provider) {
    const key = quotaNodeSourceKey(session.hostId, provider);
    if (quotaByNodeSource[key]) return provider;
  }
  const derivedDriver = extractAcpDriverIdFromSessionId(session.id);
  if (derivedDriver) {
    const candidate = `acp:${derivedDriver}`;
    if (quotaByNodeSource[quotaNodeSourceKey(session.hostId, candidate)]) {
      return candidate;
    }
  }
  return undefined;
}

export interface ResidentQuotaEntry {
  readonly nodeId: string;
  readonly hostName: string;
  readonly isLocalHost: boolean;
  readonly isActiveHost: boolean;
  readonly sourceKey: string;
  readonly displayName: string;
  readonly snapshot: ProviderQuotaSnapshot;
  readonly minRemainingPercent?: number;
  readonly isLow: boolean;
  readonly isExhausted: boolean;
  readonly isAuthRequired: boolean;
}

export interface ResolveResidentQuotaParams {
  readonly quotaByNodeSource?: Readonly<Record<string, ProviderQuotaSnapshot>>;
  readonly activeHostId?: string | null;
  readonly hosts: readonly Pick<HostNode, "id" | "name" | "isLocal" | "status">[];
  readonly sessions: readonly Pick<
    SessionItem,
    "id" | "hostId" | "status" | "archived"
  >[];
  /** Threshold below or equal to which remaining quota is considered low (default 20). */
  readonly lowThresholdPercent?: number;
}

function computeMinRemainingPercent(
  snapshot: ProviderQuotaSnapshot,
): number | undefined {
  let minRemaining: number | undefined;
  for (const pool of snapshot.pools) {
    if (pool.informational) continue;
    for (const meter of pool.meters) {
      if (meter.status === "unavailable") continue;
      const rem =
        typeof meter.remainingPercent === "number" &&
        Number.isFinite(meter.remainingPercent)
          ? clampPct(meter.remainingPercent)
          : typeof meter.usedPercent === "number" &&
              Number.isFinite(meter.usedPercent)
            ? clampPct(100 - meter.usedPercent)
            : undefined;
      if (rem !== undefined && (minRemaining === undefined || rem < minRemaining)) {
        minRemaining = rem;
      }
    }
  }
  return minRemaining;
}

/**
 * Resolve resident subscription quota entries for the global status bar,
 * decoupled from `activeSession`:
 *   1. Active host's ready / degraded / low / auth_required / ineligible snapshots
 *      (preserving cached numeric pools while refreshing).
 *   2. Remote hosts' low (<= 20%) or exhausted quota snapshots whenever those
 *      remote hosts have active running/pending sessions.
 */
export function resolveResidentQuotaEntries(
  params: ResolveResidentQuotaParams,
): readonly ResidentQuotaEntry[] {
  const { quotaByNodeSource, hosts, sessions } = params;
  if (!quotaByNodeSource) return [];
  const lowThreshold =
    typeof params.lowThresholdPercent === "number" &&
    Number.isFinite(params.lowThresholdPercent)
      ? params.lowThresholdPercent
      : 20;

  const hostById = new Map<
    string,
    Pick<HostNode, "id" | "name" | "isLocal" | "status">
  >();
  for (const host of hosts) {
    hostById.set(host.id, host);
  }

  const resolvedActiveHostId =
    (params.activeHostId && hostById.has(params.activeHostId)
      ? params.activeHostId
      : undefined) ??
    hosts.find((h) => h.isLocal)?.id ??
    hosts.find((h) => h.status === "online")?.id ??
    hosts[0]?.id;

  const busyRemoteHostIds = new Set<string>();
  for (const sess of sessions) {
    if (sess.archived || !sess.hostId) continue;
    if (
      sess.status === "running" ||
      sess.status === "approval" ||
      sess.status === "question"
    ) {
      busyRemoteHostIds.add(sess.hostId);
    }
  }

  const entries: ResidentQuotaEntry[] = [];
  for (const [compositeKey, snapshot] of Object.entries(quotaByNodeSource)) {
    const sepIdx = compositeKey.indexOf("::");
    if (sepIdx <= 0) continue;
    const nodeId = compositeKey.slice(0, sepIdx);
    const sourceKey =
      snapshot.sourceKey?.trim() || compositeKey.slice(sepIdx + 2);
    if (!nodeId || !sourceKey) continue;

    const host = hostById.get(nodeId);
    const isActiveHost = nodeId === resolvedActiveHostId;
    const minRemainingPercent = computeMinRemainingPercent(snapshot);
    const isExhausted =
      snapshot.pools.some((p) => !p.informational && p.state === "exhausted") ||
      (minRemainingPercent !== undefined && minRemainingPercent <= 0);
    const isLow =
      isExhausted ||
      (minRemainingPercent !== undefined && minRemainingPercent <= lowThreshold);
    const isAuthRequired =
      snapshot.status === "auth_required" || snapshot.status === "ineligible";
    const hasNumericCache = minRemainingPercent !== undefined;

    if (isActiveHost) {
      const isReadyOrActionable =
        snapshot.status === "ok" ||
        snapshot.status === "degraded" ||
        isAuthRequired ||
        hasNumericCache;
      if (!isReadyOrActionable) continue;
      // Never surface an empty ok/degraded snapshot with zero measurable pools unless auth_required.
      if (!isAuthRequired && !hasNumericCache && !isExhausted) continue;
    } else {
      if (!busyRemoteHostIds.has(nodeId)) continue;
      if (!isLow) continue;
    }

    entries.push({
      nodeId,
      hostName: host?.name ?? nodeId,
      isLocalHost: Boolean(host?.isLocal),
      isActiveHost,
      sourceKey,
      displayName: snapshot.displayName?.trim() || snapshot.engineId || sourceKey,
      snapshot,
      ...(minRemainingPercent !== undefined ? { minRemainingPercent } : {}),
      isLow,
      isExhausted,
      isAuthRequired,
    });
  }

  const urgencyRank = (entry: ResidentQuotaEntry): number => {
    if (entry.isExhausted) return 0;
    if (entry.isAuthRequired) return 1;
    if (entry.isLow) return 2;
    return 3;
  };

  entries.sort((a, b) => {
    if (a.isActiveHost !== b.isActiveHost) return a.isActiveHost ? -1 : 1;
    const rankDiff = urgencyRank(a) - urgencyRank(b);
    if (rankDiff !== 0) return rankDiff;
    const remA = a.minRemainingPercent ?? Number.POSITIVE_INFINITY;
    const remB = b.minRemainingPercent ?? Number.POSITIVE_INFINITY;
    if (remA !== remB) return remA - remB;
    const keyDiff = a.sourceKey.localeCompare(b.sourceKey);
    if (keyDiff !== 0) return keyDiff;
    return a.nodeId.localeCompare(b.nodeId);
  });

  return entries;
}

export function resolveSessionQuotaSnapshot(
  session: Pick<SessionItem, "id" | "hostId" | "provider"> | null | undefined,
  quotaByNodeSource:
    | Readonly<Record<string, ProviderQuotaSnapshot>>
    | undefined,
): { readonly sourceKey: string; readonly snapshot: ProviderQuotaSnapshot } | null {
  if (!session || !session.hostId || !quotaByNodeSource) return null;
  const sourceKey = resolveSessionQuotaSourceKey(session, quotaByNodeSource);
  if (!sourceKey) return null;
  const snapshot = quotaByNodeSource[quotaNodeSourceKey(session.hostId, sourceKey)];
  if (!snapshot) return null;
  return { sourceKey, snapshot };
}

function normalizeMeter(raw: unknown): QuotaMeter | undefined {
  if (!isRec(raw)) return undefined;
  const meterId = optStr(raw.meterId) ?? optStr(raw.id);
  if (!meterId) return undefined;

  const label = optStr(raw.label);
  const window = optStr(raw.window);
  const rawUsedPct = finiteNum(raw.usedPercent);
  const rawRemainingPct = finiteNum(raw.remainingPercent);
  const usedPercent =
    rawUsedPct !== undefined
      ? clampPct(rawUsedPct)
      : rawRemainingPct !== undefined
        ? clampPct(100 - rawRemainingPct)
        : undefined;
  const remainingPercent =
    rawRemainingPct !== undefined
      ? clampPct(rawRemainingPct)
      : rawUsedPct !== undefined
        ? clampPct(100 - rawUsedPct)
        : undefined;
  const usedAmount = finiteNum(raw.usedAmount) ?? finiteNum(raw.used);
  const limitAmount = finiteNum(raw.limitAmount) ?? finiteNum(raw.limit);
  const remainingAmount =
    finiteNum(raw.remainingAmount) ?? finiteNum(raw.remaining);
  const unit = optStr(raw.unit);
  const resetsAt = optStr(raw.resetsAt);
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

function normalizePool(raw: unknown): QuotaPool | undefined {
  if (!isRec(raw)) return undefined;
  const poolId = optStr(raw.poolId) ?? optStr(raw.id);
  if (!poolId) return undefined;

  const label = optStr(raw.label);
  const description = optStr(raw.description);
  const url = safeHttpsUrl(raw.url);
  const informational = raw.informational === true ? true : undefined;
  const models = Array.isArray(raw.models)
    ? raw.models
        .map((item) => optStr(item))
        .filter((item): item is string => item !== undefined)
    : undefined;
  const meters = Array.isArray(raw.meters)
    ? raw.meters
        .map((m) => normalizeMeter(m))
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

function normalizeTier(
  raw: unknown,
): ProviderQuotaSnapshot["tier"] | undefined {
  if (!isRec(raw)) return undefined;
  const id = optStr(raw.id);
  const name = optStr(raw.name);
  if (!id || !name) return undefined;
  const upgradeUri = safeHttpsUrl(raw.upgradeUri);
  return { id, name, ...(upgradeUri ? { upgradeUri } : {}) };
}

export function convertExternalQuotaToProviderSnapshot(
  driverId: string,
  rawQuota: ExternalQuotaSnapshot | Rec | null | undefined,
  engine?: Partial<ExternalEngineInfo> | Rec,
  nowMs: number = Date.now(),
): ProviderQuotaSnapshot | undefined {
  const id = driverId.trim();
  if (!id) return undefined;
  const qRec = isRec(rawQuota) ? rawQuota : null;
  const eRec = isRec(engine) ? engine : undefined;
  if (!qRec && !eRec) return undefined;

  const pools: QuotaPool[] =
    qRec && Array.isArray(qRec.pools)
      ? qRec.pools
          .map((pool) => normalizePool(pool))
          .filter((pool): pool is QuotaPool => pool !== undefined)
      : [];

  const engineStatus = eRec ? optStr(eRec.status) : undefined;
  const rawStatus = qRec ? parseQuotaSnapshotStatus(qRec.status) : undefined;
  const status: QuotaSnapshotStatus =
    rawStatus ??
    (engineStatus === "auth_required"
      ? "auth_required"
      : engineStatus === "ineligible"
        ? "ineligible"
        : qRec
          ? "ok"
          : "unavailable");

  const capturedAtMs = qRec ? finiteNum(qRec.capturedAtMs) : undefined;
  const fetchedAt =
    (qRec ? finiteNum(qRec.fetchedAt) : undefined) ?? capturedAtMs ?? nowMs;
  const source =
    (qRec ? parseQuotaSourceKind(qRec.source) : undefined) ?? "cli_probe";
  const displayName =
    (eRec ? optStr(eRec.displayName) : undefined) ??
    (qRec ? optStr(qRec.displayName) : undefined) ??
    id;
  const tier =
    normalizeTier(eRec?.tier) ?? normalizeTier(qRec?.tier);
  const errorCode =
    status !== "ok"
      ? (qRec ? parseQuotaErrorCode(qRec.errorCode) : undefined) ??
        (status === "auth_required"
          ? "AUTH_REQUIRED"
          : status === "ineligible"
            ? "INELIGIBLE"
            : undefined)
      : undefined;
  const errorMessage =
    status !== "ok"
      ? (qRec ? optStr(qRec.errorMessage) : undefined) ??
        (eRec ? optStr(eRec.reason) : undefined)
      : undefined;
  const verificationUrl =
    status !== "ok"
      ? (qRec ? safeHttpsUrl(qRec.verificationUrl) : undefined) ??
        (eRec ? safeHttpsUrl(eRec.verificationUrl) : undefined)
      : undefined;
  const cooldownUntilMs = qRec ? finiteNum(qRec.cooldownUntilMs) : undefined;
  const refreshing =
    qRec && typeof qRec.refreshing === "boolean" ? qRec.refreshing : undefined;

  return {
    sourceKey: `acp:${id}`,
    engineId: id,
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
    ...(refreshing !== undefined ? { refreshing } : {}),
    ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
  };
}

export function convertExternalEngineToProviderQuota(
  engine: ExternalEngineInfo | Rec,
  nowMs: number = Date.now(),
): ProviderQuotaSnapshot | undefined {
  if (!isRec(engine)) return undefined;
  const id = optStr(engine.id);
  if (!id) return undefined;
  if (!isRec(engine.quota)) {
    const status = optStr(engine.status);
    if (
      engine.enabled === true &&
      (status === "auth_required" || status === "ineligible")
    ) {
      return convertExternalQuotaToProviderSnapshot(id, null, engine, nowMs);
    }
    return undefined;
  }
  return convertExternalQuotaToProviderSnapshot(id, engine.quota, engine, nowMs);
}

/**
 * Normalize either a protocol `ProviderQuotaSnapshot` (`ev.quota`) or an ACP
 * broadcast `quota_update` (`ev.snapshot` + `ev.driverId`) into a unified
 * `ProviderQuotaSnapshot`.
 */
export function convertRawQuotaUpdateToProviderSnapshot(
  rawEvent: Rec,
  fallbackDriverId: string,
  engineMeta?: ExternalEngineInfo,
  fallbackTs: number = Date.now(),
): ProviderQuotaSnapshot | undefined {
  if (isRec(rawEvent.quota)) {
    const q = rawEvent.quota;
    const explicitSourceKey = optStr(q.sourceKey);
    const engineId =
      optStr(q.engineId) ??
      (explicitSourceKey?.startsWith("acp:")
        ? explicitSourceKey.slice("acp:".length).trim()
        : undefined) ??
      optStr(rawEvent.driverId) ??
      fallbackDriverId;
    const providerId = optStr(q.providerId);
    const sourceKey =
      explicitSourceKey ?? (engineId ? `acp:${engineId}` : providerId);
    if (!sourceKey) return undefined;

    const pools = Array.isArray(q.pools)
      ? q.pools
          .map((p) => normalizePool(p))
          .filter((p): p is QuotaPool => p !== undefined)
      : [];
    const parsedStatus = parseQuotaSnapshotStatus(q.status) ?? "ok";
    const status: QuotaSnapshotStatus =
      parsedStatus === "unavailable" && pools.length > 0
        ? "degraded"
        : parsedStatus;
    const source = parseQuotaSourceKind(q.source) ?? "acp_protocol";
    const capturedAtMs = finiteNum(q.capturedAtMs);
    const fetchedAt = finiteNum(q.fetchedAt) ?? capturedAtMs ?? fallbackTs;
    const displayName =
      optStr(q.displayName) ??
      optStr(rawEvent.displayName) ??
      engineMeta?.displayName ??
      engineId;
    const tier =
      normalizeTier(q.tier) ??
      normalizeTier(rawEvent.tier) ??
      normalizeTier(engineMeta?.tier);
    const errorCode =
      status !== "ok" ? parseQuotaErrorCode(q.errorCode) : undefined;
    const errorMessage =
      status !== "ok" ? optStr(q.errorMessage) : undefined;
    const verificationUrl =
      status !== "ok" ? safeHttpsUrl(q.verificationUrl) : undefined;
    const cooldownUntilMs =
      finiteNum(q.cooldownUntilMs) ?? finiteNum(rawEvent.cooldownUntilMs);
    const refreshing =
      typeof q.refreshing === "boolean" ? q.refreshing : undefined;

    return {
      sourceKey,
      ...(engineId ? { engineId } : {}),
      ...(providerId ? { providerId } : {}),
      ...(displayName ? { displayName } : {}),
      source,
      status,
      fetchedAt,
      ...(capturedAtMs !== undefined ? { capturedAtMs } : {}),
      pools,
      ...(tier ? { tier } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(verificationUrl ? { verificationUrl } : {}),
      ...(refreshing !== undefined ? { refreshing } : {}),
      ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
    };
  }

  if (isRec(rawEvent.snapshot)) {
    const driverId = optStr(rawEvent.driverId) ?? fallbackDriverId;
    if (!driverId) return undefined;
    const mergedEngine: Rec = {
      ...(engineMeta ? (engineMeta as unknown as Rec) : {}),
      ...(optStr(rawEvent.displayName)
        ? { displayName: optStr(rawEvent.displayName) }
        : {}),
      ...(isRec(rawEvent.tier) ? { tier: rawEvent.tier } : {}),
    };
    const mergedQuota: Rec = {
      ...rawEvent.snapshot,
      ...(finiteNum(rawEvent.fetchedAt) !== undefined
        ? { fetchedAt: finiteNum(rawEvent.fetchedAt) }
        : {}),
      ...(finiteNum(rawEvent.cooldownUntilMs) !== undefined
        ? { cooldownUntilMs: finiteNum(rawEvent.cooldownUntilMs) }
        : {}),
    };
    return convertExternalQuotaToProviderSnapshot(
      driverId,
      mergedQuota,
      mergedEngine,
      fallbackTs,
    );
  }

  return undefined;
}

export function upsertNodeQuotaSnapshot(
  state: DesktopSnapshot,
  nodeId: string,
  snapshot: ProviderQuotaSnapshot,
  opts?: { readonly onlyIfNewer?: boolean },
): boolean {
  if (!nodeId || !snapshot.sourceKey) return false;
  if (!state.quotaByNodeSource) {
    state.quotaByNodeSource = {};
  }
  const key = quotaNodeSourceKey(nodeId, snapshot.sourceKey);
  const prev = state.quotaByNodeSource[key];
  let effectiveSnapshot = snapshot;
  if (
    prev &&
    prev.pools.length > 0 &&
    snapshot.refreshing === true &&
    snapshot.pools.length === 0 &&
    snapshot.status === "unavailable"
  ) {
    effectiveSnapshot = {
      ...snapshot,
      status: prev.status,
      pools: prev.pools,
      ...(prev.tier && !snapshot.tier ? { tier: prev.tier } : {}),
      ...(prev.capturedAtMs !== undefined && snapshot.capturedAtMs === undefined
        ? { capturedAtMs: prev.capturedAtMs }
        : {}),
    };
  }
  if (prev && opts?.onlyIfNewer) {
    const prevTs = Math.max(prev.fetchedAt ?? 0, prev.capturedAtMs ?? 0);
    const nextTs = Math.max(
      effectiveSnapshot.fetchedAt ?? 0,
      effectiveSnapshot.capturedAtMs ?? 0,
    );
    if (nextTs <= prevTs) return false;
  }
  if (prev && JSON.stringify(prev) === JSON.stringify(effectiveSnapshot)) {
    return false;
  }
  state.quotaByNodeSource[key] = effectiveSnapshot;
  return true;
}

export function replaceNodeQuotas(
  state: DesktopSnapshot,
  nodeId: string,
  quotas: readonly ProviderQuotaSnapshot[],
  opts?: { readonly pruneMissing?: boolean },
): boolean {
  if (!nodeId) return false;
  if (!state.quotaByNodeSource) {
    state.quotaByNodeSource = {};
  }
  let changed = false;
  const incomingKeys = new Set<string>();
  for (const snapshot of quotas) {
    if (!snapshot.sourceKey) continue;
    const key = quotaNodeSourceKey(nodeId, snapshot.sourceKey);
    incomingKeys.add(key);
    if (upsertNodeQuotaSnapshot(state, nodeId, snapshot)) {
      changed = true;
    }
  }
  if (opts?.pruneMissing) {
    const prefix = `${nodeId}::`;
    for (const existingKey of Object.keys(state.quotaByNodeSource)) {
      if (existingKey.startsWith(prefix) && !incomingKeys.has(existingKey)) {
        delete state.quotaByNodeSource[existingKey];
        changed = true;
      }
    }
  }
  return changed;
}

export function removeNodeQuota(
  state: DesktopSnapshot,
  nodeId: string,
  sourceKey: string,
): boolean {
  if (!nodeId || !sourceKey || !state.quotaByNodeSource) return false;
  const key = quotaNodeSourceKey(nodeId, sourceKey);
  if (!(key in state.quotaByNodeSource)) return false;
  delete state.quotaByNodeSource[key];
  return true;
}

export function setNodeQuotaRefreshing(
  state: DesktopSnapshot,
  nodeId: string,
  sourceKey: string | undefined,
  refreshing: boolean,
): boolean {
  if (!nodeId || !state.quotaByNodeSource) return false;
  let changed = false;
  if (sourceKey) {
    const key = quotaNodeSourceKey(nodeId, sourceKey);
    const prev = state.quotaByNodeSource[key];
    if (prev && Boolean(prev.refreshing) !== refreshing) {
      state.quotaByNodeSource[key] = { ...prev, refreshing };
      changed = true;
    }
    return changed;
  }
  const prefix = `${nodeId}::`;
  for (const [key, prev] of Object.entries(state.quotaByNodeSource)) {
    if (key.startsWith(prefix) && Boolean(prev.refreshing) !== refreshing) {
      state.quotaByNodeSource[key] = { ...prev, refreshing };
      changed = true;
    }
  }
  return changed;
}

export function upsertExternalEngineInState(
  state: DesktopSnapshot,
  nodeId: string,
  engine: ExternalEngineInfo,
): boolean {
  if (!nodeId || !engine.id) return false;
  if (!state.externalEnginesByNode) {
    state.externalEnginesByNode = {};
  }
  const list = state.externalEnginesByNode[nodeId] ?? [];
  const idx = list.findIndex((item) => item.id === engine.id);
  if (idx >= 0) {
    if (JSON.stringify(list[idx]) === JSON.stringify(engine)) return false;
    const next = [...list];
    next[idx] = engine;
    state.externalEnginesByNode[nodeId] = next;
    return true;
  }
  state.externalEnginesByNode[nodeId] = [...list, engine];
  return true;
}

export function upsertEngineAuthStatusInState(
  state: DesktopSnapshot,
  nodeId: string,
  engineId: string,
  authStatus: HostEngineAuthStatus,
  opts?: { readonly clearQuota?: boolean },
): boolean {
  if (!nodeId || !engineId) return false;
  const list = state.externalEnginesByNode?.[nodeId];
  if (!list || list.length === 0) return false;
  const driverId = engineId.replace(/^acp:/u, "").trim();
  const idx = list.findIndex(
    (item) => item.id === driverId || `acp:${item.id}` === engineId,
  );
  if (idx < 0) return false;
  const prev = list[idx]!;
  let nextStatus = prev.status;
  if (
    authStatus.state === "unauthenticated" &&
    (prev.status === "ready" || prev.status === "installed")
  ) {
    nextStatus = "auth_required";
  } else if (
    (authStatus.state === "authenticated" ||
      authStatus.state === "not_required") &&
    prev.status === "auth_required"
  ) {
    nextStatus = prev.enabled ? "ready" : "installed";
  }
  const nextAuthMethods =
    authStatus.authMethods.length > 0
      ? authStatus.authMethods
      : prev.authMethods;
  const next: ExternalEngineInfo = {
    ...prev,
    status: nextStatus,
    authStatus,
    ...(nextAuthMethods ? { authMethods: nextAuthMethods } : {}),
    ...(opts?.clearQuota ? { quota: undefined } : {}),
  };
  if (JSON.stringify(prev) === JSON.stringify(next)) return false;
  const copy = [...list];
  copy[idx] = next;
  state.externalEnginesByNode[nodeId] = copy;
  return true;
}
