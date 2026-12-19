import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  computeQuotaSeverity,
  formatQuotaWindowLabel,
  getQuotaMeterRemainingPercent,
  matchQuotaPoolForModel,
  selectPrimaryQuotaMeter,
  type ProviderQuotaSnapshot,
  type QuotaPool,
} from '../dist/index.js'

function makeSnapshot(pools: readonly QuotaPool[]): ProviderQuotaSnapshot {
  return {
    sourceKey: 'acp:agy',
    engineId: 'agy',
    displayName: 'Google Antigravity',
    source: 'cli_probe',
    status: 'ok',
    fetchedAt: 1700000000000,
    capturedAtMs: 1700000000000,
    pools,
  }
}

describe('quota-selectors helpers', () => {
  it('computes remaining percent from percentage or bounded count meters and returns undefined when unavailable', () => {
    assert.equal(getQuotaMeterRemainingPercent({ meterId: 'm1', remainingPercent: 64.5 }), 64.5)
    assert.equal(getQuotaMeterRemainingPercent({ meterId: 'm2', usedPercent: 35.5 }), 64.5)
    assert.equal(
      getQuotaMeterRemainingPercent({ meterId: 'm3', remainingAmount: 15, limitAmount: 100 }),
      15,
    )
    assert.equal(
      getQuotaMeterRemainingPercent({ meterId: 'm4', usedAmount: 75, limitAmount: 100 }),
      25,
    )
    assert.equal(
      getQuotaMeterRemainingPercent({ meterId: 'm5', remainingAmount: 10 }),
      undefined,
    )
    assert.equal(
      getQuotaMeterRemainingPercent({
        meterId: 'm6',
        remainingPercent: 0,
        status: 'unavailable',
      }),
      undefined,
    )
  })

  it('formats ISO-8601 durations and named windows into compact UI labels', () => {
    assert.equal(formatQuotaWindowLabel('PT5H'), '5h')
    assert.equal(formatQuotaWindowLabel('PT30M'), '30m')
    assert.equal(formatQuotaWindowLabel('P1D'), '1d')
    assert.equal(formatQuotaWindowLabel('P7D'), '7d')
    assert.equal(formatQuotaWindowLabel('P2W'), '14d')
    assert.equal(formatQuotaWindowLabel('P1M'), '1mo')
    assert.equal(formatQuotaWindowLabel('five_hour'), '5h')
    assert.equal(formatQuotaWindowLabel('weekly'), '7d')
    assert.equal(formatQuotaWindowLabel('daily'), '1d')
    assert.equal(formatQuotaWindowLabel('monthly'), '1mo')
    assert.equal(formatQuotaWindowLabel('custom'), 'custom')
    assert.equal(formatQuotaWindowLabel(''), '')
    assert.equal(formatQuotaWindowLabel(undefined), '')
  })

  it('selects primary meter: exceeded first, then lowest remaining, preferring shorter window on tie, skipping unavailable', () => {
    const exceededPool: QuotaPool = {
      poolId: 'p1',
      state: 'exhausted',
      meters: [
        { meterId: 'five_hour', window: 'PT5H', remainingPercent: 100, status: 'ok' },
        { meterId: 'seven_day', window: 'P7D', remainingPercent: 0, status: 'exceeded' },
      ],
    }
    assert.equal(selectPrimaryQuotaMeter(exceededPool)?.meterId, 'seven_day')

    const tiePool: QuotaPool = {
      poolId: 'p2',
      state: 'available',
      meters: [
        { meterId: 'seven_day', window: 'P7D', remainingPercent: 50, status: 'ok' },
        { meterId: 'five_hour', window: 'PT5H', remainingPercent: 50, status: 'ok' },
      ],
    }
    assert.equal(selectPrimaryQuotaMeter(tiePool)?.meterId, 'five_hour')

    const skipUnavailablePool: QuotaPool = {
      poolId: 'p3',
      state: 'available',
      meters: [
        { meterId: 'broken', window: 'PT5H', status: 'unavailable' },
        { meterId: 'seven_day', window: 'P7D', remainingPercent: 18, status: 'warning' },
      ],
    }
    assert.equal(selectPrimaryQuotaMeter(skipUnavailablePool)?.meterId, 'seven_day')

    const allUnavailablePool: QuotaPool = {
      poolId: 'p4',
      state: 'unavailable',
      meters: [{ meterId: 'pending', window: 'P7D', status: 'unavailable' }],
    }
    assert.equal(selectPrimaryQuotaMeter(allUnavailablePool)?.meterId, 'pending')
  })

  it('maps severity thresholds accurately (<=5 danger, <=20 warning, info, unavailable, ok)', () => {
    const base: QuotaPool = { poolId: 'p', state: 'available', meters: [] }
    assert.equal(
      computeQuotaSeverity(base, { meterId: 'm', remainingPercent: 5, status: 'warning' }),
      'danger',
    )
    assert.equal(
      computeQuotaSeverity(base, { meterId: 'm', remainingPercent: 0, status: 'exceeded' }),
      'danger',
    )
    assert.equal(
      computeQuotaSeverity(base, { meterId: 'm', remainingPercent: 5.1, status: 'warning' }),
      'warning',
    )
    assert.equal(
      computeQuotaSeverity(base, { meterId: 'm', remainingPercent: 20, status: 'warning' }),
      'warning',
    )
    assert.equal(
      computeQuotaSeverity(base, { meterId: 'm', remainingPercent: 20.1, status: 'ok' }),
      'ok',
    )
    assert.equal(
      computeQuotaSeverity({ ...base, informational: true, state: 'unavailable' }, undefined),
      'info',
    )
    assert.equal(
      computeQuotaSeverity({ ...base, state: 'unavailable' }, { meterId: 'm', status: 'unavailable' }),
      'unavailable',
    )
  })
})

describe('matchQuotaPoolForModel', () => {
  const geminiPool: QuotaPool = {
    poolId: 'gemini-models',
    label: 'Gemini Models',
    description: 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen',
    state: 'available',
    models: ['Gemini 4 Neon', 'Gemini 4 Hydrogen'],
    meters: [{ meterId: 'five_hour', window: 'PT5H', remainingPercent: 70, status: 'ok' }],
  }

  const claudeGptPool: QuotaPool = {
    poolId: 'claude-gpt-models',
    label: 'Claude & GPT Models',
    description: 'Models within this group: Claude Opus 4.6, GPT-OSS 120B (Medium)',
    state: 'available',
    models: ['Claude Opus 4.6', 'GPT-OSS 120B (Medium)'],
    meters: [{ meterId: 'five_hour', window: 'PT5H', remainingPercent: 15, status: 'warning' }],
  }

  const infoPool: QuotaPool = {
    poolId: 'gemini-teams-quota',
    label: 'Gemini Teams Quota',
    description: 'Managed by Workspace administrator',
    informational: true,
    state: 'unavailable',
    meters: [],
  }

  it('matches exact / effort-suffix-stripped / description models first', () => {
    const snapshot = makeSnapshot([geminiPool, claudeGptPool])

    const neon = matchQuotaPoolForModel(snapshot, 'gemini-4-neon-high')
    assert.equal(neon?.matchedBy, 'exact')
    assert.equal(neon?.pool.poolId, 'gemini-models')
    assert.equal(neon?.severity, 'ok')

    const opus = matchQuotaPoolForModel(snapshot, 'agy/claude-opus-4-6-xhigh')
    assert.equal(opus?.matchedBy, 'exact')
    assert.equal(opus?.pool.poolId, 'claude-gpt-models')
    assert.equal(opus?.severity, 'warning')

    const wordOrder = matchQuotaPoolForModel(snapshot, 'claude-4-6-opus')
    assert.equal(wordOrder?.matchedBy, 'exact')
    assert.equal(wordOrder?.pool.poolId, 'claude-gpt-models')

    const gptOss = matchQuotaPoolForModel(snapshot, 'gpt-oss-120b-medium')
    assert.equal(gptOss?.matchedBy, 'exact')
    assert.equal(gptOss?.pool.poolId, 'claude-gpt-models')
  })

  it('falls back to normalized family match with sub-family specificity', () => {
    const snapshot = makeSnapshot([
      {
        poolId: 'gemini-pro',
        label: 'Gemini Pro Models',
        state: 'available',
        meters: [{ meterId: 'm1', remainingPercent: 80, status: 'ok' }],
      },
      {
        poolId: 'gemini-flash',
        label: 'Gemini Flash Models',
        state: 'available',
        meters: [{ meterId: 'm2', remainingPercent: 40, status: 'ok' }],
      },
      {
        poolId: 'claude-gpt',
        label: 'Claude & GPT',
        state: 'available',
        meters: [{ meterId: 'm3', remainingPercent: 10, status: 'warning' }],
      },
    ])

    const flash = matchQuotaPoolForModel(snapshot, 'gemini-2.5-flash')
    assert.equal(flash?.matchedBy, 'family')
    assert.equal(flash?.pool.poolId, 'gemini-flash')

    const orchestrator = matchQuotaPoolForModel(makeSnapshot([geminiPool, claudeGptPool]), 'orchestrator-v2')
    assert.equal(orchestrator?.matchedBy, 'family')
    assert.equal(orchestrator?.pool.poolId, 'gemini-models')

    const claude = matchQuotaPoolForModel(snapshot, 'claude-sonnet-4-6')
    assert.equal(claude?.matchedBy, 'family')
    assert.equal(claude?.pool.poolId, 'claude-gpt')

    const gpt = matchQuotaPoolForModel(snapshot, 'gpt-5.4')
    assert.equal(gpt?.matchedBy, 'family')
    assert.equal(gpt?.pool.poolId, 'claude-gpt')
  })

  it('falls back to tightest non-informational pool when modelId is omitted or unmatched', () => {
    const snapshot = makeSnapshot([infoPool, geminiPool, claudeGptPool])

    const noModel = matchQuotaPoolForModel(snapshot, undefined)
    assert.equal(noModel?.matchedBy, 'tightest')
    assert.equal(noModel?.pool.poolId, 'claude-gpt-models')
    assert.equal(noModel?.severity, 'warning')

    const unknownModel = matchQuotaPoolForModel(snapshot, 'custom-local-model')
    assert.equal(unknownModel?.matchedBy, 'tightest')
    assert.equal(unknownModel?.pool.poolId, 'claude-gpt-models')
  })

  it('falls back to first informational/unavailable pool when no numeric pools exist', () => {
    const workspaceCreditsPool: QuotaPool = {
      poolId: 'workspace-ai-credits',
      label: 'Workspace AI Credits',
      description: 'Managed by Workspace administrator',
      informational: true,
      state: 'unavailable',
      meters: [],
    }

    // Family-matched informational pool still surfaces info instead of another family's meter
    const geminiInfo = matchQuotaPoolForModel(makeSnapshot([infoPool, claudeGptPool]), 'gemini-4-neon')
    assert.equal(geminiInfo?.matchedBy, 'family')
    assert.equal(geminiInfo?.pool.poolId, 'gemini-teams-quota')
    assert.equal(geminiInfo?.primaryMeter, undefined)
    assert.equal(geminiInfo?.severity, 'info')

    // Unmatched model or omitted model with only informational pools hits Tier 4 fallback
    const matched = matchQuotaPoolForModel(makeSnapshot([workspaceCreditsPool]), 'gemini-4-neon')
    assert.equal(matched?.matchedBy, 'fallback')
    assert.equal(matched?.pool.poolId, 'workspace-ai-credits')
    assert.equal(matched?.primaryMeter, undefined)
    assert.equal(matched?.severity, 'info')

    const noModel = matchQuotaPoolForModel(makeSnapshot([infoPool]), undefined)
    assert.equal(noModel?.matchedBy, 'fallback')
    assert.equal(noModel?.pool.poolId, 'gemini-teams-quota')
    assert.equal(noModel?.severity, 'info')

    assert.equal(matchQuotaPoolForModel(makeSnapshot([]), 'gemini-4-neon'), undefined)
  })
})
