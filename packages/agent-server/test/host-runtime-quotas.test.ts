import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  METIS_RUNTIME_ROUTES,
  type HostQuotaRefreshRequest,
  type HostQuotasResponse,
  type HostSessionEventsResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService, type ExecCommandResult } from '../src/acp-service.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createHostRuntimeFetchHandler,
} from '../src/host-runtime.ts'
import { normalizeAcpEventsToMetis } from '../src/host-runtime-events.ts'
import {
  sanitizeQuotaErrorMessage,
  toProviderQuotaSnapshot,
} from '../src/quota-mapper.ts'

function writeEnabledAgyConfig(dir: string): string {
  const configFile = join(dir, 'acp-engines.json')
  writeFileSync(
    configFile,
    JSON.stringify({
      version: 1,
      engines: {
        agy: { enabled: true },
      },
      customDrivers: [],
    }),
    'utf8',
  )
  return configFile
}

function makeAgyUsageJson(opts: {
  readonly remainingPercent: number
  readonly resetsAt?: string
  readonly includeInformational?: boolean
}): string {
  const groups: Array<Record<string, unknown>> = [
    {
      name: 'Gemini Models',
      models: ['gemini-3-pro', 'gemini-3-flash'],
      buckets: [
        {
          window: 'weekly',
          remaining_percent: opts.remainingPercent,
          ...(opts.resetsAt ? { reset_time: opts.resetsAt } : {}),
        },
      ],
    },
  ]
  if (opts.includeInformational) {
    groups.push({
      name: 'AI Credits',
      description: 'Pay-as-you-go overflow credits',
      url: 'https://antigravity.example.com/credits',
      informational: true,
      buckets: [],
    })
  }
  return JSON.stringify({ groups })
}

function createHostHandlerForAcp(service: MetisAcpService) {
  const runtime = new MetisHostRuntime([createAcpEngineRuntime(service)])
  return {
    runtime,
    handler: createHostRuntimeFetchHandler(runtime),
  }
}

describe('Unified runtime quota endpoints and event normalization', () => {
  it('returns empty quotas with Cache-Control: no-store and zero probes when no engines are enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-runtime-quotas-empty-'))
    let execCount = 0
    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => 1_000_000,
      resolveUserShellPath: async () => undefined,
      execCommand: async (): Promise<ExecCommandResult> => {
        execCount += 1
        return { ok: true, stdout: '', stderr: '' }
      },
    })

    try {
      const { handler } = createHostHandlerForAcp(service)

      const getRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`),
      )
      assert.equal(getRes.status, 200)
      assert.equal(getRes.headers.get('cache-control'), 'no-store')
      const getBody = (await getRes.json()) as HostQuotasResponse
      assert.deepEqual(getBody, { quotas: [], revision: 0 })
      assert.equal(execCount, 0)

      const postRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'manual' }),
        }),
      )
      assert.equal(postRes.status, 200)
      assert.equal(postRes.headers.get('cache-control'), 'no-store')
      const postBody = (await postRes.json()) as HostQuotasResponse
      assert.deepEqual(postBody, { quotas: [], revision: 0 })
      assert.equal(execCount, 0)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('serves cached snapshots on GET without spawning probes and enforces cooldowns + revision monotonicity on POST', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-runtime-quotas-cooldown-'))
    const configFile = writeEnabledAgyConfig(dir)
    let clock = 2_000_000
    let usageProbes = 0
    let remainingPercent = 80
    let resetsAt = new Date(clock + 120_000).toISOString()

    const service = new MetisAcpService({
      configFile,
      now: () => clock,
      resolveUserShellPath: async () => undefined,
      execCommand: async (cmd, args): Promise<ExecCommandResult> => {
        if (cmd === 'agy' && args[0] === 'usage') {
          usageProbes += 1
          return {
            ok: true,
            stdout: makeAgyUsageJson({
              remainingPercent,
              resetsAt,
              includeInformational: true,
            }),
            stderr: '',
          }
        }
        return { ok: false, stdout: '', stderr: '' }
      },
    })

    try {
      const { handler } = createHostHandlerForAcp(service)

      // Cold GET does not spawn any probe subprocess
      const coldGet = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`),
      )
      assert.equal(coldGet.status, 200)
      assert.equal(coldGet.headers.get('cache-control'), 'no-store')
      assert.deepEqual((await coldGet.json()) as HostQuotasResponse, {
        quotas: [],
        revision: 0,
      })
      assert.equal(usageProbes, 0)

      // 1) Manual POST refresh hydrates cache and bumps revision
      const r1 = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'manual' } satisfies HostQuotaRefreshRequest),
        }),
      )
      assert.equal(r1.status, 200)
      assert.equal(r1.headers.get('cache-control'), 'no-store')
      const b1 = (await r1.json()) as HostQuotasResponse
      assert.equal(usageProbes, 1)
      assert.equal(b1.revision, 1)
      assert.equal(b1.quotas.length, 1)

      const q1 = b1.quotas[0]!
      assert.equal(q1.sourceKey, 'acp:agy')
      assert.equal(q1.engineId, 'agy')
      assert.equal(q1.displayName, 'Google Antigravity')
      assert.equal(q1.source, 'cli_probe')
      assert.equal(q1.status, 'ok')
      assert.equal(q1.fetchedAt, 2_000_000)
      assert.equal(q1.capturedAtMs, 2_000_000)
      assert.equal(q1.refreshing, false)
      assert.equal(q1.cooldownUntilMs, 2_015_000)
      assert.equal('credits' in q1, false)
      assert.equal(q1.pools.length, 2)
      assert.equal(q1.pools[0]?.label, 'Gemini Models')
      assert.deepEqual(q1.pools[0]?.models, ['gemini-3-pro', 'gemini-3-flash'])
      assert.equal(q1.pools[0]?.meters[0]?.remainingPercent, 80)
      assert.equal(q1.pools[0]?.meters[0]?.usedPercent, 20)
      assert.equal(q1.pools[1]?.informational, true)
      assert.equal(q1.pools[1]?.state, 'unavailable')

      // 2) Subsequent GET returns cached snapshot without spawning probe
      clock += 5_000
      const cachedGet = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`),
      )
      assert.equal(cachedGet.status, 200)
      assert.equal(cachedGet.headers.get('cache-control'), 'no-store')
      const cachedBody = (await cachedGet.json()) as HostQuotasResponse
      assert.equal(usageProbes, 1)
      assert.equal(cachedBody.revision, 1)
      assert.equal(cachedBody.quotas[0]?.pools[0]?.meters[0]?.remainingPercent, 80)

      // 3) Manual POST within 15s cooldown is skipped without spawning probe
      const coolPost = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sourceKey: 'acp:agy', mode: 'manual' }),
        }),
      )
      assert.equal(coolPost.status, 200)
      assert.equal(usageProbes, 1)
      const coolBody = (await coolPost.json()) as HostQuotasResponse
      assert.equal(coolBody.revision, 1)
      assert.equal(coolBody.quotas[0]?.cooldownUntilMs, 2_015_000)

      // 4) Auto POST while healthy (80% remaining) stays within 5m cooldown
      clock += 60_000 // +65s since first probe
      await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'auto' }),
        }),
      )
      assert.equal(usageProbes, 1)

      // 5) Manual POST switches to low quota (15% remaining -> warning / <=20%)
      remainingPercent = 15
      resetsAt = new Date(clock + 600_000).toISOString()
      const lowRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'manual' }),
        }),
      )
      const lowBody = (await lowRes.json()) as HostQuotasResponse
      assert.equal(usageProbes, 2)
      assert.equal(lowBody.revision, 2)
      assert.equal(lowBody.quotas[0]?.pools[0]?.meters[0]?.remainingPercent, 15)
      assert.equal(lowBody.quotas[0]?.pools[0]?.meters[0]?.status, 'warning')

      // 6) Auto POST under low quota waits 60s (blocked at +30s, allowed at +60s)
      clock += 30_000
      await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'auto' }),
        }),
      )
      assert.equal(usageProbes, 2)

      clock += 30_000
      remainingPercent = 90
      resetsAt = new Date(clock + 30_000).toISOString()
      const autoLowRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'auto' }),
        }),
      )
      const autoLowBody = (await autoLowRes.json()) as HostQuotasResponse
      assert.equal(usageProbes, 3)
      assert.equal(autoLowBody.revision, 3)

      // 7) Post-reset grace: crossing resetsAt + 5s allows auto refresh at 15s floor
      clock += 40_000 // past resetsAt (+30s) + 5s grace
      const resetRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'auto' }),
        }),
      )
      const resetBody = (await resetRes.json()) as HostQuotasResponse
      assert.equal(usageProbes, 4)
      assert.equal(resetBody.revision, 4)

      // 8) Non-matching sourceKey does not spawn any probe; invalid mode returns 400
      clock += 60_000
      const otherKeyRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sourceKey: 'acp:unknown-driver', mode: 'manual' }),
        }),
      )
      assert.equal(otherKeyRes.status, 200)
      assert.equal(usageProbes, 4)

      const dshKeyRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sourceKey: 'deepseek', mode: 'manual' }),
        }),
      )
      assert.equal(dshKeyRes.status, 200)
      assert.equal(usageProbes, 4)

      const badModeRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'invalid' }),
        }),
      )
      assert.equal(badModeRes.status, 400)
      assert.equal(badModeRes.headers.get('cache-control'), 'no-store')

      // 9) Disconnecting engine removes it from GET quotas and bumps revision
      await service.disconnectEngine('agy')
      const afterDisconnect = (await (
        await handler(new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`))
      ).json()) as HostQuotasResponse
      assert.deepEqual(afterDisconnect.quotas, [])
      assert.equal(afterDisconnect.revision, 5)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('deduplicates concurrent in-flight quota refreshes and surfaces refreshing=true on GET', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-runtime-quotas-dedup-'))
    const configFile = writeEnabledAgyConfig(dir)
    const clock = 3_000_000
    let usageProbes = 0
    let releaseProbe!: () => void
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve
    })

    const service = new MetisAcpService({
      configFile,
      now: () => clock,
      resolveUserShellPath: async () => undefined,
      execCommand: async (cmd, args): Promise<ExecCommandResult> => {
        if (cmd === 'agy' && args[0] === 'usage') {
          usageProbes += 1
          await probeGate
          return {
            ok: true,
            stdout: makeAgyUsageJson({ remainingPercent: 64 }),
            stderr: '',
          }
        }
        return { ok: false, stdout: '', stderr: '' }
      },
    })

    try {
      const { handler } = createHostHandlerForAcp(service)

      const req1 = handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'manual' }),
        }),
      )
      const req2 = handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sourceKey: 'acp:agy', mode: 'manual' }),
        }),
      )

      // Allow microtasks to enter the single in-flight probe
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(usageProbes, 1)

      // GET while in-flight returns immediately with refreshing: true without spawning another probe
      const midGet = (await (
        await handler(new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`))
      ).json()) as HostQuotasResponse
      assert.equal(usageProbes, 1)
      assert.equal(midGet.quotas.length, 1)
      assert.equal(midGet.quotas[0]?.sourceKey, 'acp:agy')
      assert.equal(midGet.quotas[0]?.refreshing, true)

      releaseProbe()
      const [res1, res2] = await Promise.all([req1, req2])
      const [body1, body2] = (await Promise.all([
        res1.json(),
        res2.json(),
      ])) as [HostQuotasResponse, HostQuotasResponse]

      assert.equal(usageProbes, 1)
      assert.equal(body1.quotas[0]?.status, 'ok')
      assert.equal(body1.quotas[0]?.refreshing, false)
      assert.equal(body1.quotas[0]?.pools[0]?.meters[0]?.remainingPercent, 64)
      assert.equal(body2.quotas[0]?.pools[0]?.meters[0]?.remainingPercent, 64)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('preserves last valid pools with status=degraded on subsequent failure and sanitizes error messages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-runtime-quotas-degraded-'))
    const configFile = writeEnabledAgyConfig(dir)
    let clock = 4_000_000
    let probeOutcome: ExecCommandResult = {
      ok: true,
      stdout: makeAgyUsageJson({ remainingPercent: 72 }),
      stderr: '',
    }

    const service = new MetisAcpService({
      configFile,
      now: () => clock,
      resolveUserShellPath: async () => undefined,
      execCommand: async (cmd, args): Promise<ExecCommandResult> => {
        if (cmd === 'agy' && args[0] === 'usage') {
          return probeOutcome
        }
        return { ok: false, stdout: '', stderr: '' }
      },
    })

    try {
      const { handler } = createHostHandlerForAcp(service)

      // 1) Initial healthy fetch at t = 4_000_000
      const okRes = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
            method: 'POST',
          }),
        )
      ).json()) as HostQuotasResponse
      assert.equal(okRes.quotas[0]?.status, 'ok')
      assert.equal(okRes.quotas[0]?.capturedAtMs, 4_000_000)
      assert.equal(okRes.quotas[0]?.pools[0]?.meters[0]?.remainingPercent, 72)

      // 2) Subsequent probe times out -> status becomes 'degraded', preserving prior pools and capturedAtMs
      clock += 20_000
      probeOutcome = {
        ok: false,
        stdout: '',
        stderr: '',
        code: 'ETIMEDOUT',
      }
      const timeoutRes = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
            method: 'POST',
          }),
        )
      ).json()) as HostQuotasResponse
      const degraded = timeoutRes.quotas[0]!
      assert.equal(degraded.status, 'degraded')
      assert.equal(degraded.errorCode, 'PROBE_TIMEOUT')
      assert.equal(degraded.capturedAtMs, 4_000_000)
      assert.equal(degraded.fetchedAt, 4_020_000)
      assert.equal(degraded.pools.length, 1)
      assert.equal(degraded.pools[0]?.meters[0]?.remainingPercent, 72)
      assert.ok(timeoutRes.revision > okRes.revision)

      // 3) Subsequent probe returns auth_required with secret in stderr -> sanitized errorMessage + AUTH_REQUIRED
      clock += 20_000
      const syntheticBearer = ['super', 'secret', 'token', '1234567890'].join('-')
      const syntheticApiKey = ['sk', 'proj', 'secretvalue123456789'].join('-')
      probeOutcome = {
        ok: false,
        stdout: '',
        stderr: `\u001b[31mAuthentication required: Bearer ${syntheticBearer} api_key=${syntheticApiKey}\u001b[0m`,
      }
      const authRes = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
            method: 'POST',
          }),
        )
      ).json()) as HostQuotasResponse
      const authSnap = authRes.quotas[0]!
      assert.equal(authSnap.status, 'auth_required')
      assert.equal(authSnap.errorCode, 'AUTH_REQUIRED')
      assert.ok(authSnap.errorMessage)
      assert.equal(authSnap.errorMessage.includes(syntheticBearer), false)
      assert.equal(authSnap.errorMessage.includes(syntheticApiKey), false)
      assert.equal(authSnap.errorMessage.includes('\u001b['), false)
      assert.ok(authSnap.errorMessage.includes('[REDACTED]'))

      // 4) Subsequent probe returns ineligible with verificationUrl
      clock += 20_000
      probeOutcome = {
        ok: false,
        stdout: '',
        stderr:
          'Eligibility check failed: account verification required at https://accounts.example.com/verify',
      }
      const ineligRes = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
            method: 'POST',
          }),
        )
      ).json()) as HostQuotasResponse
      const ineligSnap = ineligRes.quotas[0]!
      assert.equal(ineligSnap.status, 'ineligible')
      assert.equal(ineligSnap.errorCode, 'INELIGIBLE')
      assert.equal(ineligSnap.verificationUrl, 'https://accounts.example.com/verify')

      // 4b) Non-https verificationUrl is stripped at server boundary
      clock += 20_000
      probeOutcome = {
        ok: false,
        stdout: '',
        stderr:
          'Eligibility check failed: account verification required at http://insecure.example.com/verify',
      }
      const insecureIneligRes = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
            method: 'POST',
          }),
        )
      ).json()) as HostQuotasResponse
      assert.equal(insecureIneligRes.quotas[0]?.status, 'ineligible')
      assert.equal(insecureIneligRes.quotas[0]?.verificationUrl, undefined)

      // 5) Recovery restores status='ok' and clears error fields
      clock += 20_000
      probeOutcome = {
        ok: true,
        stdout: makeAgyUsageJson({ remainingPercent: 95 }),
        stderr: '',
      }
      const recoveredRes = (await (
        await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.quotas}`, {
            method: 'POST',
          }),
        )
      ).json()) as HostQuotasResponse
      const recovered = recoveredRes.quotas[0]!
      assert.equal(recovered.status, 'ok')
      assert.equal(recovered.capturedAtMs, clock)
      assert.equal(recovered.pools[0]?.meters[0]?.remainingPercent, 95)
      assert.equal(recovered.errorCode, undefined)
      assert.equal(recovered.errorMessage, undefined)
      assert.equal(recovered.verificationUrl, undefined)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('normalizes ACP quota_update session events into MetisQuotaUpdateEvent instead of dropping them', async () => {
    // 1) Direct unit check on enriched broadcast payload (no external context needed)
    const enrichedEvents = normalizeAcpEventsToMetis(
      'acp-sess-1',
      [
        {
          seq: 7,
          timestamp: 5_000_000,
          event: {
            kind: 'quota_update',
            driverId: 'agy',
            displayName: 'Antigravity',
            fetchedAt: 5_000_000,
            cooldownUntilMs: 5_015_000,
            tier: { id: 'pro', name: 'Pro Plan' },
            snapshot: {
              source: 'cli_probe',
              capturedAtMs: 4_999_900,
              pools: [
                {
                  poolId: 'gemini-models',
                  label: 'Gemini Models',
                  state: 'available',
                  models: ['gemini-3-pro'],
                  meters: [
                    {
                      meterId: 'weekly',
                      label: 'Weekly',
                      usedPercent: 25,
                      remainingPercent: 75,
                      status: 'ok',
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
      () => 5_000_000,
    )

    assert.equal(enrichedEvents.length, 1)
    const ev1 = enrichedEvents[0]!
    assert.equal(ev1.kind, 'quota_update')
    assert.equal(ev1.protocol, 'acp')
    assert.equal(ev1.seq, 7)
    if (ev1.kind === 'quota_update') {
      assert.equal(ev1.quota.sourceKey, 'acp:agy')
      assert.equal(ev1.quota.engineId, 'agy')
      assert.equal(ev1.quota.displayName, 'Antigravity')
      assert.equal(ev1.quota.source, 'cli_probe')
      assert.equal(ev1.quota.status, 'ok')
      assert.equal(ev1.quota.fetchedAt, 5_000_000)
      assert.equal(ev1.quota.capturedAtMs, 4_999_900)
      assert.equal(ev1.quota.cooldownUntilMs, 5_015_000)
      assert.deepEqual(ev1.quota.tier, { id: 'pro', name: 'Pro Plan' })
      assert.equal(ev1.quota.pools[0]?.meters[0]?.remainingPercent, 75)
      assert.equal('credits' in ev1.quota, false)
    }

    // 2) Legacy raw ACP quota_update event normalized using session context fallback
    const legacyEvents = normalizeAcpEventsToMetis(
      'acp-sess-2',
      [
        {
          seq: 2,
          timestamp: 5_100_000,
          event: {
            kind: 'quota_update',
            snapshot: {
              source: 'acp_protocol',
              capturedAtMs: 5_099_500,
              pools: [
                {
                  poolId: 'default',
                  state: 'exhausted',
                  meters: [
                    {
                      meterId: 'requests',
                      used: 100,
                      limit: 100,
                      remaining: 0,
                      usedPercent: 100,
                      status: 'exceeded',
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
      () => 5_100_000,
      { driverId: 'agy', displayName: 'Antigravity' },
    )

    assert.equal(legacyEvents.length, 1)
    const ev2 = legacyEvents[0]!
    assert.equal(ev2.kind, 'quota_update')
    if (ev2.kind === 'quota_update') {
      assert.equal(ev2.quota.sourceKey, 'acp:agy')
      assert.equal(ev2.quota.engineId, 'agy')
      assert.equal(ev2.quota.displayName, 'Antigravity')
      assert.equal(ev2.quota.source, 'acp_protocol')
      assert.equal(ev2.quota.pools[0]?.state, 'exhausted')
      assert.equal(ev2.quota.pools[0]?.meters[0]?.usedAmount, 100)
      assert.equal(ev2.quota.pools[0]?.meters[0]?.limitAmount, 100)
      assert.equal(ev2.quota.pools[0]?.meters[0]?.remainingAmount, 0)
      assert.equal(ev2.quota.pools[0]?.meters[0]?.remainingPercent, 0)
    }

    // 3) End-to-end through MetisHostRuntime GET /api/metis/sessions/events
    const acpRuntime = createAcpEngineRuntime({
      hasSession: (id) => id === 'acp-live-1',
      getSessionSummary: () => ({
        sessionId: 'acp-live-1',
        driverId: 'agy',
        driverName: 'Antigravity',
        cwd: '/tmp',
        lastActivityMs: 5_200_000,
        permissionMode: 'default',
        availableCommands: [],
        lastSeq: 1,
      }),
      listSessions: () => [],
      setPermissionMode: async () => {},
      startPromptAsync: () => ({ accepted: true }),
      getSessionEvents: () => ({
        session: {
          sessionId: 'acp-live-1',
          driverId: 'agy',
          driverName: 'Antigravity',
          cwd: '/tmp',
          lastActivityMs: 5_200_000,
          permissionMode: 'default',
          availableCommands: [],
          lastSeq: 1,
        },
        engine: {
          id: 'agy',
          displayName: 'Antigravity',
          quotaCooldownUntilMs: 5_215_000,
        },
        events: [
          {
            seq: 1,
            timestamp: 5_200_000,
            event: {
              kind: 'quota_update',
              snapshot: {
                source: 'cli_probe',
                capturedAtMs: 5_200_000,
                pools: [
                  {
                    poolId: 'gemini-models',
                    label: 'Gemini Models',
                    state: 'available',
                    meters: [{ meterId: 'weekly', remainingPercent: 45, status: 'ok' }],
                  },
                ],
              },
            },
          },
        ],
      }),
    })

    const hostRuntime = new MetisHostRuntime([acpRuntime])
    const handler = createHostRuntimeFetchHandler(hostRuntime)
    const eventsRes = await handler(
      new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=acp-live-1`),
    )
    assert.equal(eventsRes.status, 200)
    const eventsBody = (await eventsRes.json()) as HostSessionEventsResponse
    assert.equal(eventsBody.events.length, 1)
    assert.equal(eventsBody.events[0]?.kind, 'quota_update')
    if (eventsBody.events[0]?.kind === 'quota_update') {
      assert.equal(eventsBody.events[0].quota.sourceKey, 'acp:agy')
      assert.equal(eventsBody.events[0].quota.cooldownUntilMs, 5_215_000)
      assert.equal(eventsBody.events[0].quota.pools[0]?.meters[0]?.usedPercent, 55)
      assert.equal(eventsBody.events[0].quota.pools[0]?.meters[0]?.remainingPercent, 45)
    }
  })

  it('sanitizes secrets/ANSI/long dumps and maps legacy meter amounts in pure quota-mapper helpers', () => {
    const longMsg = `Failed with Bearer abcdefgh12345678 and token=secret_value_123456 ${'x'.repeat(300)}`
    const sanitized = sanitizeQuotaErrorMessage(longMsg)
    assert.ok(sanitized)
    assert.equal(sanitized.length, 240)
    assert.equal(sanitized.endsWith('…'), true)
    assert.equal(sanitized.includes('abcdefgh12345678'), false)
    assert.equal(sanitized.includes('secret_value_123456'), false)

    const mapped = toProviderQuotaSnapshot({
      driverId: 'agy',
      displayName: 'Antigravity',
      status: 'unavailable',
      fetchedAt: 9_000_000,
      errorCode: 'PARSE_FAILED',
      errorMessage: 'bad output',
      snapshot: {
        source: 'cli_probe',
        capturedAtMs: 8_500_000,
        pools: [
          {
            poolId: 'pool-1',
            state: 'available',
            meters: [{ meterId: 'm1', used: 30, limit: 100, remaining: 70, remainingPercent: 70 }],
          },
        ],
      },
    })
    // Upgrading unavailable -> degraded when prior pools exist
    assert.equal(mapped.status, 'degraded')
    assert.equal(mapped.capturedAtMs, 8_500_000)
    assert.equal(mapped.fetchedAt, 9_000_000)
    assert.equal(mapped.pools[0]?.meters[0]?.usedAmount, 30)
    assert.equal(mapped.pools[0]?.meters[0]?.limitAmount, 100)
    assert.equal(mapped.pools[0]?.meters[0]?.remainingAmount, 70)
    assert.equal(mapped.pools[0]?.meters[0]?.usedPercent, 30)
    assert.equal('credits' in mapped, false)
  })
})
