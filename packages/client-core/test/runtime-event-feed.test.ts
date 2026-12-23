import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createInitialMetisSessionSnapshot,
  createSessionEventFeed,
  reduceMetisSessionEvents,
  type HostSessionEventsQuery,
  type HostSessionEventsResponse,
  type MetisSessionArtifact,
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

  it('reduces plan_update (set and removed), state_change configOptions, and form/url question lifecycle', () => {
    const step1 = reduceMetisSessionEvents(undefined, [
      {
        ...BASE,
        seq: 1,
        kind: 'plan_update',
        planId: 'plan-1',
        plan: {
          planId: 'plan-1',
          title: 'Milestone 2',
          updatedAtMs: BASE.timestampMs,
          entries: [
            { id: 'a', content: 'Protocol contracts', priority: 'high', status: 'completed' },
            { id: 'b', content: 'ACP runtime', priority: 'medium', status: 'in_progress' },
          ],
        },
        entries: [
          { id: 'a', content: 'Protocol contracts', priority: 'high', status: 'completed' },
          { id: 'b', content: 'ACP runtime', priority: 'medium', status: 'in_progress' },
        ],
      },
      {
        ...BASE,
        seq: 2,
        kind: 'state_change',
        configOptions: [
          {
            id: 'web_search',
            name: 'Web Search',
            type: 'boolean',
            currentValue: true,
            defaultValue: false,
          },
        ],
      },
      {
        ...BASE,
        seq: 3,
        kind: 'question_request',
        requestId: 'q-form',
        mode: 'form',
        title: 'API Settings',
        message: 'Provide key',
        source: 'acp',
        schema: {
          type: 'object',
          properties: {
            token: { type: 'string', format: 'password' },
          },
          required: ['token'],
        },
      },
      {
        ...BASE,
        seq: 4,
        kind: 'question_request',
        requestId: 'q-url',
        mode: 'url',
        message: 'Sign in on browser',
        url: 'https://auth.example.com/oauth',
        awaitingExternal: true,
        source: 'acp',
      },
    ])

    assert.equal(step1.plan?.planId, 'plan-1')
    assert.equal(step1.plan?.entries.length, 2)
    assert.equal(step1.configOptions.length, 1)
    assert.equal(step1.configOptions[0]?.currentValue, true)
    assert.equal(step1.pendingQuestions.length, 2)
    assert.equal(step1.pendingQuestions[0]?.mode, 'form')
    assert.equal(step1.pendingQuestions[1]?.mode, 'url')
    assert.equal(step1.questions.length, 2)

    const step2 = reduceMetisSessionEvents(step1, [
      {
        ...BASE,
        seq: 5,
        kind: 'question_resolved',
        requestId: 'q-form',
        action: 'accept',
        status: 'resolved',
        content: { token: '***' },
      },
      {
        ...BASE,
        seq: 6,
        kind: 'question_resolved',
        requestId: 'q-url',
        status: 'completed',
      },
      {
        ...BASE,
        seq: 7,
        kind: 'plan_update',
        planId: 'plan-1',
        plan: null,
        entries: [],
        removed: true,
      },
    ])

    assert.equal(step2.plan, null)
    assert.equal(step2.pendingQuestions.length, 0)
    assert.equal(step2.questions[0]?.status, 'resolved')
    assert.equal(step2.questions[0]?.action, 'accept')
    assert.equal(step2.questions[1]?.status, 'completed')
  })

  it('reduces compaction_update lifecycle, rich usage, structured notices, and feed metadata turnTelemetry + quota', async () => {
    // 1. Feed metadata propagation for turnTelemetry & quota
    const responses: HostSessionEventsResponse[] = [
      {
        sessionId: 'sess-m3',
        protocol: 'acp',
        lastSeq: 1,
        hasMore: false,
        turnTelemetry: { tokPerSec: 58.2, ttftMs: 110, llmMs: 1200, toolMs: 200, totalMs: 1400, outputTokens: 250, thinkingMs: 300 },
        quota: {
          sourceKey: 'acp:agy',
          engineId: 'agy',
          source: 'acp_protocol',
          status: 'ok',
          fetchedAt: 1700000001000,
          pools: [
            {
              poolId: 'gemini',
              state: 'available',
              meters: [{ meterId: 'm1', remainingPercent: 75, status: 'ok' }],
            },
          ],
        },
        events: [
          {
            ...BASE,
            sessionId: 'sess-m3',
            seq: 1,
            kind: 'usage',
            contextUsedTokens: 40000,
            contextWindowTokens: 200000,
            inputTokens: 12000,
            outputTokens: 250,
            cachedReadTokens: 9000,
            cachedWriteTokens: 300,
            thoughtTokens: 450,
            totalTokens: 12700,
            costUsd: 0.024,
            costCurrency: 'USD',
          },
        ],
      },
      {
        // Identical metadata + no events -> idle no-op
        sessionId: 'sess-m3',
        protocol: 'acp',
        lastSeq: 1,
        hasMore: false,
        turnTelemetry: { tokPerSec: 58.2, ttftMs: 110, llmMs: 1200, toolMs: 200, totalMs: 1400, outputTokens: 250, thinkingMs: 300 },
        quota: {
          sourceKey: 'acp:agy',
          engineId: 'agy',
          source: 'acp_protocol',
          status: 'ok',
          fetchedAt: 1700000001000,
          pools: [
            {
              poolId: 'gemini',
              state: 'available',
              meters: [{ meterId: 'm1', remainingPercent: 75, status: 'ok' }],
            },
          ],
        },
        events: [],
      },
      {
        // Updated turnTelemetry with empty events -> triggers listener
        sessionId: 'sess-m3',
        protocol: 'acp',
        lastSeq: 1,
        hasMore: false,
        turnTelemetry: { tokPerSec: 65.0, ttftMs: 95, llmMs: 900, toolMs: 0, totalMs: 900, outputTokens: 310, thinkingMs: 180 },
        events: [],
      },
    ]

    let idx = 0
    const batches: SessionEventBatch[] = []
    const feed = createSessionEventFeed(
      { async getSessionEvents() { return responses[idx++]! } },
      { sessionId: 'sess-m3' },
    )
    feed.onBatch((b) => batches.push(b))

    const b1 = await feed.pollOnce()
    await feed.pollOnce() // no-op
    const b3 = await feed.pollOnce()
    assert.equal(batches.length, 2)
    assert.equal(b1.metadata.turnTelemetry?.tokPerSec, 58.2)
    assert.equal(b1.metadata.quota?.sourceKey, 'acp:agy')
    assert.equal(b3.metadata.turnTelemetry?.tokPerSec, 65.0)
    assert.equal(b3.metadata.quota?.sourceKey, 'acp:agy')

    // 2. Reducer folding for usage, notices, compaction lifecycle, and metadata
    const s1 = reduceMetisSessionEvents(
      undefined,
      [
        ...b1.events,
        {
          ...BASE,
          sessionId: 'sess-m3',
          seq: 2,
          kind: 'system_notice',
          label: 'Quota',
          detail: '75% remaining',
          severity: 'warning',
          title: 'Quota Notice',
          code: 'QUOTA_75',
          actionUrl: 'https://status.example.com/quota',
        },
        {
          ...BASE,
          sessionId: 'sess-m3',
          seq: 3,
          kind: 'compaction_update',
          compactionId: 'cmp-1',
          status: 'started',
          beforeTokens: 120000,
        },
      ],
      b1.metadata,
    )

    assert.deepEqual(s1.usage, {
      contextUsedTokens: 40000,
      contextWindowTokens: 200000,
      inputTokens: 12000,
      outputTokens: 250,
      cachedReadTokens: 9000,
      cachedWriteTokens: 300,
      thoughtTokens: 450,
      totalTokens: 12700,
      costUsd: 0.024,
      costCurrency: 'USD',
    })
    assert.equal(s1.turnTelemetry?.tokPerSec, 58.2)
    assert.equal(s1.latestQuota?.sourceKey, 'acp:agy')
    assert.deepEqual(s1.notices[0], {
      label: 'Quota',
      detail: '75% remaining',
      severity: 'warning',
      title: 'Quota Notice',
      code: 'QUOTA_75',
      actionUrl: 'https://status.example.com/quota',
      seq: 2,
      timestampMs: BASE.timestampMs,
    })
    assert.equal(s1.activeCompaction?.compactionId, 'cmp-1')
    assert.equal(s1.activeCompaction?.status, 'started')
    assert.equal(s1.activeCompaction?.beforeTokens, 120000)
    assert.equal(s1.compactions.length, 1)

    const s2 = reduceMetisSessionEvents(
      s1,
      [
        {
          ...BASE,
          sessionId: 'sess-m3',
          seq: 4,
          timestampMs: BASE.timestampMs + 500,
          kind: 'compaction_update',
          compactionId: 'cmp-1',
          status: 'completed',
          afterTokens: 24000,
          summary: 'Kept active milestones',
        },
        {
          ...BASE,
          sessionId: 'sess-m3',
          seq: 5,
          timestampMs: BASE.timestampMs + 600,
          kind: 'compaction_update',
          status: 'started',
          beforeTokens: 80000,
        },
        {
          ...BASE,
          sessionId: 'sess-m3',
          seq: 6,
          timestampMs: BASE.timestampMs + 700,
          kind: 'compaction_update',
          status: 'failed',
          errorMessage: 'Summarizer unavailable',
        },
        {
          ...BASE,
          sessionId: 'sess-m3',
          seq: 7,
          kind: 'usage',
          costCurrency: 'EUR',
        },
      ],
      b3.metadata,
    )

    assert.equal(s2.activeCompaction, null)
    assert.equal(s2.compactions.length, 2)
    assert.deepEqual(s2.compactions[0], {
      compactionId: 'cmp-1',
      status: 'completed',
      beforeTokens: 120000,
      afterTokens: 24000,
      summary: 'Kept active milestones',
      startedAtMs: BASE.timestampMs,
      completedAtMs: BASE.timestampMs + 500,
      seq: 4,
      timestampMs: BASE.timestampMs + 500,
    })
    assert.deepEqual(s2.compactions[1], {
      compactionId: 'compaction-5',
      status: 'failed',
      beforeTokens: 80000,
      errorMessage: 'Summarizer unavailable',
      startedAtMs: BASE.timestampMs + 600,
      completedAtMs: BASE.timestampMs + 700,
      seq: 6,
      timestampMs: BASE.timestampMs + 700,
    })
    assert.equal(s2.turnTelemetry?.tokPerSec, 65.0)
    // Switching to non-USD currency clears stale costUsd
    assert.equal(s2.usage?.costCurrency, 'EUR')
    assert.equal(s2.usage?.costUsd, undefined)

    // Switching back to USD via explicit costUsd restores costUsd and normalizes currency
    const s3 = reduceMetisSessionEvents(s2, [
      {
        ...BASE,
        sessionId: 'sess-m3',
        seq: 8,
        kind: 'usage',
        costUsd: 0.05,
      },
      {
        ...BASE,
        sessionId: 'sess-m3',
        seq: 9,
        kind: 'compaction_update',
        compactionId: 'cmp-stuck-turn',
        status: 'started',
        beforeTokens: 90000,
      },
      {
        ...BASE,
        sessionId: 'sess-m3',
        seq: 10,
        kind: 'turn_complete',
        stopReason: 'end_turn',
      },
    ])
    assert.equal(s3.usage?.costUsd, 0.05)
    assert.equal(s3.usage?.costCurrency, 'USD')
    assert.equal(s3.activeCompaction, null)

    // Archived / error state transitions also clear stuck activeCompaction
    const s4 = reduceMetisSessionEvents(s3, [
      {
        ...BASE,
        sessionId: 'sess-m3',
        seq: 11,
        kind: 'compaction_update',
        compactionId: 'cmp-stuck-err',
        status: 'started',
      },
      {
        ...BASE,
        sessionId: 'sess-m3',
        seq: 12,
        kind: 'state_change',
        state: 'error',
      },
    ])
    assert.equal(s4.activeCompaction, null)

    const s5 = reduceMetisSessionEvents(
      s4,
      [
        {
          ...BASE,
          sessionId: 'sess-m3',
          seq: 13,
          kind: 'compaction_update',
          compactionId: 'cmp-stuck-arch',
          status: 'started',
        },
      ],
      { state: 'archived' },
    )
    assert.equal(s5.activeCompaction, null)
  })

  it('reduces cursor_update events onto snapshot latestCursorId and matching/latest messages cleanly', () => {
    const s1 = reduceMetisSessionEvents(undefined, [
      { ...BASE, sessionId: 'sess-cur', seq: 1, kind: 'user_message', id: 'u1', text: 'hello' },
      { ...BASE, sessionId: 'sess-cur', seq: 2, kind: 'assistant_delta', messageId: 'a1', text: 'part 1' },
      {
        ...BASE,
        sessionId: 'sess-cur',
        seq: 3,
        kind: 'cursor_update',
        cursorId: 'cur-1',
        messageId: 'a1',
        turnIndex: 0,
      },
      { ...BASE, sessionId: 'sess-cur', seq: 4, kind: 'assistant_message', id: 'a1', text: 'part 1 done' },
    ])

    assert.equal(s1.latestCursorId, 'cur-1')
    assert.equal(s1.messages[0]?.cursorId, undefined)
    assert.equal(s1.messages[1]?.id, 'a1')
    assert.equal(s1.messages[1]?.text, 'part 1 done')
    assert.equal(s1.messages[1]?.cursorId, 'cur-1')

    // Explicit messageId that doesn't match any message still updates latestCursorId without mis-attaching
    const s2 = reduceMetisSessionEvents(s1, [
      {
        ...BASE,
        sessionId: 'sess-cur',
        seq: 5,
        kind: 'cursor_update',
        cursorId: 'cur-2',
        messageId: 'non-existent',
      },
    ])
    assert.equal(s2.latestCursorId, 'cur-2')
    assert.equal(s2.messages[1]?.cursorId, 'cur-1')

    // Omitted messageId attaches cursorId onto the latest message
    const s3 = reduceMetisSessionEvents(s2, [
      { ...BASE, sessionId: 'sess-cur', seq: 6, kind: 'user_message', id: 'u2', text: 'next' },
      { ...BASE, sessionId: 'sess-cur', seq: 7, kind: 'cursor_update', cursorId: 'cur-3' },
    ])
    assert.equal(s3.latestCursorId, 'cur-3')
    assert.equal(s3.messages[2]?.id, 'u2')
    assert.equal(s3.messages[2]?.cursorId, 'cur-3')
  })

  it('deduplicates cursor_update events by (seq, cursorId) and propagates latestCursorId in feed metadata', async () => {
    const responses: HostSessionEventsResponse[] = [
      {
        sessionId: 'sess-feed-cur',
        protocol: 'acp',
        lastSeq: 5,
        hasMore: false,
        events: [
          {
            ...BASE,
            sessionId: 'sess-feed-cur',
            seq: 5,
            kind: 'cursor_update',
            cursorId: 'cur-a',
          },
          {
            ...BASE,
            sessionId: 'sess-feed-cur',
            seq: 5,
            kind: 'cursor_update',
            cursorId: 'cur-a',
          },
          {
            ...BASE,
            sessionId: 'sess-feed-cur',
            seq: 5,
            kind: 'cursor_update',
            cursorId: 'cur-b',
          },
        ],
      },
    ]

    let idx = 0
    const feed = createSessionEventFeed(
      {
        async getSessionEvents() {
          return responses[idx++]!
        },
      },
      { sessionId: 'sess-feed-cur' },
    )

    const batch = await feed.pollOnce()
    assert.equal(batch.events.length, 2)
    assert.equal(batch.metadata.latestCursorId, 'cur-b')
    assert.equal(feed.getMetadata().latestCursorId, 'cur-b')

    const snap = reduceMetisSessionEvents(undefined, [], batch.metadata)
    assert.equal(snap.latestCursorId, 'cur-b')
  })

  it('deduplicates artifact_update events, tracks artifacts/artifactCount in feed metadata, and reduces onto snapshot', async () => {
    const initial = createInitialMetisSessionSnapshot()
    assert.deepEqual(initial.artifacts, [])
    assert.equal(initial.artifactCount, 0)

    const art1: MetisSessionArtifact = {
      id: 'art-1',
      sessionId: 'sess-art-feed',
      name: 'plan.md',
      title: 'Plan',
      kind: 'markdown',
      relativePath: 'plan.md',
      mimeType: 'text/markdown',
      bytes: 120,
      updatedAtMs: 1700000010000,
      revision: 'r1',
      source: 'agy-brain',
    }
    const art1v2: MetisSessionArtifact = {
      ...art1,
      bytes: 240,
      updatedAtMs: 1700000020000,
      revision: 'r2',
    }
    const art2: MetisSessionArtifact = {
      id: 'art-2',
      sessionId: 'sess-art-feed',
      name: 'diagram.png',
      kind: 'image',
      relativePath: 'diagram.png',
      mimeType: 'image/png',
      bytes: 2048,
      updatedAtMs: 1700000025000,
      revision: 'r1',
      source: 'acp-resource',
    }

    const responses: HostSessionEventsResponse[] = [
      {
        sessionId: 'sess-art-feed',
        protocol: 'acp',
        lastSeq: 6,
        hasMore: false,
        events: [
          {
            ...BASE,
            sessionId: 'sess-art-feed',
            seq: 6,
            kind: 'artifact_update',
            artifacts: [art1],
            changedIds: ['art-1'],
          },
          // Identical duplicate at same seq must be dropped
          {
            ...BASE,
            sessionId: 'sess-art-feed',
            seq: 6,
            kind: 'artifact_update',
            artifacts: [art1],
            changedIds: ['art-1'],
          },
          // Distinct revision at same seq must be preserved
          {
            ...BASE,
            sessionId: 'sess-art-feed',
            seq: 6,
            kind: 'artifact_update',
            artifacts: [art1v2, art2],
            changedIds: ['art-1', 'art-2'],
          },
        ],
      },
      {
        // Idle poll with identical artifacts metadata must not notify listeners
        sessionId: 'sess-art-feed',
        protocol: 'acp',
        lastSeq: 6,
        hasMore: false,
        artifacts: [art1v2, art2],
        artifactCount: 2,
        events: [],
      },
      {
        // Metadata-only update with cleared artifacts must trigger listener
        sessionId: 'sess-art-feed',
        protocol: 'acp',
        lastSeq: 6,
        hasMore: false,
        artifacts: [],
        artifactCount: 0,
        events: [],
      },
    ]

    let idx = 0
    const feed = createSessionEventFeed(
      {
        async getSessionEvents() {
          return responses[idx++]!
        },
      },
      { sessionId: 'sess-art-feed' },
    )

    const observed: SessionEventBatch[] = []
    feed.onBatch((batch) => observed.push(batch))

    const batch1 = await feed.pollOnce()
    assert.equal(batch1.events.length, 2)
    assert.equal(batch1.metadata.artifactCount, 2)
    assert.deepEqual(batch1.metadata.artifacts, [art1v2, art2])
    assert.equal(observed.length, 1)

    await feed.pollOnce()
    // Unchanged metadata -> no duplicate listener notification
    assert.equal(observed.length, 1)

    const batch3 = await feed.pollOnce()
    assert.equal(batch3.metadata.artifactCount, 0)
    assert.deepEqual(batch3.metadata.artifacts, [])
    assert.equal(observed.length, 2)

    // Reducer applies artifact_update events and metadata overrides cleanly
    const s1 = reduceMetisSessionEvents(undefined, batch1.events)
    assert.equal(s1.artifactCount, 2)
    assert.deepEqual(s1.artifacts, [art1v2, art2])

    const s2 = reduceMetisSessionEvents(s1, [], { artifactCount: 5 })
    assert.equal(s2.artifactCount, 5)
    assert.deepEqual(s2.artifacts, [art1v2, art2])

    const s3 = reduceMetisSessionEvents(s2, [], batch3.metadata)
    assert.equal(s3.artifactCount, 0)
    assert.deepEqual(s3.artifacts, [])
  })

  it('preserves strict/capability/diffPreview on permission_request and detects artifact provenance updates', async () => {
    const diffPreview = '--- a/env.json\n+++ b/env.json\n@@ -1 +1 @@\n-"auto"\n+"/bin/zsh"'
    const snap = reduceMetisSessionEvents(undefined, [
      {
        ...BASE,
        sessionId: 'sess-perm-diff',
        seq: 1,
        kind: 'permission_request',
        requestId: 'p-strict-1',
        toolName: 'config_propose',
        risk: 'high',
        strict: true,
        capability: 'metis.config',
        diffPreview,
      },
    ])
    assert.equal(snap.permissions.length, 1)
    assert.equal(snap.permissions[0]?.strict, true)
    assert.equal(snap.permissions[0]?.capability, 'metis.config')
    assert.equal(snap.permissions[0]?.diffPreview, diffPreview)

    const baseArt: MetisSessionArtifact = {
      id: 'art-prov-1',
      sessionId: 'sess-perm-diff',
      name: 'notes.md',
      kind: 'markdown',
      relativePath: 'notes.md',
      mimeType: 'text/markdown',
      bytes: 64,
      updatedAtMs: 1700000010000,
      revision: 'r1',
      source: 'metis-file',
      originChildSessionId: 'child-1',
      originRoleId: 'reviewer',
    }
    const responses: HostSessionEventsResponse[] = [
      {
        sessionId: 'sess-perm-diff',
        protocol: 'acp',
        lastSeq: 1,
        hasMore: false,
        artifacts: [baseArt],
        artifactCount: 1,
        events: [],
      },
      {
        sessionId: 'sess-perm-diff',
        protocol: 'acp',
        lastSeq: 1,
        hasMore: false,
        artifacts: [{ ...baseArt, originRoleId: 'coder' }],
        artifactCount: 1,
        events: [],
      },
    ]
    let idx = 0
    const feed = createSessionEventFeed(
      {
        async getSessionEvents() {
          return responses[idx++]!
        },
      },
      { sessionId: 'sess-perm-diff' },
    )
    const observed: SessionEventBatch[] = []
    feed.onBatch((b) => observed.push(b))

    await feed.pollOnce()
    await feed.pollOnce()
    assert.equal(observed.length, 2)
    assert.equal(observed[1]?.metadata.artifacts?.[0]?.originRoleId, 'coder')
  })
})
