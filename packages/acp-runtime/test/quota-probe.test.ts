import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  AGY_DRIVER,
  computeQuotaMeterStatus,
  normalizeQuotaSnapshot,
  parseAgyUsageProbeOutput,
} from '../src/index.ts'

describe('agy v1.5.28–v1.5.32 quota probe parser & normalizer', () => {
  it('keeps AGY_DRIVER.quotaProbeCommand on usage --json and never probes /credits', () => {
    assert.deepEqual(AGY_DRIVER.quotaProbeCommand, ['agy', 'usage', '--json'])
    assert.equal(
      AGY_DRIVER.quotaProbeCommand?.some((arg) => arg.toLowerCase().includes('credit')),
      false,
    )
  })

  it('strips ANSI escapes and tolerates leading spinner/status lines before JSON', () => {
    const stdout = [
      '\x1b[36m⠋ Fetching usage...\x1b[0m\r\x1b[2K\x1b[32mDone.\x1b[0m',
      'Loading quota from Antigravity...',
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                description: 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen.',
                buckets: [
                  {
                    id: 'gemini-5h',
                    name: '5-hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 0.72,
                    reset_time: '2026-12-20T18:00:00Z',
                  },
                ],
              },
            ],
          },
        },
      }),
    ].join('\n')

    const res = parseAgyUsageProbeOutput(stdout, '', 10_000)
    assert.equal(res.kind, 'ok')
    if (res.kind !== 'ok') return
    assert.equal(res.snapshot.capturedAtMs, 10_000)
    assert.equal(res.snapshot.pools.length, 1)
    const pool = res.snapshot.pools[0]!
    assert.equal(pool.poolId, 'gemini-models')
    assert.equal(pool.state, 'available')
    assert.deepEqual(pool.models, ['Gemini 4 Neon', 'Gemini 4 Hydrogen'])
    assert.equal(pool.meters[0]?.remainingPercent, 72)
    assert.equal(pool.meters[0]?.usedPercent, 28)
    assert.equal(pool.meters[0]?.window, 'PT5H')
    assert.equal(pool.meters[0]?.status, 'ok')
  })

  it('supports all 3 root JSON structures and both buckets & meters arrays', () => {
    const shapes = [
      {
        name: 'command.data.groups with buckets',
        payload: {
          command: {
            data: {
              groups: [
                {
                  name: 'Claude & GPT',
                  models: ['claude-sonnet-4-6', 'gpt-oss-120b'],
                  buckets: [{ id: 'm1', window: 'weekly', remaining_percent: 45 }],
                },
              ],
            },
          },
        },
      },
      {
        name: 'data.groups with meters',
        payload: {
          data: {
            groups: [
              {
                name: 'Claude & GPT',
                model_ids: ['claude-sonnet-4-6', 'gpt-oss-120b'],
                meters: [{ meterId: 'm1', window: 'weekly', used_percent: 55 }],
              },
            ],
          },
        },
      },
      {
        name: 'top-level groups with buckets',
        payload: {
          groups: [
            {
              name: 'Claude & GPT',
              modelIds: ['claude-sonnet-4-6', 'gpt-oss-120b'],
              buckets: [{ id: 'm1', window: 'weekly', remaining_fraction: 0.45 }],
            },
          ],
        },
      },
    ]

    for (const shape of shapes) {
      const res = parseAgyUsageProbeOutput(JSON.stringify(shape.payload), '', 20_000)
      assert.equal(res.kind, 'ok', shape.name)
      if (res.kind !== 'ok') continue
      const pool = res.snapshot.pools[0]!
      assert.equal(pool.poolId, 'claude-gpt', shape.name)
      assert.deepEqual(pool.models, ['claude-sonnet-4-6', 'gpt-oss-120b'], shape.name)
      assert.equal(pool.meters[0]?.remainingPercent, 45, shape.name)
      assert.equal(pool.meters[0]?.usedPercent, 55, shape.name)
      assert.equal(pool.meters[0]?.window, 'P7D', shape.name)
      assert.equal(pool.meters[0]?.status, 'ok', shape.name)
    }
  })

  it('preserves Workspace informational groups with empty or omitted buckets', () => {
    const res = parseAgyUsageProbeOutput(
      JSON.stringify({
        status: 'SUCCESS',
        data: {
          groups: [
            {
              name: 'Gemini Teams Quota',
              description: 'Managed by your Google Workspace administrator.',
              buckets: [],
            },
            {
              name: 'Workspace AI Credits',
              description: 'Shared organization pool.',
            },
          ],
        },
      }),
      '',
      30_000,
    )

    assert.equal(res.kind, 'ok')
    if (res.kind !== 'ok') return
    assert.equal(res.snapshot.pools.length, 2)
    assert.equal(res.snapshot.pools[0]?.poolId, 'gemini-teams-quota')
    assert.equal(res.snapshot.pools[0]?.informational, true)
    assert.equal(res.snapshot.pools[0]?.state, 'unavailable')
    assert.deepEqual(res.snapshot.pools[0]?.meters, [])
    assert.equal(res.snapshot.pools[1]?.poolId, 'workspace-ai-credits')
    assert.equal(res.snapshot.pools[1]?.informational, true)
    assert.equal(res.snapshot.pools[1]?.state, 'unavailable')
  })

  it('parses count-based buckets (remaining_amount, used, limit, unit) accurately', () => {
    const res = parseAgyUsageProbeOutput(
      JSON.stringify({
        groups: [
          {
            name: 'Prompt Pool',
            buckets: [
              {
                id: 'daily-count',
                name: 'Daily Prompts',
                window: 'daily',
                remaining_amount: 18,
                limit: 100,
                unit: 'prompts',
              },
              {
                id: 'unbounded-count',
                name: 'Bonus Requests',
                remaining_amount: 12,
                unit: 'requests',
              },
              {
                id: 'zero-count',
                name: 'Exhausted Count',
                remaining_amount: 0,
                limit: 50,
                unit: 'prompts',
              },
            ],
          },
        ],
      }),
      '',
      40_000,
    )

    assert.equal(res.kind, 'ok')
    if (res.kind !== 'ok') return
    const pool = res.snapshot.pools[0]!
    assert.equal(pool.state, 'exhausted')

    const daily = pool.meters[0]!
    assert.equal(daily.remainingAmount, 18)
    assert.equal(daily.limitAmount, 100)
    assert.equal(daily.usedAmount, 82)
    assert.equal(daily.remaining, 18)
    assert.equal(daily.limit, 100)
    assert.equal(daily.used, 82)
    assert.equal(daily.unit, 'prompts')
    assert.equal(daily.status, 'warning')

    const unbounded = pool.meters[1]!
    assert.equal(unbounded.remainingAmount, 12)
    assert.equal(unbounded.limitAmount, undefined)
    assert.equal(unbounded.remainingPercent, undefined)
    assert.equal(unbounded.status, 'ok')

    const zero = pool.meters[2]!
    assert.equal(zero.remainingAmount, 0)
    assert.equal(zero.status, 'exceeded')
  })

  it('treats omitted values or disabled buckets as unavailable, never 0% or exhausted', () => {
    const res = parseAgyUsageProbeOutput(
      JSON.stringify({
        groups: [
          {
            name: 'Pending Quota',
            buckets: [
              { id: 'empty-bucket', name: 'Weekly Limit', window: 'weekly' },
              {
                id: 'disabled-bucket',
                name: '5-hour Limit',
                window: '5h',
                remaining_fraction: 0,
                disabled: true,
              },
            ],
          },
        ],
      }),
      '',
      50_000,
    )

    assert.equal(res.kind, 'ok')
    if (res.kind !== 'ok') return
    const pool = res.snapshot.pools[0]!
    assert.equal(pool.state, 'unavailable')
    assert.equal(pool.meters[0]?.status, 'unavailable')
    assert.equal(pool.meters[0]?.usedPercent, undefined)
    assert.equal(pool.meters[0]?.remainingPercent, undefined)
    assert.equal(pool.meters[1]?.status, 'unavailable')
  })

  it('enforces unified <= 20% warning and 0% exceeded thresholds consistently', () => {
    assert.equal(computeQuotaMeterStatus({ remainingPercent: 20.1 }), 'ok')
    assert.equal(computeQuotaMeterStatus({ remainingPercent: 20 }), 'warning')
    assert.equal(computeQuotaMeterStatus({ remainingPercent: 0.1 }), 'warning')
    assert.equal(computeQuotaMeterStatus({ remainingPercent: 0 }), 'exceeded')
    assert.equal(computeQuotaMeterStatus({ usedPercent: 79.9 }), 'ok')
    assert.equal(computeQuotaMeterStatus({ usedPercent: 80 }), 'warning')
    assert.equal(computeQuotaMeterStatus({ usedPercent: 100 }), 'exceeded')
    assert.equal(computeQuotaMeterStatus({ remainingAmount: 20, limitAmount: 100 }), 'warning')
    assert.equal(computeQuotaMeterStatus({ remainingAmount: 21, limitAmount: 100 }), 'ok')
    assert.equal(computeQuotaMeterStatus({ remainingAmount: 0, limitAmount: 100 }), 'exceeded')
    assert.equal(computeQuotaMeterStatus({}), 'unavailable')

    const res = parseAgyUsageProbeOutput(
      JSON.stringify({
        groups: [
          {
            name: 'Threshold Pool',
            buckets: [
              { id: 'ok-b', remaining_fraction: 0.21 },
              { id: 'warn-b', remaining_fraction: 0.2 },
              { id: 'exhausted-b', remaining_fraction: 0 },
            ],
          },
        ],
      }),
      '',
      60_000,
    )
    assert.equal(res.kind, 'ok')
    if (res.kind !== 'ok') return
    const pool = res.snapshot.pools[0]!
    assert.equal(pool.meters[0]?.status, 'ok')
    assert.equal(pool.meters[1]?.status, 'warning')
    assert.equal(pool.meters[2]?.status, 'exceeded')
    assert.equal(pool.state, 'exhausted')
  })

  it('classifies JSON ERROR payloads and BYOK API-key errors cleanly instead of parse failure', () => {
    const byokJson = parseAgyUsageProbeOutput(
      JSON.stringify({
        status: 'ERROR',
        error: 'Usage quota is not available when using GEMINI_API_KEY.',
      }),
      '',
      70_000,
    )
    assert.equal(byokJson.kind, 'unavailable')
    if (byokJson.kind === 'unavailable') {
      assert.equal(byokJson.errorCode, 'UNSUPPORTED')
      assert.match(byokJson.reason, /GEMINI_API_KEY/)
    }

    const byokPlain = parseAgyUsageProbeOutput(
      '',
      'Usage tracking is unavailable when GEMINI_API_KEY is set.\n',
      70_000,
    )
    assert.equal(byokPlain.kind, 'unavailable')
    if (byokPlain.kind === 'unavailable') {
      assert.equal(byokPlain.errorCode, 'UNSUPPORTED')
    }

    const authJson = parseAgyUsageProbeOutput(
      JSON.stringify({
        status: 'ERROR',
        error: { message: 'Authentication required. Please sign in.' },
      }),
      '',
      70_000,
    )
    assert.equal(authJson.kind, 'auth_required')
    if (authJson.kind === 'auth_required') {
      assert.equal(authJson.errorCode, 'AUTH_REQUIRED')
    }

    const rateJson = parseAgyUsageProbeOutput(
      JSON.stringify({
        status: 'ERROR',
        message: '429 Too Many Requests: rate limit exceeded',
      }),
      '',
      70_000,
    )
    assert.equal(rateJson.kind, 'unavailable')
    if (rateJson.kind === 'unavailable') {
      assert.equal(rateJson.errorCode, 'RATE_LIMITED')
    }
  })

  it('normalizes ACP protocol quota/status payloads with consistent remainingPercent, status, and state', () => {
    const snap = normalizeQuotaSnapshot(
      {
        pools: [
          {
            poolId: 'gemini',
            label: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Carbon, Gemini 4 Neon',
            meters: [
              { meterId: 'five_hour', usedPercent: 80, window: 'PT5H' },
              { meterId: 'seven_day', usedPercent: 100, window: 'P7D' },
              { meterId: 'unpopulated', window: 'P1M' },
            ],
          },
          {
            poolId: 'workspace-info',
            label: 'Workspace Pool',
            informational: true,
            meters: [],
          },
        ],
      },
      'acp_protocol',
      80_000,
    )

    assert.equal(snap.source, 'acp_protocol')
    assert.equal(snap.pools.length, 2)
    const gemini = snap.pools[0]!
    assert.deepEqual(gemini.models, ['Gemini 4 Carbon', 'Gemini 4 Neon'])
    assert.equal(gemini.state, 'exhausted')
    assert.equal(gemini.meters[0]?.remainingPercent, 20)
    assert.equal(gemini.meters[0]?.status, 'warning')
    assert.equal(gemini.meters[1]?.remainingPercent, 0)
    assert.equal(gemini.meters[1]?.status, 'exceeded')
    assert.equal(gemini.meters[2]?.status, 'unavailable')

    const info = snap.pools[1]!
    assert.equal(info.informational, true)
    assert.equal(info.state, 'unavailable')
  })
})
