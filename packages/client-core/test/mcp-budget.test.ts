import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { HostMcpServerSummary } from '@metis/protocol/runtime'
import {
  evaluateMcpBudget,
  formatBytesKb,
  isMcpTransportSupportedByEngine,
  wouldExceedMcpBudget,
} from '../dist/mcp-budget.js'
import {
  evaluateMcpBudget as evaluateMcpBudgetFromIndex,
  formatBytesKb as formatBytesKbFromIndex,
  isMcpTransportSupportedByEngine as isMcpTransportSupportedByEngineFromIndex,
  wouldExceedMcpBudget as wouldExceedMcpBudgetFromIndex,
} from '../dist/index.js'

const SAMPLE_SERVERS: readonly HostMcpServerSummary[] = [
  { name: 'filesystem', transport: 'stdio', enabled: true, toolsCount: 5, estimatedSchemaBytes: 4096 },
  { name: 'git', transport: 'stdio', enabled: true, toolsCount: 8, estimatedSchemaBytes: 6144 },
  { name: 'docs-http', transport: 'http', enabled: true, toolsCount: 3, estimatedSchemaBytes: 2048 },
  { name: 'events-sse', transport: 'sse', enabled: true, status: 'pending' },
]

describe('mcp-budget subpath & index re-exports', () => {
  it('exports identical helper functions from both subpath and package root', () => {
    assert.equal(evaluateMcpBudget, evaluateMcpBudgetFromIndex)
    assert.equal(wouldExceedMcpBudget, wouldExceedMcpBudgetFromIndex)
    assert.equal(isMcpTransportSupportedByEngine, isMcpTransportSupportedByEngineFromIndex)
    assert.equal(formatBytesKb, formatBytesKbFromIndex)
  })
})

describe('isMcpTransportSupportedByEngine', () => {
  it('gates stdio vs http/sse strictly against advertised capabilities', () => {
    assert.equal(isMcpTransportSupportedByEngine('stdio', undefined), false)
    assert.equal(isMcpTransportSupportedByEngine('http', undefined), false)
    assert.equal(isMcpTransportSupportedByEngine('sse', undefined), false)

    assert.equal(isMcpTransportSupportedByEngine('stdio', {}), false)
    assert.equal(isMcpTransportSupportedByEngine('http', {}), false)
    assert.equal(isMcpTransportSupportedByEngine('sse', {}), false)

    assert.equal(
      isMcpTransportSupportedByEngine('stdio', { supportsStdioMcp: true, supportsHttpMcp: false }),
      true,
    )
    assert.equal(
      isMcpTransportSupportedByEngine('http', { supportsStdioMcp: true, supportsHttpMcp: false }),
      false,
    )
    assert.equal(
      isMcpTransportSupportedByEngine('sse', { supportsStdioMcp: true, supportsHttpMcp: false }),
      false,
    )

    assert.equal(
      isMcpTransportSupportedByEngine('stdio', { supportsStdioMcp: false, supportsHttpMcp: true }),
      false,
    )
    assert.equal(
      isMcpTransportSupportedByEngine('http', { supportsStdioMcp: false, supportsHttpMcp: true }),
      true,
    )
    assert.equal(
      isMcpTransportSupportedByEngine('sse', { supportsStdioMcp: false, supportsHttpMcp: true }),
      true,
    )
  })
})

describe('evaluateMcpBudget', () => {
  const MAX_12KB = 12288

  it('classifies <80% usage as ok', () => {
    const result = evaluateMcpBudget(SAMPLE_SERVERS, ['filesystem', 'docs-http'], MAX_12KB)
    assert.deepEqual(result, {
      selectedCount: 2,
      totalCount: 4,
      totalEstimatedBytes: 6144,
      unknownCount: 0,
      hasUnknownSize: false,
      maxBytes: MAX_12KB,
      ratio: 0.5,
      level: 'ok',
      overageBytes: 0,
    })
  })

  it('classifies 80%–100% usage (inclusive) as warning with zero overage', () => {
    // 4096 + 6144 = 10240 => 10240 / 12288 = 0.8333...
    const at83 = evaluateMcpBudget(SAMPLE_SERVERS, ['filesystem', 'git'], MAX_12KB)
    assert.equal(at83.level, 'warning')
    assert.equal(at83.overageBytes, 0)
    assert.equal(at83.totalEstimatedBytes, 10240)

    // Exact 80% threshold: 8000 / 10000 = 0.8
    const exact80 = evaluateMcpBudget(
      [{ name: 'a', transport: 'stdio', estimatedSchemaBytes: 8000 }],
      ['a'],
      10000,
    )
    assert.equal(exact80.ratio, 0.8)
    assert.equal(exact80.level, 'warning')
    assert.equal(exact80.overageBytes, 0)

    // Exact 100% threshold: 4096 + 6144 + 2048 = 12288
    const exact100 = evaluateMcpBudget(
      SAMPLE_SERVERS,
      ['filesystem', 'git', 'docs-http'],
      MAX_12KB,
    )
    assert.equal(exact100.ratio, 1)
    assert.equal(exact100.level, 'warning')
    assert.equal(exact100.overageBytes, 0)
  })

  it('classifies >100% usage as exceeded with exact overageBytes', () => {
    const result = evaluateMcpBudget(
      SAMPLE_SERVERS,
      ['filesystem', 'git', 'docs-http'],
      10240,
    )
    assert.equal(result.level, 'exceeded')
    assert.equal(result.totalEstimatedBytes, 12288)
    assert.equal(result.overageBytes, 2048)
    assert.equal(result.ratio, 1.2)
  })

  it('classifies missing, zero, negative, or non-finite maxBytes as unbounded', () => {
    for (const invalidMax of [undefined, 0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = evaluateMcpBudget(SAMPLE_SERVERS, ['filesystem', 'git'], invalidMax)
      assert.equal(result.level, 'unbounded')
      assert.equal(result.ratio, undefined)
      assert.equal(result.maxBytes, undefined)
      assert.equal(result.overageBytes, 0)
      assert.equal(result.totalEstimatedBytes, 10240)
    }
  })

  it('tracks unknown schema sizes accurately and deduplicates selected names', () => {
    const result = evaluateMcpBudget(
      SAMPLE_SERVERS,
      ['filesystem', 'filesystem', 'events-sse', 'non-existent'],
      MAX_12KB,
    )
    assert.equal(result.selectedCount, 2)
    assert.equal(result.totalCount, 4)
    assert.equal(result.totalEstimatedBytes, 4096)
    assert.equal(result.unknownCount, 1)
    assert.equal(result.hasUnknownSize, true)
    assert.equal(result.level, 'ok')
  })
})

describe('wouldExceedMcpBudget', () => {
  it('predicts whether adding a candidate server would exceed maxBytes', () => {
    // Current: filesystem (4096) + git (6144) = 10240; max = 12288
    assert.equal(wouldExceedMcpBudget(SAMPLE_SERVERS, ['filesystem', 'git'], 'docs-http', 12288), false)
    // With max = 11000, adding docs-http (2048) => 12288 > 11000
    assert.equal(wouldExceedMcpBudget(SAMPLE_SERVERS, ['filesystem', 'git'], 'docs-http', 11000), true)
    // Candidate with unknown size does not fabricate bytes
    assert.equal(wouldExceedMcpBudget(SAMPLE_SERVERS, ['filesystem', 'git'], 'events-sse', 11000), false)
    // Unbounded never exceeds
    assert.equal(wouldExceedMcpBudget(SAMPLE_SERVERS, ['filesystem', 'git'], 'docs-http', undefined), false)
    assert.equal(wouldExceedMcpBudget(SAMPLE_SERVERS, ['filesystem', 'git'], 'docs-http', 0), false)
    // Already selected stays within budget
    assert.equal(wouldExceedMcpBudget(SAMPLE_SERVERS, ['filesystem', 'git'], 'git', 11000), false)
  })
})

describe('formatBytesKb', () => {
  it('never fabricates 0 KB for undefined or invalid sizes', () => {
    assert.equal(formatBytesKb(undefined), '未知大小')
    assert.equal(formatBytesKb(Number.NaN), '未知大小')
    assert.equal(formatBytesKb(Number.POSITIVE_INFINITY), '未知大小')
    assert.equal(formatBytesKb(-1), '未知大小')
    assert.equal(formatBytesKb(undefined, { approximate: true }), '未知大小')
  })

  it('formats valid byte counts in KB with optional approximate prefix', () => {
    assert.equal(formatBytesKb(0), '0.0 KB')
    assert.equal(formatBytesKb(12288), '12.0 KB')
    assert.equal(formatBytesKb(4301), '4.2 KB')
    assert.equal(formatBytesKb(4301, { approximate: true }), '~4.2 KB')
  })
})
