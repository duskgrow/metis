import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { METIS_RUNTIME_ROUTES, type HostSessionEventsResponse } from '@metis/protocol'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  ACP_ROUTES,
  DEFAULT_SESSION_CATALOG_COALESCE_MS,
  MAX_SESSION_EVENTS_WAIT_MS,
  MetisAcpService,
  MetisHostRuntime,
  SessionEventBus,
  apply,
  clampSessionEventsWaitMs,
  computeSessionMetaVersion,
  createAcpEngineRuntime,
  createAcpFetchHandler,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  type DshHostContextLike,
} from '../dist/index.js'

interface FakeTimer {
  readonly id: number
  readonly delayMs: number
  readonly fn: () => void
  cleared: boolean
}

function createFakeTimerHarness() {
  let nextId = 1
  const timers: FakeTimer[] = []
  return {
    timers,
    setTimeout(fn: () => void, delayMs: number): FakeTimer {
      const entry: FakeTimer = { id: nextId++, delayMs, fn, cleared: false }
      timers.push(entry)
      return entry
    },
    clearTimeout(handle: unknown): void {
      const entry = handle as FakeTimer | undefined
      if (entry) entry.cleared = true
    },
    activeTimers(): FakeTimer[] {
      return timers.filter((t) => !t.cleared)
    },
    fire(entry: FakeTimer): void {
      if (entry.cleared) return
      entry.cleared = true
      entry.fn()
    },
  }
}

function createFakeAcpChild(): ManagedChildProcess {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let buf = ''
  const send = (obj: unknown): void => {
    stdout.write(`${JSON.stringify(obj)}\n`)
  }
  stdin.setEncoding('utf8')
  stdin.on('data', (chunk: string) => {
    buf += chunk
    let idx: number
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> }
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            authMethods: [],
          },
        })
      } else if (msg.method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'drv-session-1',
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                type: 'select',
                currentValue: 'model-a',
                options: [
                  { value: 'model-a', name: 'Model A' },
                  { value: 'model-b', name: 'Model B' },
                ],
              },
            ],
            availableCommands: [
              { name: 'review', description: 'Review diff' },
            ],
          },
        })
      } else if (msg.method === 'session/set_config_option') {
        const configId = String(msg.params?.configId ?? 'model')
        const value = String(msg.params?.value ?? 'model-a')
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            configOptions: [
              {
                id: configId,
                name: 'Model',
                type: 'select',
                currentValue: value,
                options: [
                  { value: 'model-a', name: 'Model A' },
                  { value: 'model-b', name: 'Model B' },
                ],
              },
            ],
          },
        })
      } else if (msg.method === 'session/prompt') {
        const sessionId = String(msg.params?.sessionId ?? 'drv-session-1')
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'hello' },
            },
          },
        })
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' },
        })
      }
    }
  })
  return {
    stdin,
    stdout,
    kill: () => true,
  }
}

describe('SessionEventBus', () => {
  it('supports immediate notify, 40ms micro-batch coalescing, timeout, abort cleanup, and dispose', async () => {
    const fake = createFakeTimerHarness()
    const bus = new SessionEventBus({
      defaultCoalesceMs: 40,
      setTimeout: (fn, ms) => fake.setTimeout(fn, ms),
      clearTimeout: (h) => fake.clearTimeout(h),
    })

    // 1. waitMs <= 0 resolves timeout immediately; pre-aborted resolves aborted immediately
    assert.equal(await bus.waitForChange('s1', { waitMs: 0 }), 'timeout')
    assert.equal(await bus.waitForChange('s1', { waitMs: -5 }), 'timeout')
    const preAborted = new AbortController()
    preAborted.abort()
    assert.equal(
      await bus.waitForChange('s1', { waitMs: 5000, signal: preAborted.signal }),
      'aborted',
    )
    assert.equal(bus.pendingWaiterCount(), 0)
    assert.equal(fake.activeTimers().length, 0)

    // 2. Immediate notify when coalesceMs: 0
    const immediateWait = bus.waitForChange('s-fast', { waitMs: 5000, coalesceMs: 0 })
    assert.equal(bus.pendingWaiterCount('s-fast'), 1)
    bus.notify('s-fast')
    assert.equal(await immediateWait, 'notified')
    assert.equal(bus.pendingWaiterCount('s-fast'), 0)
    assert.equal(fake.activeTimers().length, 0)

    // 3. 40ms micro-batch coalescing: rapid bursts share ONE coalesce timer and wake all waiters once
    const w1 = bus.waitForChange('s-burst', { waitMs: 10_000 })
    const w2 = bus.waitForChange('s-burst', { waitMs: 10_000 })
    assert.equal(bus.pendingWaiterCount('s-burst'), 2)

    bus.notify('s-burst')
    bus.notify('s-burst')
    bus.notify('s-burst')
    assert.equal(bus.pendingCoalesceTimerCount(), 1)
    const coalesceTimer = fake.activeTimers().find((t) => t.delayMs === 40)
    assert.ok(coalesceTimer, 'expected single 40ms coalesce timer')

    fake.fire(coalesceTimer)
    assert.deepEqual(await Promise.all([w1, w2]), ['notified', 'notified'])
    assert.equal(bus.pendingWaiterCount('s-burst'), 0)
    assert.equal(bus.pendingCoalesceTimerCount(), 0)
    assert.equal(fake.activeTimers().length, 0)

    // 4. Timeout cleans up waiter & timer
    const wTimeout = bus.waitForChange('s-timeout', { waitMs: 2_500 })
    const waitTimer = fake.activeTimers().find((t) => t.delayMs === 2_500)
    assert.ok(waitTimer)
    fake.fire(waitTimer)
    assert.equal(await wTimeout, 'timeout')
    assert.equal(bus.pendingWaiterCount('s-timeout'), 0)
    assert.equal(fake.activeTimers().length, 0)

    // 5. Abort mid-wait cancels both wait timer AND pending coalesce timer
    const ac = new AbortController()
    const wAbort = bus.waitForChange('s-abort', { waitMs: 5_000, signal: ac.signal })
    bus.notify('s-abort')
    assert.equal(bus.pendingCoalesceTimerCount(), 1)
    ac.abort()
    assert.equal(await wAbort, 'aborted')
    assert.equal(bus.pendingWaiterCount('s-abort'), 0)
    assert.equal(bus.pendingCoalesceTimerCount(), 0)
    assert.equal(fake.activeTimers().length, 0)

    // 6. dispose() wakes all waiters with 'aborted' and clears all timers
    const d1 = bus.waitForChange('s-a', { waitMs: 9_000 })
    const d2 = bus.waitForChange('s-b', { waitMs: 9_000 })
    bus.notify('s-a')
    bus.dispose()
    assert.deepEqual(await Promise.all([d1, d2]), ['aborted', 'aborted'])
    assert.equal(bus.pendingWaiterCount(), 0)
    assert.equal(bus.pendingCoalesceTimerCount(), 0)
    assert.equal(fake.activeTimers().length, 0)
    assert.equal(await bus.waitForChange('s-c', { waitMs: 1_000 }), 'aborted')
  })

  it('supports subscribe() lifecycle listeners even with 0 waiters, isolates errors, and clears on dispose()', () => {
    const fake = createFakeTimerHarness()
    const bus = new SessionEventBus({
      setTimeout: fake.setTimeout,
      clearTimeout: fake.clearTimeout,
    })

    const receivedA: string[] = []
    const receivedB: string[] = []
    const unsubThrow = bus.subscribe(() => {
      throw new Error('listener boom')
    })
    const unsubA = bus.subscribe((sid) => receivedA.push(sid))
    const unsubB = bus.subscribe((sid) => receivedB.push(sid))

    // Zero long-poll waiters registered, yet subscribers still fire synchronously on notify()
    assert.equal(bus.pendingWaiterCount(), 0)
    bus.notify('sess-1')
    bus.notify('sess-2')
    assert.deepEqual(receivedA, ['sess-1', 'sess-2'])
    assert.deepEqual(receivedB, ['sess-1', 'sess-2'])

    // Idempotent unsubscribe
    unsubA()
    unsubA()
    unsubThrow()
    bus.notify('sess-3')
    assert.deepEqual(receivedA, ['sess-1', 'sess-2'])
    assert.deepEqual(receivedB, ['sess-1', 'sess-2', 'sess-3'])

    // dispose() clears remaining subscribers and rejects future subscriptions gracefully
    bus.dispose()
    bus.notify('sess-4')
    assert.deepEqual(receivedB, ['sess-1', 'sess-2', 'sess-3'])

    const receivedAfterDispose: string[] = []
    const unsubLate = bus.subscribe((sid) => receivedAfterDispose.push(sid))
    bus.notify('sess-5')
    unsubLate()
    assert.deepEqual(receivedAfterDispose, [])
    unsubB()
  })

  it('clamps waitMs to [0, 25_000] and changes metaVersion when covered metadata fields mutate', () => {
    assert.equal(clampSessionEventsWaitMs(undefined), 0)
    assert.equal(clampSessionEventsWaitMs(-100), 0)
    assert.equal(clampSessionEventsWaitMs(Number.NaN), 0)
    assert.equal(clampSessionEventsWaitMs(1234.9), 1234)
    assert.equal(clampSessionEventsWaitMs(999_999), MAX_SESSION_EVENTS_WAIT_MS)
    assert.equal(MAX_SESSION_EVENTS_WAIT_MS, 25_000)

    const base = {
      state: 'idle',
      model: 'gpt-5',
      effort: 'medium',
      permissionMode: 'default',
      title: 'Session 1',
      configOptions: [{ id: 'model', currentValue: 'gpt-5' }],
      availableCommands: [{ name: 'plan', description: 'Plan' }],
      quotaRevision: 1,
      subagentChildren: [{ id: 'sub-1', mode: 'one-shot', state: 'running' }],
    }
    const v1 = computeSessionMetaVersion(base)
    assert.equal(v1, computeSessionMetaVersion({ ...base }))
    assert.notEqual(v1, computeSessionMetaVersion({ ...base, state: 'running' }))
    assert.notEqual(v1, computeSessionMetaVersion({ ...base, model: 'gpt-5-mini' }))
    assert.notEqual(v1, computeSessionMetaVersion({ ...base, effort: 'high' }))
    assert.notEqual(v1, computeSessionMetaVersion({ ...base, permissionMode: 'plan' }))
    assert.notEqual(v1, computeSessionMetaVersion({ ...base, title: 'Renamed' }))
    assert.notEqual(v1, computeSessionMetaVersion({ ...base, quotaRevision: 2 }))
    assert.notEqual(
      v1,
      computeSessionMetaVersion({
        ...base,
        subagentChildren: [{ id: 'sub-1', mode: 'one-shot', state: 'idle' }],
      }),
    )
  })

  it('isolates high-frequency notify(sid) from catalogSeq and waitForCatalogChange', async () => {
    const fake = createFakeTimerHarness()
    const bus = new SessionEventBus({
      defaultCoalesceMs: 0,
      setTimeout: (fn, ms) => fake.setTimeout(fn, ms),
      clearTimeout: (h) => fake.clearTimeout(h),
    })

    const initialSeq = bus.getCatalogSeq()
    assert.equal(initialSeq, 1)

    let catalogResolved = false
    const catalogWait = bus
      .waitForCatalogChange({ afterCatalogSeq: initialSeq, waitMs: 10_000 })
      .then((res) => {
        catalogResolved = true
        return res
      })
    assert.equal(bus.pendingCatalogWaiterCount(), 1)

    for (let i = 0; i < 100; i += 1) {
      bus.notify('sess-stream')
    }
    await Promise.resolve()
    assert.equal(bus.getCatalogSeq(), initialSeq)
    assert.equal(catalogResolved, false)
    assert.equal(bus.pendingCatalogWaiterCount(), 1)
    assert.equal(bus.pendingCatalogCoalesceTimerCount(), 0)

    const waitTimer = fake.activeTimers().find((t) => t.delayMs === 10_000)
    assert.ok(waitTimer)
    fake.fire(waitTimer)
    assert.deepEqual(await catalogWait, { result: 'timeout', catalogSeq: initialSeq })
    assert.equal(fake.activeTimers().length, 0)
  })

  it('dedupes notifySessionStateIfChanged, forgets on delete, and FIFO-evicts at 2048 entries', () => {
    const bus = new SessionEventBus()
    const seq0 = bus.getCatalogSeq()

    assert.equal(bus.notifySessionStateIfChanged('s1', 'running'), true)
    assert.equal(bus.getCatalogSeq(), seq0 + 1)
    for (let i = 0; i < 4; i += 1) {
      assert.equal(bus.notifySessionStateIfChanged('s1', 'running'), false)
    }
    assert.equal(bus.getCatalogSeq(), seq0 + 1)

    assert.equal(bus.notifySessionStateIfChanged('s1', 'idle'), true)
    assert.equal(bus.getCatalogSeq(), seq0 + 2)
    assert.equal(bus.notifySessionStateIfChanged('s1', 'IDLE'), false)
    assert.equal(bus.getCatalogSeq(), seq0 + 2)

    bus.forgetSessionCatalogState('s1')
    assert.equal(bus.getCatalogSeq(), seq0 + 3)
    assert.equal(bus.notifySessionStateIfChanged('s1', 'idle'), true)
    assert.equal(bus.getCatalogSeq(), seq0 + 4)

    // Bounded cap 2048 FIFO eviction: inserting 2048 more distinct sessions evicts 's1'
    for (let i = 0; i < 2048; i += 1) {
      assert.equal(bus.notifySessionStateIfChanged(`cap-${i}`, 'idle'), true)
    }
    // 's1' was evicted -> reporting 'idle' again treats it as a new state entry
    assert.equal(bus.notifySessionStateIfChanged('s1', 'idle'), true)
    // 'cap-0' was evicted when 's1' was re-inserted -> 'cap-1' is still cached
    assert.equal(bus.notifySessionStateIfChanged('cap-1', 'idle'), false)
    assert.equal(bus.notifySessionStateIfChanged('cap-0', 'idle'), true)
  })

  it('micro-batches concurrent notifyCatalog bursts over DEFAULT_SESSION_CATALOG_COALESCE_MS (150ms)', async () => {
    assert.equal(DEFAULT_SESSION_CATALOG_COALESCE_MS, 150)
    const fake = createFakeTimerHarness()
    const bus = new SessionEventBus({
      setTimeout: (fn, ms) => fake.setTimeout(fn, ms),
      clearTimeout: (h) => fake.clearTimeout(h),
    })

    const startSeq = bus.getCatalogSeq()
    const w1 = bus.waitForCatalogChange({ afterCatalogSeq: startSeq, waitMs: 25_000 })
    const w2 = bus.waitForCatalogChange({ afterCatalogSeq: startSeq, waitMs: 25_000 })
    assert.equal(bus.pendingCatalogWaiterCount(), 2)

    // Simulate spawning 4 subagents concurrently within the 150ms micro-batch window
    bus.notifyCatalog('sub-1')
    bus.notifyCatalog('sub-2')
    bus.notifyCatalog('sub-3')
    bus.notifyCatalog('sub-4')
    assert.equal(bus.getCatalogSeq(), startSeq + 4)
    assert.equal(bus.pendingCatalogCoalesceTimerCount(), 1)

    const coalesceTimer = fake.activeTimers().find((t) => t.delayMs === 150)
    assert.ok(coalesceTimer, 'expected a single 150ms catalog coalesce timer')

    fake.fire(coalesceTimer)
    const results = await Promise.all([w1, w2])
    assert.deepEqual(results, [
      { result: 'notified', catalogSeq: startSeq + 4 },
      { result: 'notified', catalogSeq: startSeq + 4 },
    ])
    assert.equal(bus.pendingCatalogWaiterCount(), 0)
    assert.equal(bus.pendingCatalogCoalesceTimerCount(), 0)
    assert.equal(fake.activeTimers().length, 0)
  })

  it('wakes waitForCatalogChange immediately when afterCatalogSeq > currentCatalogSeq (server restart regression)', async () => {
    const fake = createFakeTimerHarness()
    const bus = new SessionEventBus({
      setTimeout: (fn, ms) => fake.setTimeout(fn, ms),
      clearTimeout: (h) => fake.clearTimeout(h),
    })

    assert.equal(bus.getCatalogSeq(), 1)
    const res = await bus.waitForCatalogChange({ afterCatalogSeq: 42, waitMs: 25_000 })
    assert.deepEqual(res, { result: 'notified', catalogSeq: 1 })
    assert.equal(bus.pendingCatalogWaiterCount(), 0)
    assert.equal(fake.activeTimers().length, 0)
  })

  it('cleans up catalog waiters and timers with zero leaks on AbortSignal and dispose()', async () => {
    const fake = createFakeTimerHarness()
    const bus = new SessionEventBus({
      setTimeout: (fn, ms) => fake.setTimeout(fn, ms),
      clearTimeout: (h) => fake.clearTimeout(h),
    })

    // 1. Abort mid-wait cancels both wait timer and pending 150ms catalog coalesce timer
    const ac = new AbortController()
    const seq1 = bus.getCatalogSeq()
    const abortedWait = bus.waitForCatalogChange({
      afterCatalogSeq: seq1,
      waitMs: 15_000,
      signal: ac.signal,
    })
    bus.notifyCatalog('sess-a')
    assert.equal(bus.pendingCatalogCoalesceTimerCount(), 1)
    ac.abort()
    const abortOutcome = await abortedWait
    assert.equal(abortOutcome.result, 'aborted')
    assert.equal(bus.pendingCatalogWaiterCount(), 0)
    assert.equal(bus.pendingCatalogCoalesceTimerCount(), 0)
    assert.equal(fake.activeTimers().length, 0)

    // 2. dispose() settles all catalog waiters with 'aborted', clears timers and state cache
    const seq2 = bus.getCatalogSeq()
    const d1 = bus.waitForCatalogChange({ afterCatalogSeq: seq2, waitMs: 20_000 })
    const d2 = bus.waitForCatalogChange({ afterCatalogSeq: seq2, waitMs: 20_000 })
    bus.notifySessionStateIfChanged('sess-b', 'running')
    assert.equal(bus.pendingCatalogCoalesceTimerCount(), 1)
    bus.dispose()
    const disposedResults = await Promise.all([d1, d2])
    assert.deepEqual(
      disposedResults.map((r) => r.result),
      ['aborted', 'aborted'],
    )
    assert.equal(bus.pendingCatalogWaiterCount(), 0)
    assert.equal(bus.pendingCatalogCoalesceTimerCount(), 0)
    assert.equal(fake.activeTimers().length, 0)
    assert.equal(
      (await bus.waitForCatalogChange({ afterCatalogSeq: 0, waitMs: 5_000 })).result,
      'aborted',
    )
  })
})

describe('Unified & Compat Session Events Long-Poll + MetaVersion', () => {
  it('wakes unified & compat long-poll immediately on new events, clamps waitMs, aborts on signal, and skips unchanged metadata', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-long-poll-'))
    const eventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      eventBus,
      spawnImpl: () => createFakeAcpChild(),
    })
    const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(service)], {
      eventBus,
      coalesceMs: 0,
    })
    const unifiedHandler = createHostRuntimeFetchHandler(hostRuntime)
    const compatHandler = createAcpFetchHandler(service)

    try {
      const created = await service.createSession({ driverId: 'agy', cwd: dir, title: 'LP Test' })
      const sid = created.sessionId

      // 1. Initial unified poll hydrates full metadata + metaVersion
      const initRes = await unifiedHandler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(sid)}&sinceSeq=0`,
        ),
      )
      assert.equal(initRes.status, 200)
      const initBody = (await initRes.json()) as HostSessionEventsResponse
      assert.ok(initBody.metaVersion)
      assert.ok(initBody.session)
      assert.ok(initBody.engine)
      assert.ok(initBody.availableCommands)
      assert.ok(initBody.configOptions)

      // 2. Unified long-poll wakes up when a prompt produces events
      const longPollPromise = unifiedHandler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(sid)}&sinceSeq=${initBody.lastSeq}&waitMs=15000`,
        ),
      )
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(eventBus.pendingWaiterCount(sid), 1)
      await service.sendPrompt({ sessionId: sid, text: 'wake up' })
      const wokeRes = await longPollPromise
      assert.equal(wokeRes.status, 200)
      const wokeBody = (await wokeRes.json()) as HostSessionEventsResponse
      assert.ok(wokeBody.events.length > 0)
      assert.ok(wokeBody.lastSeq > initBody.lastSeq)
      assert.ok(wokeBody.metaVersion)

      // 3. includeMeta=0 + matching metaVersion omits bulky static fields (engine, availableCommands, configOptions, session)
      const compactRes = await unifiedHandler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(sid)}&sinceSeq=${wokeBody.lastSeq}&includeMeta=0&metaVersion=${encodeURIComponent(wokeBody.metaVersion!)}`,
        ),
      )
      const compactBody = (await compactRes.json()) as HostSessionEventsResponse
      assert.equal(compactBody.engine, undefined)
      assert.equal(compactBody.availableCommands, undefined)
      assert.equal(compactBody.configOptions, undefined)
      assert.equal(compactBody.session, undefined)
      assert.equal(compactBody.state, 'idle')
      assert.equal(compactBody.metaVersion, wokeBody.metaVersion)

      // 4. Mutating permissionMode rotates metaVersion -> includeMeta=0 automatically re-includes fresh metadata!
      await service.setPermissionMode(sid, 'plan')
      const rotatedRes = await unifiedHandler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(sid)}&sinceSeq=${wokeBody.lastSeq}&includeMeta=0&metaVersion=${encodeURIComponent(wokeBody.metaVersion!)}`,
        ),
      )
      const rotatedBody = (await rotatedRes.json()) as HostSessionEventsResponse
      assert.notEqual(rotatedBody.metaVersion, wokeBody.metaVersion)
      assert.equal(rotatedBody.permissionMode, 'plan')
      assert.ok(rotatedBody.session, 'must re-include session when metaVersion changed')
      assert.ok(rotatedBody.engine, 'must re-include engine when metaVersion changed')
      assert.ok(rotatedBody.configOptions, 'must re-include configOptions when metaVersion changed')

      // 5. Compat /api/metis/acp/sessions/events long-poll + includeMeta=0 + metaVersion rotation
      const compatCompactRes = await compatHandler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(sid)}&sinceSeq=${wokeBody.lastSeq}&includeMeta=0&metaVersion=${encodeURIComponent(rotatedBody.metaVersion!)}`,
        ),
      )
      const compatCompactBody = (await compatCompactRes.json()) as {
        session: Record<string, unknown>
        engine?: unknown
        metaVersion: string
      }
      assert.equal(compatCompactBody.engine, undefined)
      assert.equal(compatCompactBody.session.availableCommands, undefined)
      assert.equal(compatCompactBody.session.configOptions, undefined)
      assert.equal(compatCompactBody.metaVersion, rotatedBody.metaVersion)

      // 6. Compat long-poll wakes when config changes and re-includes metadata
      const compatWaitPromise = compatHandler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(sid)}&sinceSeq=${wokeBody.lastSeq}&waitMs=15000&includeMeta=0&metaVersion=${encodeURIComponent(rotatedBody.metaVersion!)}`,
        ),
      )
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(eventBus.pendingWaiterCount(sid), 1)
      await service.setConfigOption({ sessionId: sid, configId: 'model', value: 'model-b' })
      const compatWokeBody = (await (await compatWaitPromise).json()) as {
        session: { model?: string; configOptions?: unknown[] }
        engine?: unknown
        metaVersion: string
      }
      assert.notEqual(compatWokeBody.metaVersion, rotatedBody.metaVersion)
      assert.equal(compatWokeBody.session.model, 'model-b')
      assert.ok(compatWokeBody.engine)
      assert.ok(compatWokeBody.session.configOptions)

      // 7. Aborting signal immediately resolves long-poll and leaks zero waiters
      const ac = new AbortController()
      const abortPollPromise = unifiedHandler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(sid)}&sinceSeq=${wokeBody.lastSeq}&waitMs=20000`,
          { signal: ac.signal },
        ),
      )
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(eventBus.pendingWaiterCount(sid), 1)
      ac.abort()
      const abortRes = await abortPollPromise
      assert.equal(abortRes.status, 200)
      assert.equal(eventBus.pendingWaiterCount(sid), 0)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('clamps waitMs to 25_000 and wakes DSH unified long-poll passively on ctx.on("session/event")', async () => {
    const fake = createFakeTimerHarness()
    const eventBus = new SessionEventBus({
      defaultCoalesceMs: 0,
      setTimeout: (fn, ms) => fake.setTimeout(fn, ms),
      clearTimeout: (h) => fake.clearTimeout(h),
    })

    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const records: Array<Record<string, unknown>> = [
      {
        type: 'event',
        event: {
          type: 'user/message',
          seq: 1,
          time: 1000,
          data: {
            id: 'msg-u1',
            role: 'user',
            content: [{ type: 'text', text: 'hi' }],
          },
        },
      },
    ]
    const ctx: DshHostContextLike = {
      sessionController: {
        list: async () => ({
          items: [{ sessionId: 'dsh-lp-1', cwd: '/tmp', running: false }],
        }),
        events: async () => ({
          records: [...records],
          cursor: records.length,
          hasMore: false,
        }),
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {
          const idx = list.indexOf(listener)
          if (idx >= 0) list.splice(idx, 1)
        }
      },
    }

    const hostRuntime = new MetisHostRuntime(
      [createDshEngineRuntime(ctx, { eventBus })],
      { eventBus, coalesceMs: 0 },
    )
    const handler = createHostRuntimeFetchHandler(hostRuntime)

    // Request waitMs=999999 -> must clamp timer to 25_000ms
    const waitPromise = handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=dsh-lp-1&sinceSeq=1&waitMs=999999`,
      ),
    )
    // Allow async pre-wait read to register waiter
    await new Promise((r) => setTimeout(r, 10))
    const clampedTimer = fake.activeTimers().find((t) => t.delayMs === MAX_SESSION_EVENTS_WAIT_MS)
    assert.ok(clampedTimer, 'expected waitMs=999999 to be clamped to 25_000ms')

    // Emit passive DSH 'session/event' -> wakes waiter and returns new delta
    records.push({
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 2,
        time: 1005,
        data: {
          id: 'msg-a1',
          role: 'assistant',
          content: [{ type: 'text', text: 'pong' }],
        },
      },
    })
    for (const fn of listeners.get('session/event') ?? []) {
      fn({ sessionId: 'dsh-lp-1' })
    }

    const res = await waitPromise
    const body = (await res.json()) as HostSessionEventsResponse
    assert.equal(body.protocol, 'dsh')
    assert.equal(body.lastSeq, 2)
    assert.equal(body.events.length, 1)
    assert.equal(fake.activeTimers().length, 0)
  })

  it('rotates metaVersion when pendingPermissionIds, provider, or queuedCount change', () => {
    const base = computeSessionMetaVersion({
      state: 'approval',
      pendingPermissionIds: ['req-1'],
      provider: 'openai',
      queuedCount: 0,
    })
    assert.notEqual(
      computeSessionMetaVersion({
        state: 'approval',
        pendingPermissionIds: ['req-1', 'req-2'],
        provider: 'openai',
        queuedCount: 0,
      }),
      base,
    )
    assert.notEqual(
      computeSessionMetaVersion({
        state: 'approval',
        pendingPermissionIds: ['req-1'],
        provider: 'anthropic',
        queuedCount: 0,
      }),
      base,
    )
    assert.notEqual(
      computeSessionMetaVersion({
        state: 'approval',
        pendingPermissionIds: ['req-1'],
        provider: 'openai',
        queuedCount: 1,
      }),
      base,
    )
  })

  it('rotates metaVersion when plan, pendingQuestions, configOptions, quota, or turnTelemetry change', () => {
    const base = computeSessionMetaVersion({
      state: 'idle',
      plan: {
        planId: 'p-1',
        title: 'Rollout',
        updatedAtMs: 1000,
        entries: [{ id: 'e-1', content: 'Step 1', status: 'in_progress', priority: 'high' }],
      },
      pendingQuestions: [
        { requestId: 'q-1', mode: 'form', title: 'Confirm', awaitingExternal: false },
      ],
      configOptions: [
        { id: 'model', currentValue: 'sonnet', defaultValue: 'sonnet', type: 'select' },
      ],
      turnTelemetry: {
        tokPerSec: 42.5,
        ttftMs: 250,
        llmMs: 1200,
        toolMs: 300,
        totalMs: 1500,
        thinkingMs: 400,
        outputTokens: 180,
      },
      quotaSourceKey: 'acp:agy',
      quotaStatus: 'ok',
      quotaFetchedAt: 1000,
      quotaCapturedAtMs: 1000,
    })

    // Plan entry status change rotates metaVersion
    assert.notEqual(
      computeSessionMetaVersion({
        state: 'idle',
        plan: {
          planId: 'p-1',
          title: 'Rollout',
          updatedAtMs: 1000,
          entries: [{ id: 'e-1', content: 'Step 1', status: 'completed', priority: 'high' }],
        },
        pendingQuestions: [
          { requestId: 'q-1', mode: 'form', title: 'Confirm', awaitingExternal: false },
        ],
        configOptions: [
          { id: 'model', currentValue: 'sonnet', defaultValue: 'sonnet', type: 'select' },
        ],
        turnTelemetry: {
          tokPerSec: 42.5,
          ttftMs: 250,
          llmMs: 1200,
          toolMs: 300,
          totalMs: 1500,
          thinkingMs: 400,
          outputTokens: 180,
        },
        quotaSourceKey: 'acp:agy',
        quotaStatus: 'ok',
        quotaFetchedAt: 1000,
        quotaCapturedAtMs: 1000,
      }),
      base,
    )

    // Clearing plan to null vs omitting rotates metaVersion
    const planNull = computeSessionMetaVersion({ state: 'idle', plan: null })
    const planUndef = computeSessionMetaVersion({ state: 'idle' })
    assert.notEqual(planNull, planUndef)

    // pendingQuestions addition/removal rotates metaVersion (and order-independent)
    assert.notEqual(
      computeSessionMetaVersion({
        state: 'idle',
        pendingQuestions: [
          { requestId: 'q-1', mode: 'form', title: 'Confirm', awaitingExternal: false },
          { requestId: 'q-2', mode: 'url', url: 'https://example.com', awaitingExternal: true },
        ],
      }),
      computeSessionMetaVersion({
        state: 'idle',
        pendingQuestions: [
          { requestId: 'q-1', mode: 'form', title: 'Confirm', awaitingExternal: false },
        ],
      }),
    )
    assert.equal(
      computeSessionMetaVersion({
        state: 'idle',
        pendingQuestions: [
          { requestId: 'q-2', mode: 'url' },
          { requestId: 'q-1', mode: 'form' },
        ],
      }),
      computeSessionMetaVersion({
        state: 'idle',
        pendingQuestions: [
          { requestId: 'q-1', mode: 'form' },
          { requestId: 'q-2', mode: 'url' },
        ],
      }),
    )

    // configOptions currentValue/defaultValue change rotates metaVersion
    assert.notEqual(
      computeSessionMetaVersion({
        state: 'idle',
        configOptions: [{ id: 'model', currentValue: 'opus', defaultValue: 'sonnet' }],
      }),
      computeSessionMetaVersion({
        state: 'idle',
        configOptions: [{ id: 'model', currentValue: 'sonnet', defaultValue: 'sonnet' }],
      }),
    )

    // turnTelemetry change rotates metaVersion
    assert.notEqual(
      computeSessionMetaVersion({
        state: 'idle',
        turnTelemetry: { tokPerSec: 88, ttftMs: 120, outputTokens: 256 },
      }),
      computeSessionMetaVersion({
        state: 'idle',
        turnTelemetry: { tokPerSec: 42.5, ttftMs: 250, outputTokens: 180 },
      }),
    )

    // quota status/timestamp change rotates metaVersion
    assert.notEqual(
      computeSessionMetaVersion({
        state: 'idle',
        quotaSourceKey: 'acp:agy',
        quotaStatus: 'ok',
        quotaFetchedAt: 2000,
        quotaCapturedAtMs: 2000,
      }),
      computeSessionMetaVersion({
        state: 'idle',
        quotaSourceKey: 'acp:agy',
        quotaStatus: 'ok',
        quotaFetchedAt: 1000,
        quotaCapturedAtMs: 1000,
      }),
    )
  })

  it('propagates HTTP client disconnect to AbortSignal in fallback webServer.register bridge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-disconnect-bridge-'))
    const prevHome = process.env.METIS_HOME
    const prevDefer = process.env.METIS_DEFER_LISTENING_LOG
    process.env.METIS_HOME = dir
    process.env.METIS_DEFER_LISTENING_LOG = '1'

    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void> | void>()
    const disposers: Array<() => void> = []
    const signalAborted = new Promise<void>((resolve) => {
      const ctx = {
        webServer: {
          register: (def: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void }) => {
            routes.set(def.path, def.handler)
            return () => routes.delete(def.path)
          },
          getOrigin: () => 'http://127.0.0.1:0',
        },
        connection: {
          admit: () => ({ peer: { principal: { kind: 'owner' } } }),
        },
        sessionController: {
          list: async () => ({ items: [{ sessionId: 'dsh-disc-1', cwd: dir }] }),
          events: async () => ({ records: [], cursor: 0, hasMore: false }),
        },
        effect: (fn: () => (() => void) | void) => {
          const d = fn()
          if (typeof d === 'function') disposers.push(d)
        },
      }
      apply(ctx, {})
      // Wrap registered sessionEvents handler slightly to observe aborted signal via real socket close
      const orig = routes.get(METIS_RUNTIME_ROUTES.sessionEvents)!
      routes.set(METIS_RUNTIME_ROUTES.sessionEvents, async (req, res) => {
        res.once('close', () => {
          if (!res.writableEnded) resolve()
        })
        await orig(req, res)
      })
    })

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const handler = routes.get(url.pathname)
      if (!handler) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      void handler(req, res)
    })

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const addr = server.address()
      assert.ok(addr && typeof addr === 'object')
      const clientAc = new AbortController()
      const fetchPromise = fetch(
        `http://127.0.0.1:${addr.port}${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=dsh-disc-1&sinceSeq=0&waitMs=20000`,
        { signal: clientAc.signal },
      ).catch(() => undefined)
      await new Promise((r) => setTimeout(r, 30))
      clientAc.abort()
      await Promise.all([fetchPromise, signalAborted])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      for (const d of disposers) d()
      if (prevHome === undefined) delete process.env.METIS_HOME
      else process.env.METIS_HOME = prevHome
      if (prevDefer === undefined) delete process.env.METIS_DEFER_LISTENING_LOG
      else process.env.METIS_DEFER_LISTENING_LOG = prevDefer
      safeRemoveTree(dir)
    }
  })
})

describe('MetisAcpService async persisted sessions warm-up', () => {
  it('does not block constructor synchronously and has zero races with concurrent listSessions, createSession, and getSessionEvents', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-async-load-'))
    const sessionsDir = join(dir, 'acp-sessions')
    mkdirSync(sessionsDir, { recursive: true })

    // Seed 12 persisted session files on disk
    for (let i = 0; i < 12; i += 1) {
      const sid = `acp-agy-persisted-${i}`
      writeFileSync(
        join(sessionsDir, `${sid}.json`),
        JSON.stringify({
          version: 1,
          sessionId: sid,
          driverId: 'agy',
          driverName: 'Antigravity',
          cwd: dir,
          title: `History ${i}`,
          createdAtMs: 1700000000000 + i,
          lastActivityMs: 1700000000000 + i,
          archived: false,
          permissionMode: 'default',
          configOptions: [],
          availableCommands: [],
          nextSeq: 2,
          events: [
            {
              seq: 1,
              timestamp: 1700000000000 + i,
              event: {
                kind: 'message_chunk',
                sessionId: sid,
                role: 'user',
                messageId: `u-${i}`,
                text: `prompt-${i}`,
              },
            },
          ],
        }),
        'utf8',
      )
    }

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      sessionsDir,
      spawnImpl: () => createFakeAcpChild(),
    })
    const runtime = createAcpEngineRuntime(service)

    try {
      // Constructor must return immediately before async disk reads finish
      assert.equal(service.isPersistedSessionsLoaded(), false)

      // Concurrently create a brand-new session, list sessions, delete one persisted session,
      // and fetch events for a persisted session while warm-up is still in flight!
      const [created, listed, persistedEvents] = await Promise.all([
        service.createSession({ driverId: 'agy', cwd: dir, title: 'Fresh Concurrent' }),
        runtime.listSessions(),
        runtime.getSessionEvents({ sessionId: 'acp-agy-persisted-7', sinceSeq: 0 }),
      ])

      assert.equal(service.isPersistedSessionsLoaded(), true)
      assert.ok(listed.some((s) => s.sessionId === 'acp-agy-persisted-0'))
      assert.ok(listed.some((s) => s.sessionId === 'acp-agy-persisted-11'))
      assert.equal(persistedEvents.events.length, 1)
      assert.equal(persistedEvents.title, 'History 7')

      // Newly created session must remain intact and never be overwritten
      const afterAll = service.listSessions()
      assert.equal(afterAll.length, 13)
      const fresh = afterAll.find((s) => s.sessionId === created.sessionId)
      assert.equal(fresh?.title, 'Fresh Concurrent')
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })
})
