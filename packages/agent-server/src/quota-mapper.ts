import {
  parseQuotaErrorCode,
  parseQuotaMeterStatus,
  parseQuotaPoolState,
  parseQuotaSnapshotStatus,
  parseQuotaSourceKind,
  type ProviderQuotaSnapshot,
  type QuotaErrorCode,
  type QuotaMeter,
  type QuotaPool,
  type QuotaSnapshotStatus,
  type QuotaSourceKind,
} from '@metis/protocol'

export interface AcpQuotaMeterLike {
  readonly meterId: string
  readonly label?: string
  readonly window?: string
  readonly usedPercent?: number
  readonly remainingPercent?: number
  readonly used?: number
  readonly limit?: number
  readonly remaining?: number
  readonly usedAmount?: number
  readonly limitAmount?: number
  readonly remainingAmount?: number
  readonly unit?: string
  readonly resetsAt?: string
  readonly status?: string
}

export interface AcpQuotaPoolLike {
  readonly poolId: string
  readonly label?: string
  readonly description?: string
  readonly url?: string
  readonly informational?: boolean
  readonly state?: string
  readonly models?: readonly string[]
  readonly meters?: readonly AcpQuotaMeterLike[]
}

export interface AcpQuotaSnapshotLike {
  readonly source?: string
  readonly capturedAtMs?: number
  readonly pools?: readonly AcpQuotaPoolLike[]
  readonly displayName?: string
  readonly errorCode?: string
}

export interface AcpQuotaTierLike {
  readonly id: string
  readonly name: string
  readonly upgradeUri?: string
}

export interface AcpQuotaSnapshotMappingInput {
  readonly driverId: string
  readonly sourceKey?: string
  readonly displayName?: string
  readonly snapshot?: AcpQuotaSnapshotLike
  readonly status?: QuotaSnapshotStatus
  readonly fetchedAt?: number
  readonly tier?: AcpQuotaTierLike
  readonly errorCode?: QuotaErrorCode | string
  readonly errorMessage?: string
  readonly verificationUrl?: string
  readonly refreshing?: boolean
  readonly cooldownUntilMs?: number
  readonly fallbackSource?: QuotaSourceKind
  readonly nowMs?: number
}

export interface NormalizeAcpQuotaEventContext {
  readonly driverId?: string
  readonly displayName?: string
  readonly tier?: AcpQuotaTierLike
  readonly cooldownUntilMs?: number
}

const MAX_QUOTA_ERROR_MESSAGE_CHARS = 240

// eslint-disable-next-line no-control-regex -- intentionally stripping terminal escape sequences
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

const SECRET_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [
    /\b(?:AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z._-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
    '[REDACTED]',
  ],
  [
    /\b(?:sk|pk|rk|pat|ghp|gho|ghu|ghs|ghr|glpat|github_pat|xox[a-z])[_-][A-Za-z0-9_-]{12,}\b/g,
    '[REDACTED]',
  ],
  [
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|token|authorization)\s*([:=])\s*(['"]?)[^\s'",;]{6,}\3/gi,
    '$1$2[REDACTED]',
  ],
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function safeHttpsUrl(value: unknown): string | undefined {
  const raw = optStr(value)
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' ? raw : undefined
  } catch {
    return undefined
  }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function clampPct(value: number): number {
  const clamped = Math.max(0, Math.min(100, value))
  return Math.round(clamped * 100) / 100
}

/**
 * Strip ANSI sequences, redact common secret/token formats, collapse whitespace,
 * and truncate error strings so quota error messages never leak secrets or large stderr dumps.
 */
export function sanitizeQuotaErrorMessage(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  let cleaned = raw.replace(ANSI_ESCAPE_RE, '')
  for (const [pattern, replacement] of SECRET_REPLACEMENTS) {
    cleaned = cleaned.replace(pattern, replacement)
  }
  cleaned = cleaned.replace(/\s+/g, ' ').trim()
  if (!cleaned) return undefined
  if (cleaned.length <= MAX_QUOTA_ERROR_MESSAGE_CHARS) return cleaned
  return `${cleaned.slice(0, MAX_QUOTA_ERROR_MESSAGE_CHARS - 1)}…`
}

export function toProtocolQuotaMeter(raw: AcpQuotaMeterLike): QuotaMeter | undefined {
  const meterId = optStr(raw.meterId)
  if (!meterId) return undefined

  const label = optStr(raw.label)
  const window = optStr(raw.window)
  const rawUsedPct = finiteNumber(raw.usedPercent)
  const rawRemainingPct = finiteNumber(raw.remainingPercent)
  const usedPercent =
    rawUsedPct !== undefined
      ? clampPct(rawUsedPct)
      : rawRemainingPct !== undefined
        ? clampPct(100 - rawRemainingPct)
        : undefined
  const remainingPercent =
    rawRemainingPct !== undefined
      ? clampPct(rawRemainingPct)
      : rawUsedPct !== undefined
        ? clampPct(100 - rawUsedPct)
        : undefined
  const usedAmount = finiteNumber(raw.usedAmount) ?? finiteNumber(raw.used)
  const limitAmount = finiteNumber(raw.limitAmount) ?? finiteNumber(raw.limit)
  const remainingAmount = finiteNumber(raw.remainingAmount) ?? finiteNumber(raw.remaining)
  const unit = optStr(raw.unit)
  const resetsAt = optStr(raw.resetsAt)
  const status = parseQuotaMeterStatus(raw.status)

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
  }
}

export function toProtocolQuotaPool(raw: AcpQuotaPoolLike): QuotaPool | undefined {
  const poolId = optStr(raw.poolId)
  if (!poolId) return undefined

  const label = optStr(raw.label)
  const description = optStr(raw.description)
  const url = safeHttpsUrl(raw.url)
  const informational = raw.informational === true ? true : undefined
  const models = Array.isArray(raw.models)
    ? raw.models.map((item) => optStr(item)).filter((item): item is string => item !== undefined)
    : undefined
  const meters = Array.isArray(raw.meters)
    ? raw.meters
        .map((meter) => (isRecord(meter) ? toProtocolQuotaMeter(meter as unknown as AcpQuotaMeterLike) : undefined))
        .filter((meter): meter is QuotaMeter => meter !== undefined)
    : []
  const state =
    parseQuotaPoolState(raw.state) ??
    (informational || meters.length === 0 ? 'unavailable' : 'available')

  return {
    poolId,
    ...(label ? { label } : {}),
    ...(description ? { description } : {}),
    ...(url ? { url } : {}),
    ...(informational ? { informational } : {}),
    state,
    ...(models && models.length > 0 ? { models } : {}),
    meters,
  }
}

function normalizeTier(raw: unknown): AcpQuotaTierLike | undefined {
  if (!isRecord(raw)) return undefined
  const id = optStr(raw.id)
  const name = optStr(raw.name)
  if (!id || !name) return undefined
  const upgradeUri = safeHttpsUrl(raw.upgradeUri)
  return {
    id,
    name,
    ...(upgradeUri ? { upgradeUri } : {}),
  }
}

/**
 * Pure converter mapping an ACP engine's cached quota snapshot / probe outcome
 * into the provider-neutral `@metis/protocol` `ProviderQuotaSnapshot`.
 *
 * Preserves last valid `pools` and `capturedAtMs` with `status: 'degraded'`
 * whenever a refresh fails after a prior successful snapshot. Never populates
 * `credits` (reserved for opt-in credit-backed providers).
 */
export function toProviderQuotaSnapshot(
  input: AcpQuotaSnapshotMappingInput,
): ProviderQuotaSnapshot {
  const driverId = optStr(input.driverId) ?? 'unknown'
  const sourceKey = optStr(input.sourceKey) ?? `acp:${driverId}`
  const displayName =
    optStr(input.displayName) ?? optStr(input.snapshot?.displayName) ?? driverId

  const pools: QuotaPool[] = Array.isArray(input.snapshot?.pools)
    ? input.snapshot.pools
        .map((pool) => (isRecord(pool) ? toProtocolQuotaPool(pool as unknown as AcpQuotaPoolLike) : undefined))
        .filter((pool): pool is QuotaPool => pool !== undefined)
    : []

  const source: QuotaSourceKind =
    parseQuotaSourceKind(input.snapshot?.source) ?? input.fallbackSource ?? 'cli_probe'

  let status: QuotaSnapshotStatus
  if (input.status) {
    status = input.status === 'unavailable' && pools.length > 0 ? 'degraded' : input.status
  } else if (input.snapshot) {
    status = 'ok'
  } else {
    status = 'unavailable'
  }

  const capturedAtMs = finiteNumber(input.snapshot?.capturedAtMs)
  const fetchedAt =
    finiteNumber(input.fetchedAt) ?? capturedAtMs ?? finiteNumber(input.nowMs) ?? Date.now()
  const tier = normalizeTier(input.tier)

  const resolvedErrorCode =
    status !== 'ok'
      ? parseQuotaErrorCode(input.errorCode) ??
        parseQuotaErrorCode(input.snapshot?.errorCode) ??
        (status === 'auth_required'
          ? 'AUTH_REQUIRED'
          : status === 'ineligible'
            ? 'INELIGIBLE'
            : undefined)
      : undefined
  const errorMessage = status !== 'ok' ? sanitizeQuotaErrorMessage(input.errorMessage) : undefined
  const verificationUrl = status !== 'ok' ? safeHttpsUrl(input.verificationUrl) : undefined
  const cooldownUntilMs = finiteNumber(input.cooldownUntilMs)

  return {
    sourceKey,
    engineId: driverId,
    displayName,
    source,
    status,
    fetchedAt,
    ...(capturedAtMs !== undefined ? { capturedAtMs } : {}),
    pools,
    ...(tier ? { tier } : {}),
    ...(resolvedErrorCode ? { errorCode: resolvedErrorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(verificationUrl ? { verificationUrl } : {}),
    ...(typeof input.refreshing === 'boolean' ? { refreshing: input.refreshing } : {}),
    ...(cooldownUntilMs !== undefined && cooldownUntilMs > 0 ? { cooldownUntilMs } : {}),
  }
}

/**
 * Normalize a raw ACP `quota_update` session event payload into a provider-neutral
 * `ProviderQuotaSnapshot`. Accepts either an already-normalized `quota` object or
 * an ACP `snapshot` payload enriched with optional driver/cache context.
 */
export function normalizeRawQuotaUpdateEvent(
  rawEvent: Record<string, unknown>,
  fallbackTimestampMs: number,
  context?: NormalizeAcpQuotaEventContext,
): ProviderQuotaSnapshot | undefined {
  if (isRecord(rawEvent.quota)) {
    const q = rawEvent.quota
    const explicitSourceKey = optStr(q.sourceKey)
    const engineId =
      optStr(q.engineId) ??
      (explicitSourceKey?.startsWith('acp:')
        ? explicitSourceKey.slice('acp:'.length).trim()
        : undefined) ??
      optStr(rawEvent.driverId) ??
      optStr(context?.driverId)
    const providerId = optStr(q.providerId)
    const sourceKey =
      explicitSourceKey ?? (engineId ? `acp:${engineId}` : providerId)
    if (!sourceKey) return undefined

    const pools = Array.isArray(q.pools)
      ? q.pools
          .map((pool) => (isRecord(pool) ? toProtocolQuotaPool(pool as unknown as AcpQuotaPoolLike) : undefined))
          .filter((pool): pool is QuotaPool => pool !== undefined)
      : []
    const parsedStatus = parseQuotaSnapshotStatus(q.status) ?? 'ok'
    const status: QuotaSnapshotStatus =
      parsedStatus === 'unavailable' && pools.length > 0 ? 'degraded' : parsedStatus
    const source = parseQuotaSourceKind(q.source) ?? 'acp_protocol'
    const fetchedAt = finiteNumber(q.fetchedAt) ?? fallbackTimestampMs
    const capturedAtMs = finiteNumber(q.capturedAtMs)
    const displayName = optStr(q.displayName) ?? optStr(context?.displayName) ?? engineId
    const tier = normalizeTier(q.tier) ?? normalizeTier(context?.tier)
    const errorCode = status !== 'ok' ? parseQuotaErrorCode(q.errorCode) : undefined
    const errorMessage =
      status !== 'ok' ? sanitizeQuotaErrorMessage(optStr(q.errorMessage)) : undefined
    const verificationUrl = status !== 'ok' ? safeHttpsUrl(q.verificationUrl) : undefined
    const cooldownUntilMs =
      finiteNumber(q.cooldownUntilMs) ?? finiteNumber(context?.cooldownUntilMs)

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
      ...(typeof q.refreshing === 'boolean' ? { refreshing: q.refreshing } : {}),
      ...(cooldownUntilMs !== undefined && cooldownUntilMs > 0 ? { cooldownUntilMs } : {}),
    }
  }

  const rawSnapshot = isRecord(rawEvent.snapshot)
    ? rawEvent.snapshot
    : Array.isArray(rawEvent.pools)
      ? rawEvent
      : undefined
  if (!rawSnapshot) return undefined

  const explicitSourceKey = optStr(rawEvent.sourceKey)
  const driverId =
    optStr(rawEvent.driverId) ??
    optStr(rawEvent.engineId) ??
    (explicitSourceKey?.startsWith('acp:')
      ? explicitSourceKey.slice('acp:'.length).trim()
      : undefined) ??
    optStr(context?.driverId) ??
    'unknown'

  const status = parseQuotaSnapshotStatus(rawEvent.status) ?? 'ok'
  const fetchedAt =
    finiteNumber(rawEvent.fetchedAt) ??
    finiteNumber(rawSnapshot.capturedAtMs) ??
    fallbackTimestampMs
  const displayName =
    optStr(rawEvent.displayName) ??
    optStr(rawSnapshot.displayName) ??
    optStr(context?.displayName) ??
    driverId
  const tier = normalizeTier(rawEvent.tier) ?? normalizeTier(context?.tier)
  const cooldownUntilMs =
    finiteNumber(rawEvent.cooldownUntilMs) ?? finiteNumber(context?.cooldownUntilMs)

  return toProviderQuotaSnapshot({
    driverId,
    ...(explicitSourceKey ? { sourceKey: explicitSourceKey } : {}),
    displayName,
    snapshot: rawSnapshot as unknown as AcpQuotaSnapshotLike,
    status,
    fetchedAt,
    ...(tier ? { tier } : {}),
    errorCode: optStr(rawEvent.errorCode) ?? optStr(rawSnapshot.errorCode),
    errorMessage: optStr(rawEvent.errorMessage) ?? optStr(rawEvent.reason),
    verificationUrl: optStr(rawEvent.verificationUrl),
    ...(typeof rawEvent.refreshing === 'boolean' ? { refreshing: rawEvent.refreshing } : {}),
    ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
    fallbackSource: 'acp_protocol',
    nowMs: fallbackTimestampMs,
  })
}
