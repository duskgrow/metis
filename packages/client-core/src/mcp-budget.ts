import type {
  HostEngineCapabilities,
  HostMcpServerSummary,
  HostMcpTransport,
} from '@metis/protocol/runtime'

export type McpBudgetLevel = 'ok' | 'warning' | 'exceeded' | 'unbounded'

export interface McpBudgetEvaluation {
  readonly selectedCount: number
  readonly totalCount: number
  readonly totalEstimatedBytes: number
  readonly unknownCount: number
  readonly hasUnknownSize: boolean
  readonly maxBytes?: number
  readonly ratio?: number
  readonly level: McpBudgetLevel
  readonly overageBytes: number
}

export interface FormatBytesKbOptions {
  /** Prefix formatted KB value with `~` when showing an estimated schema size. */
  readonly approximate?: boolean
}

const WARNING_RATIO_THRESHOLD = 0.8

/**
 * Determine whether an engine's advertised capabilities support a given MCP transport.
 * Returns `false` when capabilities are omitted or neither transport is advertised.
 */
export function isMcpTransportSupportedByEngine(
  transport: HostMcpTransport,
  capabilities?: HostEngineCapabilities,
): boolean {
  if (!capabilities) return false
  if (transport === 'stdio') {
    return Boolean(capabilities.supportsStdioMcp)
  }
  if (transport === 'http' || transport === 'sse') {
    return Boolean(capabilities.supportsHttpMcp)
  }
  return false
}

/**
 * Evaluate the aggregate estimated MCP tool schema byte usage for `selectedNames`
 * against an optional engine budget `maxBytes`.
 *
 * Servers whose `estimatedSchemaBytes` is missing or invalid are tracked via
 * `unknownCount` / `hasUnknownSize` without fabricating a byte estimate.
 */
export function evaluateMcpBudget(
  servers: readonly HostMcpServerSummary[],
  selectedNames: readonly string[],
  maxBytes?: number,
): McpBudgetEvaluation {
  const selectedSet = new Set<string>()
  for (const name of selectedNames) {
    const trimmed = name.trim()
    if (trimmed.length > 0) selectedSet.add(trimmed)
  }

  let selectedCount = 0
  let totalEstimatedBytes = 0
  let unknownCount = 0
  const seenNames = new Set<string>()

  for (const server of servers) {
    if (seenNames.has(server.name)) continue
    seenNames.add(server.name)
    if (!selectedSet.has(server.name)) continue

    selectedCount += 1
    if (
      typeof server.estimatedSchemaBytes === 'number' &&
      Number.isFinite(server.estimatedSchemaBytes) &&
      server.estimatedSchemaBytes >= 0
    ) {
      totalEstimatedBytes += server.estimatedSchemaBytes
    } else {
      unknownCount += 1
    }
  }

  const totalCount = seenNames.size
  const hasUnknownSize = unknownCount > 0

  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return {
      selectedCount,
      totalCount,
      totalEstimatedBytes,
      unknownCount,
      hasUnknownSize,
      level: 'unbounded',
      overageBytes: 0,
    }
  }

  const ratio = totalEstimatedBytes / maxBytes
  if (totalEstimatedBytes > maxBytes) {
    return {
      selectedCount,
      totalCount,
      totalEstimatedBytes,
      unknownCount,
      hasUnknownSize,
      maxBytes,
      ratio,
      level: 'exceeded',
      overageBytes: totalEstimatedBytes - maxBytes,
    }
  }

  return {
    selectedCount,
    totalCount,
    totalEstimatedBytes,
    unknownCount,
    hasUnknownSize,
    maxBytes,
    ratio,
    level: ratio >= WARNING_RATIO_THRESHOLD ? 'warning' : 'ok',
    overageBytes: 0,
  }
}

/**
 * Check whether selecting `candidateName` in addition to `selectedNames` would
 * exceed the engine's `maxBytes` MCP schema budget.
 */
export function wouldExceedMcpBudget(
  servers: readonly HostMcpServerSummary[],
  selectedNames: readonly string[],
  candidateName: string,
  maxBytes?: number,
): boolean {
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return false
  }
  const trimmedCandidate = candidateName.trim()
  if (trimmedCandidate.length === 0) return false
  const nextNames = selectedNames.includes(trimmedCandidate)
    ? selectedNames
    : [...selectedNames, trimmedCandidate]
  return evaluateMcpBudget(servers, nextNames, maxBytes).level === 'exceeded'
}

/**
 * Format a byte count into a human-readable KB string (e.g. `12.0 KB`, `~4.2 KB`).
 * Returns `未知大小` when `bytes` is undefined, negative, or non-finite — never fabricates `0 KB`.
 */
export function formatBytesKb(bytes?: number, options?: FormatBytesKbOptions): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '未知大小'
  }
  const formatted = `${(bytes / 1024).toFixed(1)} KB`
  return options?.approximate ? `~${formatted}` : formatted
}
