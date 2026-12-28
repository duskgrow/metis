import {
  computeQuotaMeterStatus,
  computeQuotaPoolState,
  detectIneligibleSignal,
  extractModelsFromQuotaGroup,
  isSubagentToolName,
} from './normalizer.ts'
import type {
  AcpEngineDriver,
  AcpMcpServerSpec,
  AcpModelCatalogItem,
  AcpVendorPlugin,
  QuotaErrorCode,
  QuotaMeter,
  QuotaPool,
  QuotaProbeResult,
} from './types.ts'

/**
 * Guardrail schema byte budget for MCP servers attached to `agy` ACP sessions.
 *
 * Since `agy 1.5.26+`, `session/new` MCP servers default to lazy loading
 * (`call_mcp_tool`), while eager MCP tools (`_meta.antigravity.eagerMcpServers` /
 * `antigravity/alwaysLoad`) share a 20,000-token customization budget. Metis keeps
 * this 12 KiB guardrail to prevent eager tool schemas from crowding that budget.
 */
export const DEFAULT_AGY_MCP_SCHEMA_BUDGET_BYTES = 12 * 1024

export function compareSemver(a: string, b: string): number {
  const parse = (v: string): [number, number, number] => {
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(v)
    if (!m) return [0, 0, 0]
    return [Number(m[1]), Number(m[2]), Number(m[3])]
  }
  const [a1, a2, a3] = parse(a)
  const [b1, b2, b3] = parse(b)
  if (a1 !== b1) return a1 - b1
  if (a2 !== b2) return a2 - b2
  return a3 - b3
}

export function checkRecommendedVersion(
  actualVersion: string | undefined,
  minRecommended: string | undefined,
): string | undefined {
  if (!actualVersion || !minRecommended) return undefined
  if (compareSemver(actualVersion, minRecommended) < 0) {
    return `检测到版本 ${actualVersion} 低于推荐基线 ${minRecommended}，建议升级以获得完整并发与 MCP 兼容性。`
  }
  return undefined
}

export interface McpBudgetCheckResult {
  readonly ok: boolean
  readonly totalBytes: number
  readonly maxBytes: number
  readonly exceededBy: number
}

export function validateMcpBudget(
  servers: readonly AcpMcpServerSpec[],
  maxBytes: number,
): McpBudgetCheckResult {
  let totalBytes = 0
  for (const s of servers) {
    totalBytes += s.estimatedSchemaBytes ?? 0
  }
  return {
    ok: totalBytes <= maxBytes,
    totalBytes,
    maxBytes,
    exceededBy: Math.max(0, totalBytes - maxBytes),
  }
}

function mapWindowDuration(rawWindow: string | undefined, label: string): { readonly meterId: string; readonly window?: string; readonly label: string } {
  const combined = `${rawWindow ?? ''} ${label}`.toLowerCase()
  if (/5[\s_-]*h|five[\s_-]*hour/.test(combined)) {
    return { meterId: 'five_hour', window: 'PT5H', label: '5-hour limit' }
  }
  if (/week|7[\s_-]*d/.test(combined)) {
    return { meterId: 'seven_day', window: 'P7D', label: 'Weekly limit' }
  }
  if (/month|30[\s_-]*d/.test(combined)) {
    return { meterId: 'monthly', window: 'P1M', label: 'Monthly limit' }
  }
  if (/day|daily|24[\s_-]*h/.test(combined)) {
    return { meterId: 'daily', window: 'P1D', label: 'Daily limit' }
  }
  return { meterId: rawWindow?.trim() || 'quota', label: label.trim() || 'Quota' }
}

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined
const finiteNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined
const clampPct = (v: number): number => Math.round(Math.max(0, Math.min(100, v)) * 10) / 10

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g

function stripAnsi(input: string): string {
  return input
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
}

function extractBalancedJsonSlice(text: string, startIndex: number): string | undefined {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return text.slice(startIndex, i + 1)
      }
    }
  }
  return undefined
}

function extractJsonObject(text: string): Rec | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRec(parsed)) return parsed
    } catch {
      // Fall through to balanced-slice extraction.
    }
  }

  let searchFrom = 0
  while (searchFrom < text.length) {
    const braceIdx = text.indexOf('{', searchFrom)
    if (braceIdx === -1) break
    const candidate = extractBalancedJsonSlice(text, braceIdx)
    if (candidate) {
      try {
        const parsed: unknown = JSON.parse(candidate)
        if (isRec(parsed)) return parsed
      } catch {
        // Keep scanning for a valid JSON object.
      }
    }
    searchFrom = braceIdx + 1
  }
  return undefined
}

const AUTH_REQUIRED_RE =
  /authentication\s+required|not\s+logged\s+in|please\s+sign\s+in|sign\s+in\s+required|login\s+required|unauthenticated/i
const RATE_LIMITED_RE = /rate\s*limit|too\s+many\s+requests|\b429\b/i
const BYOK_OR_UNSUPPORTED_RE =
  /gemini_api_key|api[\s_-]*key|byok|bring\s+your\s+own|(?:usage|quota)\s+(?:tracking\s+)?(?:is\s+)?(?:not\s+available|unavailable|unsupported)/i

function firstLine(text: string, fallback: string): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  return line || fallback
}

function extractErrorMessage(parsed: Rec): string | undefined {
  const command = isRec(parsed.command) ? parsed.command : undefined
  const candidates: unknown[] = [
    parsed.error,
    command?.error,
    parsed.message,
    command?.message,
  ]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim()
    if (isRec(c)) {
      const nested = nonEmptyStr(c.message) ?? nonEmptyStr(c.detail) ?? nonEmptyStr(c.error)
      if (nested) return nested
    }
  }
  return undefined
}

function classifyAgyQuotaError(
  message: string,
  defaultCode: QuotaErrorCode = 'UNKNOWN',
): QuotaProbeResult {
  const ineligible = detectIneligibleSignal(message)
  if (ineligible) {
    return {
      kind: 'ineligible',
      reason: ineligible.reason,
      ...(ineligible.verificationUrl ? { verificationUrl: ineligible.verificationUrl } : {}),
      errorCode: 'INELIGIBLE',
    }
  }
  if (AUTH_REQUIRED_RE.test(message)) {
    return {
      kind: 'auth_required',
      reason: firstLine(message, 'Authentication required'),
      errorCode: 'AUTH_REQUIRED',
    }
  }
  if (RATE_LIMITED_RE.test(message)) {
    return {
      kind: 'unavailable',
      reason: firstLine(message, 'Rate limited'),
      errorCode: 'RATE_LIMITED',
    }
  }
  if (BYOK_OR_UNSUPPORTED_RE.test(message)) {
    return {
      kind: 'unavailable',
      reason: firstLine(message, 'Quota is not available for API key / BYOK sessions'),
      errorCode: 'UNSUPPORTED',
    }
  }
  return {
    kind: 'unavailable',
    reason: firstLine(message, 'agy usage probe failed'),
    errorCode: defaultCode,
  }
}

function extractRawGroupsFromJson(parsed: Rec): readonly unknown[] | undefined {
  const command = isRec(parsed.command) ? parsed.command : undefined
  const commandData = command && isRec(command.data) ? command.data : undefined
  const topData = isRec(parsed.data) ? parsed.data : undefined

  for (const candidate of [
    commandData?.groups,
    topData?.groups,
    parsed.groups,
    commandData?.pools,
    topData?.pools,
    parsed.pools,
  ]) {
    if (Array.isArray(candidate)) return candidate
  }
  return undefined
}

function parseAgyJsonBucket(rawBucket: unknown): QuotaMeter | undefined {
  if (!isRec(rawBucket)) return undefined
  const disabled = rawBucket.disabled === true

  const remFrac =
    finiteNum(rawBucket.remaining_fraction) ?? finiteNum(rawBucket.remainingFraction)
  const rawRemPct =
    finiteNum(rawBucket.remaining_percent) ?? finiteNum(rawBucket.remainingPercent)
  const rawUsedPct =
    finiteNum(rawBucket.used_percent) ?? finiteNum(rawBucket.usedPercent)

  let remainingPercent: number | undefined
  let usedPercent: number | undefined
  if (remFrac !== undefined) {
    remainingPercent = clampPct(remFrac * 100)
    usedPercent = clampPct((1 - remFrac) * 100)
  } else if (rawRemPct !== undefined && rawUsedPct !== undefined) {
    remainingPercent = clampPct(rawRemPct)
    usedPercent = clampPct(rawUsedPct)
  } else if (rawRemPct !== undefined) {
    remainingPercent = clampPct(rawRemPct)
    usedPercent = clampPct(100 - remainingPercent)
  } else if (rawUsedPct !== undefined) {
    usedPercent = clampPct(rawUsedPct)
    remainingPercent = clampPct(100 - usedPercent)
  }

  const limitAmount =
    finiteNum(rawBucket.limit_amount) ??
    finiteNum(rawBucket.limitAmount) ??
    finiteNum(rawBucket.limit)
  let remainingAmount =
    finiteNum(rawBucket.remaining_amount) ??
    finiteNum(rawBucket.remainingAmount) ??
    finiteNum(rawBucket.remaining)
  let usedAmount =
    finiteNum(rawBucket.used_amount) ??
    finiteNum(rawBucket.usedAmount) ??
    finiteNum(rawBucket.used)

  if (limitAmount !== undefined && limitAmount > 0) {
    if (usedAmount === undefined && remainingAmount !== undefined) {
      usedAmount = Math.max(0, limitAmount - remainingAmount)
    } else if (remainingAmount === undefined && usedAmount !== undefined) {
      remainingAmount = Math.max(0, limitAmount - usedAmount)
    }
  }

  const unit = nonEmptyStr(rawBucket.unit)
  const mapped = mapWindowDuration(
    nonEmptyStr(rawBucket.window),
    nonEmptyStr(rawBucket.name) ?? nonEmptyStr(rawBucket.label) ?? '',
  )
  const meterId =
    nonEmptyStr(rawBucket.id) ??
    nonEmptyStr(rawBucket.meterId) ??
    nonEmptyStr(rawBucket.meter_id) ??
    mapped.meterId
  const resetsAt =
    nonEmptyStr(rawBucket.reset_time) ??
    nonEmptyStr(rawBucket.resetsAt) ??
    nonEmptyStr(rawBucket.resets_at) ??
    nonEmptyStr(rawBucket.resetTime)

  const status = computeQuotaMeterStatus({
    remainingPercent,
    usedPercent,
    remainingAmount,
    limitAmount,
    usedAmount,
    disabled,
  })

  return {
    meterId,
    label: mapped.label,
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(usedAmount !== undefined ? { used: usedAmount, usedAmount } : {}),
    ...(limitAmount !== undefined ? { limit: limitAmount, limitAmount } : {}),
    ...(remainingAmount !== undefined ? { remaining: remainingAmount, remainingAmount } : {}),
    ...(unit ? { unit } : {}),
    ...(mapped.window ? { window: mapped.window } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    status,
  }
}

/**
 * Tolerant parser for `agy usage --json` (v1.5.28–v1.5.32 structured JSON) and
 * fallback tabular text output (`agy usage` / `agy -p "/usage"`). Never throws.
 */
export function parseAgyUsageProbeOutput(
  stdout: string,
  stderr: string,
  nowMs: number,
): QuotaProbeResult {
  const cleanStdout = stripAnsi(stdout)
  const cleanStderr = stripAnsi(stderr)
  const combined = `${cleanStdout}\n${cleanStderr}`.trim()
  if (!combined) {
    return {
      kind: 'unavailable',
      reason: 'Empty output from agy usage probe',
      errorCode: 'PARSE_FAILED',
    }
  }

  // 1. Prefer official structured JSON from `agy usage --json` (tolerating ANSI & leading spinner lines)
  const parsed = extractJsonObject(cleanStdout) ?? extractJsonObject(cleanStderr)
  if (parsed) {
    const statusStr = nonEmptyStr(parsed.status)?.toUpperCase()
    const command = isRec(parsed.command) ? parsed.command : undefined
    const hasErrorField = parsed.error !== undefined || command?.error !== undefined
    if (statusStr === 'ERROR' || hasErrorField) {
      const errMsg = extractErrorMessage(parsed) ?? 'agy usage returned an error'
      return classifyAgyQuotaError(errMsg, 'UNKNOWN')
    }

    const rawGroups = extractRawGroupsFromJson(parsed)
    if (rawGroups) {
      const pools: QuotaPool[] = []
      for (const rawGroup of rawGroups) {
        if (!isRec(rawGroup)) continue
        const rawGroupName = nonEmptyStr(rawGroup.name) ?? nonEmptyStr(rawGroup.label)
        const groupDesc = nonEmptyStr(rawGroup.description)
        const groupUrl =
          nonEmptyStr(rawGroup.url) ??
          nonEmptyStr(rawGroup.docs_url) ??
          nonEmptyStr(rawGroup.upgrade_url)
        const groupName = rawGroupName ?? 'Antigravity Plan'
        const poolId =
          nonEmptyStr(rawGroup.poolId) ??
          nonEmptyStr(rawGroup.id) ??
          (groupName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '') || 'antigravity-plan')
        const models = extractModelsFromQuotaGroup(rawGroup, groupDesc)

        const rawBuckets = Array.isArray(rawGroup.buckets)
          ? rawGroup.buckets
          : Array.isArray(rawGroup.meters)
            ? rawGroup.meters
            : []
        const meters: QuotaMeter[] = []
        for (const rawBucket of rawBuckets) {
          const meter = parseAgyJsonBucket(rawBucket)
          if (meter) meters.push(meter)
        }

        const isInformational =
          rawGroup.informational === true ||
          (meters.length === 0 && (rawGroupName !== undefined || groupDesc !== undefined))

        if (isInformational) {
          pools.push({
            poolId,
            label: groupName,
            ...(groupDesc ? { description: groupDesc } : {}),
            ...(groupUrl ? { url: groupUrl } : {}),
            informational: true,
            state: 'unavailable',
            ...(models ? { models } : {}),
            meters: [],
          })
        } else if (meters.length > 0) {
          pools.push({
            poolId,
            label: groupName,
            ...(groupDesc ? { description: groupDesc } : {}),
            ...(groupUrl ? { url: groupUrl } : {}),
            state: computeQuotaPoolState(meters, false),
            ...(models ? { models } : {}),
            meters,
          })
        }
      }

      if (pools.length > 0) {
        return {
          kind: 'ok',
          snapshot: { source: 'cli_probe', capturedAtMs: nowMs, pools },
        }
      }

      const detail = extractErrorMessage(parsed)
      if (detail) {
        return classifyAgyQuotaError(detail, 'UNSUPPORTED')
      }
      return {
        kind: 'unavailable',
        reason: 'No quota groups reported by agy usage',
        errorCode: 'UNSUPPORTED',
      }
    }
  }

  // 2. Check known plain-text / stderr error conditions (ineligible, auth_required)
  const ineligible = detectIneligibleSignal(combined)
  if (ineligible) {
    return {
      kind: 'ineligible',
      reason: ineligible.reason,
      ...(ineligible.verificationUrl ? { verificationUrl: ineligible.verificationUrl } : {}),
      errorCode: 'INELIGIBLE',
    }
  }

  if (AUTH_REQUIRED_RE.test(combined)) {
    return {
      kind: 'auth_required',
      reason: firstLine(combined, 'Authentication required'),
      errorCode: 'AUTH_REQUIRED',
    }
  }

  // 3. Fallback: parse Tab-separated (`\t`) or multi-space tabular / colon text output
  const poolsById = new Map<
    string,
    { readonly poolId: string; readonly label: string; readonly meters: QuotaMeter[] }
  >()
  const addMeter = (poolLabel: string, meter: QuotaMeter): void => {
    const poolId =
      poolLabel
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'antigravity-plan'
    let pool = poolsById.get(poolId)
    if (!pool) {
      pool = { poolId, label: poolLabel, meters: [] }
      poolsById.set(poolId, pool)
    }
    pool.meters.push(meter)
  }

  const lines = combined.split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || /^quota:?$/i.test(line)) continue

    const pctMatch = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(line)
    if (!pctMatch) continue
    const rawPct = Number(pctMatch[1])
    if (!Number.isFinite(rawPct)) continue

    const columns = line.includes('\t')
      ? line.split('\t').map((c) => c.trim()).filter(Boolean)
      : line.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean)
    const isTabular = columns.length >= 3 && /\d{1,3}(?:\.\d+)?\s*%/.test(columns[2] ?? '')

    const poolLabel = isTabular ? (columns[0] || 'Antigravity Plan') : 'Antigravity Plan'
    const metricText = isTabular ? (columns[1] ?? line) : line
    const isRemaining = /remain|left/i.test(metricText) || (!isTabular && /remain|left/i.test(line))
    const remainingPercent = isRemaining ? clampPct(rawPct) : clampPct(100 - rawPct)
    const usedPercent = isRemaining ? clampPct(100 - rawPct) : clampPct(rawPct)

    const mapped = mapWindowDuration(
      undefined,
      isTabular ? metricText : (line.split(':')[0]?.trim() || line),
    )
    const isoMatch = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/.exec(line)
    const localTimeCol = isTabular && columns[3] ? columns[3] : undefined
    const resetsAt = isoMatch?.[0] ?? localTimeCol

    addMeter(poolLabel, {
      meterId: mapped.meterId,
      label: mapped.label,
      usedPercent,
      remainingPercent,
      ...(mapped.window ? { window: mapped.window } : {}),
      ...(resetsAt ? { resetsAt } : {}),
      status: computeQuotaMeterStatus({ remainingPercent, usedPercent }),
    })
  }

  if (poolsById.size === 0) {
    if (RATE_LIMITED_RE.test(combined)) {
      return {
        kind: 'unavailable',
        reason: firstLine(combined, 'Rate limited'),
        errorCode: 'RATE_LIMITED',
      }
    }
    if (BYOK_OR_UNSUPPORTED_RE.test(combined)) {
      return {
        kind: 'unavailable',
        reason: firstLine(combined, 'Quota is not available for API key / BYOK sessions'),
        errorCode: 'UNSUPPORTED',
      }
    }
    return {
      kind: 'unavailable',
      reason: 'No parseable quota meters found in agy usage output',
      errorCode: 'PARSE_FAILED',
    }
  }

  const pools: QuotaPool[] = [...poolsById.values()].map((p) => ({
    poolId: p.poolId,
    label: p.label,
    state: computeQuotaPoolState(p.meters, false),
    meters: p.meters,
  }))

  return {
    kind: 'ok',
    snapshot: {
      source: 'cli_probe',
      capturedAtMs: nowMs,
      pools,
    },
  }
}

const EFFORT_SUFFIXES: ReadonlyArray<{ readonly suffix: string; readonly id: string; readonly label: string }> = [
  { suffix: '-none', id: 'none', label: 'None' },
  { suffix: '-low', id: 'low', label: 'Low' },
  { suffix: '-medium', id: 'medium', label: 'Medium' },
  { suffix: '-high', id: 'high', label: 'High' },
  { suffix: '-xhigh', id: 'xhigh', label: 'Extra' },
  { suffix: '-max', id: 'max', label: 'Max' },
]

/**
 * Parse `agy models` output (e.g. `gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)`)
 * into grouped base models with effort variants.
 */
export function parseAgyModelsProbeOutput(stdout: string): readonly AcpModelCatalogItem[] {
  const grouped = new Map<
    string,
    { displayName: string; efforts: Array<{ id: string; label: string }>; defaultEffort?: string }
  >()
  const effortOrder = new Map(EFFORT_SUFFIXES.map((e, i) => [e.id, i]))

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^fetching\b/i.test(line)) continue
    const parts = line.includes('\t')
      ? line.split('\t').map((s) => s.trim()).filter(Boolean)
      : line.split(/\s{2,}/).map((s) => s.trim()).filter(Boolean)
    const rawId = parts[0]
    if (!rawId || rawId.includes(' ')) continue
    const rawName = parts[1] ?? rawId

    const matchedEffort = EFFORT_SUFFIXES.find((e) => rawId.endsWith(e.suffix))
    const baseId = matchedEffort ? rawId.slice(0, -matchedEffort.suffix.length) : rawId
    const baseName = matchedEffort ? rawName.replace(/\s*\([^)]+\)\s*$/, '').trim() || baseId : rawName

    let entry = grouped.get(baseId)
    if (!entry) {
      entry = { displayName: baseName, efforts: [] }
      grouped.set(baseId, entry)
    }
    if (matchedEffort && !entry.efforts.some((e) => e.id === matchedEffort.id)) {
      entry.efforts.push({ id: matchedEffort.id, label: matchedEffort.label })
      if (!entry.defaultEffort) entry.defaultEffort = matchedEffort.id
    }
  }

  return [...grouped.entries()].map(([id, g]) => {
    const sortedEfforts = [...g.efforts].sort(
      (a, b) => (effortOrder.get(a.id) ?? 99) - (effortOrder.get(b.id) ?? 99),
    )
    return {
      id,
      displayName: g.displayName,
      contextWindow: 1_048_576,
      ...(sortedEfforts.length > 0 ? { efforts: sortedEfforts, defaultEffort: g.defaultEffort ?? sortedEfforts[0]?.id } : {}),
    }
  })
}

/**
 * Canonical 14 built-in non-skill slash commands shipped by `agy acp`.
 * All other slash commands reported by `agy` originate from host/workspace
 * skill discovery and are stripped in favor of Metis Host's unified skill registry.
 */
export const KNOWN_BUILTIN_AGY_COMMANDS: ReadonlySet<string> = new Set([
  'agy-customizations',
  'antigravity-guide',
  'boost',
  'browser',
  'compact',
  'goal',
  'grill-me',
  'learn',
  'plan',
  'run-workflow',
  'schedule',
  'swarm',
  'teamwork',
  'usage',
])

export const AGY_VENDOR_PLUGIN: AcpVendorPlugin = {
  effortConfigIds: ['thought_level', 'reasoning_effort', 'thinking_level'],
  subagentSidecarKind: 'agy-brain',
  artifactSidecarKind: 'agy-brain',
  knownBuiltinCommands: KNOWN_BUILTIN_AGY_COMMANDS,
  isSubagentTriggerTool(tool) {
    if (
      tool.isSubagentTool ||
      tool.kind === 'subagent' ||
      tool.originChildDriverSessionId
    ) {
      return true
    }
    const name = tool.name?.trim().toLowerCase()
    if (name) {
      if (
        name === 'manage_subagents' ||
        name.endsWith(':manage_subagents') ||
        name.endsWith('/manage_subagents')
      ) {
        return true
      }
      if (isSubagentToolName(name)) return true
    }
    const title = tool.title?.toLowerCase() ?? ''
    return (
      title.includes('invoke_subagent') ||
      title.includes('subagent') ||
      title.includes('spawn_agent')
    )
  },
}

const DEFAULT_EFFORT_CONFIG_IDS: readonly string[] = [
  'reasoning_effort',
  'thought_level',
  'thinking_level',
  'effort',
  'variant',
]

/**
 * Built-in driver for Google Antigravity (`agy acp`).
 *
 * - `args: ['acp']` runs the default built-in agent (preserving manual `/compact`
 *   and the full built-in + skill slash-command surface). Note: the historical
 *   custom `--agent` 4x quota multiplier was reverted server-side on 2026-11-30
 *   (verified 1.0x parity on 1.5.32 and 1.6.2), though `--agent` still omits
 *   manual `/compact` (`#1472`) while retaining automatic compaction.
 * - `supportsSharedProcess: true` relies on `AcpSupervisor`'s dedicated empty
 *   `sharedSpawnCwd` (`$METIS_HOME/acp-cwd`) so `$HOME` or `/tmp` do not leak
 *   into `agy`'s `workspacePaths`.
 */
export const AGY_DRIVER: AcpEngineDriver = {
  id: 'agy',
  displayName: 'Google Antigravity',
  command: 'agy',
  args: ['acp'],
  minRecommendedVersion: '1.6.2',
  lastVerifiedVersion: '1.6.2',
  installDocsUrl: 'https://antigravity.google/docs/getting-started?tab=cli',
  installCommandHint: 'agy --version',
  maxMcpSchemaBytes: DEFAULT_AGY_MCP_SCHEMA_BUDGET_BYTES,
  supportsSharedProcess: true,
  quotaProbeCommand: ['agy', 'usage', '--json'],
  modelsProbeCommand: ['agy', 'models'],
  vendorPlugin: AGY_VENDOR_PLUGIN,
  parseQuotaProbeOutput: parseAgyUsageProbeOutput,
  parseModelsProbeOutput: parseAgyModelsProbeOutput,
}

export const OPENCODE_DRIVER: AcpEngineDriver = {
  id: 'opencode',
  displayName: 'OpenCode',
  command: 'opencode',
  args: ['acp'],
  installDocsUrl: 'https://opencode.ai/docs/cli/acp/',
  installCommandHint: 'opencode --version',
  vendorPlugin: { effortConfigIds: DEFAULT_EFFORT_CONFIG_IDS },
}

export const OPENCLAW_DRIVER: AcpEngineDriver = {
  id: 'openclaw',
  displayName: 'OpenClaw',
  command: 'openclaw',
  args: ['acp'],
  installDocsUrl: 'https://docs.openclaw.ai/cli/acp',
  installCommandHint: 'openclaw --version',
  vendorPlugin: { effortConfigIds: DEFAULT_EFFORT_CONFIG_IDS },
}

export const CODEX_ACP_DRIVER: AcpEngineDriver = {
  id: 'codex-acp',
  displayName: 'Codex (ACP)',
  command: 'codex-acp',
  args: [],
  installDocsUrl: 'https://github.com/agentclientprotocol/codex-acp',
  installCommandHint: 'codex-acp --version',
  vendorPlugin: { effortConfigIds: DEFAULT_EFFORT_CONFIG_IDS },
}

export const CLAUDE_ACP_DRIVER: AcpEngineDriver = {
  id: 'claude-agent-acp',
  displayName: 'Claude Code (ACP)',
  command: 'claude-agent-acp',
  args: [],
  installDocsUrl: 'https://github.com/agentclientprotocol/claude-agent-acp',
  installCommandHint: 'claude-agent-acp --version',
  vendorPlugin: { effortConfigIds: DEFAULT_EFFORT_CONFIG_IDS },
}

export const BUILTIN_ACP_DRIVERS: Readonly<Record<string, AcpEngineDriver>> = {
  agy: AGY_DRIVER,
  opencode: OPENCODE_DRIVER,
  openclaw: OPENCLAW_DRIVER,
  'codex-acp': CODEX_ACP_DRIVER,
  'claude-agent-acp': CLAUDE_ACP_DRIVER,
}

export function createCustomAcpDriver(spec: {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args?: readonly string[]
  readonly maxMcpSchemaBytes?: number
  readonly supportsSharedProcess?: boolean
}): AcpEngineDriver {
  return {
    id: spec.id,
    displayName: spec.displayName,
    command: spec.command,
    args: spec.args ?? [],
    ...(spec.maxMcpSchemaBytes !== undefined ? { maxMcpSchemaBytes: spec.maxMcpSchemaBytes } : {}),
    ...(spec.supportsSharedProcess !== undefined
      ? { supportsSharedProcess: spec.supportsSharedProcess }
      : {}),
  }
}
