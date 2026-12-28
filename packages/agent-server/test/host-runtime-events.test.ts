import assert from 'node:assert/strict'
import test from 'node:test'
import {
  METIS_RUNTIME_ROUTES,
  formatExecutionContextEnvelope,
  wrapMetisUserMessageEnvelope,
  type HostSessionEventsResponse,
} from '@metis/protocol'
import {
  buildMetisToolViewPayload,
  classifyMetisCommandCategory,
  classifyMetisToolKind,
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
  type AcpEventEnvelope,
} from '../src/host-runtime-events.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  type AcpEngineServiceLike,
  type AcpSessionViewLike,
  type DshHostContextLike,
} from '../src/host-runtime.ts'

test('normalizeAcpEventsToMetis maps all ACP event kinds with strictly increasing seq and protocol=acp', () => {
  const envelopes: readonly AcpEventEnvelope[] = [
    {
      seq: 1,
      timestamp: 1001,
      event: { kind: 'user_message', id: 'u1', text: 'Hello ACP', mode: 'send' },
    },
    {
      seq: 2,
      timestamp: 1002,
      event: { kind: 'thought_delta', messageId: 'm1', text: 'Thinking...' },
    },
    {
      seq: 3,
      timestamp: 1003,
      event: { kind: 'message_delta', messageId: 'm1', text: 'Working on it' },
    },
    {
      seq: 4,
      timestamp: 1004,
      event: {
        kind: 'tool_call',
        tool: {
          toolCallId: 'tc-1',
          name: 'bash',
          title: 'Run unit tests',
          status: 'in_progress',
          rawInput: { cmd: 'pnpm test' },
        },
      },
    },
    {
      seq: 5,
      timestamp: 1005,
      event: {
        kind: 'tool_call_update',
        tool: {
          toolCallId: 'tc-1',
          name: 'bash',
          status: 'completed',
          textContent: 'All tests passed',
          isSubagentTool: true,
          referencedSessionIds: ['child-99'],
        },
        durationMs: 420,
        exitCode: 0,
      },
    },
    {
      seq: 6,
      timestamp: 1006,
      event: {
        kind: 'permission_request',
        requestId: 'perm-1',
        toolName: 'bash',
        title: 'Run shell command',
        command: 'rm -rf tmp',
        risk: 'high',
        options: [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
        ],
      },
    },
    {
      seq: 7,
      timestamp: 1007,
      event: {
        kind: 'permission_resolved',
        requestId: 'perm-1',
        decision: 'allow',
        note: 'approved by user',
      },
    },
    {
      seq: 8,
      timestamp: 1008,
      event: {
        kind: 'available_commands',
        commands: [
          { name: '/review:pr', description: 'Review PR', inputHint: '[id]' },
          { name: 'skill:lint', description: 'Run lint skill', category: 'skill' },
        ],
      },
    },
    {
      seq: 9,
      timestamp: 1009,
      event: {
        kind: 'config_update',
        options: [
          { id: 'model', category: 'model', currentValue: 'claude-sonnet-4' },
          { id: 'thought_level', category: 'thought', currentValue: 'high' },
          { id: 'mode', category: 'mode', currentValue: 'auto-edit' },
        ],
      },
    },
    {
      seq: 10,
      timestamp: 1010,
      event: { kind: 'session_info_update', title: 'Refactor runtime' },
    },
    {
      seq: 11,
      timestamp: 1011,
      event: { kind: 'state_change', state: 'running', permissionMode: 'plan' },
    },
    {
      seq: 12,
      timestamp: 1012,
      event: {
        kind: 'usage',
        usage: {
          contextUsedTokens: 4000,
          contextWindowTokens: 200000,
          inputTokens: 3000,
          outputTokens: 1000,
        },
      },
    },
    {
      seq: 13,
      timestamp: 1013,
      event: { kind: 'turn_complete', stopReason: 'end_turn' },
    },
    {
      seq: 14,
      timestamp: 1014,
      event: {
        kind: 'state_update',
        state: 'idle',
        stopReason: 'error',
        error: { code: -32603, message: 'Rate limit exceeded' },
      },
    },
  ]

  const events = normalizeAcpEventsToMetis('acp-claude-1', envelopes, () => 9999)
  assert.equal(events.length, 14)

  // Strictly increasing seq & protocol === 'acp'
  for (let i = 0; i < events.length; i += 1) {
    assert.equal(events[i]!.protocol, 'acp')
    assert.equal(events[i]!.sessionId, 'acp-claude-1')
    assert.equal(events[i]!.seq, i + 1)
    assert.equal(events[i]!.timestampMs, 1001 + i)
  }

  assert.equal(events[0]!.kind, 'user_message')
  assert.equal(events[0]!.text, 'Hello ACP')

  assert.equal(events[1]!.kind, 'thinking_delta')
  assert.equal(events[1]!.text, 'Thinking...')

  assert.equal(events[2]!.kind, 'assistant_delta')
  assert.equal(events[2]!.text, 'Working on it')

  assert.equal(events[3]!.kind, 'tool_call')
  if (events[3]!.kind === 'tool_call') {
    assert.equal(events[3]!.callId, 'tc-1')
    assert.equal(events[3]!.status, 'running')
    assert.equal(events[3]!.summary, 'Run unit tests')
    assert.match(events[3]!.inputPreview ?? '', /pnpm test/)
  }

  assert.equal(events[4]!.kind, 'tool_call')
  if (events[4]!.kind === 'tool_call') {
    assert.equal(events[4]!.status, 'done')
    assert.equal(events[4]!.outputPreview, 'All tests passed')
    assert.equal(events[4]!.durationMs, 420)
    assert.equal(events[4]!.exitCode, 0)
    assert.equal(events[4]!.isSubagent, true)
    assert.equal(events[4]!.childSessionId, 'child-99')
    assert.equal(events[4]!.delegatedChildSessionId, 'child-99')
    assert.equal(events[4]!.originChildSessionId, undefined)
  }

  assert.equal(events[5]!.kind, 'permission_request')
  if (events[5]!.kind === 'permission_request') {
    assert.equal(events[5]!.requestId, 'perm-1')
    assert.equal(events[5]!.risk, 'high')
    assert.deepEqual(events[5]!.options, [
      { optionId: 'allow', label: 'Allow once', kind: 'allow_once' },
      { optionId: 'deny', label: 'Reject', kind: 'reject_once' },
    ])
  }

  assert.equal(events[6]!.kind, 'permission_resolved')
  if (events[6]!.kind === 'permission_resolved') {
    assert.equal(events[6]!.decision, 'allow')
    assert.equal(events[6]!.note, 'approved by user')
  }

  assert.equal(events[7]!.kind, 'available_commands')
  if (events[7]!.kind === 'available_commands') {
    assert.deepEqual(
      events[7]!.commands.map((c) => ({ name: c.name, source: c.source })),
      [
        { name: 'review:pr', source: 'engine' },
        { name: 'skill:lint', source: 'skill' },
      ],
    )
  }

  assert.equal(events[8]!.kind, 'state_change')
  if (events[8]!.kind === 'state_change') {
    assert.equal(events[8]!.model, 'claude-sonnet-4')
    assert.equal(events[8]!.effort, 'high')
    assert.equal(events[8]!.permissionMode, 'auto-edit')
  }

  assert.equal(events[9]!.kind, 'state_change')
  if (events[9]!.kind === 'state_change') {
    assert.equal(events[9]!.title, 'Refactor runtime')
  }

  assert.equal(events[10]!.kind, 'state_change')
  if (events[10]!.kind === 'state_change') {
    assert.equal(events[10]!.state, 'running')
    assert.equal(events[10]!.permissionMode, 'plan')
  }

  assert.equal(events[11]!.kind, 'usage')
  if (events[11]!.kind === 'usage') {
    assert.equal(events[11]!.contextUsedTokens, 4000)
    assert.equal(events[11]!.contextWindowTokens, 200000)
    assert.equal(events[11]!.inputTokens, 3000)
    assert.equal(events[11]!.outputTokens, 1000)
  }

  assert.equal(events[12]!.kind, 'turn_complete')
  if (events[12]!.kind === 'turn_complete') {
    assert.equal(events[12]!.stopReason, 'end_turn')
  }

  assert.equal(events[13]!.kind, 'turn_complete')
  if (events[13]!.kind === 'turn_complete') {
    assert.equal(events[13]!.stopReason, 'error')
    assert.equal(events[13]!.error, 'Rate limit exceeded')
  }
})

test('normalizeDshEventsToMetis maps DSH session events and preserves numeric seq & timestampMs', () => {
  const rawEvents = [
    {
      type: 'event',
      event: {
        type: 'user/message',
        seq: 1,
        time: 2001,
        data: {
          id: 'msg-u1',
          role: 'user',
          content: [{ type: 'text', text: 'Inspect repo' }],
          source: { kind: 'user' },
        },
      },
    },
    {
      type: 'user/message',
      seq: 2,
      time: 2002,
      data: {
        id: 'msg-sys',
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>Stay in plan mode</system-reminder>' }],
        source: { kind: 'plan-mode', form: 'notice', summary: 'Plan mode active' },
      },
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: 2003,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'msg-a1',
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Need to read package.json' },
            { type: 'text', text: 'Let me check the files.' },
            { type: 'tool-call', id: 'call-inline', name: 'read_file', arguments: '{"path":"package.json"}' },
            { type: 'tool-call', id: 'call-dedicated', name: 'bash', arguments: '{"cmd":"ls"}' },
          ],
        },
        usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 25 },
      },
    },
    {
      type: 'tool/call',
      seq: 4,
      time: 2004,
      data: {
        turn: 1,
        step: 1,
        callId: 'call-dedicated',
        name: 'bash',
        arguments: '{"cmd":"ls"}',
      },
    },
    {
      type: 'tool/result',
      seq: 5,
      time: 2005,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'msg-tr1',
          role: 'tool',
          toolCallId: 'call-dedicated',
          isError: false,
          content: [{ type: 'text', text: 'package.json\nsrc' }],
          source: { kind: 'tool', callId: 'call-dedicated' },
        },
        meta: { durationMs: 35, exitCode: 0 },
      },
    },
    {
      type: 'command/run',
      seq: 6,
      time: 2006,
      data: { commandId: 'cmd-1', name: 'compact', args: 'keep recent' },
    },
    {
      type: 'command/done',
      seq: 7,
      time: 2007,
      data: { commandId: 'cmd-1', kind: 'success', text: 'Compacted 8 messages' },
    },
    {
      type: 'approval/asked',
      seq: 8,
      time: 2008,
      data: { id: 'apr-1', toolName: 'bash', reason: 'Run git push' },
    },
    {
      type: 'approval/decided',
      seq: 9,
      time: 2009,
      data: { id: 'apr-1', outcome: 'allowed-once' },
    },
    {
      type: 'permission/preset',
      seq: 10,
      time: 2010,
      data: { preset: 'read-only' },
    },
    {
      type: 'model/selection',
      seq: 11,
      time: 2011,
      data: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    },
    {
      type: 'session/title',
      seq: 12,
      time: 2012,
      data: { title: 'Repo Inspection' },
    },
    {
      type: 'turn/end',
      seq: 13,
      time: 2013,
      data: { turn: 1, reason: { kind: 'completed' } },
    },
  ]

  const events = normalizeDshEventsToMetis('dsh-1', rawEvents)

  // Should contain assistant_message + inline tool_call (for call-inline only, NOT duplicate call-dedicated)
  assert.equal(events.every((e) => e.protocol === 'dsh' && e.sessionId === 'dsh-1'), true)

  const userEv = events.find((e) => e.seq === 1)
  assert.equal(userEv?.kind, 'user_message')
  if (userEv?.kind === 'user_message') {
    assert.equal(userEv.id, 'msg-u1')
    assert.equal(userEv.text, 'Inspect repo')
    assert.equal(userEv.timestampMs, 2001)
  }

  const noticeEv = events.find((e) => e.seq === 2)
  assert.equal(noticeEv?.kind, 'system_notice')
  if (noticeEv?.kind === 'system_notice') {
    assert.equal(noticeEv.label, 'plan-mode')
    assert.equal(noticeEv.detail, 'Stay in plan mode')
    assert.equal(noticeEv.form, 'notice')
  }

  const seq3Events = events.filter((e) => e.seq === 3)
  assert.equal(seq3Events.length, 2)
  assert.equal(seq3Events[0]?.kind, 'assistant_message')
  if (seq3Events[0]?.kind === 'assistant_message') {
    assert.equal(seq3Events[0].text, 'Let me check the files.')
    assert.equal(seq3Events[0].thinking, 'Need to read package.json')
    assert.equal(seq3Events[0].reasoningTokens, 25)
    assert.equal(seq3Events[0].turnNumber, 1)
  }
  assert.equal(seq3Events[1]?.kind, 'tool_call')
  if (seq3Events[1]?.kind === 'tool_call') {
    assert.equal(seq3Events[1].callId, 'call-inline')
    assert.equal(seq3Events[1].name, 'read_file')
    assert.equal(seq3Events[1].status, 'running')
  }

  const dedicatedCalls = events.filter(
    (e) => e.kind === 'tool_call' && e.callId === 'call-dedicated',
  )
  assert.equal(dedicatedCalls.length, 2)
  assert.equal(dedicatedCalls[0]?.seq, 4)
  if (dedicatedCalls[0]?.kind === 'tool_call') {
    assert.equal(dedicatedCalls[0].status, 'running')
  }
  assert.equal(dedicatedCalls[1]?.seq, 5)
  if (dedicatedCalls[1]?.kind === 'tool_call') {
    assert.equal(dedicatedCalls[1].name, 'bash')
    assert.equal(dedicatedCalls[1].status, 'done')
    assert.equal(dedicatedCalls[1].outputPreview, 'package.json\nsrc')
    assert.equal(dedicatedCalls[1].durationMs, 35)
    assert.equal(dedicatedCalls[1].exitCode, 0)
  }

  const cmdRun = events.find((e) => e.seq === 6)
  assert.equal(cmdRun?.kind, 'command_receipt')
  if (cmdRun?.kind === 'command_receipt') {
    assert.equal(cmdRun.commandId, 'cmd-1')
    assert.equal(cmdRun.name, 'compact')
    assert.equal(cmdRun.args, 'keep recent')
    assert.equal(cmdRun.status, 'running')
  }

  const cmdDone = events.find((e) => e.seq === 7)
  assert.equal(cmdDone?.kind, 'command_receipt')
  if (cmdDone?.kind === 'command_receipt') {
    assert.equal(cmdDone.name, 'compact')
    assert.equal(cmdDone.status, 'success')
    assert.equal(cmdDone.text, 'Compacted 8 messages')
  }

  const aprAsked = events.find((e) => e.seq === 8)
  assert.equal(aprAsked?.kind, 'permission_request')
  const aprDecided = events.find((e) => e.seq === 9)
  assert.equal(aprDecided?.kind, 'permission_resolved')
  if (aprDecided?.kind === 'permission_resolved') {
    assert.equal(aprDecided.requestId, 'apr-1')
    assert.equal(aprDecided.decision, 'allowed-once')
  }

  const permState = events.find((e) => e.seq === 10)
  assert.equal(permState?.kind, 'state_change')
  if (permState?.kind === 'state_change') {
    assert.equal(permState.permissionMode, 'plan')
  }

  const modelState = events.find((e) => e.seq === 11)
  assert.equal(modelState?.kind, 'state_change')
  if (modelState?.kind === 'state_change') {
    assert.equal(modelState.model, 'deepseek-reasoner')
    assert.equal(modelState.effort, 'high')
  }

  const titleState = events.find((e) => e.seq === 12)
  assert.equal(titleState?.kind, 'state_change')
  if (titleState?.kind === 'state_change') {
    assert.equal(titleState.title, 'Repo Inspection')
  }

  const turnEnd = events.find((e) => e.seq === 13)
  assert.equal(turnEnd?.kind, 'turn_complete')
  if (turnEnd?.kind === 'turn_complete') {
    assert.equal(turnEnd.stopReason, 'completed')
  }
})

test('GET /api/metis/sessions/events supports DSH pagination, stays passive on cold sessions, and serves ACP events', async () => {
  let resolveAgentCalls = 0
  const dshRawRecords = [
    {
      type: 'event',
      event: {
        type: 'user/message',
        seq: 1,
        time: 1000,
        data: { content: [{ type: 'text', text: 'First' }], source: { kind: 'user' } },
      },
    },
    {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 2,
        time: 1010,
        data: { message: { content: [{ type: 'text', text: 'Reply 1' }] } },
      },
    },
    {
      type: 'event',
      event: {
        type: 'turn/end',
        seq: 3,
        time: 1020,
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    },
    {
      type: 'event',
      event: {
        type: 'user/message',
        seq: 4,
        time: 1030,
        data: { content: [{ type: 'text', text: 'Second' }], source: { kind: 'user' } },
      },
    },
  ]

  const dshCtx: DshHostContextLike = {
    agents: {
      get: () => undefined, // cold session!
      list: () => [],
    },
    sessionController: {
      resolveAgent: async () => {
        resolveAgentCalls += 1
        throw new Error('resolveAgent MUST NOT be called during passive getSessionEvents')
      },
      list: async () => ({
        items: [
          {
            sessionId: 'dsh-cold-ev',
            updatedAt: 1030,
            running: false,
            cwd: '/repo',
            projections: {
              kind: 'cached',
              asOfSeq: 4,
              values: {
                title: 'Cold History',
                permission: 'read-only',
                modelSelection: {
                  lastUsed: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
                  next: null,
                },
              },
            },
          },
        ],
      }),
      events: async (req) => {
        if (req.address.kind === 'session' && req.address.sessionId === 'dsh-cold-ev') {
          return { records: dshRawRecords, hasMore: false, cursor: 4 }
        }
        const err = new Error('not found') as Error & { code: string }
        err.code = 'session/not-found'
        throw err
      },
    },
  }

  const acpSession: AcpSessionViewLike = {
    sessionId: 'acp-claude-ev',
    driverId: 'claude',
    cwd: '/repo',
    title: 'ACP Thread',
    state: 'running',
    lastActivityMs: 5000,
    archived: false,
    model: 'claude-opus-4',
    thoughtLevel: 'high',
    permissionMode: 'auto-edit',
    availableCommands: [{ name: '/review:pr', description: 'Review PR' }],
    lastSeq: 3,
  }
  const acpEnvelopes: readonly AcpEventEnvelope[] = [
    { seq: 1, timestamp: 4001, event: { kind: 'user_message', text: 'Hi' } },
    { seq: 2, timestamp: 4002, event: { kind: 'message_chunk', role: 'assistant', text: 'Hello!' } },
    { seq: 3, timestamp: 4003, event: { kind: 'state_update', state: 'idle', stopReason: 'end_turn' } },
  ]
  const acpService: AcpEngineServiceLike = {
    hasSession: (id) => id === acpSession.sessionId,
    getSessionSummary: (id) => (id === acpSession.sessionId ? acpSession : undefined),
    listSessions: () => [acpSession],
    setPermissionMode: async () => {},
    startPromptAsync: () => ({ accepted: true }),
    getSessionEvents: (sessionId, sinceSeq = 0) => {
      if (sessionId !== acpSession.sessionId) {
        const err = new Error(`Unknown ACP session: ${sessionId}`) as Error & { code: number }
        err.code = -32002
        throw err
      }
      return {
        session: acpSession,
        events: sinceSeq > 0 ? acpEnvelopes.filter((e) => e.seq > sinceSeq) : acpEnvelopes,
      }
    },
  }

  const runtime = new MetisHostRuntime([
    createAcpEngineRuntime(acpService),
    createDshEngineRuntime(dshCtx),
  ])
  const handler = createHostRuntimeFetchHandler(runtime)

  // DSH page 1: limit=2
  const dshPage1Res = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=dsh-cold-ev&limit=2`,
    ),
  )
  assert.equal(dshPage1Res.status, 200)
  const dshPage1 = (await dshPage1Res.json()) as HostSessionEventsResponse
  assert.equal(dshPage1.protocol, 'dsh')
  assert.deepEqual(
    dshPage1.events.map((e) => e.seq),
    [1, 2],
  )
  assert.equal(dshPage1.lastSeq, 2)
  assert.equal(dshPage1.hasMore, true)
  assert.equal(dshPage1.title, 'Cold History')
  assert.equal(dshPage1.permissionMode, 'plan')
  assert.equal(dshPage1.model, 'deepseek-chat')
  assert.equal(dshPage1.effort, 'medium')
  assert.equal(resolveAgentCalls, 0)

  // DSH page 2: sinceSeq=2&limit=2
  const dshPage2Res = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=dsh-cold-ev&sinceSeq=2&limit=2`,
    ),
  )
  assert.equal(dshPage2Res.status, 200)
  const dshPage2 = (await dshPage2Res.json()) as HostSessionEventsResponse
  assert.deepEqual(
    dshPage2.events.map((e) => e.seq),
    [3, 4],
  )
  assert.equal(dshPage2.lastSeq, 4)
  assert.equal(dshPage2.hasMore, false)
  assert.equal(resolveAgentCalls, 0)

  // ACP events with metadata & availableCommands
  const acpRes = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=acp-claude-ev&sinceSeq=1`,
    ),
  )
  assert.equal(acpRes.status, 200)
  const acpJson = (await acpRes.json()) as HostSessionEventsResponse
  assert.equal(acpJson.protocol, 'acp')
  assert.deepEqual(
    acpJson.events.map((e) => e.kind),
    ['assistant_delta', 'turn_complete'],
  )
  assert.equal(acpJson.lastSeq, 3)
  assert.equal(acpJson.hasMore, false)
  assert.equal(acpJson.state, 'running')
  assert.equal(acpJson.permissionMode, 'auto-edit')
  assert.equal(acpJson.model, 'claude-opus-4')
  assert.equal(acpJson.effort, 'high')
  assert.equal(acpJson.title, 'ACP Thread')
  assert.deepEqual(
    acpJson.availableCommands?.map((c) => c.name),
    ['review:pr'],
  )

  // Missing sessionId -> 400
  const missingParam = await handler(
    new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}`),
  )
  assert.equal(missingParam.status, 400)

  // Unknown session -> 404
  const notFound = await handler(
    new Request(
      `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=dsh-missing`,
    ),
  )
  assert.equal(notFound.status, 404)
})

test('normalizers defend against malformed payloads and non-monotonic seq values', () => {
  // Non-array inputs never throw
  assert.deepEqual(normalizeAcpEventsToMetis('acp-1', null as unknown as readonly AcpEventEnvelope[]), [])
  assert.deepEqual(normalizeDshEventsToMetis('dsh-1', undefined as unknown as readonly unknown[]), [])

  // ACP: null / empty / regressed seqs become strictly increasing positive ints
  const acpOut = normalizeAcpEventsToMetis(
    'acp-1',
    [
      null as unknown as AcpEventEnvelope,
      { seq: null as unknown as number, event: { kind: 'user_message', text: 'a' } },
      { seq: '' as unknown as number, event: { kind: 'user_message', text: 'b' } },
      { seq: 5, event: { kind: 'user_message', text: 'c' } },
      { seq: 2, event: { kind: 'user_message', text: 'd' } },
      { seq: 3, event: null },
    ],
    () => 1234,
  )
  assert.deepEqual(
    acpOut.map((e) => e.seq),
    [1, 2, 5, 6],
  )

  // DSH: null / non-object / regressed / empty seqs stay monotonic and crash-free
  const dshOut = normalizeDshEventsToMetis(
    'dsh-1',
    [
      null,
      42,
      {},
      { type: 'user/message', seq: null, data: { content: 'first' } },
      { type: 'user/message', seq: 10, data: { content: 'second' } },
      { type: 'user/message', seq: 4, data: { content: 'third' } },
      { type: 'assistant/message', seq: '', data: null },
    ],
    { fallbackNowMs: () => 5678 },
  )
  assert.deepEqual(
    dshOut.map((e) => e.seq),
    [4, 10, 11, 12],
  )
})

test('GET /api/metis/sessions/events handles invalid/extreme sinceSeq & limit, ACP resetRequired, and DSH same-seq page boundaries', async () => {
  const dshRawRecords = [
    {
      type: 'assistant/message',
      seq: 3,
      time: 1000,
      data: {
        message: {
          id: 'm1',
          content: [
            { type: 'text', text: 'Checking' },
            { type: 'tool-call', id: 'tc-inline', name: 'read_file', arguments: '{}' },
          ],
        },
      },
    },
    {
      type: 'turn/end',
      seq: 4,
      time: 1010,
      data: { reason: { kind: 'completed' } },
    },
  ]

  const dshCtx: DshHostContextLike = {
    sessionController: {
      events: async () => ({ records: dshRawRecords, hasMore: true, cursor: 4 }),
    },
  }

  const acpSession: AcpSessionViewLike = {
    sessionId: 'acp-reset-1',
    driverId: 'claude',
    lastActivityMs: 2000,
    permissionMode: 'default',
    availableCommands: [],
    lastSeq: 2,
  }
  const acpEnvelopes: readonly AcpEventEnvelope[] = [
    { seq: 1, timestamp: 1001, event: { kind: 'user_message', text: 'hi' } },
    { seq: 2, timestamp: 1002, event: { kind: 'turn_complete', stopReason: 'end_turn' } },
  ]
  const acpService: AcpEngineServiceLike = {
    hasSession: (id) => id === 'acp-reset-1',
    getSessionSummary: (id) => (id === 'acp-reset-1' ? acpSession : undefined),
    listSessions: () => [acpSession],
    setPermissionMode: async () => {},
    startPromptAsync: () => ({ accepted: true }),
    getSessionEvents: (_id, sinceSeq = 0) => {
      if (sinceSeq > 2) {
        return { session: acpSession, events: acpEnvelopes, resetRequired: true }
      }
      return {
        session: acpSession,
        events: sinceSeq > 0 ? acpEnvelopes.filter((e) => e.seq > sinceSeq) : acpEnvelopes,
      }
    },
  }

  const runtime = new MetisHostRuntime([
    createAcpEngineRuntime(acpService),
    createDshEngineRuntime(dshCtx),
  ])
  const handler = createHostRuntimeFetchHandler(runtime)

  // DSH: limit=1 must NOT tear seq=3 (assistant_message + inline tool_call) across pages
  const page1 = (await (
    await handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=dsh-1&limit=1`,
      ),
    )
  ).json()) as HostSessionEventsResponse
  assert.deepEqual(
    page1.events.map((e) => [e.seq, e.kind]),
    [
      [3, 'assistant_message'],
      [3, 'tool_call'],
    ],
  )
  assert.equal(page1.lastSeq, 3)
  assert.equal(page1.hasMore, true)
  assert.equal(page1.truncated, true)

  // Page 2 with sinceSeq=3 delivers seq=4 cleanly with hasMore=false
  const page2 = (await (
    await handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=dsh-1&sinceSeq=3&limit=10`,
      ),
    )
  ).json()) as HostSessionEventsResponse
  assert.deepEqual(
    page2.events.map((e) => [e.seq, e.kind]),
    [[4, 'turn_complete']],
  )
  assert.equal(page2.lastSeq, 4)
  assert.equal(page2.hasMore, false)

  // DSH: full page with pageHasOlder=true sets truncated=true but hasMore=false (no forward pages)
  const fullDsh = (await (
    await handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=dsh-1&sinceSeq=-5&limit=NaN`,
      ),
    )
  ).json()) as HostSessionEventsResponse
  assert.equal(fullDsh.events.length, 3)
  assert.equal(fullDsh.truncated, true)
  assert.equal(fullDsh.hasMore, false)
  assert.equal(fullDsh.lastSeq, 4)

  // DSH: oversized sinceSeq returns empty events and reports actual lastSeq (4), not 999999
  const oversizedDsh = (await (
    await handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=dsh-1&sinceSeq=999999&limit=999999`,
      ),
    )
  ).json()) as HostSessionEventsResponse
  assert.equal(oversizedDsh.events.length, 0)
  assert.equal(oversizedDsh.lastSeq, 4)
  assert.equal(oversizedDsh.hasMore, false)

  // ACP: oversized sinceSeq triggering resetRequired returns truncated=true and real lastSeq=2
  const resetAcp = (await (
    await handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=acp-reset-1&sinceSeq=999`,
      ),
    )
  ).json()) as HostSessionEventsResponse
  assert.equal(resetAcp.truncated, true)
  assert.equal(resetAcp.lastSeq, 2)
  assert.equal(resetAcp.events.length, 2)

  // Malformed sinceSeq="2abc" is ignored (treated as 0) instead of parsed as 2
  const badSeq = (await (
    await handler(
      new Request(
        `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=acp-reset-1&sinceSeq=2abc`,
      ),
    )
  ).json()) as HostSessionEventsResponse
  assert.equal(badSeq.events.length, 2)
})

test('normalizeDshEventsToMetis extracts structured image and file attachments on user_message events', () => {
  const events = normalizeDshEventsToMetis('dsh-mm-1', [
    {
      type: 'event',
      event: {
        type: 'user/message',
        seq: 1,
        time: 5000,
        data: {
          message: {
            id: 'um-1',
            source: { kind: 'user-rpc', delivery: 'queue' },
            content: [
              { type: 'text', text: '请帮我看看这两份素材' },
              {
                type: 'image',
                attachment: {
                  attachmentId: 'img-sha-1',
                  mediaType: 'image/png',
                  name: 'mockup.png',
                  bytes: 12345,
                  width: 1280,
                  height: 720,
                },
              },
              {
                type: 'file',
                attachment: {
                  attachmentId: 'file-sha-2',
                  name: 'report.csv',
                  bytes: 4096,
                },
              },
            ],
          },
        },
      },
    },
  ])

  assert.equal(events.length, 1)
  const ev = events[0]
  assert.equal(ev?.kind, 'user_message')
  if (ev?.kind === 'user_message') {
    assert.equal(ev.id, 'um-1')
    assert.equal(ev.text, '请帮我看看这两份素材\n[image: mockup.png]\n[file: report.csv]')
    assert.deepEqual(ev.attachments, [
      {
        type: 'image',
        attachmentId: 'img-sha-1',
        mediaType: 'image/png',
        name: 'mockup.png',
        bytes: 12345,
        width: 1280,
        height: 720,
      },
      {
        type: 'file',
        attachmentId: 'file-sha-2',
        name: 'report.csv',
        bytes: 4096,
      },
    ])
  }
})

test('normalizeAcpEventsToMetis preserves attachments on user message_chunk and delegated_task session_message', () => {
  const events = normalizeAcpEventsToMetis('acp-mm-1', [
    {
      seq: 1,
      timestamp: 6000,
      event: {
        kind: 'message_chunk',
        role: 'user',
        messageId: 'u-acp-1',
        text: '看下这张截图',
        attachments: [
          {
            type: 'image',
            attachmentId: '11111111-2222-3333-4444-555555555555',
            mediaType: 'image/png',
            name: 'shot.png',
            bytes: 2048,
          },
          {
            type: 'file',
            name: 'notes.txt',
            mediaType: 'text/plain',
            bytes: 128,
          },
        ],
      },
    },
    {
      seq: 2,
      timestamp: 6001,
      event: {
        kind: 'session_message',
        role: 'delegated_task',
        messageId: 'del-1',
        text: '分析附件',
        attachments: [
          {
            type: 'image',
            attachmentId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            mediaType: 'image/webp',
            bytes: 512,
          },
        ],
      },
    },
  ])

  assert.equal(events.length, 2)
  assert.equal(events[0]?.kind, 'user_message')
  if (events[0]?.kind === 'user_message') {
    assert.equal(events[0].id, 'u-acp-1')
    assert.equal(events[0].text, '看下这张截图')
    assert.deepEqual(events[0].attachments, [
      {
        type: 'image',
        attachmentId: '11111111-2222-3333-4444-555555555555',
        mediaType: 'image/png',
        name: 'shot.png',
        bytes: 2048,
      },
      {
        type: 'file',
        name: 'notes.txt',
        mediaType: 'text/plain',
        bytes: 128,
      },
    ])
  }

  assert.equal(events[1]?.kind, 'user_message')
  if (events[1]?.kind === 'user_message') {
    assert.equal(events[1].id, 'del-1')
    assert.equal(events[1].text, '分析附件')
    assert.equal(events[1].subagentRole, 'delegated_task')
    assert.deepEqual(events[1].attachments, [
      {
        type: 'image',
        attachmentId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        mediaType: 'image/webp',
        bytes: 512,
      },
    ])
  }
})

test('normalizeAcpEventsToMetis preserves subagent events, usage telemetry, tool metadata, and session_message subagent roles', () => {
  const envelopes: readonly AcpEventEnvelope[] = [
    {
      seq: 1,
      timestamp: 7001,
      event: {
        kind: 'subagent',
        childSessionId: 'drv-child-1',
        title: 'Audit auth',
        description: 'Inspect token handling',
        cwd: '/repo',
        state: 'running',
        subagentMode: 'continuable',
        canCancel: true,
        source: 'protocol',
        model: 'claude-sonnet-4',
        effort: 'medium',
        usage: {
          inputTokens: 1200,
          outputTokens: 300,
          contextUsedTokens: 1500,
          contextWindowTokens: 200000,
        },
        payload: { extra: 1 },
      },
    },
    {
      seq: 2,
      timestamp: 7002,
      event: {
        kind: 'subagent',
        childSessionId: 'brain-child-2',
        childMetisSessionId: 'acp-agy-sub-custom',
        state: 'completed',
        stopReason: 'end_turn',
        source: 'agy-brain',
      },
    },
    {
      seq: 3,
      timestamp: 7003,
      event: {
        kind: 'tool_call',
        tool: {
          toolCallId: 'tc-meta',
          name: 'execute',
          kind: 'execute',
          title: 'Run tests',
          status: 'in_progress',
          rawInput: { command: 'pnpm test', timeoutMs: 30000 },
        },
      },
    },
    {
      seq: 4,
      timestamp: 7004,
      event: {
        kind: 'tool_call_update',
        tool: {
          toolCallId: 'tc-meta',
          name: 'execute',
          kind: 'execute',
          status: 'completed',
          rawOutput: { exitCode: 0, passed: 15 },
          textContent: '15 passed',
        },
        durationMs: 250,
        exitCode: 0,
      },
    },
    {
      seq: 5,
      timestamp: 7005,
      event: {
        kind: 'usage',
        usage: {
          inputTokens: 4000,
          outputTokens: 800,
          cachedReadTokens: 2000,
          cachedWriteTokens: 400,
          thoughtTokens: 300,
          totalTokens: 5100,
          contextUsedTokens: 4800,
          contextWindowTokens: 200000,
          costUsd: 0.042,
        },
        telemetry: {
          tokPerSec: 64.5,
          ttftMs: 180,
          llmMs: 950,
          toolMs: 250,
          durationMs: 1200,
          stopReason: 'end_turn',
          cacheHitPct: 50,
        },
      },
    },
    {
      seq: 6,
      timestamp: 7006,
      event: {
        kind: 'session_message',
        role: 'child_reply',
        messageId: 'cr-1',
        text: 'Found 2 issues',
        senderSessionId: 'acp-claude-sub-drv-child-1',
      },
    },
    {
      seq: 7,
      timestamp: 7007,
      event: {
        kind: 'session_message',
        role: 'system',
        messageId: 'sys-1',
        text: 'Subagent attached',
        isChunk: true,
        senderSessionId: 'acp-claude-parent',
      },
    },
    // Omitted role on a subagent session with senderSessionId === parentSessionId -> inferred as delegated_task
    {
      seq: 8,
      timestamp: 7008,
      event: {
        kind: 'session_message',
        messageId: 'inferred-1',
        text: 'Follow-up task from parent',
        senderSessionId: 'acp-claude-parent',
      },
    },
    // Omitted role on a subagent session with senderSessionId !== parentSessionId and isChunk: true -> inferred as child_reply assistant_delta
    {
      seq: 9,
      timestamp: 7009,
      event: {
        kind: 'session_message',
        messageId: 'inferred-2',
        text: 'Summary from child',
        isChunk: true,
        senderSessionId: 'acp-claude-sub-drv-child-1',
      },
    },
  ]

  const events = normalizeAcpEventsToMetis('acp-claude-sub-1', envelopes, () => 9000, {
    driverId: 'claude',
    origin: 'subagent',
    parentSessionId: 'acp-claude-parent',
  })

  assert.equal(events.length, 9)

  // 1. Subagent with derived childSessionId
  assert.equal(events[0]?.kind, 'subagent')
  if (events[0]?.kind === 'subagent') {
    assert.equal(events[0].driverChildSessionId, 'drv-child-1')
    assert.equal(events[0].childSessionId, 'acp-claude-sub-drv-child-1')
    assert.equal(events[0].title, 'Audit auth')
    assert.equal(events[0].description, 'Inspect token handling')
    assert.equal(events[0].cwd, '/repo')
    assert.equal(events[0].state, 'running')
    assert.equal(events[0].subagentMode, 'continuable')
    assert.equal(events[0].canCancel, true)
    assert.equal(events[0].source, 'protocol')
    assert.equal(events[0].model, 'claude-sonnet-4')
    assert.equal(events[0].effort, 'medium')
    assert.equal(events[0].usage?.inputTokens, 1200)
    assert.deepEqual(events[0].payload, { extra: 1 })
  }

  // 2. Subagent with explicit childMetisSessionId
  assert.equal(events[1]?.kind, 'subagent')
  if (events[1]?.kind === 'subagent') {
    assert.equal(events[1].childSessionId, 'acp-agy-sub-custom')
    assert.equal(events[1].driverChildSessionId, 'brain-child-2')
    assert.equal(events[1].state, 'idle')
    assert.equal(events[1].stopReason, 'end_turn')
    assert.equal(events[1].source, 'agy-brain')
  }

  // 3 & 4. Tool metadata (toolKind, rawInput, rawOutput)
  assert.equal(events[2]?.kind, 'tool_call')
  if (events[2]?.kind === 'tool_call') {
    assert.equal(events[2].toolKind, 'execute')
    assert.deepEqual(events[2].rawInput, { command: 'pnpm test', timeoutMs: 30000 })
  }
  assert.equal(events[3]?.kind, 'tool_call')
  if (events[3]?.kind === 'tool_call') {
    assert.equal(events[3].toolKind, 'execute')
    assert.deepEqual(events[3].rawOutput, { exitCode: 0, passed: 15 })
    assert.equal(events[3].durationMs, 250)
    assert.equal(events[3].exitCode, 0)
  }

  // 5. Usage telemetry fields
  assert.equal(events[4]?.kind, 'usage')
  if (events[4]?.kind === 'usage') {
    assert.equal(events[4].inputTokens, 4000)
    assert.equal(events[4].outputTokens, 800)
    assert.equal(events[4].cacheReadTokens, 2000)
    assert.equal(events[4].cacheWriteTokens, 400)
    assert.equal(events[4].cacheHitPct, 50)
    assert.equal(events[4].thoughtTokens, 300)
    assert.equal(events[4].totalTokens, 5100)
    assert.equal(events[4].costUsd, 0.042)
    assert.equal(events[4].tokPerSec, 64.5)
    assert.equal(events[4].ttftMs, 180)
    assert.equal(events[4].llmMs, 950)
    assert.equal(events[4].toolMs, 250)
    assert.equal(events[4].durationMs, 1200)
    assert.equal(events[4].stopReason, 'end_turn')
  }

  // 6 & 7. Explicit session_message roles (non-chunked child_reply -> assistant_message)
  assert.equal(events[5]?.kind, 'assistant_message')
  if (events[5]?.kind === 'assistant_message') {
    assert.equal(events[5].subagentRole, 'child_reply')
    assert.equal(events[5].senderSessionId, 'acp-claude-sub-drv-child-1')
  }
  assert.equal(events[6]?.kind, 'system_notice')
  if (events[6]?.kind === 'system_notice') {
    assert.equal(events[6].id, 'sys-1')
    assert.equal(events[6].subagentRole, 'system')
    assert.equal(events[6].isChunk, true)
    assert.equal(events[6].senderSessionId, 'acp-claude-parent')
  }

  // 8. Inferred delegated_task on subagent session
  assert.equal(events[7]?.kind, 'user_message')
  if (events[7]?.kind === 'user_message') {
    assert.equal(events[7].subagentRole, 'delegated_task')
    assert.equal(events[7].senderSessionId, 'acp-claude-parent')
  }

  // 9. Inferred chunked child_reply -> assistant_delta when senderSessionId !== parentSessionId
  assert.equal(events[8]?.kind, 'assistant_delta')
  if (events[8]?.kind === 'assistant_delta') {
    assert.equal(events[8].subagentRole, 'child_reply')
  }
})

test('DshEngineRuntime.getSessionEvents addresses subagents, detects truncated seq gaps, and skips non-append surfaceOp events', async () => {
  const requestedAddresses: unknown[] = []
  const dshCtx: DshHostContextLike = {
    agents: {
      get: () => undefined,
      list: () => [],
    },
    sessionController: {
      list: async () => ({
        items: [
          {
            sessionId: 'dsh-parent-1',
            updatedAt: 5000,
            running: false,
            cwd: '/repo',
            projections: {
              kind: 'cached',
              asOfSeq: 20,
              values: {
                subagentCatalog: [
                  {
                    childSessionId: 'dsh-sub-1',
                    label: 'Worker',
                    name: 'Test Worker',
                    mode: 'continuable',
                  },
                ],
              },
            },
          },
          {
            sessionId: 'dsh-sub-1',
            updatedAt: 5000,
            running: false,
            cwd: '/repo',
            parentSessionId: 'dsh-parent-1',
            origin: 'subagent',
            projections: {
              kind: 'cached',
              asOfSeq: 15,
              values: {
                title: 'Worker Thread',
              },
            },
          },
        ],
      }),
      events: async (req) => {
        requestedAddresses.push(req.address)
        return {
          records: [
            // Trailing page starts at seq 10 (older records 1..9 exist -> hasMore: true)
            {
              type: 'event',
              event: {
                type: 'user/message',
                seq: 10,
                time: 4010,
                surfaceOp: 'append',
                data: { content: [{ type: 'text', text: 'Appended prompt' }], source: { kind: 'user' } },
              },
            },
            {
              type: 'event',
              event: {
                type: 'assistant/message',
                seq: 11,
                time: 4011,
                surfaceOp: 'replace', // MUST be skipped by normalizeDshEventsToMetis
                data: { message: { content: [{ type: 'text', text: 'Should be skipped' }] } },
              },
            },
            {
              type: 'event',
              surfaceOp: 'remove', // Outer surfaceOp !== 'append' -> MUST also be skipped
              event: {
                type: 'user/message',
                seq: 12,
                time: 4012,
                data: { content: [{ type: 'text', text: 'Outer skip' }], source: { kind: 'user' } },
              },
            },
            {
              type: 'event',
              event: {
                type: 'assistant/message',
                seq: 13,
                time: 4013,
                // surfaceOp undefined -> MUST be kept
                data: { message: { content: [{ type: 'text', text: 'Kept reply' }] } },
              },
            },
          ],
          hasMore: true,
          cursor: 13,
        }
      },
    },
  }

  const runtime = new MetisHostRuntime([createDshEngineRuntime(dshCtx)])

  // 1. Subagent addressing + surfaceOp filtering + sinceSeq=5 fallen behind firstRecordSeq=10 -> truncated: true
  const gapRes = await runtime.getSessionEvents({ sessionId: 'dsh-sub-1', sinceSeq: 5 })
  assert.deepEqual(requestedAddresses[0], {
    kind: 'subagent',
    parentSessionId: 'dsh-parent-1',
    childSessionId: 'dsh-sub-1',
    mode: 'continuable',
  })
  assert.equal(gapRes.truncated, true)
  assert.deepEqual(
    gapRes.events.map((e) => [e.seq, e.kind]),
    [
      [10, 'user_message'],
      [13, 'assistant_message'],
    ],
  )
  assert.equal(gapRes.subagentLabel, 'Worker')
  assert.equal(gapRes.subagentName, 'Test Worker')
  assert.equal(gapRes.session?.origin, 'subagent')

  // 2. sinceSeq=10 overlaps firstRecordSeq=10 -> NO gap, truncated must NOT be set
  const overlapRes = await runtime.getSessionEvents({ sessionId: 'dsh-sub-1', sinceSeq: 10 })
  assert.equal(overlapRes.truncated, undefined)
  assert.deepEqual(
    overlapRes.events.map((e) => [e.seq, e.kind]),
    [[13, 'assistant_message']],
  )
  assert.equal(overlapRes.lastSeq, 13)
})

test('AcpEngineRuntime.getSessionEvents returns enriched pendingPermissions, configOptions, usage, telemetry, subagent metadata, session, and engine quota', async () => {
  const acpSession: AcpSessionViewLike = {
    sessionId: 'acp-claude-rich',
    driverId: 'claude',
    driverName: 'Claude Code',
    cwd: '/repo',
    title: 'Rich Session',
    state: 'waiting_permission',
    lastActivityMs: 8000,
    permissionMode: 'default',
    model: 'claude-opus-4',
    thoughtLevel: 'high',
    availableCommands: [{ name: '/review', description: 'Review diff' }],
    configOptions: [{ id: 'model', category: 'model', currentValue: 'claude-opus-4' }],
    pendingPermissions: [
      {
        requestId: 'p-1',
        toolCallId: 'tc-1',
        toolName: 'bash',
        command: 'git status',
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    ],
    usage: { inputTokens: 1000, outputTokens: 200, contextUsedTokens: 1200, contextWindowTokens: 200000 },
    lastTelemetry: { tokPerSec: 55, ttftMs: 200, durationMs: 1100, stopReason: 'end_turn' },
    subagentChildren: [
      { id: 'acp-claude-sub-1', mode: 'one-shot', label: 'Sub' },
    ],
    subagentTiming: { settledMs: 900, lastTurnCompleted: true },
    subagentLabel: 'Lead',
    subagentName: 'Primary',
    subagentCanCancel: false,
    lastSeq: 1,
  }

  const acpService: AcpEngineServiceLike = {
    hasSession: (id) => id === acpSession.sessionId,
    getSessionSummary: (id) => (id === acpSession.sessionId ? acpSession : undefined),
    listSessions: () => [acpSession],
    setPermissionMode: async () => {},
    startPromptAsync: () => ({ accepted: true }),
    getSessionEvents: () => ({
      session: acpSession,
      events: [{ seq: 1, timestamp: 7999, event: { kind: 'user_message', text: 'Go' } }],
      engine: {
        driverId: 'claude',
        displayName: 'Claude Code',
        tier: { id: 'max', name: 'Max' },
        quotaCooldownUntilMs: 9000,
        quota: {
          capturedAtMs: 7950,
          pools: [
            {
              poolId: 'primary',
              label: 'Primary',
              meters: [{ meterId: 'session', label: '5h', usedPercent: 25 }],
            },
          ],
        },
      },
    }),
  }

  const runtime = new MetisHostRuntime([createAcpEngineRuntime(acpService)])
  const res = await runtime.getSessionEvents({ sessionId: 'acp-claude-rich' })

  assert.equal(res.state, 'approval')
  assert.equal(res.pendingPermissions?.length, 1)
  assert.equal(res.pendingPermissions?.[0]?.requestId, 'p-1')
  assert.equal(res.configOptions?.[0]?.id, 'model')
  assert.equal(res.usage?.contextUsedTokens, 1200)
  assert.equal(res.lastTelemetry?.tokPerSec, 55)
  assert.equal(res.subagentChildren?.[0]?.id, 'acp-claude-sub-1')
  assert.equal(res.subagentTiming?.settledMs, 900)
  assert.equal(res.subagentLabel, 'Lead')
  assert.equal(res.subagentName, 'Primary')
  assert.equal(res.subagentCanCancel, false)
  assert.equal(res.session?.sessionId, 'acp-claude-rich')
  assert.equal(res.engine?.engineId, 'acp:claude')
  assert.deepEqual(res.engine?.tier, { id: 'max', name: 'Max' })
  assert.equal(res.engine?.quota?.status, 'ok')
  assert.equal(res.engine?.quota?.pools[0]?.meters[0]?.usedPercent, 25)
})

test('normalizeAcpEventsToMetis classifies unroled incremental subagent session_message as child_reply when prior messages exist', () => {
  const incremental = normalizeAcpEventsToMetis(
    'acp-claude-sub-1',
    [
      {
        seq: 5,
        timestamp: 9_000,
        event: {
          kind: 'session_message',
          messageId: 'reply-5',
          text: 'Child findings report',
        },
      },
    ],
    () => 9_000,
    {
      driverId: 'claude',
      origin: 'subagent',
      parentSessionId: 'acp-claude-parent',
      hasPriorMessages: true,
    },
  )

  assert.equal(incremental.length, 1)
  assert.equal(incremental[0]?.kind, 'assistant_message')
  if (incremental[0]?.kind === 'assistant_message') {
    assert.equal(incremental[0].subagentRole, 'child_reply')
    assert.equal(incremental[0].text, 'Child findings report')
  }

  // Same batch: user_message before unroled session_message marks prior messages seen
  const sameBatch = normalizeAcpEventsToMetis(
    'acp-claude-sub-1',
    [
      {
        seq: 1,
        timestamp: 8_000,
        event: { kind: 'user_message', text: 'Initial task' },
      },
      {
        seq: 2,
        timestamp: 8_500,
        event: { kind: 'session_message', text: 'Reply after user_message' },
      },
    ],
    () => 8_500,
    {
      driverId: 'claude',
      origin: 'subagent',
      parentSessionId: 'acp-claude-parent',
    },
  )

  assert.equal(sameBatch[0]?.kind, 'user_message')
  assert.equal(sameBatch[1]?.kind, 'assistant_message')
  if (sameBatch[1]?.kind === 'assistant_message') {
    assert.equal(sameBatch[1].subagentRole, 'child_reply')
  }
})

test('classifyMetisToolKind maps DSH & ACP tool names and kinds into canonical MetisToolKind', () => {
  const cases: ReadonlyArray<{
    readonly input: Parameters<typeof classifyMetisToolKind>[0]
    readonly expected: ReturnType<typeof classifyMetisToolKind>
  }> = [
    { input: { name: 'read' }, expected: 'read' },
    { input: { name: 'read_file' }, expected: 'read' },
    { input: { name: 'default_api:view_file' }, expected: 'read' },
    { input: { name: 'write' }, expected: 'edit' },
    { input: { name: 'edit' }, expected: 'edit' },
    { input: { name: 'apply_patch' }, expected: 'edit' },
    { input: { name: 'str_replace_editor' }, expected: 'edit' },
    { input: { name: 'delete' }, expected: 'delete' },
    { input: { name: 'rm' }, expected: 'delete' },
    { input: { name: 'move' }, expected: 'move' },
    { input: { name: 'mv' }, expected: 'move' },
    { input: { name: 'fs_search' }, expected: 'search' },
    { input: { name: 'grep' }, expected: 'search' },
    { input: { name: 'glob' }, expected: 'search' },
    { input: { name: 'find' }, expected: 'search' },
    { input: { name: 'search' }, expected: 'search' },
    { input: { name: 'bash' }, expected: 'execute' },
    { input: { name: 'pwsh' }, expected: 'execute' },
    { input: { name: 'zsh' }, expected: 'execute' },
    { input: { name: 'fish' }, expected: 'execute' },
    { input: { name: 'sh' }, expected: 'execute' },
    { input: { name: 'run_code' }, expected: 'execute' },
    { input: { name: 'execute' }, expected: 'execute' },
    { input: { name: 'web' }, expected: 'fetch' },
    { input: { name: 'fetch' }, expected: 'fetch' },
    { input: { name: 'search_web' }, expected: 'fetch' },
    { input: { name: 'read_url_content' }, expected: 'fetch' },
    { input: { name: 'subagent' }, expected: 'subagent' },
    { input: { name: 'invoke_subagent' }, expected: 'subagent' },
    { input: { name: 'Agent' }, expected: 'subagent' },
    { input: { name: 'ask_user' }, expected: 'ask_user' },
    { input: { name: 'todo' }, expected: 'todo' },
    { input: { name: 'TodoWrite' }, expected: 'todo' },
    { input: { name: 'update_plan' }, expected: 'todo' },
    { input: { name: 'mcp__github__search_issues' }, expected: 'mcp' },
    { input: { name: 'mcp_fs_read_file' }, expected: 'mcp' },
    { input: { name: 'custom_call', mcpServer: 'docs' }, expected: 'mcp' },
    { input: { name: 'think' }, expected: 'think' },
    // ACP rawKind respected when informative, bypassed when generic 'other'
    { input: { name: 'custom_viewer', rawKind: 'read' }, expected: 'read' },
    { input: { name: 'bash', rawKind: 'other' }, expected: 'execute' },
    { input: { name: 'unknown_tool', rawKind: 'other' }, expected: 'other' },
    // Explicit isSubagent overrides, while isSubagent: false classifies actual tool
    { input: { name: 'custom_runner', isSubagent: true }, expected: 'subagent' },
    { input: { name: 'bash', isSubagent: false }, expected: 'execute' },
  ]

  for (const { input, expected } of cases) {
    assert.equal(
      classifyMetisToolKind(input),
      expected,
      `Expected ${JSON.stringify(input)} -> ${expected}`,
    )
  }
})

test('normalizeAcpEventsToMetis preserves lossless tool locations, diffs with line counts & caps, commands, MCP metadata, parentToolCallId, and subagent separation', () => {
  const bigAfter = 'x'.repeat(10_000)
  const manyLocations = Array.from({ length: 12 }, (_, idx) => ({
    path: `src/file-${idx}.ts`,
    line: idx + 1,
    endLine: idx + 5,
  }))
  const childUuid = '030f41e5-d975-45b6-b955-b3402bb76288'

  const events = normalizeAcpEventsToMetis(
    'acp-claude-parent',
    [
      // 1. ACP diff block + locations (capped to 8) + parentToolCallId
      {
        seq: 1,
        timestamp: 1001,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-diff',
            name: 'edit_file',
            kind: 'edit',
            status: 'completed',
            parentToolCallId: 'toolu_parent_01',
            locations: manyLocations,
            content: [
              {
                type: 'diff',
                path: 'src/app.ts',
                oldText: 'const a = 1\nconst b = 2\n',
                newText: 'const a = 1\nconst b = 20\nconst c = 30\n',
              },
            ],
          },
        },
      },
      // 2. Oversized diff preview bounded <= 8000 chars while preserving exact line counts
      {
        seq: 2,
        timestamp: 1002,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-big-diff',
            name: 'write_file',
            kind: 'edit',
            status: 'completed',
            rawInput: {
              path: 'src/large.txt',
              content: `${bigAfter}\nline2\n`,
            },
          },
        },
      },
      // 3. Execute tool extracts command; str_replace_editor does NOT treat command="str_replace" as shell command
      {
        seq: 3,
        timestamp: 1003,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-exec',
            name: 'run_command',
            kind: 'execute',
            status: 'in_progress',
            rawInput: { CommandLine: 'corepack pnpm test' },
          },
        },
      },
      {
        seq: 4,
        timestamp: 1004,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-str-replace',
            name: 'str_replace_editor',
            status: 'completed',
            rawInput: {
              command: 'str_replace',
              path: 'src/config.ts',
              old_str: 'debug: false',
              new_str: 'debug: true',
            },
          },
        },
      },
      // 4. MCP tool parsing (mcp__<server>__<tool>)
      {
        seq: 5,
        timestamp: 1005,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-mcp',
            name: 'mcp__github__search_issues',
            kind: 'other',
            status: 'completed',
          },
        },
      },
      // 5. Child-originated leaked tool on parent stream -> originChildSessionId, isSubagent=false, NO delegatedChildSessionId
      {
        seq: 6,
        timestamp: 1006,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: `${childUuid}:call_read_1`,
            name: 'read_file',
            kind: 'read',
            status: 'in_progress',
            originChildDriverSessionId: childUuid,
            // Even if upstream erroneously marked isSubagentTool: true, originChildDriverSessionId wins!
            isSubagentTool: true,
            rawInput: { file_path: 'packages/protocol/src/runtime.ts', start_line: 10, end_line: 40 },
          },
        },
      },
      // 6. Genuine parent delegation tool -> delegatedChildSessionId, isSubagent=true, NO originChildSessionId
      {
        seq: 7,
        timestamp: 1007,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-delegate',
            name: 'Agent',
            status: 'in_progress',
            isSubagentTool: true,
            referencedSessionIds: [childUuid],
          },
        },
      },
    ],
    () => 9999,
    { driverId: 'claude' },
  )

  assert.equal(events.length, 7)

  const evDiff = events[0]
  assert.equal(evDiff?.kind, 'tool_call')
  if (evDiff?.kind === 'tool_call') {
    assert.equal(evDiff.toolKind, 'edit')
    assert.equal(evDiff.parentToolCallId, 'toolu_parent_01')
    assert.equal(evDiff.locations?.length, 8)
    assert.deepEqual(evDiff.locations?.[0], { path: 'src/file-0.ts', line: 1, endLine: 5 })
    assert.deepEqual(evDiff.diff, {
      path: 'src/app.ts',
      before: 'const a = 1\nconst b = 2\n',
      after: 'const a = 1\nconst b = 20\nconst c = 30\n',
      added: 2,
      removed: 1,
    })
  }

  const evBig = events[1]
  assert.equal(evBig?.kind, 'tool_call')
  if (evBig?.kind === 'tool_call') {
    assert.equal(evBig.diff?.path, 'src/large.txt')
    assert.equal(evBig.diff?.added, 2)
    assert.equal(evBig.diff?.removed, 0)
    assert.ok((evBig.diff?.after?.length ?? 0) <= 8_000)
  }

  const evExec = events[2]
  assert.equal(evExec?.kind, 'tool_call')
  if (evExec?.kind === 'tool_call') {
    assert.equal(evExec.toolKind, 'execute')
    assert.equal(evExec.command, 'corepack pnpm test')
  }

  const evStrReplace = events[3]
  assert.equal(evStrReplace?.kind, 'tool_call')
  if (evStrReplace?.kind === 'tool_call') {
    assert.equal(evStrReplace.toolKind, 'edit')
    assert.equal(evStrReplace.command, undefined)
    assert.deepEqual(evStrReplace.locations, [{ path: 'src/config.ts' }])
    assert.deepEqual(evStrReplace.diff, {
      path: 'src/config.ts',
      before: 'debug: false',
      after: 'debug: true',
      added: 1,
      removed: 1,
    })
  }

  const evMcp = events[4]
  assert.equal(evMcp?.kind, 'tool_call')
  if (evMcp?.kind === 'tool_call') {
    assert.equal(evMcp.toolKind, 'mcp')
    assert.equal(evMcp.mcpServer, 'github')
    assert.equal(evMcp.mcpTool, 'search_issues')
  }

  const evLeaked = events[5]
  assert.equal(evLeaked?.kind, 'tool_call')
  if (evLeaked?.kind === 'tool_call') {
    assert.equal(evLeaked.toolKind, 'read')
    assert.equal(evLeaked.isSubagent, false)
    assert.equal(evLeaked.originChildSessionId, `acp-claude-sub-${childUuid}`)
    assert.equal(evLeaked.delegatedChildSessionId, undefined)
    assert.equal(evLeaked.childSessionId, `acp-claude-sub-${childUuid}`)
    assert.deepEqual(evLeaked.locations, [
      { path: 'packages/protocol/src/runtime.ts', line: 10, endLine: 40 },
    ])
  }

  const evDelegate = events[6]
  assert.equal(evDelegate?.kind, 'tool_call')
  if (evDelegate?.kind === 'tool_call') {
    assert.equal(evDelegate.toolKind, 'subagent')
    assert.equal(evDelegate.isSubagent, true)
    assert.equal(evDelegate.delegatedChildSessionId, `acp-claude-sub-${childUuid}`)
    assert.equal(evDelegate.originChildSessionId, undefined)
    assert.equal(evDelegate.childSessionId, `acp-claude-sub-${childUuid}`)
  }

  // Child session's own stream receiving a self-prefixed toolCallId must NOT mark originChildSessionId
  const childOwnEvents = normalizeAcpEventsToMetis(
    `acp-claude-sub-${childUuid}`,
    [
      {
        seq: 1,
        timestamp: 2001,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: `${childUuid}:call_self_1`,
            name: 'bash',
            status: 'completed',
            originChildDriverSessionId: childUuid,
            rawInput: { cmd: 'pwd' },
          },
        },
      },
    ],
    () => 2001,
    { driverId: 'claude', origin: 'subagent', parentSessionId: 'acp-claude-parent' },
  )
  assert.equal(childOwnEvents[0]?.kind, 'tool_call')
  if (childOwnEvents[0]?.kind === 'tool_call') {
    assert.equal(childOwnEvents[0].originChildSessionId, undefined)
    assert.equal(childOwnEvents[0].delegatedChildSessionId, undefined)
    assert.equal(childOwnEvents[0].isSubagent, undefined)
    assert.equal(childOwnEvents[0].toolKind, 'execute')
    assert.equal(childOwnEvents[0].command, 'pwd')
  }
})

test('normalizeDshEventsToMetis extracts structured tool payloads, subagent separation, and slash command categories', () => {
  const patchText = [
    '*** Begin Patch',
    '*** Update File: src/hello.ts',
    '@@',
    '-const greeting = "hi"',
    '+const greeting = "hello"',
    '+export { greeting }',
    '*** End Patch',
  ].join('\n')

  const events = normalizeDshEventsToMetis('dsh-main-1', [
    {
      type: 'tool/call',
      seq: 1,
      time: 3001,
      data: {
        callId: 'c-patch',
        name: 'apply_patch',
        arguments: JSON.stringify({ patch: patchText }),
      },
    },
    {
      type: 'tool/call',
      seq: 2,
      time: 3002,
      data: {
        callId: 'c-mcp',
        name: 'mcp__linear__list_issues',
        arguments: { team: 'ENG' },
      },
    },
    {
      type: 'tool/result',
      seq: 3,
      time: 3003,
      data: {
        callId: 'c-mcp',
        output: 'ok',
        meta: { durationMs: 40 },
      },
    },
    {
      type: 'tool/call',
      seq: 4,
      time: 3004,
      data: {
        callId: 'c-sub',
        name: 'subagent',
        arguments: { prompt: 'Check logs' },
        isSubagent: true,
      },
    },
    {
      type: 'tool/result',
      seq: 5,
      time: 3005,
      data: {
        callId: 'c-sub',
        output: 'checked',
        meta: { isSubagent: true, childSessionId: 'dsh-child-42', durationMs: 1200 },
      },
    },
    {
      type: 'tool/call',
      seq: 6,
      time: 3006,
      data: {
        callId: 'c-leaked',
        name: 'bash',
        arguments: '{"cmd":"git status"}',
        originChildSessionId: 'dsh-child-42',
      },
    },
    {
      type: 'command/run',
      seq: 7,
      time: 3007,
      data: { commandId: 'cmd-m', name: '/model', args: 'gpt-5 high' },
    },
    {
      type: 'command/done',
      seq: 8,
      time: 3008,
      data: { commandId: 'cmd-m', kind: 'success', text: 'Model switched' },
    },
    {
      type: 'command/run',
      seq: 9,
      time: 3009,
      data: { commandId: 'cmd-q', name: 'status' },
    },
    {
      type: 'command/done',
      seq: 10,
      time: 3010,
      data: { commandId: 'cmd-q', kind: 'success', text: 'Idle' },
    },
  ])

  assert.equal(events.length, 10)

  // apply_patch -> edit, locations, unified diff with added/removed counts
  assert.equal(events[0]?.kind, 'tool_call')
  if (events[0]?.kind === 'tool_call') {
    assert.equal(events[0].toolKind, 'edit')
    assert.deepEqual(events[0].locations, [{ path: 'src/hello.ts' }])
    assert.equal(events[0].diff?.path, 'src/hello.ts')
    assert.equal(events[0].diff?.added, 2)
    assert.equal(events[0].diff?.removed, 1)
    assert.ok(events[0].diff?.unified?.includes('*** Update File: src/hello.ts'))
  }

  // mcp__linear__list_issues preserved on both tool/call and tool/result (even when result omits name)
  assert.equal(events[1]?.kind, 'tool_call')
  assert.equal(events[2]?.kind, 'tool_call')
  if (events[1]?.kind === 'tool_call' && events[2]?.kind === 'tool_call') {
    assert.equal(events[1].toolKind, 'mcp')
    assert.equal(events[1].mcpServer, 'linear')
    assert.equal(events[1].mcpTool, 'list_issues')
    assert.equal(events[2].toolKind, 'mcp')
    assert.equal(events[2].mcpServer, 'linear')
    assert.equal(events[2].mcpTool, 'list_issues')
  }

  // DSH delegated subagent tool -> delegatedChildSessionId + isSubagent: true + backward-compat childSessionId
  assert.equal(events[4]?.kind, 'tool_call')
  if (events[4]?.kind === 'tool_call') {
    assert.equal(events[4].toolKind, 'subagent')
    assert.equal(events[4].isSubagent, true)
    assert.equal(events[4].delegatedChildSessionId, 'dsh-child-42')
    assert.equal(events[4].originChildSessionId, undefined)
    assert.equal(events[4].childSessionId, 'dsh-child-42')
  }

  // DSH child-originated tool -> originChildSessionId + isSubagent: false + command
  assert.equal(events[5]?.kind, 'tool_call')
  if (events[5]?.kind === 'tool_call') {
    assert.equal(events[5].toolKind, 'execute')
    assert.equal(events[5].command, 'git status')
    assert.equal(events[5].isSubagent, false)
    assert.equal(events[5].originChildSessionId, 'dsh-child-42')
    assert.equal(events[5].delegatedChildSessionId, undefined)
    assert.equal(events[5].childSessionId, 'dsh-child-42')
  }

  // Command categories & commandArgs propagation
  assert.equal(events[6]?.kind, 'command_receipt')
  assert.equal(events[7]?.kind, 'command_receipt')
  if (events[6]?.kind === 'command_receipt' && events[7]?.kind === 'command_receipt') {
    assert.equal(events[6].commandCategory, 'mutation')
    assert.equal(events[6].commandArgs, 'gpt-5 high')
    assert.equal(events[6].args, 'gpt-5 high')
    assert.equal(events[7].commandCategory, 'mutation')
    assert.equal(events[7].commandArgs, 'gpt-5 high')
  }

  assert.equal(events[8]?.kind, 'command_receipt')
  assert.equal(events[9]?.kind, 'command_receipt')
  if (events[8]?.kind === 'command_receipt' && events[9]?.kind === 'command_receipt') {
    assert.equal(events[8].commandCategory, 'query')
    assert.equal(events[8].commandArgs, undefined)
    assert.equal(events[9].commandCategory, 'query')
  }

  // Exhaustive command category checks
  for (const mut of ['compact', '/clear', 'model', 'permission', 'plan', 'rewind', 'mode']) {
    assert.equal(classifyMetisCommandCategory(mut), 'mutation', `expected ${mut} -> mutation`)
  }
  for (const qry of ['status', '/help', 'usage', 'artifact']) {
    assert.equal(classifyMetisCommandCategory(qry), 'query', `expected ${qry} -> query`)
  }
})

test('classifyMetisToolKind recognizes skill tools as canonical skill kind', () => {
  for (const name of [
    'skill',
    'load_skill',
    'use_skill',
    'read_skill',
    'activate_skill',
    'default_api:invoke_skill',
  ]) {
    assert.equal(classifyMetisToolKind({ name }), 'skill', `expected ${name} -> skill`)
  }
  assert.equal(classifyMetisToolKind({ name: 'custom', rawKind: 'skill' }), 'skill')
})

test('buildMetisToolViewPayload covers all 10 tool kinds with ANSI preservation and 16 KB tail vs 500-char lift', () => {
  // 1. read: strips line-number prefixes into metadata, preserves clean code up to 12 KB
  const bigReadLines = Array.from({ length: 400 }, (_, i) => `${i + 1}: const line${i + 1} = ${i + 1} // padding-value-for-length`).join('\n')
  const readPayload = buildMetisToolViewPayload({
    name: 'read_file',
    toolKind: 'read',
    status: 'done',
    structuredInput: { path: 'src/demo.ts' },
    textContent: `Showing lines 1-400 of 1200\n${bigReadLines}`,
  })
  assert.ok(readPayload && readPayload.kind === 'read')
  assert.equal(readPayload.path, 'src/demo.ts')
  assert.equal(readPayload.startLine, 1)
  assert.equal(readPayload.endLine, 400)
  assert.equal(readPayload.totalLines, 1200)
  assert.equal(readPayload.language, 'typescript')
  assert.equal(readPayload.content.startsWith('const line1 = 1'), true)
  assert.equal(readPayload.content.length, 12 * 1024)
  assert.equal(readPayload.truncated, true)

  // 2. search: parses grep/ripgrep path:line:text into grouped matches with totals & caps
  const grepLines = [
    'src/a.ts:10:const alpha = 1',
    'src/a.ts:24:return alpha + 1',
    'src/b.ts:5:export { alpha }',
  ].join('\n')
  const searchPayload = buildMetisToolViewPayload({
    name: 'grep_search',
    toolKind: 'search',
    status: 'done',
    structuredInput: { query: 'alpha', path: 'src' },
    textContent: grepLines,
  })
  assert.deepEqual(searchPayload, {
    kind: 'search',
    query: 'alpha',
    scope: 'src',
    totalMatches: 3,
    totalFiles: 2,
    groups: [
      {
        path: 'src/a.ts',
        matches: [
          { line: 10, text: 'const alpha = 1' },
          { line: 24, text: 'return alpha + 1' },
        ],
      },
      {
        path: 'src/b.ts',
        matches: [{ line: 5, text: 'export { alpha }' }],
      },
    ],
  })

  // 3. edit: preserves up to 16 KB + hunk start line numbers
  const largeUnified = `@@ -12,2 +14,3 @@\n-old\n+${'z'.repeat(10_000)}\n+new2`
  const editPayload = buildMetisToolViewPayload({
    name: 'apply_patch',
    toolKind: 'edit',
    status: 'done',
    structuredInput: { path: 'src/edit.ts', patch: largeUnified },
  })
  assert.ok(editPayload && editPayload.kind === 'edit')
  assert.equal(editPayload.path, 'src/edit.ts')
  assert.equal(editPayload.oldStartLine, 12)
  assert.equal(editPayload.newStartLine, 14)
  assert.equal(editPayload.added, 2)
  assert.equal(editPayload.removed, 1)
  assert.equal(editPayload.unified?.length, largeUnified.length)
  assert.equal(editPayload.truncated, undefined)

  // 4. delete_move
  const movePayload = buildMetisToolViewPayload({
    name: 'move_file',
    toolKind: 'move',
    status: 'done',
    structuredInput: { from: 'src/old.ts', to: 'src/new.ts' },
  })
  assert.deepEqual(movePayload, {
    kind: 'delete_move',
    operation: 'move',
    entries: [{ path: 'src/old.ts', targetPath: 'src/new.ts' }],
  })

  // 5. execute: preserves ANSI SGR color codes and keeps 16 KB TAIL on overflow
  const ansiFooter = '\u001b[32m✓ 42 tests passed\u001b[0m\n'
  const bigTerminalOut = `${'log line\n'.repeat(2_500)}${ansiFooter}`
  const execPayload = buildMetisToolViewPayload({
    name: 'bash',
    toolKind: 'execute',
    status: 'done',
    command: 'corepack pnpm test',
    structuredInput: { command: 'corepack pnpm test', cwd: '/workspace/metis' },
    textContent: bigTerminalOut,
    exitCode: 0,
  })
  assert.ok(execPayload && execPayload.kind === 'execute')
  assert.equal(execPayload.command, 'corepack pnpm test')
  assert.equal(execPayload.cwd, '/workspace/metis')
  assert.equal(execPayload.exitCode, 0)
  assert.equal(execPayload.truncated, true)
  assert.equal(execPayload.combined?.length, 16 * 1024)
  assert.equal(execPayload.combined?.endsWith(ansiFooter), true)

  // 6. todo: parses update_steps / todos arrays
  const todoPayload = buildMetisToolViewPayload({
    name: 'update_steps',
    toolKind: 'todo',
    status: 'done',
    structuredInput: {
      steps: [
        { title: 'Build protocol', status: 'done', priority: 'high' },
        { title: 'Wire streaming', status: 'in_progress' },
        { title: 'Run CI', status: 'pending' },
      ],
    },
  })
  assert.deepEqual(todoPayload, {
    kind: 'todo',
    items: [
      { content: 'Build protocol', status: 'completed', priority: 'high' },
      { content: 'Wire streaming', status: 'in_progress' },
      { content: 'Run CI', status: 'pending' },
    ],
  })

  // 7. ask_user: merges questions + options from input with user answers from output
  const askPayload = buildMetisToolViewPayload({
    name: 'ask_question',
    toolKind: 'ask_user',
    status: 'done',
    structuredInput: {
      questions: [
        { question: 'Which environment?', options: ['dev', 'prod'] },
        { question: 'Run migrations?', options: ['yes', 'no'] },
      ],
    },
    rawOutput: { answers: { 'Which environment?': 'dev', '1': 'yes' } },
  })
  assert.deepEqual(askPayload, {
    kind: 'ask_user',
    questions: [
      { question: 'Which environment?', options: ['dev', 'prod'], answer: 'dev' },
      { question: 'Run migrations?', options: ['yes', 'no'], answer: 'yes' },
    ],
  })

  // 8. web: search results + fetch markdown
  const webSearchPayload = buildMetisToolViewPayload({
    name: 'search_web',
    toolKind: 'fetch',
    status: 'done',
    structuredInput: { query: 'ACP terminal protocol' },
    rawOutput: {
      results: [
        {
          title: 'ACP Spec',
          url: 'https://agentclientprotocol.com/spec',
          snippet: 'Terminal requests specification',
        },
      ],
    },
  })
  assert.deepEqual(webSearchPayload, {
    kind: 'web',
    mode: 'search',
    query: 'ACP terminal protocol',
    results: [
      {
        title: 'ACP Spec',
        url: 'https://agentclientprotocol.com/spec',
        domain: 'agentclientprotocol.com',
        snippet: 'Terminal requests specification',
      },
    ],
  })

  const webFetchPayload = buildMetisToolViewPayload({
    name: 'web_fetch',
    toolKind: 'fetch',
    status: 'done',
    structuredInput: { url: 'https://example.com/guide' },
    textContent: `# Guide\n${'x'.repeat(9_000)}`,
  })
  assert.ok(webFetchPayload && webFetchPayload.kind === 'web')
  assert.equal(webFetchPayload.mode, 'fetch')
  assert.equal(webFetchPayload.url, 'https://example.com/guide')
  assert.equal(webFetchPayload.markdown?.length, 8 * 1024)
  assert.equal(webFetchPayload.truncated, true)

  // 9. skill: metadata-only (strips 500 lines of raw SKILL.md body!)
  const hugeSkillMd = [
    '---',
    'name: ui-design',
    'description: Proportional UI/UX process for Metis surfaces',
    '---',
    ...Array.from({ length: 500 }, (_, i) => `Body instruction line ${i + 1}`),
  ].join('\n')
  const skillPayload = buildMetisToolViewPayload({
    name: 'load_skill',
    toolKind: 'skill',
    status: 'done',
    structuredInput: { path: '.agents/skills/ui-design/SKILL.md' },
    textContent: hugeSkillMd,
  })
  assert.deepEqual(skillPayload, {
    kind: 'skill',
    action: 'load',
    name: 'ui-design',
    path: '.agents/skills/ui-design/SKILL.md',
    description: 'Proportional UI/UX process for Metis surfaces',
  })

  // 10. mcp: server, tool, bounded args (<= 20 keys), resultText (<= 8 KB)
  const mcpArgs: Record<string, unknown> = {}
  for (let i = 0; i < 25; i += 1) mcpArgs[`arg${i}`] = `v${i}`
  const mcpPayload = buildMetisToolViewPayload({
    name: 'mcp__github__search_issues',
    toolKind: 'mcp',
    status: 'done',
    mcpServer: 'github',
    mcpTool: 'search_issues',
    structuredInput: mcpArgs,
    textContent: 'm'.repeat(9_000),
  })
  assert.ok(mcpPayload && mcpPayload.kind === 'mcp')
  assert.equal(mcpPayload.server, 'github')
  assert.equal(mcpPayload.tool, 'search_issues')
  assert.equal(Object.keys(mcpPayload.args ?? {}).length, 20)
  assert.equal(mcpPayload.resultText?.length, 8 * 1024)
  assert.equal(mcpPayload.truncated, true)
})

test('normalizeAcpEventsToMetis and normalizeDshEventsToMetis lift 500-char loss via outputTail + viewPayload', () => {
  const longTerminal = `${'line\n'.repeat(300)}\u001b[32mDONE\u001b[0m`
  assert.equal(longTerminal.length > 500, true)

  const acpEvents = normalizeAcpEventsToMetis('acp-sess-1', [
    {
      seq: 1,
      timestamp: 1000,
      event: {
        kind: 'tool_call',
        tool: {
          toolCallId: 'tc-run',
          name: 'bash',
          kind: 'execute',
          status: 'in_progress',
          streaming: true,
          rawInput: { command: 'pnpm test', cwd: '/repo' },
          textContent: longTerminal,
        },
      },
    },
  ])
  assert.equal(acpEvents.length, 1)
  const acpEv = acpEvents[0]
  assert.ok(acpEv && acpEv.kind === 'tool_call')
  assert.equal(acpEv.outputPreview?.length, 500)
  assert.equal(acpEv.outputTail, longTerminal)
  assert.equal(acpEv.streaming, true)
  assert.ok(acpEv.viewPayload && acpEv.viewPayload.kind === 'execute')
  assert.equal(acpEv.viewPayload.combined, longTerminal)

  // DSH paired tool/call + tool/result preserves input path for read viewPayload & lifts 500-char loss
  const bigCode = Array.from({ length: 80 }, (_, i) => `${i + 1}: export const n${i + 1} = ${i + 1}`).join('\n')
  const dshEvents = normalizeDshEventsToMetis('dsh-sess-1', [
    {
      type: 'tool/call',
      seq: 1,
      time: 2000,
      data: { callId: 'c-read', name: 'read_file', arguments: { path: 'src/big.ts' } },
    },
    {
      type: 'tool/result',
      seq: 2,
      time: 2001,
      data: {
        callId: 'c-read',
        content: [{ type: 'text', text: bigCode }],
      },
    },
  ])
  assert.equal(dshEvents.length, 2)
  const dshRes = dshEvents[1]
  assert.ok(dshRes && dshRes.kind === 'tool_call')
  assert.equal(dshRes.outputPreview?.length, 500)
  assert.equal(dshRes.outputTail, bigCode)
  assert.ok(dshRes.viewPayload && dshRes.viewPayload.kind === 'read')
  assert.equal(dshRes.viewPayload.path, 'src/big.ts')
  assert.equal(dshRes.viewPayload.startLine, 1)
  assert.equal(dshRes.viewPayload.endLine, 80)
  assert.equal(dshRes.viewPayload.language, 'typescript')
  assert.equal(dshRes.viewPayload.content.startsWith('export const n1 = 1'), true)
  assert.equal(dshRes.viewPayload.content.includes('export const n80 = 80'), true)
})

test('normalizeAcpEventsToMetis and normalizeDshEventsToMetis propagate brief, viewPayload.brief, and persistent startedAtMs', () => {
  const acpEvents = normalizeAcpEventsToMetis(
    'acp-agy-brief-1',
    [
      {
        seq: 1,
        timestampMs: 10_000,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'aaaaaaaa-0000-0000-0000-000000000001:tc-exec-1',
            name: 'run_command',
            title: 'Run protocol unit tests',
            status: 'in_progress',
            rawInput: { CommandLine: 'pnpm --filter @metis/protocol test', toolSummary: 'Run protocol unit tests' },
          },
        },
      },
      {
        seq: 2,
        timestampMs: 12_400,
        event: {
          kind: 'tool_call_update',
          tool: {
            toolCallId: 'aaaaaaaa-0000-0000-0000-000000000001:tc-exec-1',
            status: 'completed',
            exitCode: 0,
            textContent: 'all tests passed',
          },
        },
      },
    ],
    undefined,
    {
      driverId: 'agy',
      driverSessionId: 'aaaaaaaa-0000-0000-0000-000000000001',
    },
  )

  assert.equal(acpEvents.length, 2)
  const acpStart = acpEvents[0]
  const acpDone = acpEvents[1]
  assert.ok(acpStart && acpStart.kind === 'tool_call')
  assert.ok(acpDone && acpDone.kind === 'tool_call')
  assert.equal(acpStart.originChildSessionId, undefined)
  assert.equal(acpDone.originChildSessionId, undefined)
  assert.equal(acpStart.brief, 'Run protocol unit tests')
  assert.equal(acpDone.brief, 'Run protocol unit tests')
  assert.equal(acpStart.startedAtMs, 10_000)
  assert.equal(acpDone.startedAtMs, 10_000)
  assert.equal(acpDone.timestampMs, 12_400)
  assert.ok(acpDone.viewPayload && acpDone.viewPayload.kind === 'execute')
  assert.equal(acpDone.viewPayload.brief, 'Run protocol unit tests')
  assert.equal(acpDone.viewPayload.command, 'pnpm --filter @metis/protocol test')

  const dshEvents = normalizeDshEventsToMetis('dsh-brief-1', [
    {
      type: 'tool/call',
      seq: 1,
      time: 50_000,
      data: {
        callId: 'dsh-exec-1',
        name: 'bash',
        arguments: { command: 'git status -sb', description: 'Inspect git working tree' },
      },
    },
    {
      type: 'tool/result',
      seq: 2,
      time: 50_900,
      data: {
        callId: 'dsh-exec-1',
        content: [{ type: 'text', text: '## main' }],
        meta: { exitCode: 0, durationMs: 900 },
      },
    },
  ])

  assert.equal(dshEvents.length, 2)
  const dshStart = dshEvents[0]
  const dshDone = dshEvents[1]
  assert.ok(dshStart && dshStart.kind === 'tool_call')
  assert.ok(dshDone && dshDone.kind === 'tool_call')
  assert.equal(dshStart.brief, 'Inspect git working tree')
  assert.equal(dshDone.brief, 'Inspect git working tree')
  assert.equal(dshStart.startedAtMs, 50_000)
  assert.equal(dshDone.startedAtMs, 50_000)
  assert.equal(dshDone.timestampMs, 50_900)
  assert.ok(dshDone.viewPayload && dshDone.viewPayload.kind === 'execute')
  assert.equal(dshDone.viewPayload.brief, 'Inspect git working tree')
  assert.equal(dshDone.viewPayload.command, 'git status -sb')
})

test('normalizeAcpEventsToMetis normalizes call_mcp_tool, strips synthetic toolSummary from args, and preserves mcpSemanticKind across updates', () => {
  const events = normalizeAcpEventsToMetis(
    'acp-agy-mcp-1',
    [
      // 1. Lazy call_mcp_tool with ACP kind: 'execute' for metis-work/work_query (JSON output -> falls back to { kind: 'mcp' })
      {
        seq: 1,
        timestampMs: 1_000,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-work-query',
            name: 'call_mcp_tool',
            kind: 'execute',
            title: 'call_mcp_tool',
            status: 'in_progress',
            rawInput: {
              ServerName: 'metis-work',
              ToolName: 'work_query',
              Arguments: { op: 'list', status: 'open', toolSummary: 'inner ignored' },
              toolSummary: 'List open work items',
            },
          },
        },
      },
      {
        seq: 2,
        timestampMs: 1_200,
        event: {
          kind: 'tool_call_update',
          tool: {
            toolCallId: 'tc-work-query',
            kind: 'execute',
            status: 'completed',
            rawOutput: JSON.stringify({ items: [{ id: 'w-1', title: 'Ship Wave 2A' }] }),
          },
        },
      },
      // 2. Underscore-prefixed MCP tool with knownMcpServers disambiguation
      {
        seq: 3,
        timestampMs: 1_300,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-probe-echo',
            name: 'mcp_probe_mcp_echo',
            kind: 'other',
            status: 'completed',
            rawInput: { message: 'hello', toolSummary: 'Ping probe server' },
            textContent: 'hello',
          },
        },
      },
      // 3. MCP edit_file via call_mcp_tool -> rich edit viewPayload + diff preview + mcpSemanticKind: 'edit'
      {
        seq: 4,
        timestampMs: 1_400,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-mcp-edit',
            name: 'call_mcp_tool',
            kind: 'execute',
            status: 'completed',
            rawInput: {
              ServerName: 'fs',
              ToolName: 'edit_file',
              Arguments: {
                path: 'src/app.ts',
                old_string: 'const version = 1',
                new_string: 'const version = 2',
              },
              toolSummary: 'Bump version constant',
            },
            textContent: 'updated src/app.ts',
          },
        },
      },
      // 4. MCP read_file via call_mcp_tool -> rich read viewPayload across tool_call_update omitting rawInput
      {
        seq: 5,
        timestampMs: 1_500,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-mcp-read',
            name: 'call_mcp_tool',
            kind: 'execute',
            status: 'in_progress',
            rawInput: {
              ServerName: 'fs',
              ToolName: 'read_file',
              Arguments: { path: 'src/lib.ts' },
              toolSummary: 'Read src/lib.ts',
            },
          },
        },
      },
      {
        seq: 6,
        timestampMs: 1_600,
        event: {
          kind: 'tool_call_update',
          tool: {
            toolCallId: 'tc-mcp-read',
            status: 'completed',
            textContent: '1: export const ok = true\n',
          },
        },
      },
      // 5. Generic 3rd-party MCP tool github/search_issues -> stays cleanly on { kind: 'mcp' }
      {
        seq: 7,
        timestampMs: 1_700,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-gh-search',
            name: 'mcp__github__search_issues',
            kind: 'other',
            status: 'completed',
            rawInput: { q: 'is:open label:bug', toolSummary: 'Search bug issues' },
            textContent: JSON.stringify([{ number: 42, title: 'Fix edge case' }]),
          },
        },
      },
    ],
    () => 9999,
    { driverId: 'agy', knownMcpServers: ['probe_mcp'] },
  )

  assert.equal(events.length, 7)

  // 1a. work_query start
  const wqStart = events[0]
  assert.ok(wqStart && wqStart.kind === 'tool_call')
  assert.equal(wqStart.toolKind, 'mcp')
  assert.equal(wqStart.mcpServer, 'metis-work')
  assert.equal(wqStart.mcpTool, 'work_query')
  assert.equal(wqStart.mcpSemanticKind, 'read')
  assert.equal(wqStart.brief, 'List open work items')
  assert.ok(wqStart.viewPayload && wqStart.viewPayload.kind === 'mcp')
  assert.equal(wqStart.viewPayload.server, 'metis-work')
  assert.equal(wqStart.viewPayload.tool, 'work_query')
  assert.deepEqual(wqStart.viewPayload.args, { op: 'list', status: 'open' })

  // 1b. work_query update (omits rawInput & name, returns JSON -> stays on { kind: 'mcp' })
  const wqDone = events[1]
  assert.ok(wqDone && wqDone.kind === 'tool_call')
  assert.equal(wqDone.toolKind, 'mcp')
  assert.equal(wqDone.mcpServer, 'metis-work')
  assert.equal(wqDone.mcpTool, 'work_query')
  assert.equal(wqDone.mcpSemanticKind, 'read')
  assert.equal(wqDone.brief, 'List open work items')
  assert.ok(wqDone.viewPayload && wqDone.viewPayload.kind === 'mcp')
  assert.equal(wqDone.viewPayload.server, 'metis-work')
  assert.equal(wqDone.viewPayload.tool, 'work_query')
  assert.deepEqual(wqDone.viewPayload.args, { op: 'list', status: 'open' })
  assert.match(wqDone.viewPayload.resultText ?? '', /Ship Wave 2A/)

  // 2. mcp_probe_mcp_echo disambiguated via knownMcpServers
  const probeEv = events[2]
  assert.ok(probeEv && probeEv.kind === 'tool_call')
  assert.equal(probeEv.toolKind, 'mcp')
  assert.equal(probeEv.mcpServer, 'probe_mcp')
  assert.equal(probeEv.mcpTool, 'echo')
  assert.equal(probeEv.mcpSemanticKind, undefined)
  assert.equal(probeEv.brief, 'Ping probe server')
  assert.ok(probeEv.viewPayload && probeEv.viewPayload.kind === 'mcp')
  assert.equal(probeEv.viewPayload.server, 'probe_mcp')
  assert.equal(probeEv.viewPayload.tool, 'echo')
  assert.deepEqual(probeEv.viewPayload.args, { message: 'hello' })

  // 3. call_mcp_tool -> fs/edit_file emits semantic edit viewPayload + diff + locations
  const editEv = events[3]
  assert.ok(editEv && editEv.kind === 'tool_call')
  assert.equal(editEv.toolKind, 'mcp')
  assert.equal(editEv.mcpServer, 'fs')
  assert.equal(editEv.mcpTool, 'edit_file')
  assert.equal(editEv.mcpSemanticKind, 'edit')
  assert.equal(editEv.brief, 'Bump version constant')
  assert.deepEqual(editEv.locations, [{ path: 'src/app.ts' }])
  assert.deepEqual(editEv.diff, {
    path: 'src/app.ts',
    before: 'const version = 1',
    after: 'const version = 2',
    added: 1,
    removed: 1,
  })
  assert.deepEqual(editEv.viewPayload, {
    kind: 'edit',
    path: 'src/app.ts',
    before: 'const version = 1',
    after: 'const version = 2',
    added: 1,
    removed: 1,
  })

  // 4. call_mcp_tool -> fs/read_file falls back to mcp while running, promotes to semantic read once content arrives
  const readStart = events[4]
  assert.ok(readStart && readStart.kind === 'tool_call')
  assert.equal(readStart.toolKind, 'mcp')
  assert.equal(readStart.mcpSemanticKind, 'read')
  assert.ok(readStart.viewPayload && readStart.viewPayload.kind === 'mcp')

  const readDone = events[5]
  assert.ok(readDone && readDone.kind === 'tool_call')
  assert.equal(readDone.toolKind, 'mcp')
  assert.equal(readDone.mcpServer, 'fs')
  assert.equal(readDone.mcpTool, 'read_file')
  assert.equal(readDone.mcpSemanticKind, 'read')
  assert.equal(readDone.brief, 'Read src/lib.ts')
  assert.deepEqual(readDone.viewPayload, {
    kind: 'read',
    path: 'src/lib.ts',
    startLine: 1,
    endLine: 1,
    language: 'typescript',
    content: 'export const ok = true',
  })

  // 5. github/search_issues remains on clean { kind: 'mcp' } without toolSummary in args
  const ghEv = events[6]
  assert.ok(ghEv && ghEv.kind === 'tool_call')
  assert.equal(ghEv.toolKind, 'mcp')
  assert.equal(ghEv.mcpServer, 'github')
  assert.equal(ghEv.mcpTool, 'search_issues')
  assert.equal(ghEv.mcpSemanticKind, undefined)
  assert.equal(ghEv.brief, 'Search bug issues')
  assert.ok(ghEv.viewPayload && ghEv.viewPayload.kind === 'mcp')
  assert.equal(ghEv.viewPayload.server, 'github')
  assert.equal(ghEv.viewPayload.tool, 'search_issues')
  assert.deepEqual(ghEv.viewPayload.args, { q: 'is:open label:bug' })
})

test('buildMetisToolViewPayload strips synthetic keys before 20-key cap and applies MCP semantic richness gate', () => {
  const argsWithSynthetic: Record<string, unknown> = {
    toolSummary: 'Summary should be stripped',
    ToolSummary: 'Upper summary stripped',
    tool_summary: 'Snake summary stripped',
  }
  for (let i = 0; i < 20; i += 1) {
    argsWithSynthetic[`k${i}`] = `v${i}`
  }
  const mcpPayload = buildMetisToolViewPayload({
    name: 'mcp__github__search_issues',
    toolKind: 'mcp',
    status: 'done',
    mcpServer: 'github',
    mcpTool: 'search_issues',
    structuredInput: argsWithSynthetic,
  })
  assert.ok(mcpPayload && mcpPayload.kind === 'mcp')
  assert.equal(Object.keys(mcpPayload.args ?? {}).length, 20)
  assert.equal('toolSummary' in (mcpPayload.args ?? {}), false)
  assert.equal('ToolSummary' in (mcpPayload.args ?? {}), false)
  assert.equal('tool_summary' in (mcpPayload.args ?? {}), false)

  // Rich MCP write_file promotes to edit viewPayload
  const mcpWrite = buildMetisToolViewPayload({
    name: 'mcp__fs__write_file',
    toolKind: 'mcp',
    status: 'done',
    mcpServer: 'fs',
    mcpTool: 'write_file',
    mcpSemanticKind: 'edit',
    structuredInput: { path: 'src/new.ts', content: 'export const a = 1\n' },
  })
  assert.deepEqual(mcpWrite, {
    kind: 'edit',
    path: 'src/new.ts',
    oldStartLine: 1,
    newStartLine: 1,
    added: 1,
    removed: 0,
    after: 'export const a = 1\n',
  })

  // MCP work_query with JSON output (no file path/content) fails read gate -> clean { kind: 'mcp' }
  const workQueryPayload = buildMetisToolViewPayload({
    name: 'mcp__metis-work__work_query',
    toolKind: 'mcp',
    status: 'done',
    mcpServer: 'metis-work',
    mcpTool: 'work_query',
    mcpSemanticKind: 'read',
    structuredInput: { op: 'list' },
    textContent: '{"works":[]}',
  })
  assert.deepEqual(workQueryPayload, {
    kind: 'mcp',
    server: 'metis-work',
    tool: 'work_query',
    args: { op: 'list' },
    resultText: '{"works":[]}',
  })

  // MCP execute tool without actual command fails execute gate -> clean { kind: 'mcp' }
  const emptyExecMcp = buildMetisToolViewPayload({
    name: 'mcp__shell__run_command',
    toolKind: 'mcp',
    status: 'done',
    mcpServer: 'shell',
    mcpTool: 'run_command',
    mcpSemanticKind: 'execute',
    structuredInput: { profile: 'default' },
  })
  assert.deepEqual(emptyExecMcp, {
    kind: 'mcp',
    server: 'shell',
    tool: 'run_command',
    args: { profile: 'default' },
  })
})

test('normalizeDshEventsToMetis and host-runtime pass knownMcpServers to disambiguate MCP tool calls', async () => {
  // Direct normalizeDshEventsToMetis with call_mcp_tool + mcp_probe_mcp_echo
  const dshDirect = normalizeDshEventsToMetis(
    'dsh-mcp-1',
    [
      {
        type: 'tool/call',
        seq: 1,
        time: 4_000,
        data: {
          callId: 'c-lazy-read',
          name: 'call_mcp_tool',
          arguments: {
            ServerName: 'fs',
            ToolName: 'read_file',
            Arguments: { path: 'README.md' },
            toolSummary: 'Read README',
          },
        },
      },
      {
        type: 'tool/result',
        seq: 2,
        time: 4_100,
        data: {
          callId: 'c-lazy-read',
          content: [{ type: 'text', text: '# Metis\n' }],
        },
      },
      {
        type: 'tool/call',
        seq: 3,
        time: 4_200,
        data: {
          callId: 'c-probe',
          name: 'mcp_probe_mcp_echo',
          arguments: { text: 'ping' },
        },
      },
    ],
    { knownMcpServers: ['probe_mcp'] },
  )

  assert.equal(dshDirect.length, 3)
  const readRes = dshDirect[1]
  assert.ok(readRes && readRes.kind === 'tool_call')
  assert.equal(readRes.toolKind, 'mcp')
  assert.equal(readRes.mcpServer, 'fs')
  assert.equal(readRes.mcpTool, 'read_file')
  assert.equal(readRes.mcpSemanticKind, 'read')
  assert.equal(readRes.brief, 'Read README')
  assert.deepEqual(readRes.viewPayload, {
    kind: 'read',
    path: 'README.md',
    language: 'markdown',
    content: '# Metis\n',
  })

  const dshProbe = dshDirect[2]
  assert.ok(dshProbe && dshProbe.kind === 'tool_call')
  assert.equal(dshProbe.toolKind, 'mcp')
  assert.equal(dshProbe.mcpServer, 'probe_mcp')
  assert.equal(dshProbe.mcpTool, 'echo')

  // Host runtime plumbing: ACP session.mcpServerNames + DSH mcpCatalogProvider -> knownMcpServers
  const acpSession: AcpSessionViewLike = {
    sessionId: 'acp-agy-known-1',
    driverId: 'agy',
    lastActivityMs: 5_000,
    permissionMode: 'default',
    availableCommands: [],
    mcpServerNames: ['probe_mcp'],
    lastSeq: 1,
  }
  const acpService: AcpEngineServiceLike = {
    hasSession: (id) => id === acpSession.sessionId,
    getSessionSummary: (id) => (id === acpSession.sessionId ? acpSession : undefined),
    listSessions: () => [acpSession],
    setPermissionMode: async () => {},
    startPromptAsync: () => ({ accepted: true }),
    getSessionEvents: () => ({
      session: acpSession,
      events: [
        {
          seq: 1,
          timestamp: 5_001,
          event: {
            kind: 'tool_call',
            tool: {
              toolCallId: 'tc-1',
              name: 'mcp_probe_mcp_echo',
              status: 'completed',
              rawInput: { msg: 'ok' },
            },
          },
        },
      ],
    }),
  }
  const dshCtx: DshHostContextLike = {
    sessionController: {
      events: async () => ({
        records: [
          {
            type: 'tool/call',
            seq: 1,
            time: 6_000,
            data: { callId: 'dc-1', name: 'mcp_probe_mcp_echo', arguments: { msg: 'ok' } },
          },
        ],
        hasMore: false,
        cursor: 1,
      }),
    },
  }
  const catalogProvider = {
    async listSanitizedServers() {
      return [{ name: 'probe_mcp', transport: 'stdio' as const, enabled: true }]
    },
    async resolveServerSpecs() {
      return []
    },
  }
  const hostRuntime = new MetisHostRuntime([
    createAcpEngineRuntime(acpService),
    createDshEngineRuntime(dshCtx, { mcpCatalogProvider: catalogProvider }),
  ])

  const acpEventsRes = await hostRuntime.getSessionEvents({ sessionId: acpSession.sessionId })
  const acpTool = acpEventsRes.events[0]
  assert.ok(acpTool && acpTool.kind === 'tool_call')
  assert.equal(acpTool.mcpServer, 'probe_mcp')
  assert.equal(acpTool.mcpTool, 'echo')

  const dshEventsRes = await hostRuntime.getSessionEvents({ sessionId: 'dsh-known-1' })
  const dshTool = dshEventsRes.events[0]
  assert.ok(dshTool && dshTool.kind === 'tool_call')
  assert.equal(dshTool.mcpServer, 'probe_mcp')
  assert.equal(dshTool.mcpTool, 'echo')
})

test('zero-arg call_mcp_tool never leaks wrapper, ACP tool_call_update omitting Arguments preserves priorCtx, and eager MCP strips toolSummary from inputPreview', () => {
  // 1. ACP: zero-arg call_mcp_tool, lazy update omitting Arguments, and eager MCP with toolSummary
  const acpEvents = normalizeAcpEventsToMetis(
    'acp-mcp-edge-1',
    [
      // Zero-arg call_mcp_tool without Arguments (only ServerName, ToolName, toolSummary)
      {
        seq: 1,
        timestampMs: 1_000,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-zero-arg',
            name: 'call_mcp_tool',
            kind: 'execute',
            status: 'completed',
            rawInput: {
              ServerName: 'metis-probe',
              ToolName: 'probe_ping',
              toolSummary: 'Ping probe service',
            },
            textContent: 'pong',
          },
        },
      },
      // Lazy call_mcp_tool start with Arguments, followed by tool_call_update repeating wrapper WITHOUT Arguments
      {
        seq: 2,
        timestampMs: 1_100,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-update-omit-args',
            name: 'call_mcp_tool',
            kind: 'execute',
            status: 'in_progress',
            rawInput: {
              ServerName: 'metis-work',
              ToolName: 'work_query',
              Arguments: { op: 'list', status: 'open' },
              toolSummary: 'List open work',
            },
          },
        },
      },
      {
        seq: 3,
        timestampMs: 1_200,
        event: {
          kind: 'tool_call_update',
          tool: {
            toolCallId: 'tc-update-omit-args',
            name: 'call_mcp_tool',
            status: 'completed',
            rawInput: {
              ServerName: 'metis-work',
              ToolName: 'work_query',
            },
            textContent: '{"items":[]}',
          },
        },
      },
      // Eager MCP tool with toolSummary -> brief keeps toolSummary, inputPreview omits toolSummary
      {
        seq: 4,
        timestampMs: 1_300,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-eager-summary',
            name: 'mcp_probe_mcp_echo',
            kind: 'execute',
            status: 'completed',
            rawInput: {
              message: 'hello',
              toolSummary: 'Echo greeting',
            },
            textContent: 'hello',
          },
        },
      },
      // Eager MCP tool whose ONLY input key is toolSummary -> brief preserved, inputPreview undefined
      {
        seq: 5,
        timestampMs: 1_400,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-eager-only-summary',
            name: 'mcp_probe_mcp_ping',
            kind: 'execute',
            status: 'completed',
            rawInput: {
              toolSummary: 'Ping only',
            },
            textContent: 'ok',
          },
        },
      },
    ],
    () => 9999,
    { driverId: 'agy', knownMcpServers: ['probe_mcp', 'metis-probe'] },
  )

  assert.equal(acpEvents.length, 5)

  const zeroArg = acpEvents[0]
  assert.ok(zeroArg && zeroArg.kind === 'tool_call')
  assert.equal(zeroArg.toolKind, 'mcp')
  assert.equal(zeroArg.mcpServer, 'metis-probe')
  assert.equal(zeroArg.mcpTool, 'probe_ping')
  assert.equal(zeroArg.brief, 'Ping probe service')
  assert.equal(zeroArg.inputPreview, undefined)
  assert.deepEqual(zeroArg.viewPayload, {
    kind: 'mcp',
    server: 'metis-probe',
    tool: 'probe_ping',
    resultText: 'pong',
  })

  const updateOmitArgs = acpEvents[2]
  assert.ok(updateOmitArgs && updateOmitArgs.kind === 'tool_call')
  assert.equal(updateOmitArgs.mcpServer, 'metis-work')
  assert.equal(updateOmitArgs.mcpTool, 'work_query')
  assert.equal(updateOmitArgs.inputPreview, undefined)
  assert.deepEqual(updateOmitArgs.viewPayload, {
    kind: 'mcp',
    server: 'metis-work',
    tool: 'work_query',
    args: { op: 'list', status: 'open' },
    resultText: '{"items":[]}',
  })

  const eagerSummary = acpEvents[3]
  assert.ok(eagerSummary && eagerSummary.kind === 'tool_call')
  assert.equal(eagerSummary.mcpServer, 'probe_mcp')
  assert.equal(eagerSummary.mcpTool, 'echo')
  assert.equal(eagerSummary.mcpSemanticKind, undefined)
  assert.equal(eagerSummary.brief, 'Echo greeting')
  assert.equal(eagerSummary.inputPreview, '{"message":"hello"}')
  assert.deepEqual(eagerSummary.viewPayload, {
    kind: 'mcp',
    server: 'probe_mcp',
    tool: 'echo',
    args: { message: 'hello' },
    resultText: 'hello',
  })

  const eagerOnlySummary = acpEvents[4]
  assert.ok(eagerOnlySummary && eagerOnlySummary.kind === 'tool_call')
  assert.equal(eagerOnlySummary.brief, 'Ping only')
  assert.equal(eagerOnlySummary.inputPreview, undefined)
  assert.deepEqual(eagerOnlySummary.viewPayload, {
    kind: 'mcp',
    server: 'probe_mcp',
    tool: 'ping',
    resultText: 'ok',
  })

  // 2. DSH: both assistant/message toolCalls and tool/call enforce the same guarantees
  const dshEvents = normalizeDshEventsToMetis(
    'dsh-mcp-edge-1',
    [
      {
        type: 'assistant/message',
        seq: 1,
        time: 2_000,
        data: {
          message: {
            id: 'a-1',
            content: [
              {
                type: 'tool-call',
                id: 'asst-zero-arg',
                name: 'call_mcp_tool',
                arguments: {
                  ServerName: 'metis-probe',
                  ToolName: 'probe_ping',
                  toolSummary: 'Ping from assistant block',
                },
              },
              {
                type: 'tool-call',
                id: 'asst-eager',
                name: 'mcp_probe_mcp_echo',
                arguments: {
                  message: 'hi',
                  toolSummary: 'Echo from assistant block',
                },
              },
            ],
          },
        },
      },
      {
        type: 'tool/call',
        seq: 2,
        time: 2_100,
        data: {
          callId: 'tc-dsh-zero-arg',
          name: 'call_mcp_tool',
          arguments: {
            ServerName: 'metis-probe',
            ToolName: 'probe_ping',
            toolSummary: 'Ping from tool/call',
          },
        },
      },
      {
        type: 'tool/call',
        seq: 3,
        time: 2_200,
        data: {
          callId: 'tc-dsh-eager',
          name: 'mcp_probe_mcp_echo',
          arguments: {
            message: 'yo',
            toolSummary: 'Echo from tool/call',
          },
        },
      },
    ],
    { knownMcpServers: ['probe_mcp', 'metis-probe'] },
  )

  const byCallId = new Map(
    dshEvents
      .filter((e): e is Extract<typeof e, { kind: 'tool_call' }> => e.kind === 'tool_call')
      .map((e) => [e.callId, e]),
  )

  const asstZero = byCallId.get('asst-zero-arg')
  assert.ok(asstZero)
  assert.equal(asstZero.brief, 'Ping from assistant block')
  assert.equal(asstZero.inputPreview, undefined)
  assert.deepEqual(asstZero.viewPayload, {
    kind: 'mcp',
    server: 'metis-probe',
    tool: 'probe_ping',
  })

  const asstEager = byCallId.get('asst-eager')
  assert.ok(asstEager)
  assert.equal(asstEager.brief, 'Echo from assistant block')
  assert.equal(asstEager.inputPreview, '{"message":"hi"}')
  assert.deepEqual(asstEager.viewPayload, {
    kind: 'mcp',
    server: 'probe_mcp',
    tool: 'echo',
    args: { message: 'hi' },
  })

  const dshZero = byCallId.get('tc-dsh-zero-arg')
  assert.ok(dshZero)
  assert.equal(dshZero.brief, 'Ping from tool/call')
  assert.equal(dshZero.inputPreview, undefined)
  assert.deepEqual(dshZero.viewPayload, {
    kind: 'mcp',
    server: 'metis-probe',
    tool: 'probe_ping',
  })

  const dshEager = byCallId.get('tc-dsh-eager')
  assert.ok(dshEager)
  assert.equal(dshEager.brief, 'Echo from tool/call')
  assert.equal(dshEager.inputPreview, '{"message":"yo"}')
  assert.deepEqual(dshEager.viewPayload, {
    kind: 'mcp',
    server: 'probe_mcp',
    tool: 'echo',
    args: { message: 'yo' },
  })
})

test('normalizeAcpEventsToMetis normalizes AGY hashed built-in MCP tool names only for driverId=agy', () => {
  const rawEvents = [
    {
      seq: 1,
      timestamp: 1000,
      event: {
        kind: 'tool_call',
        sessionId: 'drv-1',
        tool: {
          toolCallId: 'tc-agents',
          name: 'mcp_metis-agents_f40692af_agent_status',
          title: 'Run mcp_metis-agents_f40692af_agent_status',
          kind: 'other',
          status: 'completed',
          rawInput: { include_completed: true, toolSummary: 'Check child status' },
          textContent: '{"children":[],"total":0}',
        },
      },
    },
    {
      seq: 2,
      timestamp: 1001,
      event: {
        kind: 'tool_call',
        sessionId: 'drv-1',
        tool: {
          toolCallId: 'tc-search',
          name: 'mcp_metis-search_fe50b861_search_files',
          title: 'Run mcp_metis-search_fe50b861_search_files',
          kind: 'other',
          status: 'completed',
          rawInput: { pattern: 'docs/**/*.md', path: '/workspace', toolSummary: 'List docs' },
          textContent: '{"query":"docs/**/*.md","scope":"/workspace","files":["docs/a.md"]}',
        },
      },
    },
  ]

  const agyEvents = normalizeAcpEventsToMetis('acp-agy-1', rawEvents, () => 2000, {
    driverId: 'agy',
  })
  assert.equal(agyEvents.length, 2)
  assert.ok(agyEvents[0]?.kind === 'tool_call')
  assert.equal(agyEvents[0].mcpServer, 'metis-agents')
  assert.equal(agyEvents[0].mcpTool, 'agent_status')
  assert.equal(agyEvents[0].mcpSemanticKind, 'subagent')
  assert.ok(agyEvents[1]?.kind === 'tool_call')
  assert.equal(agyEvents[1].mcpServer, 'metis-search')
  assert.equal(agyEvents[1].mcpTool, 'search_files')
  assert.equal(agyEvents[1].mcpSemanticKind, 'search')

  const otherEvents = normalizeAcpEventsToMetis('acp-codex-1', rawEvents, () => 2000, {
    driverId: 'codex',
  })
  assert.ok(otherEvents[0]?.kind === 'tool_call')
  assert.equal(otherEvents[0].mcpServer, 'metis-agents')
  assert.equal(otherEvents[0].mcpTool, 'f40692af_agent_status')
  assert.ok(otherEvents[1]?.kind === 'tool_call')
  assert.equal(otherEvents[1].mcpServer, 'metis-search')
  assert.equal(otherEvents[1].mcpTool, 'fe50b861_search_files')
})

test('normalizeDshEventsToMetis maps standalone and piggybacked METIS_CHILD_NOTIFICATION reminders to system_notice with subagentRole=system', () => {
  const standaloneRaw = [
    {
      seq: 1,
      timestamp: 1000,
      type: 'user/message',
      data: {
        message: {
          id: 'u-wakeup',
          content: [
            {
              type: 'text',
              text: '<system-reminder>\n<METIS_CHILD_NOTIFICATION count="1">\n1. child_session_id: child-1 | role: reviewer | status: completed\n</METIS_CHILD_NOTIFICATION>\n</system-reminder>',
            },
          ],
        },
      },
    },
    {
      seq: 2,
      timestamp: 2000,
      type: 'user/message',
      data: {
        message: {
          id: 'u-piggyback',
          content: [
            {
              type: 'text',
              text: '<system-reminder>\n<METIS_CHILD_NOTIFICATION count="1" mode="piggyback">\n1. child_session_id: child-2 | role: worker | status: completed\n</METIS_CHILD_NOTIFICATION>\n</system-reminder>',
            },
            {
              type: 'text',
              text: '继续推进下一步',
            },
          ],
        },
      },
    },
  ]

  const events = normalizeDshEventsToMetis('dsh-sess-1', standaloneRaw)
  assert.equal(events.length, 3)

  // Standalone wakeup -> single system_notice (no user_message)
  assert.equal(events[0]?.kind, 'system_notice')
  if (events[0]?.kind === 'system_notice') {
    assert.equal(events[0].label, 'system')
    assert.equal(events[0].subagentRole, 'system')
    assert.match(events[0].detail ?? '', /child-1/)
    assert.equal(events[0].detail?.includes('<METIS_CHILD_NOTIFICATION'), false)
  }

  // Piggyback -> system_notice + clean user_message
  assert.equal(events[1]?.kind, 'system_notice')
  if (events[1]?.kind === 'system_notice') {
    assert.equal(events[1].label, 'system')
    assert.equal(events[1].subagentRole, 'system')
    assert.match(events[1].detail ?? '', /child-2/)
  }
  assert.equal(events[2]?.kind, 'user_message')
  if (events[2]?.kind === 'user_message') {
    assert.equal(events[2].text, '继续推进下一步')
    assert.equal(events[2].text.includes('METIS_CHILD_NOTIFICATION'), false)
  }

  // Multi-block + case-insensitive <SYSTEM-REMINDER> preserves all blocks; non-envelope mention is NOT promoted to subagentRole='system'
  const edgeRaw = [
    {
      seq: 3,
      timestamp: 3000,
      type: 'user/message',
      data: {
        message: {
          id: 'u-multi',
          content: [
            {
              type: 'text',
              text: '<SYSTEM-REMINDER>\n<METIS_CHILD_NOTIFICATION count="1">\nblock-one\n</METIS_CHILD_NOTIFICATION>\n<METIS_CHILD_NOTIFICATION count="1">\nblock-two\n</METIS_CHILD_NOTIFICATION>\n</SYSTEM-REMINDER>',
            },
          ],
        },
      },
    },
    {
      seq: 4,
      timestamp: 4000,
      type: 'user/message',
      data: {
        message: {
          id: 'u-casual',
          content: [
            {
              type: 'text',
              text: '<system-reminder>See docs about <METIS_CHILD_NOTIFICATION> tags</system-reminder>',
            },
          ],
        },
      },
    },
  ]
  const edgeEvents = normalizeDshEventsToMetis('dsh-sess-1', edgeRaw)
  assert.equal(edgeEvents.length, 2)
  assert.equal(edgeEvents[0]?.kind, 'system_notice')
  if (edgeEvents[0]?.kind === 'system_notice') {
    assert.equal(edgeEvents[0].subagentRole, 'system')
    assert.match(edgeEvents[0].detail ?? '', /block-one/)
    assert.match(edgeEvents[0].detail ?? '', /block-two/)
  }
  assert.equal(edgeEvents[1]?.kind, 'system_notice')
  if (edgeEvents[1]?.kind === 'system_notice') {
    assert.equal(edgeEvents[1].subagentRole, undefined)
    assert.equal(edgeEvents[1].label, 'system-reminder')
  }
})

test('normalizeAcpEventsToMetis and normalizeDshEventsToMetis link metis-agents agent_spawn/agent_send to child_session_id while keeping agent_status/agent_cancel as mcp', () => {
  const acpRaw = [
    {
      seq: 1,
      timestamp: 10_000,
      event: {
        kind: 'tool_call',
        sessionId: 'drv-parent',
        tool: {
          toolCallId: 'tc-spawn-acp',
          name: 'mcp_metis-agents_f40692af_agent_spawn',
          title: 'Spawn explorer',
          kind: 'other',
          status: 'completed',
          rawInput: { role: 'explorer', title: 'Repo Map', prompt: 'Map repo' },
          textContent: JSON.stringify({
            child_session_id: 'ses-dsh-cross-engine-1',
            status: 'running',
          }),
        },
      },
    },
    {
      seq: 2,
      timestamp: 10_500,
      event: {
        kind: 'tool_call',
        sessionId: 'drv-parent',
        tool: {
          toolCallId: 'tc-send-lazy',
          name: 'call_mcp_tool',
          title: 'Follow-up child',
          kind: 'other',
          status: 'in_progress',
          rawInput: {
            ServerName: 'metis-agents',
            ToolName: 'agent_send',
            Arguments: {
              child_session_id: 'acp-agy-child-2',
              prompt: 'Check tests',
            },
          },
        },
      },
    },
    {
      seq: 3,
      timestamp: 11_000,
      event: {
        kind: 'tool_call',
        sessionId: 'drv-parent',
        tool: {
          toolCallId: 'tc-cancel',
          name: 'mcp_metis-agents_agent_cancel',
          title: 'Cancel child',
          kind: 'other',
          status: 'completed',
          rawInput: { child_session_id: 'acp-agy-child-2' },
          textContent: JSON.stringify({ child_session_id: 'acp-agy-child-2', cancelled: true }),
        },
      },
    },
    {
      seq: 4,
      timestamp: 11_200,
      event: {
        kind: 'subagent',
        sessionId: 'drv-parent',
        childSessionId: 'ses-dsh-cross-engine-1',
        source: 'metis-delegation',
        title: 'Repo Map',
        role: 'explorer',
        state: 'running',
        mode: 'continuable',
        canCancel: true,
        payload: {
          childMetisSessionId: 'ses-dsh-cross-engine-1',
          engine: 'dsh',
        },
      },
    },
  ]

  const acpEvents = normalizeAcpEventsToMetis('acp-agy-parent', acpRaw, () => 20_000, {
    driverId: 'agy',
  })
  assert.equal(acpEvents.length, 4)

  // 1. AGY hashed agent_spawn -> subagent with verbatim cross-engine DSH child_session_id (no acp-agy-sub- mangling)
  assert.equal(acpEvents[0]?.kind, 'tool_call')
  if (acpEvents[0]?.kind === 'tool_call') {
    assert.equal(acpEvents[0].toolKind, 'subagent')
    assert.equal(acpEvents[0].isSubagent, true)
    assert.equal(acpEvents[0].mcpServer, 'metis-agents')
    assert.equal(acpEvents[0].mcpTool, 'agent_spawn')
    assert.equal(acpEvents[0].delegatedChildSessionId, 'ses-dsh-cross-engine-1')
  }

  // 2. Lazy call_mcp_tool(metis-agents, agent_send) -> extracts child_session_id from rawInput immediately
  assert.equal(acpEvents[1]?.kind, 'tool_call')
  if (acpEvents[1]?.kind === 'tool_call') {
    assert.equal(acpEvents[1].toolKind, 'subagent')
    assert.equal(acpEvents[1].isSubagent, true)
    assert.equal(acpEvents[1].mcpServer, 'metis-agents')
    assert.equal(acpEvents[1].mcpTool, 'agent_send')
    assert.equal(acpEvents[1].delegatedChildSessionId, 'acp-agy-child-2')
  }

  // 3. agent_cancel -> stays toolKind='mcp' with mcpSemanticKind='subagent', never hijacks as delegation
  assert.equal(acpEvents[2]?.kind, 'tool_call')
  if (acpEvents[2]?.kind === 'tool_call') {
    assert.equal(acpEvents[2].toolKind, 'mcp')
    assert.equal(acpEvents[2].mcpSemanticKind, 'subagent')
    assert.equal(acpEvents[2].isSubagent, undefined)
    assert.equal(acpEvents[2].delegatedChildSessionId, undefined)
  }

  // 4. metis-delegation subagent event preserves exact cross-engine childSessionId
  assert.equal(acpEvents[3]?.kind, 'subagent')
  if (acpEvents[3]?.kind === 'subagent') {
    assert.equal(acpEvents[3].childSessionId, 'ses-dsh-cross-engine-1')
    assert.equal(acpEvents[3].state, 'running')
    assert.equal(acpEvents[3].subagentMode, 'continuable')
  }

  // DSH parent: tool/call (agent_send) & tool/result (agent_spawn) extract child_session_id
  const dshRaw = [
    {
      seq: 1,
      timestamp: 1_000,
      type: 'tool/call',
      data: {
        callId: 'dsh-tc-spawn',
        name: 'mcp_metis-agents_agent_spawn',
        input: { role: 'explorer', prompt: 'Inspect repo' },
      },
    },
    {
      seq: 2,
      timestamp: 1_500,
      type: 'tool/result',
      data: {
        callId: 'dsh-tc-spawn',
        name: 'mcp_metis-agents_agent_spawn',
        content: JSON.stringify({ child_session_id: 'acp-agy-child-99', status: 'running' }),
      },
    },
    {
      seq: 3,
      timestamp: 2_000,
      type: 'tool/call',
      data: {
        callId: 'dsh-tc-send',
        name: 'mcp_metis-agents_agent_send',
        input: { child_session_id: 'acp-agy-child-99', prompt: 'Next step' },
      },
    },
  ]
  const dshEvents = normalizeDshEventsToMetis('dsh-parent-1', dshRaw)
  assert.equal(dshEvents.length, 3)
  assert.equal(dshEvents[1]?.kind, 'tool_call')
  if (dshEvents[1]?.kind === 'tool_call') {
    assert.equal(dshEvents[1].delegatedChildSessionId, 'acp-agy-child-99')
    assert.equal(dshEvents[1].isSubagent, true)
  }
  assert.equal(dshEvents[2]?.kind, 'tool_call')
  if (dshEvents[2]?.kind === 'tool_call') {
    assert.equal(dshEvents[2].delegatedChildSessionId, 'acp-agy-child-99')
    assert.equal(dshEvents[2].isSubagent, true)
  }

  // P1 #2: incremental ACP tool_call_update omitting name preserves explicit cross-engine DSH delegatedChildSessionId verbatim
  const incrementalUpdate = normalizeAcpEventsToMetis(
    'acp-agy-parent',
    [
      {
        seq: 2,
        timestamp: 12_000,
        event: {
          kind: 'tool_call',
          sessionId: 'drv-parent',
          tool: {
            toolCallId: 'tc-spawn-acp',
            status: 'completed',
            isSubagentTool: true,
            delegatedChildSessionId: 'ses-dsh-child-42',
          },
        },
      },
    ],
    () => 20_000,
    { driverId: 'agy' },
  )
  assert.equal(incrementalUpdate.length, 1)
  assert.equal(incrementalUpdate[0]?.kind, 'tool_call')
  if (incrementalUpdate[0]?.kind === 'tool_call') {
    assert.equal(incrementalUpdate[0].delegatedChildSessionId, 'ses-dsh-child-42')
    assert.equal(incrementalUpdate[0].childSessionId, 'ses-dsh-child-42')
    assert.equal(incrementalUpdate[0].isSubagent, true)
  }

  // P2 #7: DSH lazy call_mcp_tool(metis-agents, agent_spawn) extracts child_session_id on tool/result
  const dshLazy = normalizeDshEventsToMetis('dsh-parent-lazy', [
    {
      seq: 1,
      timestamp: 1_000,
      type: 'tool/call',
      data: {
        callId: 'dsh-lazy-1',
        name: 'call_mcp_tool',
        input: {
          ServerName: 'metis-agents',
          ToolName: 'agent_spawn',
          Arguments: { role: 'explorer', prompt: 'Inspect' },
        },
      },
    },
    {
      seq: 2,
      timestamp: 1_500,
      type: 'tool/result',
      data: {
        callId: 'dsh-lazy-1',
        name: 'call_mcp_tool',
        content: JSON.stringify({ child_session_id: 'acp-agy-lazy-88', status: 'running' }),
      },
    },
    {
      seq: 3,
      timestamp: 2_000,
      type: 'tool/call',
      data: {
        callId: 'dsh-lazy-send',
        name: 'call_mcp_tool',
        input: {
          ServerName: 'metis-agents',
          ToolName: 'agent_send',
          Arguments: { child_session_id: 'acp-agy-lazy-88', prompt: 'More' },
        },
      },
    },
  ])
  assert.equal(dshLazy[1]?.kind, 'tool_call')
  if (dshLazy[1]?.kind === 'tool_call') {
    assert.equal(dshLazy[1].delegatedChildSessionId, 'acp-agy-lazy-88')
    assert.equal(dshLazy[1].isSubagent, true)
  }
  assert.equal(dshLazy[2]?.kind, 'tool_call')
  if (dshLazy[2]?.kind === 'tool_call') {
    assert.equal(dshLazy[2].delegatedChildSessionId, 'acp-agy-lazy-88')
    assert.equal(dshLazy[2].isSubagent, true)
  }
})

test('DshEngineRuntime.emitSubagentUpdate delivers incremental subagent updates via metaVersion without multi-consumer stealing', async () => {
  const { createDshEngineRuntime } = await import('../src/host-runtime.ts')
  const dshRuntime = createDshEngineRuntime({
    agents: {
      list: () => [],
      get: () => undefined,
    },
    sessionController: {
      list: async () => ({
        items: [
          {
            sessionId: 'dsh-p1',
            updatedAt: 5_000,
            running: true,
            cwd: '/repo',
            projections: {
              kind: 'cached',
              asOfSeq: 10,
              values: { title: 'Parent' },
            },
          },
        ],
      }),
      events: async () => ({
        records: [
          {
            type: 'event',
            event: {
              type: 'user/message',
              seq: 10,
              time: 5_000,
              data: { message: { id: 'u1', content: 'hi' } },
            },
          },
        ],
        cursor: 10,
        hasMore: false,
      }),
    },
  })

  // Initial poll from two independent UI clients (Client A & Client B)
  const initA = await dshRuntime.getSessionEvents({ sessionId: 'dsh-p1', sinceSeq: 0 })
  const initB = await dshRuntime.getSessionEvents({ sessionId: 'dsh-p1', sinceSeq: 0 })
  assert.equal(initA.lastSeq, 10)
  assert.ok(initA.metaVersion)
  assert.equal(initA.metaVersion, initB.metaVersion)

  // Emit delegated subagent update at seq 10
  dshRuntime.emitSubagentUpdate?.('dsh-p1', {
    childSessionId: 'acp-agy-child-5',
    title: 'Scout',
    roleId: 'explorer',
    subagentMode: 'one-shot',
    state: 'running',
    engine: 'acp:agy',
  })

  // Internal delegation read must NOT steal updates
  const internalPoll = await dshRuntime.getSessionEvents(
    { sessionId: 'dsh-p1', sinceSeq: 10 },
    undefined,
    { skipSyntheticSubagentConsume: true },
  )
  assert.equal(internalPoll.events.filter((e) => e.kind === 'subagent').length, 0)

  // Both Client A and Client B receive the update independently via their own metaVersion
  const nextA = await dshRuntime.getSessionEvents({
    sessionId: 'dsh-p1',
    sinceSeq: 10,
    metaVersion: initA.metaVersion,
  })
  const nextB = await dshRuntime.getSessionEvents({
    sessionId: 'dsh-p1',
    sinceSeq: 10,
    metaVersion: initB.metaVersion,
  })
  assert.equal(nextA.events.filter((e) => e.kind === 'subagent').length, 1)
  assert.equal(nextB.events.filter((e) => e.kind === 'subagent').length, 1)
  assert.notEqual(nextA.metaVersion, initA.metaVersion)

  // Follow-up poll with updated metaVersion receives 0 duplicate subagent events (no busy-spin)
  const quietA = await dshRuntime.getSessionEvents({
    sessionId: 'dsh-p1',
    sinceSeq: 10,
    metaVersion: nextA.metaVersion,
  })
  assert.equal(quietA.events.length, 0)
  assert.equal(quietA.metaVersion, nextA.metaVersion)
})

test('normalizeAcpEventsToMetis and normalizeDshEventsToMetis build structured kind=subagent viewPayloads for all metis-agents tools', () => {
  const longPrompt = `Goal:\nInspect subagent rendering across packages.\n\nContext:\n${'detail '.repeat(120).trim()}`
  const acpEvents = normalizeAcpEventsToMetis(
    'acp-agy-parent-view',
    [
      {
        seq: 1,
        timestamp: 1_000,
        event: {
          kind: 'tool_call',
          sessionId: 'drv-parent',
          tool: {
            toolCallId: 'tc-spawn',
            name: 'mcp_metis-agents_f40692af_agent_spawn',
            title: 'Spawn scout',
            kind: 'other',
            status: 'completed',
            rawInput: {
              role: 'explorer',
              title: 'Scout Rendering',
              mode: 'continuable',
              wait_ms: 45_000,
              prompt: longPrompt,
            },
            rawOutput: {
              content: [
                {
                  type: 'text',
                  text:
                    'Duration: 47s\n' +
                    JSON.stringify({
                      child_session_id: 'acp-agy-child-view-1',
                      role: 'explorer',
                      engine: 'acp:agy',
                      status: 'running',
                      mode: 'continuable',
                      elapsed_ms: 45_001,
                    }),
                },
              ],
            },
          },
        },
      },
      {
        seq: 2,
        timestamp: 2_000,
        event: {
          kind: 'tool_call',
          sessionId: 'drv-parent',
          tool: {
            toolCallId: 'tc-status-list',
            name: 'mcp_metis-agents_f40692af_agent_status',
            title: 'Check roster',
            kind: 'other',
            status: 'completed',
            rawInput: { include_completed: true },
            textContent: JSON.stringify({
              children: [
                {
                  child_session_id: 'acp-agy-child-view-1',
                  role: 'explorer',
                  engine: 'acp:agy',
                  state: 'idle',
                  status: 'completed',
                  mode: 'continuable',
                  title: 'Scout Rendering',
                },
              ],
              total: 1,
              truncated: false,
            }),
          },
        },
      },
      {
        seq: 3,
        timestamp: 3_000,
        event: {
          kind: 'tool_call',
          sessionId: 'drv-parent',
          tool: {
            toolCallId: 'tc-status-single',
            name: 'mcp_metis-agents_agent_status',
            title: 'Read reply',
            kind: 'other',
            status: 'completed',
            rawInput: { child_session_id: 'acp-agy-child-view-1', offset: 0, limit_bytes: 240 },
            textContent: JSON.stringify({
              child_session_id: 'acp-agy-child-view-1',
              role: 'explorer',
              engine: 'acp:agy',
              state: 'idle',
              status: 'completed',
              mode: 'continuable',
              title: 'Scout Rendering',
              reply: '### Summary\n- Ready',
              offset: 0,
              next_offset: 20,
              total_reply_bytes: 100,
              has_more: true,
              artifacts: [],
              truncated: true,
            }),
          },
        },
      },
      {
        seq: 4,
        timestamp: 4_000,
        event: {
          kind: 'tool_call',
          sessionId: 'drv-parent',
          tool: {
            toolCallId: 'tc-cancel',
            name: 'mcp_metis-agents_agent_cancel',
            title: 'Cancel child',
            kind: 'other',
            status: 'completed',
            rawInput: { child_session_id: 'acp-agy-child-view-1' },
            textContent: JSON.stringify({
              child_session_id: 'acp-agy-child-view-1',
              status: 'cancelled',
            }),
          },
        },
      },
    ],
    () => 5_000,
    { driverId: 'agy' },
  )

  assert.equal(acpEvents.length, 4)
  // 1. agent_spawn preserves full prompt (pre-500-char-truncation) & unwraps Duration + MCP content array
  assert.ok(acpEvents[0]?.kind === 'tool_call' && acpEvents[0].viewPayload?.kind === 'subagent')
  assert.equal(acpEvents[0].viewPayload.operation, 'spawn')
  assert.equal(acpEvents[0].viewPayload.prompt, longPrompt)
  assert.equal(acpEvents[0].viewPayload.childSessionId, 'acp-agy-child-view-1')
  assert.equal(acpEvents[0].viewPayload.elapsedMs, 45_001)
  assert.equal(acpEvents[0].viewPayload.reply, undefined)

  // 2. agent_status list stays toolKind='mcp' with structured kind='subagent' roster viewPayload
  assert.ok(acpEvents[1]?.kind === 'tool_call' && acpEvents[1].viewPayload?.kind === 'subagent')
  assert.equal(acpEvents[1].toolKind, 'mcp')
  assert.equal(acpEvents[1].mcpSemanticKind, 'subagent')
  assert.equal(acpEvents[1].viewPayload.operation, 'status')
  assert.equal(acpEvents[1].viewPayload.children?.length, 1)
  assert.equal(acpEvents[1].viewPayload.children?.[0]?.title, 'Scout Rendering')

  // 3. agent_status single extracts unescaped Markdown reply & pagination
  assert.ok(acpEvents[2]?.kind === 'tool_call' && acpEvents[2].viewPayload?.kind === 'subagent')
  assert.equal(acpEvents[2].viewPayload.reply, '### Summary\n- Ready')
  assert.equal(acpEvents[2].viewPayload.hasMore, true)
  assert.equal(acpEvents[2].viewPayload.totalReplyBytes, 100)

  // 4. agent_cancel builds structured cancel viewPayload
  assert.ok(acpEvents[3]?.kind === 'tool_call' && acpEvents[3].viewPayload?.kind === 'subagent')
  assert.equal(acpEvents[3].viewPayload.operation, 'cancel')
  assert.equal(acpEvents[3].viewPayload.childStatus, 'cancelled')

  // DSH: running agent_spawn immediately sets isSubagent=true + toolKind='subagent' + structured viewPayload
  const dshEvents = normalizeDshEventsToMetis('dsh-parent-view', [
    {
      seq: 1,
      timestamp: 1_000,
      type: 'tool/call',
      data: {
        callId: 'dsh-spawn-1',
        name: 'mcp_metis-agents_agent_spawn',
        input: { role: 'worker', title: 'Fix Card', prompt: 'Implement subagent card' },
      },
    },
    {
      seq: 2,
      timestamp: 2_000,
      type: 'tool/result',
      data: {
        callId: 'dsh-spawn-1',
        name: 'mcp_metis-agents_agent_spawn',
        content: JSON.stringify({
          child_session_id: 'ses-dsh-child-7',
          role: 'worker',
          engine: 'dsh',
          status: 'completed',
          mode: 'one_shot',
          reply: 'Fixed rendering.',
        }),
      },
    },
  ])
  assert.equal(dshEvents.length, 2)
  assert.ok(dshEvents[0]?.kind === 'tool_call' && dshEvents[0].viewPayload?.kind === 'subagent')
  assert.equal(dshEvents[0].isSubagent, true)
  assert.equal(dshEvents[0].toolKind, 'subagent')
  assert.equal(dshEvents[0].viewPayload.prompt, 'Implement subagent card')
  assert.ok(dshEvents[1]?.kind === 'tool_call' && dshEvents[1].viewPayload?.kind === 'subagent')
  assert.equal(dshEvents[1].viewPayload.prompt, 'Implement subagent card')
  assert.equal(dshEvents[1].viewPayload.reply, 'Fixed rendering.')
  assert.equal(dshEvents[1].viewPayload.childSessionId, 'ses-dsh-child-7')
})

test('built-in Metis MCP events strip redundant Run mcp_* titles and unwrap Duration/truncated envelopes', () => {
  const events = normalizeAcpEventsToMetis(
    'acp-agy-mcp-cleanup',
    [
      // 1. metis-search/search_files with AGY Duration + truncated JSON + Run mcp_* title
      {
        seq: 1,
        timestamp: 1_000,
        event: {
          kind: 'tool_call',
          sessionId: 'drv-mcp-cleanup',
          tool: {
            toolCallId: 'tc-search-files-1',
            name: 'mcp_metis-search_615bb563_search_files',
            title: 'Run mcp_metis-search_615bb563_search_files',
            kind: 'search',
            status: 'completed',
            rawInput: {
              pattern: '*.ts',
              path: 'packages/protocol',
              toolSummary: 'Run mcp_metis-search_615bb563_search_files',
            },
            rawOutput: [
              {
                type: 'text',
                text:
                  'Duration: 42ms\n' +
                  JSON.stringify({
                    pattern: '*.ts',
                    path: 'packages/protocol',
                    files: [
                      'packages/protocol/src/runtime.ts',
                      'packages/protocol/src/tool-metadata.ts',
                    ],
                    totalMatches: 18,
                    truncated: true,
                  }) +
                  '\n...[truncated]',
              },
            ],
          },
        },
      },
      // 2. metis-terminal/run_command with Duration + truncated JSON envelope
      {
        seq: 2,
        timestamp: 2_000,
        event: {
          kind: 'tool_call',
          sessionId: 'drv-mcp-cleanup',
          tool: {
            toolCallId: 'tc-term-run-1',
            name: 'mcp_metis-terminal_f40692af_run_command',
            title: 'Run mcp_metis-terminal_f40692af_run_command',
            kind: 'execute',
            status: 'completed',
            rawInput: { command: 'pnpm -v' },
            rawOutput: [
              {
                type: 'text',
                text:
                  'Duration: 15ms\n' +
                  JSON.stringify({
                    taskId: 't-pnpm',
                    status: 'completed',
                    command: 'pnpm -v',
                    cwd: '/repo/metis',
                    exitCode: 0,
                    output: '10.6.0\n',
                    truncated: false,
                  }) +
                  '\n...[truncated]',
              },
            ],
          },
        },
      },
      // 3. metis-config/config_propose extracts `summary` as clean brief and rejects Run mcp_* title
      {
        seq: 3,
        timestamp: 3_000,
        event: {
          kind: 'tool_call',
          sessionId: 'drv-mcp-cleanup',
          tool: {
            toolCallId: 'tc-cfg-propose-1',
            name: 'mcp_metis-config_15ad1173_config_propose',
            title: 'Run mcp_metis-config_15ad1173_config_propose',
            kind: 'other',
            status: 'completed',
            rawInput: {
              target: 'env',
              action: 'upsert',
              summary: '启用项目 direnv 支持',
              data: { direnv: { enabled: true } },
            },
            textContent: JSON.stringify({
              applied: true,
              target: 'env',
              action: 'upsert',
              targetLabel: 'env.json',
              summary: '启用项目 direnv 支持',
              diff: '--- a/env.json\n+++ b/env.json\n@@ -1 +1 @@\n-"enabled": false\n+"enabled": true\n',
            }),
          },
        },
      },
    ],
    () => 5_000,
    {
      driverId: 'agy',
      knownMcpServers: ['metis-search', 'metis-terminal', 'metis-config'],
    },
  )

  assert.equal(events.length, 3)

  const searchEv = events[0]
  assert.ok(searchEv?.kind === 'tool_call' && searchEv.viewPayload?.kind === 'search')
  assert.equal(searchEv.mcpServer, 'metis-search')
  assert.equal(searchEv.mcpTool, 'search_files')
  assert.equal(searchEv.brief, undefined)
  assert.equal(searchEv.viewPayload.groups.length, 2)
  assert.equal(searchEv.viewPayload.totalFiles, 18)
  assert.equal(searchEv.viewPayload.totalMatches, 0)
  assert.equal(searchEv.viewPayload.truncated, true)

  const execEv = events[1]
  assert.ok(execEv?.kind === 'tool_call' && execEv.viewPayload?.kind === 'execute')
  assert.equal(execEv.mcpServer, 'metis-terminal')
  assert.equal(execEv.mcpTool, 'run_command')
  assert.equal(execEv.brief, undefined)
  assert.equal(execEv.viewPayload.combined, '10.6.0\n')
  assert.equal(execEv.viewPayload.exitCode, 0)
  assert.equal(execEv.viewPayload.truncated, true)

  const cfgEv = events[2]
  assert.ok(cfgEv?.kind === 'tool_call')
  assert.equal(cfgEv.mcpServer, 'metis-config')
  assert.equal(cfgEv.mcpTool, 'config_propose')
  assert.equal(cfgEv.brief, '启用项目 direnv 支持')
})

test('normalizes bare DSH work_* tools identically to ACP, strips synthetic toolSummary, and blocks file view projection', () => {
  // 1. DSH bare tool/call + tool/result for work_query and work_signal -> built-in metis-work
  const dshEvents = normalizeDshEventsToMetis('dsh-work-unify', [
    {
      type: 'tool/call',
      seq: 1,
      time: 1_000,
      data: {
        callId: 'c-bare-query',
        name: 'work_query',
        arguments: { op: 'show', workId: 'wrk_123' },
      },
    },
    {
      type: 'tool/result',
      seq: 2,
      time: 1_050,
      data: {
        callId: 'c-bare-query',
        content: JSON.stringify({ work: { id: 'wrk_123', title: '统一 Work OS', status: 'active' } }),
      },
    },
    {
      type: 'tool/call',
      seq: 3,
      time: 1_100,
      data: {
        callId: 'c-bare-signal',
        name: 'work_signal',
        arguments: {
          op: 'report_artifact',
          artifactKind: 'spec',
          path: '.metis/plans/spec.md',
          content: '# Plan\n@@ -1 +1 @@\n+hello\n',
        },
      },
    },
    {
      type: 'tool/result',
      seq: 4,
      time: 1_120,
      data: {
        callId: 'c-bare-signal',
        content: JSON.stringify({ event: { type: 'signal.report_artifact' }, artifact: { id: 'art_1', kind: 'spec', title: 'Plan' } }),
      },
    },
    // Foreign explicit mcpServer with bare name `work_query` must NOT be hijacked
    {
      type: 'tool/call',
      seq: 5,
      time: 1_200,
      data: {
        callId: 'c-foreign-work',
        name: 'work_query',
        mcpServer: 'foreign',
        arguments: { op: 'show' },
      },
    },
  ])

  assert.equal(dshEvents.length, 5)
  const qCall = dshEvents[0]
  assert.ok(qCall && qCall.kind === 'tool_call')
  assert.equal(qCall.toolKind, 'mcp')
  assert.equal(qCall.mcpServer, 'metis-work')
  assert.equal(qCall.mcpTool, 'work_query')
  assert.equal(qCall.mcpSemanticKind, 'read')
  assert.ok(qCall.viewPayload && qCall.viewPayload.kind === 'mcp')
  assert.equal(qCall.viewPayload.server, 'metis-work')
  assert.equal(qCall.viewPayload.tool, 'work_query')

  const qRes = dshEvents[1]
  assert.ok(qRes && qRes.kind === 'tool_call')
  assert.equal(qRes.toolKind, 'mcp')
  assert.equal(qRes.mcpServer, 'metis-work')
  assert.equal(qRes.mcpTool, 'work_query')
  assert.ok(qRes.viewPayload && qRes.viewPayload.kind === 'mcp')
  assert.match(qRes.viewPayload.resultText ?? '', /统一 Work OS/)

  const sigCall = dshEvents[2]
  assert.ok(sigCall && sigCall.kind === 'tool_call')
  assert.equal(sigCall.toolKind, 'mcp')
  assert.equal(sigCall.mcpServer, 'metis-work')
  assert.equal(sigCall.mcpTool, 'work_signal')
  assert.equal(sigCall.diff, undefined)
  assert.ok(sigCall.viewPayload && sigCall.viewPayload.kind === 'mcp')

  const foreignCall = dshEvents[4]
  assert.ok(foreignCall && foreignCall.kind === 'tool_call')
  assert.equal(foreignCall.mcpServer, 'foreign')

  // 2. ACP AGY hashed metis-work strips synthetic toolSummary from rawInput & inputPreview,
  //    preserves partial streaming JSON strings, and never projects work_mutate/work_recall to file cards
  const acpEvents = normalizeAcpEventsToMetis(
    'acp-work-unify',
    [
      {
        seq: 1,
        timestamp: 2_000,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-agy-mutate',
            name: 'mcp_metis-work_a1b2c3d4_work_mutate',
            kind: 'other',
            status: 'completed',
            rawInput: {
              op: 'update',
              workId: 'wrk_123',
              path: 'src/index.ts',
              before: 'old line',
              after: 'new line',
              livingSpec: '@@ -1 +1 @@\n-old\n+new',
              toolSummary: 'Update work item spec',
            },
            textContent: JSON.stringify({ work: { id: 'wrk_123', title: '统一 Work OS', status: 'active' } }),
          },
        },
      },
      {
        seq: 2,
        timestamp: 2_100,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-agy-recall',
            name: 'mcp_metis-work_a1b2c3d4_work_recall',
            kind: 'other',
            status: 'completed',
            rawInput: {
              op: 'artifact',
              targetId: 'art_1',
              layer: 'l3',
              path: 'docs/work-system.md',
              toolSummary: 'Recall spec artifact',
            },
            textContent: 'src/a.ts:12: const x = 1\nsrc/b.ts:24: const y = 2\n',
          },
        },
      },
      {
        seq: 3,
        timestamp: 2_200,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-agy-partial',
            name: 'mcp_metis-work_a1b2c3d4_work_query',
            kind: 'other',
            status: 'in_progress',
            rawInput: '{"op":"show","workId":"wrk_1',
          },
        },
      },
    ],
    () => 5_000,
    { driverId: 'agy', knownMcpServers: ['metis-work'] },
  )

  assert.equal(acpEvents.length, 3)

  const mutateEv = acpEvents[0]
  assert.ok(mutateEv && mutateEv.kind === 'tool_call')
  assert.equal(mutateEv.mcpServer, 'metis-work')
  assert.equal(mutateEv.mcpTool, 'work_mutate')
  assert.equal(mutateEv.diff, undefined)
  assert.ok(mutateEv.viewPayload && mutateEv.viewPayload.kind === 'mcp')
  assert.equal(mutateEv.viewPayload.server, 'metis-work')
  assert.equal(mutateEv.viewPayload.tool, 'work_mutate')
  assert.equal('toolSummary' in (mutateEv.viewPayload.args ?? {}), false)
  assert.equal(mutateEv.inputPreview?.includes('toolSummary'), false)
  assert.equal(
    typeof mutateEv.rawInput === 'object' &&
      mutateEv.rawInput !== null &&
      'toolSummary' in (mutateEv.rawInput as Record<string, unknown>),
    false,
  )

  const recallEv = acpEvents[1]
  assert.ok(recallEv && recallEv.kind === 'tool_call')
  assert.equal(recallEv.mcpServer, 'metis-work')
  assert.equal(recallEv.mcpTool, 'work_recall')
  assert.ok(recallEv.viewPayload && recallEv.viewPayload.kind === 'mcp')
  assert.equal(recallEv.inputPreview?.includes('toolSummary'), false)

  const partialEv = acpEvents[2]
  assert.ok(partialEv && partialEv.kind === 'tool_call')
  assert.equal(partialEv.rawInput, '{"op":"show","workId":"wrk_1')

  // 3. String-form lazy call_mcp_tool rawInput strips outer & nested toolSummary while preserving partial JSON
  const lazyStringEvents = normalizeAcpEventsToMetis(
    'acp-lazy-string-strip',
    [
      {
        seq: 1,
        timestamp: 3_000,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-lazy-str-complete',
            name: 'call_mcp_tool',
            status: 'completed',
            rawInput: JSON.stringify({
              ServerName: 'metis-work',
              ToolName: 'work_query',
              toolSummary: 'Outer lazy English summary',
              Arguments: JSON.stringify({
                op: 'list',
                status: ['active'],
                toolSummary: 'Inner lazy English summary',
              }),
            }),
            textContent: '{"works":[]}',
          },
        },
      },
      {
        seq: 2,
        timestamp: 3_100,
        event: {
          kind: 'tool_call',
          tool: {
            toolCallId: 'tc-lazy-str-partial',
            name: 'call_mcp_tool',
            status: 'in_progress',
            rawInput: '{"ServerName":"metis-work","ToolName":"work_query","Arguments":{"op":"list',
          },
        },
      },
    ],
    () => 6_000,
    { driverId: 'agy', knownMcpServers: ['metis-work'] },
  )
  assert.equal(lazyStringEvents.length, 2)
  const lazyComplete = lazyStringEvents[0]
  assert.ok(lazyComplete && lazyComplete.kind === 'tool_call')
  assert.equal(typeof lazyComplete.rawInput, 'string')
  assert.equal((lazyComplete.rawInput as string).includes('toolSummary'), false)
  assert.equal((lazyComplete.rawInput as string).includes('Outer lazy'), false)
  assert.equal((lazyComplete.rawInput as string).includes('Inner lazy'), false)
  assert.equal(lazyComplete.inputPreview?.includes('toolSummary'), false)
  const lazyPartial = lazyStringEvents[1]
  assert.ok(lazyPartial && lazyPartial.kind === 'tool_call')
  assert.equal(
    lazyPartial.rawInput,
    '{"ServerName":"metis-work","ToolName":"work_query","Arguments":{"op":"list',
  )
})

test('Review R4-F01: DSH Turn-1 /<skill> emits separate <system-reminder> blocks and preserves activation notice across both separate and legacy concatenated blocks', async () => {
  const skillsCatalogEnv = formatExecutionContextEnvelope({
    kind: 'skills_catalog',
    body: '<available_skills><skill><name>review</name><description>Review diff</description></skill></available_skills>',
  })
  const skillInvocationEnv = formatExecutionContextEnvelope({
    kind: 'skill_invocation',
    skill: 'review',
    body: '<SKILL_INVOCATION name="review">Review carefully</SKILL_INVOCATION>',
  })
  const userWrapped = wrapMetisUserMessageEnvelope('/review check auth')

  // 1. New wire format: two separate <system-reminder> blocks + <USER_MESSAGE>
  const separateEvents = normalizeDshEventsToMetis('dsh-skill-turn1', [
    {
      type: 'user/message',
      seq: 1,
      time: 1_000,
      data: {
        message: {
          content: [
            { type: 'text', text: `<system-reminder>\n${skillsCatalogEnv}\n</system-reminder>` },
            { type: 'text', text: `<system-reminder>\n${skillInvocationEnv}\n</system-reminder>` },
            { type: 'text', text: userWrapped },
          ],
        },
      },
    },
  ])
  const separateNotices = separateEvents.filter((e) => e.kind === 'system_notice')
  assert.equal(separateNotices.length, 1, 'skills_catalog stays silent; skill_invocation emits notice')
  assert.equal(separateNotices[0]?.label, '技能')
  assert.equal(separateNotices[0]?.detail, '✦ 已激活技能 /review')
  const separateUser = separateEvents.find((e) => e.kind === 'user_message')
  assert.ok(separateUser && separateUser.kind === 'user_message')
  assert.equal(separateUser.text, '/review check auth')

  // 2. Legacy persisted format: both envelopes concatenated inside ONE <system-reminder> block
  const legacyEvents = normalizeDshEventsToMetis('dsh-skill-legacy', [
    {
      type: 'user/message',
      seq: 2,
      time: 2_000,
      data: {
        message: {
          content: [
            {
              type: 'text',
              text: `<system-reminder>\n${skillsCatalogEnv}\n\n${skillInvocationEnv}\n</system-reminder>`,
            },
            { type: 'text', text: userWrapped },
          ],
        },
      },
    },
  ])
  const legacyNotices = legacyEvents.filter((e) => e.kind === 'system_notice')
  assert.equal(legacyNotices.length, 1, 'legacy concatenated block still emits skill_invocation notice')
  assert.equal(legacyNotices[0]?.label, '技能')
  assert.equal(legacyNotices[0]?.detail, '✦ 已激活技能 /review')
  const legacyUser = legacyEvents.find((e) => e.kind === 'user_message')
  assert.ok(legacyUser && legacyUser.kind === 'user_message')
  assert.equal(legacyUser.text, '/review check auth')

  // 3. createDshEngineRuntime.sendPrompt emits one <system-reminder> per executionContextWireTexts entry
  const capturedPayloads: unknown[] = []
  const dshRuntime = createDshEngineRuntime({
    sessionController: {
      prompt: async (params: unknown) => {
        capturedPayloads.push(params)
        return { accepted: true }
      },
    },
  } as unknown as DshHostContextLike)
  await dshRuntime.sendPrompt(
    { sessionId: 'ses-dsh-r4', text: '/review check auth' },
    undefined,
    {
      promptOrigin: 'user',
      executionContextWireText: `${skillsCatalogEnv}\n\n${skillInvocationEnv}`,
      executionContextWireTexts: [skillsCatalogEnv, skillInvocationEnv],
      wrapUserMessageEnvelope: true,
    },
  )
  assert.equal(capturedPayloads.length, 1)
  const sentContent = (capturedPayloads[0] as { content: readonly { type: string; text?: string }[] }).content
  assert.equal(sentContent.length, 3)
  assert.ok(sentContent[0]?.text?.startsWith('<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="skills_catalog"'))
  assert.ok(sentContent[1]?.text?.startsWith('<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="skill_invocation"'))
  assert.equal(sentContent[2]?.text, userWrapped)
})
