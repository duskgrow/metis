import { detectIneligibleSignal, isSubagentToolName } from './normalizer.ts'
import type {
  AcpEngineDriver,
  AcpMcpServerSpec,
  AcpModelCatalogItem,
  AcpVendorPlugin,
  QuotaMeter,
  QuotaPool,
  QuotaProbeResult,
} from './types.ts'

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

/**
 * Tolerant parser for `agy usage --json` (structured) and fallback tabular text
 * output (`agy usage` / `agy -p "/usage"`). Never throws.
 */
export function parseAgyUsageProbeOutput(
  stdout: string,
  stderr: string,
  nowMs: number,
): QuotaProbeResult {
  const combined = `${stdout}\n${stderr}`.trim()
  if (!combined) {
    return { kind: 'unavailable', reason: 'Empty output from agy usage probe' }
  }

  const ineligible = detectIneligibleSignal(combined)
  if (ineligible) {
    return {
      kind: 'ineligible',
      reason: ineligible.reason,
      ...(ineligible.verificationUrl ? { verificationUrl: ineligible.verificationUrl } : {}),
    }
  }

  if (/authentication\s+required|not\s+logged\s+in|please\s+sign\s+in/i.test(combined)) {
    return { kind: 'auth_required', reason: combined.split(/\r?\n/)[0]?.trim() || 'Authentication required' }
  }

  // 1. Prefer official structured JSON from `agy usage --json`
  const trimmedStdout = stdout.trim()
  if (trimmedStdout.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmedStdout) as Record<string, unknown>
      const command = typeof parsed.command === 'object' && parsed.command !== null
        ? (parsed.command as Record<string, unknown>)
        : undefined
      const data = command && typeof command.data === 'object' && command.data !== null
        ? (command.data as Record<string, unknown>)
        : undefined
      const rawGroups = Array.isArray(data?.groups) ? data.groups : []
      if (rawGroups.length > 0) {
        const pools: QuotaPool[] = []
        for (const rawGroup of rawGroups) {
          if (typeof rawGroup !== 'object' || rawGroup === null) continue
          const g = rawGroup as Record<string, unknown>
          const groupName = typeof g.name === 'string' && g.name.trim() ? g.name.trim() : 'Antigravity Plan'
          const groupDesc = typeof g.description === 'string' && g.description.trim() ? g.description.trim() : undefined
          const poolId = groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'antigravity-plan'
          const rawBuckets = Array.isArray(g.buckets) ? g.buckets : []
          const meters: QuotaMeter[] = []
          for (const rawBucket of rawBuckets) {
            if (typeof rawBucket !== 'object' || rawBucket === null) continue
            const b = rawBucket as Record<string, unknown>
            const remFrac = typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)
              ? b.remaining_fraction
              : undefined
            const usedPercent = remFrac !== undefined
              ? Math.round(Math.max(0, Math.min(100, (1 - remFrac) * 100)) * 10) / 10
              : undefined
            const mapped = mapWindowDuration(
              typeof b.window === 'string' ? b.window : undefined,
              typeof b.name === 'string' ? b.name : '',
            )
            const meterId = typeof b.id === 'string' && b.id.trim() ? b.id.trim() : mapped.meterId
            const resetsAt = typeof b.reset_time === 'string' && b.reset_time.trim() ? b.reset_time.trim() : undefined
            meters.push({
              meterId,
              label: mapped.label,
              ...(usedPercent !== undefined ? { usedPercent } : {}),
              ...(mapped.window ? { window: mapped.window } : {}),
              ...(resetsAt ? { resetsAt } : {}),
              ...(usedPercent !== undefined
                ? { status: usedPercent >= 100 ? 'exceeded' : usedPercent >= 85 ? 'warning' : 'ok' }
                : {}),
            })
          }
          if (meters.length > 0) {
            pools.push({
              poolId,
              label: groupName,
              ...(groupDesc ? { description: groupDesc } : {}),
              state: meters.some((m) => m.status === 'exceeded') ? 'exhausted' : 'available',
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
      }
    } catch {
      // Fall through to tabular text parsing.
    }
  }

  // 2. Fallback: parse Tab-separated (`\t`) or multi-space tabular / colon text output
  const poolsById = new Map<string, { readonly poolId: string; readonly label: string; readonly meters: QuotaMeter[] }>()
  const addMeter = (poolLabel: string, meter: QuotaMeter): void => {
    const poolId = poolLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'antigravity-plan'
    let pool = poolsById.get(poolId)
    if (!pool) {
      pool = { poolId, label: poolLabel, meters: [] }
      poolsById.set(poolId, pool)
    }
    pool.meters.push(meter)
  }

  const lines = combined.split(/\r?\n/)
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
    const usedPercent = isRemaining
      ? Math.max(0, Math.min(100, 100 - rawPct))
      : Math.max(0, Math.min(100, rawPct))

    const mapped = mapWindowDuration(undefined, isTabular ? metricText : (line.split(':')[0]?.trim() || line))
    const isoMatch = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/.exec(line)
    const localTimeCol = isTabular && columns[3] ? columns[3] : undefined
    const resetsAt = isoMatch?.[0] ?? localTimeCol

    addMeter(poolLabel, {
      meterId: mapped.meterId,
      label: mapped.label,
      usedPercent,
      ...(mapped.window ? { window: mapped.window } : {}),
      ...(resetsAt ? { resetsAt } : {}),
      status: usedPercent >= 100 ? 'exceeded' : usedPercent >= 85 ? 'warning' : 'ok',
    })
  }

  if (poolsById.size === 0) {
    return { kind: 'unavailable', reason: 'No parseable quota meters found in agy usage output' }
  }

  const pools: QuotaPool[] = [...poolsById.values()].map((p) => ({
    poolId: p.poolId,
    label: p.label,
    state: p.meters.some((m) => m.status === 'exceeded') ? 'exhausted' : 'available',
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

export const AGY_VENDOR_PLUGIN: AcpVendorPlugin = {
  effortConfigIds: ['thought_level', 'reasoning_effort', 'thinking_level'],
  subagentSidecarKind: 'agy-brain',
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

export const AGY_DRIVER: AcpEngineDriver = {
  id: 'agy',
  displayName: 'Google Antigravity',
  command: 'agy',
  args: ['acp'],
  minRecommendedVersion: '1.5.27',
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
}): AcpEngineDriver {
  return {
    id: spec.id,
    displayName: spec.displayName,
    command: spec.command,
    args: spec.args ?? [],
    ...(spec.maxMcpSchemaBytes !== undefined ? { maxMcpSchemaBytes: spec.maxMcpSchemaBytes } : {}),
  }
}
