import type { ProviderQuotaSnapshot, QuotaMeter, QuotaPool } from '@metis/protocol'

export type QuotaMatchStrategy = 'exact' | 'family' | 'tightest' | 'fallback'

export type QuotaSeverity = 'ok' | 'warning' | 'danger' | 'unavailable' | 'info'

export interface MatchedQuotaPool {
  readonly pool: QuotaPool
  readonly primaryMeter?: QuotaMeter
  readonly matchedBy: QuotaMatchStrategy
  readonly severity: QuotaSeverity
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function clampPercent(value: number): number {
  return round1(Math.max(0, Math.min(100, value)))
}

/**
 * Resolve a meter's remaining percentage in `[0, 100]`, returning `undefined`
 * for unavailable meters or meters without percentage / bounded-count data.
 */
export function getQuotaMeterRemainingPercent(meter: QuotaMeter): number | undefined {
  if (meter.status === 'unavailable') return undefined

  if (typeof meter.remainingPercent === 'number' && Number.isFinite(meter.remainingPercent)) {
    return clampPercent(meter.remainingPercent)
  }
  if (typeof meter.usedPercent === 'number' && Number.isFinite(meter.usedPercent)) {
    return clampPercent(100 - meter.usedPercent)
  }
  if (
    typeof meter.remainingAmount === 'number' &&
    Number.isFinite(meter.remainingAmount) &&
    typeof meter.limitAmount === 'number' &&
    Number.isFinite(meter.limitAmount) &&
    meter.limitAmount > 0
  ) {
    return clampPercent((meter.remainingAmount / meter.limitAmount) * 100)
  }
  if (
    typeof meter.usedAmount === 'number' &&
    Number.isFinite(meter.usedAmount) &&
    typeof meter.limitAmount === 'number' &&
    Number.isFinite(meter.limitAmount) &&
    meter.limitAmount > 0
  ) {
    return clampPercent(((meter.limitAmount - meter.usedAmount) / meter.limitAmount) * 100)
  }
  return undefined
}

/**
 * Format a quota window token (ISO-8601 duration such as `PT5H` / `P7D` or
 * human labels like `five_hour` / `weekly`) into a compact UI label.
 */
export function formatQuotaWindowLabel(window?: string): string {
  if (!window) return ''
  const trimmed = window.trim()
  if (!trimmed) return ''

  const upper = trimmed.toUpperCase()
  const isoMinutes = /^PT(\d+)M$/.exec(upper)
  if (isoMinutes?.[1]) return `${Number(isoMinutes[1])}m`

  const isoHours = /^PT(\d+)H$/.exec(upper)
  if (isoHours?.[1]) return `${Number(isoHours[1])}h`

  const isoDays = /^P(\d+)D$/.exec(upper)
  if (isoDays?.[1]) return `${Number(isoDays[1])}d`

  const isoWeeks = /^P(\d+)W$/.exec(upper)
  if (isoWeeks?.[1]) return `${Number(isoWeeks[1]) * 7}d`

  const isoMonths = /^P(\d+)M$/.exec(upper)
  if (isoMonths?.[1]) return `${Number(isoMonths[1])}mo`

  const lower = trimmed.toLowerCase()
  if (/^(?:5[\s_-]*h|five[\s_-]*hour)/.test(lower)) return '5h'
  if (/^(?:24[\s_-]*h|1[\s_-]*d|daily|day)$/.test(lower)) return '1d'
  if (/^(?:7[\s_-]*d|seven[\s_-]*day|weekly|week)$/.test(lower)) return '7d'
  if (/^(?:30[\s_-]*d|1[\s_-]*mo|monthly|month)$/.test(lower)) return '1mo'

  return trimmed
}

function parseWindowDurationSeconds(window?: string, meterId?: string, label?: string): number {
  const candidates = [window, meterId, label]
  for (const raw of candidates) {
    if (!raw) continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const upper = trimmed.toUpperCase()

    const isoMinutes = /^PT(\d+)M$/.exec(upper)
    if (isoMinutes?.[1]) return Number(isoMinutes[1]) * 60
    const isoHours = /^PT(\d+)H$/.exec(upper)
    if (isoHours?.[1]) return Number(isoHours[1]) * 3600
    const isoDays = /^P(\d+)D$/.exec(upper)
    if (isoDays?.[1]) return Number(isoDays[1]) * 86_400
    const isoWeeks = /^P(\d+)W$/.exec(upper)
    if (isoWeeks?.[1]) return Number(isoWeeks[1]) * 7 * 86_400
    const isoMonths = /^P(\d+)M$/.exec(upper)
    if (isoMonths?.[1]) return Number(isoMonths[1]) * 30 * 86_400

    const lower = trimmed.toLowerCase()
    const numHours = /\b(\d+)\s*(?:h|hr|hour|hours)\b/.exec(lower)
    if (numHours?.[1]) return Number(numHours[1]) * 3600
    if (/five[\s_-]*hour|5[\s_-]*h/.test(lower)) return 5 * 3600
    if (/daily|24[\s_-]*h|\b1[\s_-]*d\b/.test(lower)) return 86_400
    if (/weekly|seven[\s_-]*day|7[\s_-]*d/.test(lower)) return 7 * 86_400
    if (/monthly|30[\s_-]*d/.test(lower)) return 30 * 86_400
  }
  return Number.POSITIVE_INFINITY
}

function isMeterExceeded(meter: QuotaMeter): boolean {
  if (meter.status === 'unavailable') return false
  if (meter.status === 'exceeded') return true
  const remPct = getQuotaMeterRemainingPercent(meter)
  if (remPct !== undefined && remPct <= 0) return true
  if (
    typeof meter.remainingAmount === 'number' &&
    Number.isFinite(meter.remainingAmount) &&
    meter.remainingAmount <= 0
  ) {
    return true
  }
  return false
}

/**
 * Select the primary meter to surface for a pool:
 * 1. Any exceeded meter comes first (preferring shorter window on tie).
 * 2. Otherwise the valid (non-unavailable) meter with lowest remaining ratio
 *    (preferring shorter window such as `PT5H` on tie).
 * 3. Falls back to the first meter only if all meters are unavailable.
 */
export function selectPrimaryQuotaMeter(pool: QuotaPool): QuotaMeter | undefined {
  if (pool.meters.length === 0) return undefined

  const indexed = pool.meters.map((meter, index) => ({
    meter,
    index,
    windowSec: parseWindowDurationSeconds(meter.window, meter.meterId, meter.label),
    remPct: getQuotaMeterRemainingPercent(meter),
  }))

  const exceeded = indexed.filter((item) => isMeterExceeded(item.meter))
  if (exceeded.length > 0) {
    exceeded.sort((a, b) => a.windowSec - b.windowSec || a.index - b.index)
    return exceeded[0]?.meter
  }

  const available = indexed.filter((item) => item.meter.status !== 'unavailable')
  if (available.length > 0) {
    available.sort((a, b) => {
      const aHasPct = a.remPct !== undefined
      const bHasPct = b.remPct !== undefined
      if (aHasPct && bHasPct) {
        if (a.remPct! !== b.remPct!) return a.remPct! - b.remPct!
      } else if (aHasPct !== bHasPct) {
        return aHasPct ? -1 : 1
      } else {
        const aAmt = a.meter.remainingAmount ?? Number.POSITIVE_INFINITY
        const bAmt = b.meter.remainingAmount ?? Number.POSITIVE_INFINITY
        if (aAmt !== bAmt) return aAmt - bAmt
      }
      return a.windowSec - b.windowSec || a.index - b.index
    })
    return available[0]?.meter
  }

  return pool.meters[0]
}

/**
 * Compute UI severity for a quota pool + primary meter:
 * - `informational` => `'info'`
 * - `exhausted` or `remainingPercent <= 5` => `'danger'`
 * - `remainingPercent <= 20` or `warning` => `'warning'`
 * - `unavailable` => `'unavailable'`
 * - otherwise => `'ok'`
 */
export function computeQuotaSeverity(pool: QuotaPool, primaryMeter?: QuotaMeter): QuotaSeverity {
  if (pool.informational === true) return 'info'
  if (pool.state === 'exhausted') return 'danger'

  if (primaryMeter) {
    if (isMeterExceeded(primaryMeter)) return 'danger'
    const remPct = getQuotaMeterRemainingPercent(primaryMeter)
    if (remPct !== undefined) {
      if (remPct <= 5) return 'danger'
      if (remPct <= 20) return 'warning'
      return 'ok'
    }
    if (primaryMeter.status === 'warning') return 'warning'
    if (primaryMeter.status === 'unavailable') return 'unavailable'
    if (primaryMeter.status === 'ok') return 'ok'
  }

  if (pool.state === 'unavailable') return 'unavailable'
  return 'ok'
}

const EFFORT_SUFFIX_RE = /-(?:none|minimal|low|medium|med|high|xhigh|max)$/i
const PAREN_EFFORT_RE = /\s*\((?:none|minimal|low|medium|med|high|xhigh|max)\)\s*$/i
const PROVIDER_PREFIX_RE = /^(?:agy|google|anthropic|openai|deepseek|codex|claude)\//i
const DESCRIPTION_MODELS_RE = /(?:models\s+(?:within|in)\s+this\s+group|included\s+models)\s*:\s*([^\n]+)/i

function normalizeModelSlug(raw: string): string {
  let value = raw.trim().toLowerCase()
  value = value.replace(PROVIDER_PREFIX_RE, '')
  value = value.replace(PAREN_EFFORT_RE, '')
  value = value.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  value = value.replace(EFFORT_SUFFIX_RE, '')
  return value
}

function modelTokenSignature(slug: string): string {
  const tokens = slug.split('-').filter(Boolean)
  if (tokens.length < 2) return slug
  return [...tokens].sort().join('-')
}

function collectPoolModelCandidates(pool: QuotaPool): string[] {
  const out: string[] = []
  if (pool.models) {
    for (const m of pool.models) {
      if (m.trim()) out.push(m.trim())
    }
  }
  if (pool.description) {
    const match = DESCRIPTION_MODELS_RE.exec(pool.description)
    if (match?.[1]) {
      for (const part of match[1].split(/[,;·]|\s+and\s+/i)) {
        const cleaned = part.replace(/\.+$/, '').trim()
        if (cleaned) out.push(cleaned)
      }
    }
  }
  return out
}

function poolMatchesModelExact(pool: QuotaPool, targetSlug: string, targetSig: string): boolean {
  if (!targetSlug) return false
  const candidates = collectPoolModelCandidates(pool)
  for (const candidate of candidates) {
    const slug = normalizeModelSlug(candidate)
    if (!slug) continue
    if (slug === targetSlug) return true
    if (targetSig && slug.includes('-') && modelTokenSignature(slug) === targetSig) return true
  }
  return false
}

type PrimaryFamily = 'gemini' | 'claude' | 'gpt' | 'deepseek'

interface FamilySignals {
  readonly primary: ReadonlySet<PrimaryFamily>
  readonly sub: ReadonlySet<string>
}

const SUB_FAMILIES = [
  'flash',
  'pro',
  'ultra',
  'mini',
  'nano',
  'opus',
  'sonnet',
  'haiku',
  'codex',
  'hydrogen',
  'neon',
  'carbon',
  'orchestrator',
] as const

const CONFLICTING_SUB_GROUPS: ReadonlyArray<readonly string[]> = [
  ['flash', 'pro', 'ultra'],
  ['opus', 'sonnet', 'haiku'],
]

function extractFamilySignals(text: string): FamilySignals {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  const tokenSet = new Set(tokens)
  const primary = new Set<PrimaryFamily>()

  if (
    tokenSet.has('gemini') ||
    tokenSet.has('orchestrator') ||
    tokenSet.has('hydrogen') ||
    tokenSet.has('neon') ||
    tokenSet.has('carbon')
  ) {
    primary.add('gemini')
  }
  if (
    tokenSet.has('claude') ||
    tokenSet.has('sonnet') ||
    tokenSet.has('opus') ||
    tokenSet.has('haiku')
  ) {
    primary.add('claude')
  }
  if (
    tokenSet.has('gpt') ||
    tokenSet.has('codex') ||
    tokenSet.has('o1') ||
    tokenSet.has('o3') ||
    tokenSet.has('o4') ||
    tokens.some((t) => /^gpt\d/.test(t))
  ) {
    primary.add('gpt')
  }
  if (tokenSet.has('deepseek')) {
    primary.add('deepseek')
  }

  const sub = new Set<string>()
  for (const name of SUB_FAMILIES) {
    if (tokenSet.has(name)) sub.add(name)
  }

  return { primary, sub }
}

function scorePoolFamilyMatch(pool: QuotaPool, target: FamilySignals): number {
  if (target.primary.size === 0 && target.sub.size === 0) return 0
  const poolText = [
    pool.poolId,
    pool.label ?? '',
    pool.description ?? '',
    ...(pool.models ?? []),
  ].join(' ')
  const poolSignals = extractFamilySignals(poolText)

  let primaryHits = 0
  for (const fam of target.primary) {
    if (poolSignals.primary.has(fam)) primaryHits += 1
  }

  let subHits = 0
  for (const s of target.sub) {
    if (poolSignals.sub.has(s)) subHits += 1
  }

  if (primaryHits === 0 && subHits === 0) return 0

  let score = primaryHits * 10 + subHits * 5
  for (const group of CONFLICTING_SUB_GROUPS) {
    const targetMembers = group.filter((m) => target.sub.has(m))
    const poolMembers = group.filter((m) => poolSignals.sub.has(m))
    if (
      targetMembers.length > 0 &&
      poolMembers.length > 0 &&
      !targetMembers.some((m) => poolSignals.sub.has(m))
    ) {
      score -= 3
    }
  }

  return score
}

function hasNumericOrExceededMeter(pool: QuotaPool): boolean {
  return pool.meters.some(
    (m) =>
      m.status !== 'unavailable' &&
      (isMeterExceeded(m) ||
        getQuotaMeterRemainingPercent(m) !== undefined ||
        (typeof m.remainingAmount === 'number' && Number.isFinite(m.remainingAmount))),
  )
}

function buildMatchResult(pool: QuotaPool, matchedBy: QuotaMatchStrategy): MatchedQuotaPool {
  const primaryMeter = selectPrimaryQuotaMeter(pool)
  const severity = computeQuotaSeverity(pool, primaryMeter)
  return {
    pool,
    ...(primaryMeter ? { primaryMeter } : {}),
    matchedBy,
    severity,
  }
}

/**
 * Match the most relevant quota pool for the active `modelId` using a 4-tier
 * deterministic cascade:
 * 1. `exact` — exact or effort-suffix-stripped match against `pool.models` (or group description)
 * 2. `family` — normalized model-family match (e.g. `gemini`/`orchestrator`, `claude`/`gpt`, `flash`/`pro`)
 * 3. `tightest` — tightest non-informational pool with a numeric/exceeded meter
 * 4. `fallback` — first pool in snapshot (informational or unavailable)
 */
export function matchQuotaPoolForModel(
  snapshot: ProviderQuotaSnapshot,
  modelId?: string | null,
): MatchedQuotaPool | undefined {
  if (snapshot.pools.length === 0) return undefined

  const rawModel = typeof modelId === 'string' ? modelId.trim() : ''
  if (rawModel) {
    const targetSlug = normalizeModelSlug(rawModel)
    const targetSig = modelTokenSignature(targetSlug)

    // 1. Exact / effort-suffix-stripped match (prefer non-informational pools first)
    const nonInfoExact = snapshot.pools.find(
      (pool) => !pool.informational && poolMatchesModelExact(pool, targetSlug, targetSig),
    )
    if (nonInfoExact) return buildMatchResult(nonInfoExact, 'exact')

    const anyExact = snapshot.pools.find((pool) =>
      poolMatchesModelExact(pool, targetSlug, targetSig),
    )
    if (anyExact) return buildMatchResult(anyExact, 'exact')

    // 2. Normalized model-family match (prefer higher specificity & non-informational)
    const targetSignals = extractFamilySignals(rawModel)
    let bestPool: QuotaPool | undefined
    let bestScore = 0
    for (const pool of snapshot.pools) {
      const score = scorePoolFamilyMatch(pool, targetSignals)
      if (score <= 0) continue
      if (
        !bestPool ||
        score > bestScore ||
        (score === bestScore && bestPool.informational === true && !pool.informational)
      ) {
        bestPool = pool
        bestScore = score
      }
    }
    if (bestPool) return buildMatchResult(bestPool, 'family')
  }

  // 3. Tightest non-informational pool with numeric / exceeded meter
  const tightestCandidates = snapshot.pools
    .map((pool, index) => ({
      pool,
      index,
      primaryMeter: selectPrimaryQuotaMeter(pool),
    }))
    .filter((entry) => !entry.pool.informational && hasNumericOrExceededMeter(entry.pool))

  if (tightestCandidates.length > 0) {
    tightestCandidates.sort((a, b) => {
      const aExhausted =
        a.pool.state === 'exhausted' || (a.primaryMeter ? isMeterExceeded(a.primaryMeter) : false)
      const bExhausted =
        b.pool.state === 'exhausted' || (b.primaryMeter ? isMeterExceeded(b.primaryMeter) : false)
      if (aExhausted !== bExhausted) return aExhausted ? -1 : 1

      const aPct = a.primaryMeter ? getQuotaMeterRemainingPercent(a.primaryMeter) : undefined
      const bPct = b.primaryMeter ? getQuotaMeterRemainingPercent(b.primaryMeter) : undefined
      if (aPct !== undefined && bPct !== undefined) {
        if (aPct !== bPct) return aPct - bPct
      } else if (aPct !== undefined || bPct !== undefined) {
        return aPct !== undefined ? -1 : 1
      }

      const aAmt = a.primaryMeter?.remainingAmount ?? Number.POSITIVE_INFINITY
      const bAmt = b.primaryMeter?.remainingAmount ?? Number.POSITIVE_INFINITY
      if (aAmt !== bAmt) return aAmt - bAmt

      return a.index - b.index
    })
    return buildMatchResult(tightestCandidates[0]!.pool, 'tightest')
  }

  // 4. Fallback to first pool (informational or unavailable)
  return buildMatchResult(snapshot.pools[0]!, 'fallback')
}
