import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type {
  HostSessionsListQuery,
  HostSessionSummary,
  WorkStreamEventDto,
  WorkStreamQuery,
} from '@metis/protocol'
import {
  createSessionCatalogFeed,
  createWorkEventFeed,
  type SessionCatalogFeedTransport,
  type SessionCatalogSnapshot,
  type WorkEventFeedBatchMeta,
  type WorkEventFeedTimerHandle,
  type WorkEventFeedTimers,
  type WorkEventFeedTransport,
} from '../dist/index.js'

interface FakeTimerEntry {
  readonly id: number
  readonly dueAt: number
  readonly fn: () => void
  cleared: boolean
}

function createVirtualClock(initialNow = 10_000) {
  let currentNow = initialNow
  let nextId = 1
  const entries = new Map<number, FakeTimerEntry>()

  const timers: WorkEventFeedTimers = {
    setTimeout(fn: () => void, ms: number): WorkEventFeedTimerHandle {
      const id = nextId++
      entries.set(id, {
        id,
        dueAt: currentNow + Math.max(0, ms),
        fn,
        cleared: false,
      })
      return id as unknown as WorkEventFeedTimerHandle
    },
    clearTimeout(handle: WorkEventFeedTimerHandle): void {
      const id = handle as unknown as number
      const entry = entries.get(id)
      if (entry) {
        entry.cleared = true
        entries.delete(id)
      }
    },
  }

  const sleep = (ms: number, signal: AbortSignal): Promise<void> => {
    if (signal.aborted || ms <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const onAbort = (): void => {
        timers.clearTimeout(handle)
        resolve()
      }
      const handle = timers.setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  const flushMicrotasks = async (rounds = 8): Promise<void> => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve()
    }
  }

  const advance = async (deltaMs: number): Promise<void> => {
    const target = currentNow + deltaMs
    while (true) {
      let nextDue: FakeTimerEntry | undefined
      for (const entry of entries.values()) {
        if (entry.cleared || entry.dueAt > target) continue
        if (!nextDue || entry.dueAt < nextDue.dueAt) {
          nextDue = entry
        }
      }
      if (!nextDue) break
      currentNow = nextDue.dueAt
      entries.delete(nextDue.id)
      nextDue.fn()
      await flushMicrotasks()
    }
    currentNow = target
    await flushMicrotasks()
  }

  return {
    now: () => currentNow,
    timers,
    sleep,
    advance,
    flushMicrotasks,
    pendingTimersCount: () => entries.size,
  }
}

function makeWorkEvent(streamSeq: number, workId = 'wrk_1'): WorkStreamEventDto {
  return {
    streamSeq,
    kind: 'work_upserted',
    ts: '2026-12-28T00:00:00.000Z',
    workId,
  }
}

function makeSessionSummary(
  sessionId: string,
  state: HostSessionSummary['state'] = 'idle',
): HostSessionSummary {
  return {
    sessionId,
    engineId: 'acp:agy',
    protocol: 'acp',
    cwd: '/repo/metis',
    state,
    archived: false,
    capabilities: {
      supportsQueue: false,
      supportsSteer: false,
      supportsFork: false,
      supportsDelete: false,
      supportsResume: false,
      supportsQuestions: false,
      supportsPermissionModes: false,
      supportsTurnDiff: false,
      supportsSubagentCancel: false,
      supportsCompact: false,
    },
  }
}

describe('createWorkEventFeed', () => {
  it('advances cursor, coalesces rapid bursts over 150ms leading window, and propagates resyncRequired', async () => {
    const clock = createVirtualClock()
    const queries: WorkStreamQuery[] = []
    const batches: Array<{ events: readonly WorkStreamEventDto[]; meta: WorkEventFeedBatchMeta }> =
      []

    let pollCount = 0
    const transport: WorkEventFeedTransport = async (query, opts) => {
      queries.push(query)
      pollCount += 1
      if (pollCount === 1) {
        return {
          ok: true,
          data: {
            ok: true,
            events: [makeWorkEvent(1), makeWorkEvent(2)],
            latestStreamSeq: 2,
          },
        }
      }
      if (pollCount === 2) {
        return {
          ok: true,
          data: {
            ok: true,
            events: [makeWorkEvent(3, 'wrk_2')],
            latestStreamSeq: 3,
          },
        }
      }
      if (pollCount === 3) {
        return {
          ok: true,
          data: {
            ok: true,
            events: [],
            latestStreamSeq: 12,
            resyncRequired: true,
          },
        }
      }
      // Hang on subsequent poll until aborted
      return await new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }

    const feed = createWorkEventFeed(transport, {
      coalesceMs: 150,
      waitMs: 25_000,
      timers: clock.timers,
      sleep: clock.sleep,
      now: clock.now,
      onEvents(events, meta) {
        batches.push({ events, meta })
      },
    })

    feed.start()
    await clock.flushMicrotasks()

    assert.equal(feed.isRunning(), true)
    assert.equal(queries.length, 4)
    assert.equal(queries[0]?.afterSeq, 0)
    assert.equal(queries[1]?.afterSeq, 2)
    assert.equal(queries[2]?.afterSeq, 3)
    assert.equal(queries[3]?.afterSeq, 12)
    assert.equal(feed.getCursor(), 12)
    // Still buffered within the 150ms coalescing window
    assert.equal(batches.length, 0)

    await clock.advance(149)
    assert.equal(batches.length, 0)

    await clock.advance(1)
    assert.equal(batches.length, 1)
    assert.deepEqual(
      batches[0]?.events.map((e) => e.streamSeq),
      [1, 2, 3],
    )
    assert.equal(batches[0]?.meta.latestStreamSeq, 12)
    assert.equal(batches[0]?.meta.resyncRequired, true)

    feed.stop()
    await feed.whenIdle()
    assert.equal(feed.isRunning(), false)
    assert.equal(clock.pendingTimersCount(), 0)
  })

  it('stops with ZERO retries on { supported: false } or WORK_UNSUPPORTED', async () => {
    const clock = createVirtualClock()
    let calls = 0
    let unsupportedCount = 0

    const feed = createWorkEventFeed(
      async () => {
        calls += 1
        return { ok: false, supported: false, code: 'WORK_UNSUPPORTED' }
      },
      {
        timers: clock.timers,
        sleep: clock.sleep,
        now: clock.now,
        onEvents: () => {
          throw new Error('should not emit events')
        },
        onUnsupported: () => {
          unsupportedCount += 1
        },
      },
    )

    feed.start()
    await feed.whenIdle()
    await clock.advance(60_000)

    assert.equal(calls, 1)
    assert.equal(unsupportedCount, 1)
    assert.equal(feed.isUnsupported(), true)
    assert.equal(feed.isRunning(), false)

    // Subsequent start/resume remain no-ops
    feed.start()
    feed.resume({ immediate: true })
    await clock.flushMicrotasks()
    assert.equal(calls, 1)
  })

  it('backs off exponentially on transient errors and resets backoff after recovery', async () => {
    const clock = createVirtualClock()
    const errorAttempts: number[] = []
    const received: number[] = []
    let calls = 0

    const feed = createWorkEventFeed(
      async (_query, opts) => {
        calls += 1
        if (calls === 1) return { ok: false, error: 'temporary 503' }
        if (calls === 2) throw new Error('network reset')
        if (calls === 3) {
          return {
            ok: true,
            data: { ok: true, events: [makeWorkEvent(5)], latestStreamSeq: 5 },
          }
        }
        if (calls === 4) return { ok: false, error: 'another blip' }
        return await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      },
      {
        coalesceMs: 0,
        backoffScheduleMs: [500, 1_000, 2_000],
        timers: clock.timers,
        sleep: clock.sleep,
        now: clock.now,
        onEvents(batch) {
          received.push(...batch.map((e) => e.streamSeq))
        },
        onError(_err, attempt) {
          errorAttempts.push(attempt)
        },
      },
    )

    feed.start()
    await clock.flushMicrotasks()
    assert.equal(calls, 1)
    assert.deepEqual(errorAttempts, [0])

    await clock.advance(499)
    assert.equal(calls, 1)
    await clock.advance(1)
    assert.equal(calls, 2)
    assert.deepEqual(errorAttempts, [0, 1])

    await clock.advance(999)
    assert.equal(calls, 2)
    await clock.advance(1)
    // Call 3 succeeds -> emits seq 5, resets attempt -> call 4 errors with attempt 0!
    assert.equal(calls, 4)
    assert.deepEqual(received, [5])
    assert.deepEqual(errorAttempts, [0, 1, 0])

    await clock.advance(500)
    assert.equal(calls, 5)

    feed.stop()
    await feed.whenIdle()
  })

  it('aborts in-flight poll on pause(), rewinds unflushed coalesced cursor, and wakes immediately on resume()', async () => {
    const clock = createVirtualClock()
    const signals: AbortSignal[] = []
    const afterSeqs: number[] = []
    const batches: number[][] = []
    let resolvers: Array<() => void> = []

    const feed = createWorkEventFeed(
      async (query, opts) => {
        afterSeqs.push(query.afterSeq ?? 0)
        if (opts?.signal) signals.push(opts.signal)
        if (afterSeqs.length === 1) {
          return {
            ok: true,
            data: { ok: true, events: [makeWorkEvent(1)], latestStreamSeq: 1 },
          }
        }
        if (afterSeqs.length === 2) {
          // Hang so pause() aborts this in-flight call while seq 1 is still inside coalesce buffer
          return await new Promise((resolve) => {
            resolvers.push(() =>
              resolve({
                ok: true,
                data: { ok: true, events: [makeWorkEvent(2)], latestStreamSeq: 2 },
              }),
            )
          })
        }
        if (afterSeqs.length === 3) {
          return {
            ok: true,
            data: {
              ok: true,
              events: [makeWorkEvent(1), makeWorkEvent(2)],
              latestStreamSeq: 2,
            },
          }
        }
        return await new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      },
      {
        coalesceMs: 150,
        timers: clock.timers,
        sleep: clock.sleep,
        now: clock.now,
        onEvents(batch) {
          batches.push(batch.map((e) => e.streamSeq))
        },
      },
    )

    feed.start()
    await clock.flushMicrotasks()
    assert.deepEqual(afterSeqs, [0, 1])
    assert.equal(batches.length, 0)

    feed.pause()
    assert.equal(feed.isPaused(), true)
    assert.equal(feed.isRunning(), false)
    assert.equal(signals[1]?.aborted, true)
    // Cursor rewound to 0 because seq 1 was not flushed before pause()
    assert.equal(feed.getCursor(), 0)

    // Resolving the stale in-flight poll after pause() must leak zero callbacks
    resolvers[0]?.()
    await clock.advance(500)
    assert.equal(batches.length, 0)

    // Resume wakes immediately and re-fetches from rewound cursor 0
    feed.resume({ immediate: true })
    await clock.flushMicrotasks()
    assert.deepEqual(afterSeqs, [0, 1, 0, 2])

    await clock.advance(150)
    assert.deepEqual(batches, [[1, 2]])

    feed.stop()
    await feed.whenIdle()
  })

  it('throttles synchronous 0ms empty responses via minEmptyPollIntervalMs to prevent hot spin', async () => {
    const clock = createVirtualClock()
    let calls = 0

    const feed = createWorkEventFeed(
      async () => {
        calls += 1
        return { ok: true, data: { ok: true, events: [], latestStreamSeq: 0 } }
      },
      {
        minEmptyPollIntervalMs: 250,
        timers: clock.timers,
        sleep: clock.sleep,
        now: clock.now,
        onEvents: () => {},
      },
    )

    feed.start()
    await clock.flushMicrotasks()
    assert.equal(calls, 1)

    await clock.advance(249)
    assert.equal(calls, 1)

    await clock.advance(1)
    assert.equal(calls, 2)

    await clock.advance(250)
    assert.equal(calls, 3)

    feed.stop()
    await feed.whenIdle()
  })
})

describe('createSessionCatalogFeed', () => {
  it('starts from initialCatalogSeq, emits on advance, ignores unchanged heartbeat, and re-anchors on server restart regression', async () => {
    const clock = createVirtualClock()
    const queries: HostSessionsListQuery[] = []
    const snapshots: SessionCatalogSnapshot[] = []
    let calls = 0

    const transport: SessionCatalogFeedTransport = async (query, opts) => {
      queries.push(query)
      calls += 1
      if (calls === 1) {
        // Unchanged heartbeat (catalogSeq === cursor 42)
        return {
          ok: true,
          data: { sessions: [makeSessionSummary('s1', 'idle')], catalogSeq: 42, changed: false },
        }
      }
      if (calls === 2) {
        // Normal increment 42 -> 43
        return {
          ok: true,
          data: {
            sessions: [makeSessionSummary('s1', 'running')],
            catalogSeq: 43,
            changed: true,
          },
        }
      }
      if (calls === 3) {
        // Server process restarted -> catalogSeq regressed 43 -> 1!
        return {
          ok: true,
          data: {
            sessions: [makeSessionSummary('s1', 'idle'), makeSessionSummary('s2', 'running')],
            catalogSeq: 1,
            changed: true,
          },
        }
      }
      return await new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }

    const feed = createSessionCatalogFeed(transport, {
      initialCatalogSeq: 42,
      waitMs: 25_000,
      minEmptyPollIntervalMs: 500,
      timers: clock.timers,
      sleep: clock.sleep,
      now: clock.now,
      onCatalogChanged(snapshot) {
        snapshots.push(snapshot)
      },
    })

    feed.start()
    await clock.flushMicrotasks()

    // Poll 1 requested afterCatalogSeq=42 (no duplicate boot fetch) and got unchanged 42 -> throttled 500ms
    assert.equal(queries.length, 1)
    assert.equal(queries[0]?.afterCatalogSeq, 42)
    assert.equal(queries[0]?.waitMs, 25_000)
    assert.equal(snapshots.length, 0)

    await clock.advance(499)
    assert.equal(queries.length, 1)

    await clock.advance(1)
    // Poll 2 (42 -> 43) and Poll 3 (43 -> 1 restart regression) both fire immediately, Poll 4 hangs at afterCatalogSeq=1
    assert.equal(queries.length, 4)
    assert.equal(queries[1]?.afterCatalogSeq, 42)
    assert.equal(queries[2]?.afterCatalogSeq, 43)
    assert.equal(queries[3]?.afterCatalogSeq, 1)
    assert.equal(feed.getCursor(), 1)

    assert.equal(snapshots.length, 2)
    assert.equal(snapshots[0]?.catalogSeq, 43)
    assert.equal(snapshots[0]?.sessions[0]?.state, 'running')
    assert.equal(snapshots[1]?.catalogSeq, 1)
    assert.equal(snapshots[1]?.sessions.length, 2)

    feed.stop()
    await feed.whenIdle()
    assert.equal(clock.pendingTimersCount(), 0)
  })

  it('stops with ZERO retries when a legacy host omits catalogSeq', async () => {
    const clock = createVirtualClock()
    let calls = 0
    let unsupportedCount = 0

    const feed = createSessionCatalogFeed(
      async () => {
        calls += 1
        return {
          ok: true,
          data: { sessions: [makeSessionSummary('legacy-1')] },
        }
      },
      {
        initialCatalogSeq: 1,
        timers: clock.timers,
        sleep: clock.sleep,
        now: clock.now,
        onCatalogChanged: () => {
          throw new Error('must not emit for legacy host without catalogSeq')
        },
        onUnsupported: () => {
          unsupportedCount += 1
        },
      },
    )

    feed.start()
    await feed.whenIdle()
    await clock.advance(60_000)

    assert.equal(calls, 1)
    assert.equal(unsupportedCount, 1)
    assert.equal(feed.isUnsupported(), true)
    assert.equal(feed.isRunning(), false)
  })

  it('aborts in-flight request on stop()/pause() and suppresses stale response callbacks', async () => {
    const clock = createVirtualClock()
    const signals: AbortSignal[] = []
    const changes: number[] = []
    let resolveFirst:
      | ((value: {
          readonly ok: true
          readonly data: { readonly sessions: readonly HostSessionSummary[]; readonly catalogSeq: number }
        }) => void)
      | undefined

    const feed = createSessionCatalogFeed(
      async (_query, opts) => {
        if (opts?.signal) signals.push(opts.signal)
        if (signals.length === 1) {
          return await new Promise((resolve) => {
            resolveFirst = resolve
          })
        }
        return {
          ok: true,
          data: { sessions: [makeSessionSummary('s-resumed', 'running')], catalogSeq: 9 },
        }
      },
      {
        initialCatalogSeq: 5,
        timers: clock.timers,
        sleep: clock.sleep,
        now: clock.now,
        onCatalogChanged(snapshot) {
          changes.push(snapshot.catalogSeq)
          feed.stop()
        },
      },
    )

    feed.start()
    await clock.flushMicrotasks()
    assert.equal(signals.length, 1)
    assert.equal(signals[0]?.aborted, false)

    feed.pause()
    assert.equal(signals[0]?.aborted, true)
    assert.equal(feed.isPaused(), true)

    // Resolving stale first response after pause must NOT fire callback or mutate cursor
    resolveFirst?.({
      ok: true,
      data: { sessions: [makeSessionSummary('stale')], catalogSeq: 6 },
    })
    await clock.flushMicrotasks()
    assert.deepEqual(changes, [])
    assert.equal(feed.getCursor(), 5)

    // Resume fetches fresh snapshot and triggers callback
    feed.resume({ immediate: true })
    await feed.whenIdle()
    assert.deepEqual(changes, [9])
    assert.equal(feed.getCursor(), 9)
    assert.equal(feed.isRunning(), false)
  })

  it('ignores changed: false aborted/empty responses even if catalogSeq differs from cursor', async () => {
    const clock = createVirtualClock()
    const changes: number[] = []
    const requestedAfterSeqs: number[] = []
    let call = 0

    const feed = createSessionCatalogFeed(
      async (query) => {
        call += 1
        requestedAfterSeqs.push(query.afterCatalogSeq ?? -1)
        if (call === 1) {
          // Defensive regression (M-2): server/IPC aborted stub with changed:false and mismatched catalogSeq
          return {
            ok: true,
            data: { sessions: [], catalogSeq: 99, changed: false },
          }
        }
        return {
          ok: true,
          data: {
            sessions: [makeSessionSummary('s-still-alive', 'idle')],
            catalogSeq: 11,
            changed: true,
          },
        }
      },
      {
        initialCatalogSeq: 10,
        minEmptyPollIntervalMs: 100,
        timers: clock.timers,
        sleep: clock.sleep,
        now: clock.now,
        onCatalogChanged(snapshot) {
          changes.push(snapshot.catalogSeq)
          feed.stop()
        },
      },
    )

    feed.start()
    await clock.flushMicrotasks()
    assert.deepEqual(changes, [], 'changed:false must never emit empty sessions or wipe state')
    assert.equal(feed.getCursor(), 10, 'changed:false must not advance cursor to leaked catalogSeq')

    await clock.advance(100)
    await feed.whenIdle()
    assert.deepEqual(requestedAfterSeqs, [10, 10])
    assert.deepEqual(changes, [11])
    assert.equal(feed.getCursor(), 11)
  })

  it('rejects invalid negative initialCatalogSeq', () => {
    assert.throws(
      () =>
        createSessionCatalogFeed(
          async () => ({ ok: true, data: { sessions: [], catalogSeq: 1 } }),
          {
            initialCatalogSeq: -1,
            onCatalogChanged: () => {},
          },
        ),
      /initialCatalogSeq must be a non-negative integer/,
    )
  })
})
