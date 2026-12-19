import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createInitialMetisSessionSnapshot,
  createSessionEventFeed,
  reduceMetisSessionEvents,
  type HostSessionEventsQuery,
  type HostSessionEventsResponse,
  type MetisSessionEvent,
  type SessionEventBatch,
} from '../dist/index.js'

const BASE = {
  sessionId: 'sess-1',
  protocol: 'acp' as const,
  timestampMs: 1700000000000,
}

describe('createSessionEventFeed', () => {
  it('advances cursor monotonically, deduplicates repeated events, and skips idle listener noise', async () => {
    const queries: HostSessionEventsQuery[] = []
    const responses: HostSessionEventsResponse[] = [
      {
        sessionId: 'sess-1',
        protocol: 'acp',
        lastSeq: 2,
        hasMore: false,
        state: 'running',
        model: 'gpt-5',
        events: [
          { ...BASE, seq: 1, kind: 'user_message', text: 'hello' },
          { ...BASE, seq: 2, kind: 'assistant_delta', messageId: 'm1', text: 'Hi' },
          // Duplicate seq within the same batch must be dropped
          { ...BASE, seq: 2, kind: 'assistant_delta', messageId: 'm1', text: 'DUPLICATE' },
        ],
      },
      {
        sessionId: 'sess-1',
        protocol: 'acp',
        lastSeq: 3,
        hasMore: false,
        state: 'idle',
        model: 'gpt-5',
        events: [
          // Already consumed seq <= cursor (2) must be dropped
          { ...BASE, seq: 2, kind: 'assistant_delta', messageId: 'm1', text: 'STALE' },
          { ...BASE, seq: 3, kind: 'assistant_message', id: 'm1', text: 'Hi there!' },
        ],
      },
      {
        // Idle poll: no new events, no truncation, no metadata changes
        sessionId: 'sess-1',
        protocol: 'acp',
        lastSeq: 3,
        hasMore: false,
        state: 'idle',
        model: 'gpt-5',
        events: [],
      },
    ]

    let idx = 0
    const client = {
      async getSessionEvents(query: HostSessionEventsQuery): Promise<HostSessionEventsResponse> {
        queries.push(query)
        return responses[idx++]!
      },
    }

    const received: SessionEventBatch[] = []
    const feed = createSessionEventFeed(client, { sessionId: 'sess-1', limit: 50 })
    const unsubscribe = feed.onBatch((batch) => received.push(batch))

    const batch1 = await feed.pollOnce()
    assert.equal(feed.getCursor(), 2)
    assert.equal(batch1.events.length, 2)
    assert.equal(batch1.metadata.state, 'running')
    assert.equal(batch1.metadata.model, 'gpt-5')

    const batch2 = await feed.pollOnce()
    assert.equal(feed.getCursor(), 3)
    assert.deepEqual(
      batch2.events.map((e) => e.seq),
      [3],
    )
    assert.equal(batch2.metadata.state, 'idle')

    const batch3 = await feed.pollOnce()
    assert.equal(batch3.events.length, 0)
    assert.equal(feed.getCursor(), 3)

    // Only batches 1 and 2 should trigger listeners (batch 3 was a no-op idle poll)
    assert.equal(received.length, 2)
    assert.deepEqual(queries, [
      { sessionId: 'sess-1', sinceSeq: 0, limit: 50 },
      { sessionId: 'sess-1', sinceSeq: 2, limit: 50 },
      { sessionId: 'sess-1', sinceSeq: 3, limit: 50 },
    ])

    unsubscribe()
  })

  it('signals truncated batches so consumers can resync and supports resetCursor', async () => {
    const queries: HostSessionEventsQuery[] = []
    let call = 0
    const client = {
      async getSessionEvents(query: HostSessionEventsQuery): Promise<HostSessionEventsResponse> {
        queries.push(query)
        call += 1
        if (call === 1) {
          return {
            sessionId: 'sess-1',
            protocol: 'dsh',
            lastSeq: 250,
            hasMore: true,
            truncated: true,
            state: 'running',
            permissionMode: 'auto-edit',
            title: 'Long Session',
            availableCommands: [
              { name: 'plan', description: 'Plan mode', source: 'metis', executionKind: 'action' },
            ],
            events: [{ ...BASE, protocol: 'dsh', seq: 250, kind: 'assistant_delta', text: 'tail' }],
          }
        }
        return {
          sessionId: 'sess-1',
          protocol: 'dsh',
          lastSeq: 1,
          hasMore: false,
          truncated: true,
          events: [{ ...BASE, protocol: 'dsh', seq: 1, kind: 'system_notice', label: 'Reset', detail: 'Replayed' }],
        }
      },
    }

    const received: SessionEventBatch[] = []
    const feed = createSessionEventFeed(client, { sessionId: 'sess-1', initialSinceSeq: 10 })
    feed.onBatch((batch) => received.push(batch))

    const batch1 = await feed.pollOnce()
    assert.equal(batch1.truncated, true)
    assert.equal(batch1.hasMore, true)
    assert.equal(feed.getCursor(), 250)
    assert.equal(feed.getMetadata().permissionMode, 'auto-edit')
    assert.equal(feed.getMetadata().title, 'Long Session')
    assert.equal(feed.getMetadata().availableCommands?.[0]?.name, 'plan')

    // Even when server seq resets below previous cursor on a truncated response, events are delivered
    const batch2 = await feed.pollOnce()
    assert.equal(batch2.truncated, true)
    assert.equal(batch2.events.length, 1)
    assert.equal(batch2.events[0]?.seq, 1)
    assert.equal(feed.getCursor(), 1)
    assert.equal(received.length, 2)

    feed.resetCursor(0)
    assert.equal(feed.getCursor(), 0)
  })

  it('supports deterministic start/stop with injected timers, coalesces concurrent polls, and reports errors', async () => {
    let scheduledCallback: (() => void) | null = null
    let scheduledMs: number | null = null
    let clearedHandle: unknown = null
    const fakeHandle = { id: 'timer-1' }

    let resolveFirst: ((res: HostSessionEventsResponse) => void) | null = null
    let pollCount = 0
    const errors: unknown[] = []

    const client = {
      getSessionEvents(): Promise<HostSessionEventsResponse> {
        pollCount += 1
        if (pollCount === 1) {
          return new Promise<HostSessionEventsResponse>((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.reject(new Error('network blip'))
      },
    }

    const feed = createSessionEventFeed(client, {
      sessionId: 'sess-1',
      pollIntervalMs: 250,
      setInterval: (cb, ms) => {
        scheduledCallback = cb
        scheduledMs = ms
        return fakeHandle
      },
      clearInterval: (handle) => {
        clearedHandle = handle
      },
      onError: (err) => {
        errors.push(err)
      },
    })

    assert.equal(feed.isRunning(), false)
    feed.start()
    feed.start() // idempotent
    assert.equal(feed.isRunning(), true)
    assert.equal(scheduledMs, 250)
    assert.ok(scheduledCallback)

    // Coalesce two concurrent pollOnce calls while the first is still in flight
    const p1 = feed.pollOnce()
    const p2 = feed.pollOnce()
    assert.equal(pollCount, 1)
    resolveFirst!({
      sessionId: 'sess-1',
      protocol: 'acp',
      lastSeq: 1,
      hasMore: false,
      events: [{ ...BASE, seq: 1, kind: 'user_message', text: 'ping' }],
    })
    const [b1, b2] = await Promise.all([p1, p2])
    assert.equal(b1.lastSeq, 1)
    assert.equal(b2.lastSeq, 1)

    // Trigger scheduled tick -> second call rejects and forwards to onError
    scheduledCallback!()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(pollCount, 2)
    assert.equal(errors.length, 1)
    assert.match(String(errors[0]), /network blip/u)

    feed.stop()
    feed.stop() // idempotent
    assert.equal(feed.isRunning(), false)
    assert.equal(clearedHandle, fakeHandle)
  })

  it('suppresses late callbacks and cursor mutation when stop() or resetCursor() occurs during an in-flight poll', async () => {
    let scheduledCallback: (() => void) | null = null
    let resolveInFlight!: (res: HostSessionEventsResponse) => void
    let rejectInFlight!: (err: Error) => void
    let callNum = 0

    const client = {
      getSessionEvents(): Promise<HostSessionEventsResponse> {
        callNum += 1
        if (callNum === 1) {
          return new Promise<HostSessionEventsResponse>((resolve) => {
            resolveInFlight = resolve
          })
        }
        return new Promise<HostSessionEventsResponse>((_resolve, reject) => {
          rejectInFlight = reject
        })
      },
    }

    const batches: SessionEventBatch[] = []
    const errors: unknown[] = []
    const feed = createSessionEventFeed(client, {
      sessionId: 'sess-stop',
      setInterval: (cb) => {
        scheduledCallback = cb
        return { id: 't' }
      },
      clearInterval: () => {},
      onError: (err) => errors.push(err),
    })
    feed.onBatch((b) => batches.push(b))

    feed.start()
    scheduledCallback!()
    // Stop while poll #1 is still in flight
    feed.stop()
    resolveInFlight({
      sessionId: 'sess-stop',
      protocol: 'acp',
      lastSeq: 9,
      hasMore: false,
      state: 'running',
      events: [{ ...BASE, sessionId: 'sess-stop', seq: 9, kind: 'assistant_delta', text: 'late' }],
    })
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(batches.length, 0)
    assert.equal(feed.getCursor(), 0)
    assert.equal(feed.getMetadata().state, undefined)

    // Restart, trigger poll #2, stop before it rejects -> onError must NOT fire
    feed.start()
    scheduledCallback!()
    feed.stop()
    rejectInFlight(new Error('late error'))
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(errors.length, 0)
  })

  it('preserves distinct event kinds sharing a DSH seq while still dropping duplicate (seq, kind)', async () => {
    const client = {
      async getSessionEvents(): Promise<HostSessionEventsResponse> {
        return {
          sessionId: 'dsh-1',
          protocol: 'dsh',
          lastSeq: 3,
          hasMore: false,
          events: [
            { ...BASE, sessionId: 'dsh-1', protocol: 'dsh', seq: 3, kind: 'assistant_message', id: 'm1', text: 'Running tool' },
            { ...BASE, sessionId: 'dsh-1', protocol: 'dsh', seq: 3, kind: 'tool_call', callId: 'tc-1', name: 'read_file', status: 'running' },
            { ...BASE, sessionId: 'dsh-1', protocol: 'dsh', seq: 3, kind: 'tool_call', callId: 'tc-2', name: 'grep', status: 'running' },
            { ...BASE, sessionId: 'dsh-1', protocol: 'dsh', seq: 3, kind: 'tool_call', callId: 'tc-1', name: 'read_file', status: 'running' },
          ],
        }
      },
    }
    const feed = createSessionEventFeed(client, { sessionId: 'dsh-1' })
    const batch = await feed.pollOnce()
    assert.deepEqual(
      batch.events.map((e) => (e.kind === 'tool_call' ? `${e.kind}:${e.callId}` : e.kind)),
      ['assistant_message', 'tool_call:tc-1', 'tool_call:tc-2'],
    )
  })

  it('supports long-poll waitMs with immediate re-poll, includeMeta/metaVersion tracking, and AbortSignal cancellation on stop/resetCursor', async () => {
    const queries: HostSessionEventsQuery[] = []
    const signals: AbortSignal[] = []
    const scheduledTimeouts: Array<{ ms: number; cb: () => void; cleared: boolean }> = []
    let call = 0
    let resolveBlocked!: (res: HostSessionEventsResponse) => void

    const client = {
      getSessionEvents(
        query: HostSessionEventsQuery,
        opts?: { readonly signal?: AbortSignal },
      ): Promise<HostSessionEventsResponse> {
        queries.push(query)
        if (opts?.signal) signals.push(opts.signal)
        call += 1
        if (call === 1) {
          return Promise.resolve({
            sessionId: 'lp-1',
            protocol: 'acp',
            lastSeq: 1,
            hasMore: false,
            state: 'running',
            metaVersion: 'mv-1',
            events: [{ ...BASE, sessionId: 'lp-1', seq: 1, kind: 'user_message', text: 'hi' }],
          })
        }
        if (call === 2) {
          return Promise.resolve({
            sessionId: 'lp-1',
            protocol: 'acp',
            lastSeq: 2,
            hasMore: false,
            state: 'idle',
            metaVersion: 'mv-2',
            events: [{ ...BASE, sessionId: 'lp-1', seq: 2, kind: 'assistant_message', text: 'ok' }],
          })
        }
        return new Promise<HostSessionEventsResponse>((resolve) => {
          resolveBlocked = resolve
        })
      },
    }

    const feed = createSessionEventFeed(client, {
      sessionId: 'lp-1',
      waitMs: 20_000,
      includeMeta: false,
      setTimeout: (cb, ms) => {
        const entry = { ms, cb, cleared: false }
        scheduledTimeouts.push(entry)
        return entry
      },
      clearTimeout: (handle) => {
        ;(handle as { cleared: boolean }).cleared = true
      },
    })

    feed.start()
    await new Promise((r) => setTimeout(r, 0))
    // Poll #1 hydrated without includeMeta=false (no metaVersion yet), and scheduled immediate 0ms re-poll
    assert.deepEqual(queries[0], { sessionId: 'lp-1', sinceSeq: 0, waitMs: 20_000 })
    assert.equal(scheduledTimeouts[0]?.ms, 0)

    // Fire immediate re-poll #2 -> includes includeMeta: false & metaVersion: 'mv-1'
    scheduledTimeouts[0]!.cb()
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(queries[1], {
      sessionId: 'lp-1',
      sinceSeq: 1,
      waitMs: 20_000,
      includeMeta: false,
      metaVersion: 'mv-1',
    })
    assert.equal(scheduledTimeouts[1]?.ms, 0)

    // Fire immediate re-poll #3 -> uses updated metaVersion 'mv-2' and blocks in flight
    scheduledTimeouts[1]!.cb()
    assert.deepEqual(queries[2], {
      sessionId: 'lp-1',
      sinceSeq: 2,
      waitMs: 20_000,
      includeMeta: false,
      metaVersion: 'mv-2',
    })
    assert.equal(signals[2]?.aborted, false)

    // resetCursor aborts in-flight poll #3, clears metaVersion, and schedules fresh re-poll
    feed.resetCursor(0)
    assert.equal(signals[2]?.aborted, true)
    assert.equal(scheduledTimeouts[2]?.ms, 0)
    scheduledTimeouts[2]!.cb()
    assert.deepEqual(queries[3], { sessionId: 'lp-1', sinceSeq: 0, waitMs: 20_000 })
    assert.equal(signals[3]?.aborted, false)

    // stop() aborts in-flight poll #4
    feed.stop()
    assert.equal(signals[3]?.aborted, true)
    resolveBlocked({
      sessionId: 'lp-1',
      protocol: 'acp',
      lastSeq: 99,
      hasMore: false,
      events: [],
    })
  })

  it('applies exponential error backoff and drains immediately when hasMore is true', async () => {
    const scheduledTimeouts: Array<{ ms: number; cb: () => void; cleared: boolean }> = []
    let intervalCb: (() => void) | null = null
    let call = 0
    const errors: unknown[] = []

    const client = {
      async getSessionEvents(): Promise<HostSessionEventsResponse> {
        call += 1
        if (call === 1) {
          return {
            sessionId: 'drain-1',
            protocol: 'acp',
            lastSeq: 1,
            hasMore: true,
            events: [{ ...BASE, sessionId: 'drain-1', seq: 1, kind: 'assistant_delta', text: 'a' }],
          }
        }
        if (call === 2) {
          return {
            sessionId: 'drain-1',
            protocol: 'acp',
            lastSeq: 2,
            hasMore: false,
            events: [{ ...BASE, sessionId: 'drain-1', seq: 2, kind: 'assistant_delta', text: 'b' }],
          }
        }
        if (call <= 5) {
          throw new Error(`fail-${call}`)
        }
        return {
          sessionId: 'drain-1',
          protocol: 'acp',
          lastSeq: 3,
          hasMore: false,
          events: [{ ...BASE, sessionId: 'drain-1', seq: 3, kind: 'assistant_delta', text: 'c' }],
        }
      },
    }

    const feed = createSessionEventFeed(client, {
      sessionId: 'drain-1',
      pollIntervalMs: 500,
      initialErrorBackoffMs: 500,
      maxErrorBackoffMs: 1_500,
      setInterval: (cb) => {
        intervalCb = cb
        return { id: 'iv' }
      },
      clearInterval: () => {},
      setTimeout: (cb, ms) => {
        const entry = { ms, cb, cleared: false }
        scheduledTimeouts.push(entry)
        return entry
      },
      clearTimeout: (handle) => {
        ;(handle as { cleared: boolean }).cleared = true
      },
      onError: (err) => errors.push(err),
    })

    feed.start()
    // First tick returns hasMore: true -> immediately schedules 0ms drain poll
    intervalCb!()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(call, 1)
    assert.equal(scheduledTimeouts[0]?.ms, 0)

    // Drain poll completes with hasMore: false
    scheduledTimeouts[0]!.cb()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(call, 2)
    assert.equal(feed.getCursor(), 2)

    // Three consecutive errors -> 500ms -> 1000ms -> 1500ms (clamped maxErrorBackoffMs)
    intervalCb!()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(scheduledTimeouts[1]?.ms, 500)
    // Interval tick during active backoff must be skipped (no 500ms hammering!)
    intervalCb!()
    assert.equal(call, 3)

    scheduledTimeouts[1]!.cb()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(scheduledTimeouts[2]?.ms, 1000)

    scheduledTimeouts[2]!.cb()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(scheduledTimeouts[3]?.ms, 1500)
    assert.equal(errors.length, 3)

    // Recovery succeeds and resets backoff counter
    scheduledTimeouts[3]!.cb()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(feed.getCursor(), 3)
    feed.stop()
  })
})

describe('reduceMetisSessionEvents', () => {
  it('folds deltas, tool calls, permissions, command receipts, state changes, usage, notices, and turn completion immutably', () => {
    const initial = createInitialMetisSessionSnapshot()
    const events: readonly MetisSessionEvent[] = [
      { ...BASE, seq: 1, kind: 'state_change', state: 'running', model: 'gpt-5', effort: 'high', permissionMode: 'plan', title: 'Audit' },
      {
        ...BASE,
        seq: 2,
        kind: 'available_commands',
        commands: [{ name: 'compact', description: 'Compact context', source: 'metis', executionKind: 'action' }],
      },
      { ...BASE, seq: 3, kind: 'user_message', id: 'u1', text: 'Check tests', mode: 'send' },
      { ...BASE, seq: 4, kind: 'thinking_delta', messageId: 'a1', text: 'Need to ' },
      { ...BASE, seq: 5, kind: 'thinking_delta', messageId: 'a1', text: 'run pnpm test' },
      { ...BASE, seq: 6, kind: 'assistant_delta', messageId: 'a1', text: 'Running ' },
      { ...BASE, seq: 7, kind: 'assistant_delta', messageId: 'a1', text: 'tests now.' },
      {
        ...BASE,
        seq: 8,
        kind: 'tool_call',
        callId: 'call-1',
        name: 'bash',
        status: 'running',
        inputPreview: 'pnpm test',
      },
      {
        ...BASE,
        seq: 9,
        kind: 'permission_request',
        requestId: 'perm-1',
        toolName: 'bash',
        command: 'pnpm test',
        risk: 'low',
        options: [{ optionId: 'allow', label: 'Allow' }],
      },
      {
        ...BASE,
        seq: 10,
        kind: 'permission_resolved',
        requestId: 'perm-1',
        decision: 'allow',
        note: 'approved by user',
      },
      {
        ...BASE,
        seq: 11,
        kind: 'tool_call',
        callId: 'call-1',
        name: 'bash',
        status: 'done',
        outputPreview: 'All 42 tests passed',
        durationMs: 320,
        exitCode: 0,
      },
      {
        ...BASE,
        seq: 12,
        kind: 'command_receipt',
        commandId: 'cmd-1',
        name: 'compact',
        status: 'running',
      },
      {
        ...BASE,
        seq: 13,
        kind: 'command_receipt',
        commandId: 'cmd-1',
        name: 'compact',
        status: 'success',
        text: 'Compacted context',
      },
      {
        ...BASE,
        seq: 14,
        kind: 'assistant_message',
        id: 'a1',
        text: 'All 42 tests passed.',
        reasoningTokens: 64,
        turnNumber: 1,
      },
      {
        ...BASE,
        seq: 15,
        kind: 'usage',
        contextUsedTokens: 4000,
        contextWindowTokens: 128000,
        inputTokens: 1500,
        outputTokens: 300,
      },
      {
        ...BASE,
        seq: 16,
        kind: 'system_notice',
        label: 'Checkpoint',
        detail: 'Saved snapshot',
        form: 'info',
      },
      {
        ...BASE,
        seq: 17,
        kind: 'turn_complete',
        stopReason: 'end_turn',
      },
    ]

    const folded = reduceMetisSessionEvents(initial, events)

    // Ensure initial snapshot was never mutated
    assert.equal(initial.messages.length, 0)
    assert.equal(initial.toolCalls.length, 0)
    assert.equal(initial.lastSeq, 0)

    assert.equal(folded.sessionId, 'sess-1')
    assert.equal(folded.protocol, 'acp')
    assert.equal(folded.lastSeq, 17)
    assert.equal(folded.state, 'idle')
    assert.equal(folded.model, 'gpt-5')
    assert.equal(folded.effort, 'high')
    assert.equal(folded.permissionMode, 'plan')
    assert.equal(folded.title, 'Audit')
    assert.equal(folded.availableCommands.length, 1)
    assert.equal(folded.lastStopReason, 'end_turn')
    assert.equal(folded.lastError, undefined)

    assert.equal(folded.messages.length, 2)
    assert.deepEqual(folded.messages[0], {
      id: 'u1',
      role: 'user',
      text: 'Check tests',
      mode: 'send',
      streaming: false,
      seq: 3,
      timestampMs: BASE.timestampMs,
    })
    assert.deepEqual(folded.messages[1], {
      id: 'a1',
      role: 'assistant',
      text: 'All 42 tests passed.',
      thinking: 'Need to run pnpm test',
      reasoningTokens: 64,
      turnNumber: 1,
      streaming: false,
      seq: 14,
      timestampMs: BASE.timestampMs,
    })

    assert.equal(folded.toolCalls.length, 1)
    assert.deepEqual(folded.toolCalls[0], {
      callId: 'call-1',
      name: 'bash',
      status: 'done',
      inputPreview: 'pnpm test',
      outputPreview: 'All 42 tests passed',
      durationMs: 320,
      exitCode: 0,
      seq: 11,
      timestampMs: BASE.timestampMs,
    })

    assert.equal(folded.permissions.length, 1)
    assert.equal(folded.permissions[0]?.status, 'resolved')
    assert.equal(folded.permissions[0]?.decision, 'allow')
    assert.equal(folded.permissions[0]?.note, 'approved by user')

    assert.equal(folded.commandReceipts.length, 1)
    assert.deepEqual(folded.commandReceipts[0], {
      commandId: 'cmd-1',
      name: 'compact',
      status: 'success',
      text: 'Compacted context',
      seq: 13,
      timestampMs: BASE.timestampMs,
    })

    assert.deepEqual(folded.usage, {
      contextUsedTokens: 4000,
      contextWindowTokens: 128000,
      inputTokens: 1500,
      outputTokens: 300,
    })

    assert.equal(folded.notices.length, 1)
    assert.equal(folded.notices[0]?.label, 'Checkpoint')
  })

  it('finalizes dangling streaming assistant messages and sets error state on turn_complete error', () => {
    const folded = reduceMetisSessionEvents(undefined, [
      { ...BASE, seq: 1, kind: 'state_change', state: 'running' },
      { ...BASE, seq: 2, kind: 'assistant_delta', text: 'Partial answer' },
      { ...BASE, seq: 3, kind: 'turn_complete', stopReason: 'error', error: 'Upstream timeout' },
    ])

    assert.equal(folded.state, 'error')
    assert.equal(folded.lastStopReason, 'error')
    assert.equal(folded.lastError, 'Upstream timeout')
    assert.equal(folded.messages.length, 1)
    assert.equal(folded.messages[0]?.text, 'Partial answer')
    assert.equal(folded.messages[0]?.streaming, false)
  })

  it('ignores empty deltas, preserves streamed text on empty finalizer, and deduplicates repeated user_message ids', () => {
    const folded = reduceMetisSessionEvents(undefined, [
      { ...BASE, seq: 1, kind: 'user_message', id: 'u1', text: 'hello' },
      { ...BASE, seq: 2, kind: 'user_message', id: 'u1', text: 'hello' },
      { ...BASE, seq: 3, kind: 'assistant_delta', messageId: 'a1', text: '' },
      { ...BASE, seq: 4, kind: 'assistant_delta', messageId: 'a1', text: 'Streamed text' },
      { ...BASE, seq: 5, kind: 'assistant_message', id: 'a1', text: '' },
    ])

    assert.equal(folded.messages.length, 2)
    assert.equal(folded.messages[0]?.id, 'u1')
    assert.equal(folded.messages[1]?.text, 'Streamed text')
    assert.equal(folded.messages[1]?.streaming, false)
  })

  it('records latestQuota when reducing quota_update events without disturbing other state', () => {
    const folded = reduceMetisSessionEvents(undefined, [
      { ...BASE, seq: 1, kind: 'state_change', state: 'running', model: 'gemini-4-neon-high' },
      {
        ...BASE,
        seq: 2,
        kind: 'quota_update',
        quota: {
          sourceKey: 'acp:agy',
          engineId: 'agy',
          source: 'cli_probe',
          status: 'ok',
          fetchedAt: BASE.timestampMs,
          pools: [
            {
              poolId: 'gemini-models',
              label: 'Gemini Models',
              state: 'available',
              meters: [{ meterId: 'five_hour', window: 'PT5H', remainingPercent: 42, status: 'ok' }],
            },
          ],
        },
      },
    ])

    assert.equal(folded.lastSeq, 2)
    assert.equal(folded.state, 'running')
    assert.equal(folded.model, 'gemini-4-neon-high')
    assert.equal(folded.latestQuota?.sourceKey, 'acp:agy')
    assert.equal(folded.latestQuota?.pools[0]?.meters[0]?.remainingPercent, 42)
  })
})
