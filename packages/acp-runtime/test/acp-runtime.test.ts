import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import {
  AGY_DRIVER,
  AcpClient,
  AcpSupervisor,
  JsonRpcError,
  buildSpawnSpec,
  checkRecommendedVersion,
  createCustomAcpDriver,
  normalizeInitializeResult,
  normalizeSessionUpdate,
  parseAgyModelsProbeOutput,
  parseAgyUsageProbeOutput,
  validateMcpBudget,
  type AcpTransport,
  type ManagedChildProcess,
  type NormalizedSessionEvent,
} from '../src/index.ts'

const agyFixture = JSON.parse(
  readFileSync(new URL('./fixtures/agy-1.5.30.json', import.meta.url), 'utf8'),
) as Record<string, any>

interface MockAgentPeer {
  readonly transport: AcpTransport
  readonly child: ManagedChildProcess
  readonly received: Record<string, unknown>[]
  readonly killed: { value: boolean }
  send(frame: Record<string, unknown>): void
}

function createMockAgentPeer(
  onMessage: (msg: Record<string, unknown>, peer: MockAgentPeer) => void,
): MockAgentPeer {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  const received: Record<string, unknown>[] = []
  const killed = { value: false }

  const peer: MockAgentPeer = {
    transport: {
      input: agentToClient,
      output: clientToAgent,
      dispose: () => {
        killed.value = true
        agentToClient.end()
        clientToAgent.end()
      },
    },
    child: {
      stdin: clientToAgent,
      stdout: agentToClient,
      kill: () => {
        killed.value = true
        agentToClient.end()
        clientToAgent.end()
        return true
      },
    },
    received,
    killed,
    send: (frame) => {
      agentToClient.write(JSON.stringify(frame) + '\n')
    },
  }

  let buf = ''
  clientToAgent.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    let idx = buf.indexOf('\n')
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (line) {
        const parsed = JSON.parse(line) as Record<string, unknown>
        received.push(parsed)
        onMessage(parsed, peer)
      }
      idx = buf.indexOf('\n')
    }
  })

  return peer
}

describe('packages/acp-runtime golden normalization & negotiation', () => {
  it('renegotiates cleanly to v1 when a v1-only agent drops terminal-login on v2 initialize (agy 1.5.30 fixture)', async () => {
    const peers: MockAgentPeer[] = []
    const result = await AcpClient.connectWithNegotiation(() => {
      const peer = createMockAgentPeer((msg, p) => {
        if (msg.method === 'initialize') {
          const params = msg.params as Record<string, unknown>
          const resp =
            params.protocolVersion === 2
              ? agyFixture.initializeV2DowngradedResponse
              : agyFixture.initializeV1Response
          p.send({ jsonrpc: '2.0', id: msg.id, result: resp })
        }
      })
      peers.push(peer)
      return peer.transport
    })

    try {
      assert.equal(result.renegotiatedAsV1, true)
      assert.equal(peers.length, 2)
      assert.equal(peers[0]?.killed.value, true)
      assert.equal(result.capabilities.protocolVersion, 1)
      assert.equal(result.capabilities.agentVersion, '1.5.30')
      assert.equal(result.capabilities.supportsFork, true)
      assert.equal(result.capabilities.supportsHttpMcp, true)
      assert.equal(result.capabilities.supportsQuotaStatus, false)
      assert.equal(
        result.authMethods.some((m) => m.id === 'terminal-login' && m.type === 'terminal'),
        true,
      )
    } finally {
      result.client.close()
    }
  })

  it('parses v2 initialize capabilities including baseline session methods and quota capability', () => {
    const { capabilities, authMethods } = normalizeInitializeResult({
      protocolVersion: 2,
      info: { name: 'codex-acp', title: 'Codex ACP', version: '2.0.0' },
      capabilities: {
        session: {
          prompt: { image: {}, embeddedContext: {} },
          mcp: { stdio: {}, http: {} },
          delete: {},
        },
        quota: {},
        auth: { status: {} },
      },
      authMethods: [
        { methodId: 'chatgpt', type: 'agent', name: 'Sign in with ChatGPT' },
      ],
    })

    assert.equal(capabilities.protocolVersion, 2)
    assert.equal(capabilities.agentName, 'Codex ACP')
    assert.equal(capabilities.supportsList, true)
    assert.equal(capabilities.supportsResume, true)
    assert.equal(capabilities.supportsClose, true)
    assert.equal(capabilities.supportsDelete, true)
    assert.equal(capabilities.supportsQuotaStatus, true)
    assert.equal(capabilities.supportsAuthStatus, true)
    assert.equal(capabilities.supportsSubagents, true)
    assert.equal(capabilities.supportsLogout, true)
    assert.equal(authMethods[0]?.id, 'chatgpt')
  })

  it('normalizes agy 1.5.30 usage_update with turnUsage, session_info_update, ineligible signal, and unknown updates', () => {
    const usageEvents = normalizeSessionUpdate('s1', agyFixture.initialUsageUpdate)
    assert.deepEqual(usageEvents, [
      { kind: 'usage', sessionId: 's1', usage: { contextUsedTokens: 0, contextWindowTokens: 1_048_576 } },
    ])

    const finalUsage = normalizeSessionUpdate('s1', agyFixture.finalUsageUpdate)
    assert.deepEqual(finalUsage, [
      {
        kind: 'usage',
        sessionId: 's1',
        usage: {
          contextUsedTokens: 14_765,
          contextWindowTokens: 1_048_576,
          inputTokens: 14_763,
          outputTokens: 2,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 14_765,
        },
      },
    ])

    const titleEvents = normalizeSessionUpdate('s1', agyFixture.sessionInfoUpdate)
    assert.deepEqual(titleEvents, [
      { kind: 'session_info', sessionId: 's1', title: 'Acknowledge Prompt Request' },
    ])

    const ineligibleEvents = normalizeSessionUpdate('s1', agyFixture.ineligibleMessageChunk)
    assert.equal(ineligibleEvents.length, 2)
    assert.equal(ineligibleEvents[0]?.kind, 'message_chunk')
    assert.equal(ineligibleEvents[1]?.kind, 'ineligible_detected')

    const unknownEvents = normalizeSessionUpdate('s1', { sessionUpdate: 'future_vendor_update', foo: 1 })
    assert.equal(unknownEvents.length, 1)
    assert.equal(unknownEvents[0]?.kind, 'raw_unknown')
  })
})

describe('packages/acp-runtime v1 & v2 turn lifecycle, telemetry & callbacks', () => {
  it('tracks TTFT, tool duration, permission callback, and turnUsage over ACP v1', async () => {
    let clock = 1000
    const events: NormalizedSessionEvent[] = []
    const permCalls: string[] = []

    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: agyFixture.initializeV1Response })
      } else if (msg.method === 'session/new') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: agyFixture.sessionNewResponse })
      } else if (msg.method === 'session/prompt') {
        const sid = (msg.params as { sessionId: string }).sessionId
        clock += 120 // TTFT = 120ms
        p.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 'Checking files...' } },
          },
        })
        clock += 30
        p.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'edit_file', status: 'in_progress' },
          },
        })
        p.send({
          jsonrpc: '2.0',
          id: 'perm-1',
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            toolCall: { toolCallId: 'tc-1', title: 'Edit README.md' },
            options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
          },
        })
      } else if (msg.id === 'perm-1') {
        clock += 200 // tool duration = 200ms
        p.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: agyFixture.sessionNewResponse.sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' },
          },
        })
        clock += 150
        p.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: agyFixture.sessionNewResponse.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Done updating README.' } },
          },
        })
        p.send({
          jsonrpc: '2.0',
          id: 3,
          result: {
            stopReason: 'end_turn',
            _meta: {
              antigravity: {
                turnUsage: { inputTokens: 500, outputTokens: 80, cachedReadTokens: 200 },
              },
            },
          },
        })
      }
    })

    const client = new AcpClient({
      transport: peer.transport,
      now: () => clock,
      onEvent: (ev) => events.push(ev),
      onPermissionRequest: (req) => {
        permCalls.push(req.title ?? '')
        return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
      },
    })

    try {
      await client.initialize({ preferredVersion: 1 })
      const created = await client.createSession({ cwd: '/workspace/demo' })
      assert.equal(created.configOptions.length, 3)
      assert.equal(created.tier?.id, 'g1-plus-tier')
      assert.equal(created.tier?.name, 'Antigravity Starter Quota')

      const turn = await client.sendPrompt(created.sessionId, [{ type: 'text', text: 'Update README' }])
      assert.equal(turn.stopReason, 'end_turn')
      assert.deepEqual(permCalls, ['Edit README.md'])
      assert.equal(turn.telemetry.ttftMs, 120)
      assert.equal(turn.telemetry.toolCallCount, 1)
      assert.equal(turn.telemetry.toolDurationMs, 200)
      assert.equal(turn.telemetry.llmMs, 300)
      assert.equal(turn.telemetry.totalMs, 500)
      assert.equal(turn.telemetry.usage?.outputTokens, 80)
      assert.equal(events.some((e) => e.kind === 'state_update' && e.state === 'running'), true)
      assert.equal(events.some((e) => e.kind === 'state_update' && e.state === 'idle' && e.stopReason === 'end_turn'), true)
    } finally {
      client.close()
    }
  })

  it('handles ACP v2 async prompt insertion + state_update completion + quota/status', async () => {
    let clock = 5000
    const events: NormalizedSessionEvent[] = []

    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: 'codex-acp', version: '2.1.0' },
            capabilities: { session: {}, quota: {} },
          },
        })
      } else if (msg.method === 'quota/status') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            pools: [
              {
                poolId: 'codex',
                label: 'Codex Plan',
                state: 'available',
                meters: [{ meterId: 'primary', usedPercent: 35, window: 'PT5H', status: 'ok' }],
              },
            ],
          },
        })
      } else if (msg.method === 'session/new') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'v2-sess-1', configOptions: [] } })
      } else if (msg.method === 'session/prompt') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'msg-user-1' } })
        queueMicrotask(() => {
          p.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'v2-sess-1', update: { sessionUpdate: 'state_update', state: 'running' } },
          })
          clock += 80
          p.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'v2-sess-1',
              update: { sessionUpdate: 'agent_message_chunk', messageId: 'msg-asst-1', content: { type: 'text', text: 'OK from v2' } },
            },
          })
          clock += 40
          p.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'v2-sess-1', update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } },
          })
        })
      }
    })

    const client = new AcpClient({
      transport: peer.transport,
      now: () => clock,
      onEvent: (ev) => events.push(ev),
    })

    try {
      await client.initialize({ preferredVersion: 2 })
      const quota = await client.getQuotaStatus()
      assert.equal(quota?.source, 'acp_protocol')
      assert.equal(quota?.pools[0]?.meters[0]?.usedPercent, 35)

      const created = await client.createSession({ cwd: '/workspace/demo' })
      const res = await client.sendPrompt(created.sessionId, [{ type: 'text', text: 'Hi' }], {
        idempotencyKey: 'idem-1',
      })
      assert.equal(res.messageId, 'msg-user-1')
      assert.equal(res.stopReason, 'end_turn')
      assert.equal(res.telemetry.ttftMs, 80)
      assert.equal(res.telemetry.totalMs, 120)
    } finally {
      client.close()
    }
  })

  it('emits idle error state_update when subprocess exits mid-turn on ACP v1 and v2', async () => {
    // 1) ACP v2: transport closes after prompt ack while waiting for idle state_update
    const v2Events: NormalizedSessionEvent[] = []
    let v2Peer!: MockAgentPeer
    v2Peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 2, info: { name: 'v2-crash', version: '2.0.0' }, capabilities: { session: {} } },
        })
      } else if (msg.method === 'session/new') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'v2-crash-sess', configOptions: [] } })
      } else if (msg.method === 'session/prompt') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'u-crash' } })
        queueMicrotask(() => {
          p.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'v2-crash-sess', update: { sessionUpdate: 'state_update', state: 'running' } },
          })
          // Simulate unexpected subprocess crash/EOF without sending state_update: idle
          v2Peer.transport.dispose()
        })
      }
    })

    const v2Client = new AcpClient({
      transport: v2Peer.transport,
      onEvent: (ev) => v2Events.push(ev),
    })
    try {
      await v2Client.initialize({ preferredVersion: 2 })
      const created = await v2Client.createSession({ cwd: '/workspace/crash' })
      const res = await v2Client.sendPrompt(created.sessionId, [{ type: 'text', text: 'boom' }])
      assert.equal(res.stopReason, 'error')
      const idleEvents = v2Events.filter((e) => e.kind === 'state_update' && e.state === 'idle')
      assert.equal(idleEvents.length, 1)
      assert.equal(idleEvents[0]?.kind === 'state_update' && idleEvents[0].stopReason, 'error')
    } finally {
      v2Client.close()
    }

    // 2) ACP v1: transport closes while blocking session/prompt is in flight
    const v1Events: NormalizedSessionEvent[] = []
    let v1Peer!: MockAgentPeer
    v1Peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: agyFixture.initializeV1Response })
      } else if (msg.method === 'session/new') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: agyFixture.sessionNewResponse })
      } else if (msg.method === 'session/prompt') {
        queueMicrotask(() => {
          v1Peer.transport.dispose()
        })
      }
    })

    const v1Client = new AcpClient({
      transport: v1Peer.transport,
      onEvent: (ev) => v1Events.push(ev),
    })
    try {
      await v1Client.initialize({ preferredVersion: 1 })
      const created = await v1Client.createSession({ cwd: '/workspace/crash-v1' })
      await assert.rejects(() => v1Client.sendPrompt(created.sessionId, [{ type: 'text', text: 'boom' }]))
      const idleEvents = v1Events.filter((e) => e.kind === 'state_update' && e.state === 'idle')
      assert.equal(idleEvents.length, 1)
      assert.equal(idleEvents[0]?.kind === 'state_update' && idleEvents[0].stopReason, 'error')
    } finally {
      v1Client.close()
    }
  })

  it('merges overlapping concurrent tool intervals, computes llmMs, and accurately accounts for thoughtTokens in TPS', async () => {
    // 1) Overlapping parallel tools:
    //    t=1000 start
    //    t=1100 thought chunk (ttft=100)
    //    t=1200 tc-1 starts, t=1300 tc-2 starts, t=1500 tc-1 ends, t=1600 tc-2 ends -> merged union [1200, 1600] = 400ms (naive sum would be 600ms)
    //    t=1700 tc-3 starts, t=1800 tc-3 ends -> disjoint [1700, 1800] = 100ms; total toolDurationMs = 500ms
    //    t=2100 assistant chunk + turn complete (totalMs = 1100, llmMs = 600, genWindowMs = 2100 - 1100 - 500 = 500ms)
    //    usage: distinct outputTokens=40 + thoughtTokens=160 (input=1000, total=1200) -> 200 tokens / 0.5s = 400 tok/s
    let clock = 1000
    const peer1 = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: agyFixture.initializeV1Response })
      } else if (msg.method === 'session/new') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: agyFixture.sessionNewResponse })
      } else if (msg.method === 'session/prompt') {
        const sid = (msg.params as { sessionId: string }).sessionId
        const sendUpdate = (update: Record<string, unknown>) =>
          p.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })

        clock = 1100
        sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning parallel reads...' } })
        clock = 1200
        sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', status: 'in_progress' })
        clock = 1300
        sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-2', name: 'read_file', status: 'in_progress' })
        clock = 1500
        sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' })
        clock = 1600
        sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-2', status: 'completed' })
        clock = 1700
        sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-3', name: 'grep', status: 'in_progress' })
        clock = 1800
        sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-3', status: 'completed' })
        clock = 2100
        sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All done.' } })
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            stopReason: 'end_turn',
            _meta: {
              antigravity: {
                turnUsage: {
                  inputTokens: 1000,
                  outputTokens: 40,
                  thoughtTokens: 160,
                  totalTokens: 1200,
                },
              },
            },
          },
        })
      }
    })

    const client1 = new AcpClient({ transport: peer1.transport, now: () => clock })
    try {
      await client1.initialize({ preferredVersion: 1 })
      const created = await client1.createSession({ cwd: '/workspace/demo' })
      const turn = await client1.sendPrompt(created.sessionId, [{ type: 'text', text: 'Parallel tools' }])
      assert.equal(turn.telemetry.toolCallCount, 3)
      assert.equal(turn.telemetry.totalMs, 1100)
      assert.equal(turn.telemetry.toolDurationMs, 500)
      assert.equal(turn.telemetry.llmMs, 600)
      assert.equal(turn.telemetry.ttftMs, 100)
      // 200 generated tokens (40 output + 160 thought) over 500ms generation window = 400 tok/s
      assert.equal(turn.telemetry.estimatedTokPerSec, 400)
    } finally {
      client1.close()
    }

    // 2) Provider where outputTokens already includes thoughtTokens (input + output === total) must not double-count,
    //    and tools completing before firstChunkAtMs must not over-subtract from genWindowMs.
    let clock2 = 10_000
    const peer2 = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: agyFixture.initializeV1Response })
      } else if (msg.method === 'session/new') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: agyFixture.sessionNewResponse })
      } else if (msg.method === 'session/prompt') {
        const sid = (msg.params as { sessionId: string }).sessionId
        const sendUpdate = (update: Record<string, unknown>) =>
          p.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })

        // Tool runs [10_100, 10_400] BEFORE first assistant chunk at 10_500; turn ends at 11_000
        clock2 = 10_100
        sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-early', name: 'ls', status: 'in_progress' })
        clock2 = 10_400
        sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-early', status: 'completed' })
        clock2 = 10_500
        sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Summary.' } })
        clock2 = 11_000
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            stopReason: 'end_turn',
            usage: {
              inputTokens: 1000,
              outputTokens: 200,
              thoughtTokens: 150,
              totalTokens: 1200,
            },
          },
        })
      }
    })

    const client2 = new AcpClient({ transport: peer2.transport, now: () => clock2 })
    try {
      await client2.initialize({ preferredVersion: 1 })
      const created = await client2.createSession({ cwd: '/workspace/demo' })
      const turn = await client2.sendPrompt(created.sessionId, [{ type: 'text', text: 'Inclusive tokens' }])
      assert.equal(turn.telemetry.totalMs, 1000)
      assert.equal(turn.telemetry.toolDurationMs, 300)
      assert.equal(turn.telemetry.llmMs, 700)
      // genWindowMs = [10_500, 11_000] = 500ms (early tool does not overlap generation window)
      // 200 outputTokens (not 350) / 0.5s = 400 tok/s
      assert.equal(turn.telemetry.estimatedTokPerSec, 400)
    } finally {
      client2.close()
    }
  })
})

describe('packages/acp-runtime drivers, quota probe & supervisor', () => {
  it('parses agy /usage probe for ineligible accounts and normal usage windows without throwing', () => {
    const ineligible = parseAgyUsageProbeOutput('', agyFixture.ineligibleUsageProbeStderr, 1234)
    assert.equal(ineligible.kind, 'ineligible')
    if (ineligible.kind === 'ineligible') {
      assert.match(ineligible.verificationUrl ?? '', /^https:\/\/accounts\.google\.com/)
    }

    const structuredJson = parseAgyUsageProbeOutput(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                description: 'Models within this group: Gemini 4 Hydrogen',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 0.9892,
                    reset_time: '2026-12-20T15:48:53Z',
                  },
                ],
              },
            ],
          },
        },
      }),
      '',
      3456,
    )
    assert.equal(structuredJson.kind, 'ok')
    if (structuredJson.kind === 'ok') {
      assert.equal(structuredJson.snapshot.pools[0]?.label, 'Gemini Models')
      assert.equal(structuredJson.snapshot.pools[0]?.description, 'Models within this group: Gemini 4 Hydrogen')
      assert.equal(structuredJson.snapshot.pools[0]?.meters[0]?.meterId, 'gemini-weekly')
      assert.equal(structuredJson.snapshot.pools[0]?.meters[0]?.usedPercent, 1.1)
      assert.equal(structuredJson.snapshot.pools[0]?.meters[0]?.resetsAt, '2026-12-20T15:48:53Z')
    }

    const models = parseAgyModelsProbeOutput(
      'Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\n',
    )
    assert.equal(models.length, 1)
    assert.equal(models[0]?.id, 'gemini-4-hydrogen')
    assert.equal(models[0]?.displayName, 'Gemini 4 Hydrogen')
    assert.deepEqual(models[0]?.efforts?.map((e) => e.id), ['low', 'high', 'xhigh'])
    assert.equal(models[0]?.defaultEffort, 'high')

    const tabular = parseAgyUsageProbeOutput(agyFixture.plusUsageProbeStdout, '', 2345)
    assert.equal(tabular.kind, 'ok')
    if (tabular.kind === 'ok') {
      assert.equal(tabular.snapshot.pools[0]?.poolId, 'gemini-models')
      assert.equal(tabular.snapshot.pools[0]?.label, 'Gemini Models')
      assert.equal(tabular.snapshot.pools[0]?.meters[0]?.meterId, 'seven_day')
      assert.equal(tabular.snapshot.pools[0]?.meters[0]?.usedPercent, 0)
      assert.equal(tabular.snapshot.pools[0]?.meters[0]?.resetsAt, '2026-12-20 23:48 HKT')
    }

    const ok = parseAgyUsageProbeOutput(
      '5-hour limit: 42% used (resets 2026-12-13T18:00:00Z)\nWeekly limit: 80% remaining',
      '',
      5678,
    )
    assert.equal(ok.kind, 'ok')
    if (ok.kind === 'ok') {
      assert.equal(ok.snapshot.pools[0]?.meters[0]?.meterId, 'five_hour')
      assert.equal(ok.snapshot.pools[0]?.meters[0]?.usedPercent, 42)
      assert.equal(ok.snapshot.pools[0]?.meters[0]?.resetsAt, '2026-12-13T18:00:00Z')
      assert.equal(ok.snapshot.pools[0]?.meters[1]?.meterId, 'seven_day')
      assert.equal(ok.snapshot.pools[0]?.meters[1]?.usedPercent, 20)
    }

    assert.equal(checkRecommendedVersion('1.5.20', AGY_DRIVER.minRecommendedVersion) !== undefined, true)
    assert.equal(checkRecommendedVersion('1.5.30', AGY_DRIVER.minRecommendedVersion), undefined)
  })

  it('enforces MCP schema budget, outer sandbox stripping, concurrency gate, and idle reaping', async () => {
    const budget = validateMcpBudget(
      [
        { name: 'metis-work', command: 'node', estimatedSchemaBytes: 4000 },
        { name: 'metis-huge', command: 'node', estimatedSchemaBytes: 10000 },
      ],
      12 * 1024,
    )
    assert.equal(budget.ok, false)

    const driverWithSandbox = createCustomAcpDriver({
      id: 'sandboxed',
      displayName: 'Sandboxed Agent',
      command: 'agy',
      args: ['acp', '--sandbox', '--process-per-session'],
      maxMcpSchemaBytes: 12 * 1024,
    })
    const wrapped = buildSpawnSpec(driverWithSandbox, {
      cwd: '/repo',
      sandbox: { mode: 'workspace-write', cwd: '/repo' },
      sandboxWrapper: (spec, sb) => ({
        command: 'bwrap',
        args: ['--bind', sb.cwd, sb.cwd, '--', spec.command, ...spec.args],
        cwd: spec.cwd,
      }),
    })
    assert.equal(wrapped.command, 'bwrap')
    assert.equal(wrapped.args.includes('--sandbox'), false)

    let clock = 10_000
    const pendingPrompts: Array<() => void> = []
    let maxObservedConcurrency = 0
    let currentConcurrency = 0

    const supervisor = new AcpSupervisor({
      maxConcurrentTurns: 1,
      idleTimeoutMs: 5_000,
      now: () => clock,
      spawnImpl: () => {
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: 2, info: { name: 'mock', version: '1.0.0' }, capabilities: { session: {} } },
            })
          } else if (msg.method === 'session/new') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sid-${Math.random()}` } })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          } else if (msg.method === 'session/prompt') {
            const sid = (msg.params as { sessionId: string }).sessionId
            currentConcurrency += 1
            maxObservedConcurrency = Math.max(maxObservedConcurrency, currentConcurrency)
            p.send({ jsonrpc: '2.0', id: msg.id, result: { messageId: 'u1' } })
            pendingPrompts.push(() => {
              currentConcurrency -= 1
              p.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: { sessionId: sid, update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' } },
              })
            })
          }
        })
        return peer.child
      },
    })

    try {
      await assert.rejects(
        () =>
          supervisor.openSession('bad-budget', AGY_DRIVER, {
            cwd: '/repo',
            mcpServers: [{ name: 'too-big', command: 'node', estimatedSchemaBytes: 20_000 }],
          }),
        (err: unknown) => err instanceof JsonRpcError && err.code === -32602,
      )

      await supervisor.openSession('s-a', AGY_DRIVER, { cwd: '/repo-a' })
      await supervisor.openSession('s-b', AGY_DRIVER, { cwd: '/repo-b' })
      assert.equal(supervisor.activeSessionCount, 2)

      const p1 = supervisor.sendPrompt('s-a', [{ type: 'text', text: 'first' }])
      const p2 = supervisor.sendPrompt('s-b', [{ type: 'text', text: 'second' }])
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(supervisor.runningTurnCount, 1)
      assert.equal(supervisor.queuedTurnCount, 1)

      // Advance clock past idleTimeout while s-a is running and s-b is queued: neither may be reaped
      clock += 6_000
      const reaped1 = await supervisor.reapIdleSessions()
      assert.deepEqual(reaped1, [])

      // Release queued turns
      pendingPrompts.shift()?.()
      await p1
      await new Promise((r) => setTimeout(r, 20))
      pendingPrompts.shift()?.()
      await p2
      assert.equal(maxObservedConcurrency, 1)

      // Advance clock after both finish: remaining idle sessions get reaped
      clock += 10_000
      const reaped2 = await supervisor.reapIdleSessions()
      assert.equal(reaped2.length > 0, true)
      assert.equal(supervisor.activeSessionCount, 0)
    } finally {
      await supervisor.dispose()
    }
  })

  it('resumeSession uses session/resume when supported and falls back cleanly to session/new on error', async () => {
    let mode: 'resume-ok' | 'resume-fail' = 'resume-ok'
    const methodsCalled: string[] = []
    const supervisor = new AcpSupervisor({
      spawnImpl: () => {
        const peer = createMockAgentPeer((msg, p) => {
          if (typeof msg.method === 'string') methodsCalled.push(msg.method)
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 2,
                info: { name: 'mock', version: '1.0.0' },
                capabilities: { session: { resume: {} } },
              },
            })
          } else if (msg.method === 'session/resume') {
            if (mode === 'resume-ok') {
              p.send({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: (msg.params as { sessionId: string }).sessionId, configOptions: [] },
              })
            } else {
              p.send({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32002, message: 'session not found on driver' },
              })
            }
          } else if (msg.method === 'session/new') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fresh-sid-fallback', configOptions: [] } })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
        })
        return peer.child
      },
    })

    try {
      mode = 'resume-ok'
      const r1 = await supervisor.resumeSession('k1', AGY_DRIVER, {
        cwd: '/repo',
        driverSessionId: 'native-123',
      })
      assert.equal(r1.resumed, true)
      assert.equal(r1.created.sessionId, 'native-123')
      assert.equal(supervisor.getSession('k1')?.sessionId, 'native-123')

      mode = 'resume-fail'
      const r2 = await supervisor.resumeSession('k2', AGY_DRIVER, {
        cwd: '/repo',
        driverSessionId: 'stale-999',
      })
      assert.equal(r2.resumed, false)
      assert.equal(r2.created.sessionId, 'fresh-sid-fallback')
      assert.equal(supervisor.getSession('k2')?.sessionId, 'fresh-sid-fallback')
      assert.equal(methodsCalled.includes('session/resume'), true)
      assert.equal(methodsCalled.includes('session/new'), true)
    } finally {
      await supervisor.dispose()
    }
  })

  it('multiplexes multiple sessions over one shared process for supportsSharedProcess drivers', async () => {
    assert.deepEqual(AGY_DRIVER.args, ['acp'])
    assert.equal(AGY_DRIVER.supportsSharedProcess, true)

    let spawnCount = 0
    let sessionCounter = 0
    const pendingPrompts = new Map<string, string | number>()
    const closeCalls: string[] = []
    const events: Array<{ readonly key: string; readonly event: NormalizedSessionEvent }> = []
    const permissionKeys: string[] = []
    let lastPeer: MockAgentPeer | undefined
    let spawnCwd: string | undefined

    const supervisor = new AcpSupervisor({
      spawnImpl: (spec) => {
        spawnCount += 1
        spawnCwd = spec.cwd
        assert.deepEqual(spec.args, ['acp'])
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Mock Agent', version: '1.0.0' },
                agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
                authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
              },
            })
          } else if (msg.method === 'session/new') {
            const sid = `sid-${++sessionCounter}`
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: [], availableCommands: [] } })
            // Emit immediately in the same stream burst to verify early-event buffering/routing.
            p.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: `init-${sid}`,
                  content: { type: 'text', text: `init:${sid}` },
                },
              },
            })
          } else if (msg.method === 'session/close') {
            const sid = (msg.params as { sessionId: string }).sessionId
            closeCalls.push(sid)
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          } else if (msg.method === 'session/prompt') {
            const sid = (msg.params as { sessionId: string }).sessionId
            pendingPrompts.set(sid, msg.id as string | number)
            p.send({
              jsonrpc: '2.0',
              id: `perm-${sid}`,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: { toolCallId: `tc-${sid}`, title: 'Approve' },
                options: [{ optionId: 'allow_once', name: 'Allow once' }],
              },
            })
          } else if (typeof msg.id === 'string' && msg.id.startsWith('perm-')) {
            const sid = msg.id.slice('perm-'.length)
            const promptId = pendingPrompts.get(sid)
            if (promptId !== undefined) {
              pendingPrompts.delete(sid)
              p.send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } })
            }
          }
        })
        lastPeer = peer
        return peer.child
      },
      onEvent: (sessionKey, event) => {
        events.push({ key: sessionKey, event })
      },
      onPermissionRequest: (sessionKey, req) => {
        permissionKeys.push(`${sessionKey}:${req.sessionId}`)
        return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
      },
    })

    try {
      const a = await supervisor.openSession('s-a', AGY_DRIVER, { cwd: '/repo-a' })
      const b = await supervisor.openSession('s-b', AGY_DRIVER, { cwd: '/repo-b' })
      assert.equal(spawnCount, 1)
      assert.equal(supervisor.activeSessionCount, 2)
      assert.equal(supervisor.activeConnectionCount, 1)
      assert.notEqual(a.created.sessionId, b.created.sessionId)
      assert.equal(spawnCwd !== undefined && statSync(spawnCwd).isDirectory(), true)

      await new Promise<void>((resolve) => setImmediate(resolve))
      const initA = events.find(
        (e) =>
          e.event.kind === 'message_chunk' &&
          e.event.sessionId === a.created.sessionId &&
          e.event.role === 'assistant',
      )
      const initB = events.find(
        (e) =>
          e.event.kind === 'message_chunk' &&
          e.event.sessionId === b.created.sessionId &&
          e.event.role === 'assistant',
      )
      assert.equal(initA?.key, 's-a')
      assert.equal(initB?.key, 's-b')

      const res = await supervisor.sendPrompt('s-b', [{ type: 'text', text: 'go' }])
      assert.equal(res.stopReason, 'end_turn')
      assert.deepEqual(permissionKeys, [`s-b:${b.created.sessionId}`])

      await supervisor.closeSession('s-a')
      assert.deepEqual(closeCalls, [a.created.sessionId])
      assert.equal(supervisor.getSession('s-a'), undefined)
      assert.equal(supervisor.getSession('s-b')?.sessionId, b.created.sessionId)
      assert.equal(supervisor.activeConnectionCount, 1)
      assert.equal(lastPeer?.killed.value, false)

      await supervisor.closeSession('s-b')
      assert.deepEqual(closeCalls, [a.created.sessionId, b.created.sessionId])
      assert.equal(supervisor.activeSessionCount, 0)
      assert.equal(supervisor.activeConnectionCount, 0)
      assert.equal(lastPeer?.killed.value, true)
    } finally {
      await supervisor.dispose()
    }
  })

  it('keeps per-session processes for drivers without supportsSharedProcess', async () => {
    const driver = createCustomAcpDriver({
      id: 'isolated-mock',
      displayName: 'Isolated Mock',
      command: 'mock',
    })
    let spawnCount = 0
    let sessionCounter = 0
    const peers: MockAgentPeer[] = []
    const supervisor = new AcpSupervisor({
      spawnImpl: () => {
        spawnCount += 1
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Isolated Mock', version: '1.0.0' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
                authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
              },
            })
          } else if (msg.method === 'session/new') {
            const sid = `iso-${++sessionCounter}`
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: [] } })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
        })
        peers.push(peer)
        return peer.child
      },
    })

    try {
      await supervisor.openSession('i-a', driver, { cwd: '/repo-a' })
      await supervisor.openSession('i-b', driver, { cwd: '/repo-b' })
      assert.equal(spawnCount, 2)
      assert.equal(supervisor.activeSessionCount, 2)
      assert.equal(supervisor.activeConnectionCount, 2)

      await supervisor.closeSession('i-a')
      assert.equal(peers[0]?.killed.value, true)
      assert.equal(peers[1]?.killed.value, false)
      assert.equal(supervisor.activeSessionCount, 1)
      assert.equal(supervisor.activeConnectionCount, 1)
    } finally {
      await supervisor.dispose()
    }
    assert.equal(peers[1]?.killed.value, true)
  })

  it('detaches all multiplexed sessions and emits an idle error when the shared process dies mid-turn', async () => {
    let sessionCounter = 0
    const events: Array<{ readonly key: string; readonly event: NormalizedSessionEvent }> = []
    let lastPeer: MockAgentPeer | undefined
    const supervisor = new AcpSupervisor({
      spawnImpl: () => {
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Crash Mock', version: '1.0.0' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
                authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: `crash-${++sessionCounter}`, configOptions: [] },
            })
          }
        })
        lastPeer = peer
        return peer.child
      },
      onEvent: (sessionKey, event) => {
        events.push({ key: sessionKey, event })
      },
    })

    try {
      const a = await supervisor.openSession('s-a', AGY_DRIVER, { cwd: '/repo-a' })
      await supervisor.openSession('s-b', AGY_DRIVER, { cwd: '/repo-b' })
      const promptPromise = supervisor.sendPrompt('s-a', [{ type: 'text', text: 'hang' }])
      await new Promise((resolve) => setTimeout(resolve, 10))
      lastPeer?.child.kill()

      await assert.rejects(promptPromise)
      assert.equal(supervisor.getSession('s-a'), undefined)
      assert.equal(supervisor.getSession('s-b'), undefined)
      assert.equal(supervisor.activeSessionCount, 0)
      assert.equal(supervisor.activeConnectionCount, 0)
      assert.equal(
        events.some(
          (e) =>
            e.key === 's-a' &&
            e.event.kind === 'state_update' &&
            e.event.state === 'idle' &&
            e.event.stopReason === 'error' &&
            e.event.sessionId === a.created.sessionId,
        ),
        true,
      )
    } finally {
      await supervisor.dispose()
    }
  })

  it('keeps a shared connection alive while another session open is in flight', async () => {
    let spawnCount = 0
    let sessionCounter = 0
    let releaseSecondNew: (() => void) | undefined
    let markSecondNewSeen: (() => void) | undefined
    const secondNewSeen = new Promise<void>((resolve) => {
      markSecondNewSeen = resolve
    })
    let lastPeer: MockAgentPeer | undefined
    const supervisor = new AcpSupervisor({
      spawnImpl: () => {
        spawnCount += 1
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Race Mock', version: '1.0.0' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
                authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
              },
            })
          } else if (msg.method === 'session/new') {
            const sid = `race-${++sessionCounter}`
            if (sessionCounter === 1) {
              p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: [] } })
            } else {
              releaseSecondNew = () => {
                p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: [] } })
              }
              markSecondNewSeen?.()
            }
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
        })
        lastPeer = peer
        return peer.child
      },
    })

    try {
      const a = await supervisor.openSession('race-a', AGY_DRIVER, { cwd: '/repo-a' })
      const openB = supervisor.openSession('race-b', AGY_DRIVER, { cwd: '/repo-b' })
      await secondNewSeen

      await supervisor.closeSession('race-a')
      assert.equal(lastPeer?.killed.value, false)
      assert.equal(supervisor.activeConnectionCount, 1)

      releaseSecondNew?.()
      const b = await openB
      assert.equal(spawnCount, 1)
      assert.equal(supervisor.activeConnectionCount, 1)
      assert.notEqual(a.created.sessionId, b.created.sessionId)
      assert.equal(supervisor.getSession('race-b')?.sessionId, b.created.sessionId)

      await supervisor.closeSession('race-b')
      assert.equal(lastPeer?.killed.value, true)
    } finally {
      await supervisor.dispose()
    }
  })

  it('keeps a shared connection alive when one concurrent open fails in flight', async () => {
    let spawnCount = 0
    let sessionCounter = 0
    let firstRequest: { readonly peer: MockAgentPeer; readonly id: unknown } | undefined
    let secondRequest: { readonly peer: MockAgentPeer; readonly id: unknown } | undefined
    let markFirstSeen: (() => void) | undefined
    let markSecondSeen: (() => void) | undefined
    const firstSeen = new Promise<void>((resolve) => {
      markFirstSeen = resolve
    })
    const secondSeen = new Promise<void>((resolve) => {
      markSecondSeen = resolve
    })
    const supervisor = new AcpSupervisor({
      spawnImpl: () => {
        spawnCount += 1
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Failure Mock', version: '1.0.0' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
                authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
              },
            })
          } else if (msg.method === 'session/new') {
            const request = { peer: p, id: msg.id }
            if (sessionCounter === 0) firstRequest = request
            else secondRequest = request
            sessionCounter += 1
            if (sessionCounter === 1) markFirstSeen?.()
            else markSecondSeen?.()
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
        })
        return peer.child
      },
    })

    try {
      const failingOpen = supervisor.openSession('fail-a', AGY_DRIVER, { cwd: '/repo-a' })
      await firstSeen
      const successfulOpen = supervisor.openSession('fail-b', AGY_DRIVER, { cwd: '/repo-b' })
      await secondSeen

      firstRequest?.peer.send({
        jsonrpc: '2.0',
        id: firstRequest.id,
        error: { code: -32000, message: 'session/new failed' },
      })
      await assert.rejects(failingOpen)
      assert.equal(supervisor.activeConnectionCount, 1)

      secondRequest?.peer.send({
        jsonrpc: '2.0',
        id: secondRequest.id,
        result: { sessionId: 'surviving-session', configOptions: [] },
      })
      const b = await successfulOpen
      assert.equal(spawnCount, 1)
      assert.equal(supervisor.activeConnectionCount, 1)
      assert.equal(supervisor.getSession('fail-b')?.sessionId, b.created.sessionId)
      assert.equal(supervisor.getSession('fail-a'), undefined)
    } finally {
      await supervisor.dispose()
    }
  })

  it('keeps replay notifications emitted during resume on a live shared connection', async () => {
    let spawnCount = 0
    let sessionCounter = 0
    const closeCalls: string[] = []
    const events: Array<{ readonly key: string; readonly event: NormalizedSessionEvent }> = []
    const supervisor = new AcpSupervisor({
      spawnImpl: () => {
        spawnCount += 1
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Resume Replay Mock', version: '1.0.0' },
                agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
                authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: `replay-${++sessionCounter}`, configOptions: [] },
            })
          } else if (msg.method === 'session/close') {
            const sid = (msg.params as { sessionId: string }).sessionId
            closeCalls.push(sid)
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          } else if (msg.method === 'session/resume') {
            const sid = (msg.params as { sessionId: string }).sessionId
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, configOptions: [] } })
            p.send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'replay-m1',
                  content: { type: 'text', text: 'replay-early' },
                },
              },
            })
          }
        })
        return peer.child
      },
      onEvent: (sessionKey, event) => {
        events.push({ key: sessionKey, event })
      },
    })

    try {
      const a = await supervisor.openSession('resume-a', AGY_DRIVER, { cwd: '/repo-a' })
      await supervisor.openSession('resume-b', AGY_DRIVER, { cwd: '/repo-b' })
      const sidA = a.created.sessionId
      await supervisor.closeSession('resume-a')
      assert.deepEqual(closeCalls, [sidA])
      assert.equal(spawnCount, 1)

      const resumed = await supervisor.resumeSession('resume-a', AGY_DRIVER, {
        cwd: '/repo-a',
        driverSessionId: sidA,
      })
      assert.equal(resumed.resumed, true)
      assert.equal(spawnCount, 1)
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(
        events.some(
          (e) =>
            e.key === 'resume-a' &&
            e.event.kind === 'message_chunk' &&
            e.event.sessionId === sidA &&
            e.event.role === 'assistant' &&
            e.event.text === 'replay-early',
        ),
        true,
      )
    } finally {
      await supervisor.dispose()
    }
  })

  it('releases the turn slot when closing a session during an ACP v2 turn on a shared process', async () => {
    let spawnCount = 0
    let sessionCounter = 0
    let markPromptSeen: (() => void) | undefined
    const promptSeen = new Promise<void>((resolve) => {
      markPromptSeen = resolve
    })
    let lastPeer: MockAgentPeer | undefined
    const supervisor = new AcpSupervisor({
      maxConcurrentTurns: 1,
      spawnImpl: () => {
        spawnCount += 1
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 2,
                info: { name: 'V2 Shared Mock', version: '2.0.0' },
                capabilities: { session: { close: {} } },
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: `v2-${++sessionCounter}`, configOptions: [] },
            })
          } else if (msg.method === 'session/prompt') {
            const params = msg.params as { sessionId: string; prompt: Array<{ text?: string }> }
            p.send({ jsonrpc: '2.0', id: msg.id, result: { messageId: `u-${params.sessionId}` } })
            markPromptSeen?.()
            if (params.prompt?.[0]?.text === 'complete') {
              queueMicrotask(() => {
                p.send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: params.sessionId,
                    update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
                  },
                })
              })
            }
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
        })
        lastPeer = peer
        return peer.child
      },
    })

    try {
      await supervisor.openSession('v2-a', AGY_DRIVER, { cwd: '/repo-a' })
      await supervisor.openSession('v2-b', AGY_DRIVER, { cwd: '/repo-b' })
      const promptA = supervisor.sendPrompt('v2-a', [{ type: 'text', text: 'hang' }])
      await promptSeen

      await supervisor.closeSession('v2-a')
      const resA = await promptA
      assert.equal(resA.stopReason, 'cancelled')
      assert.equal(supervisor.runningTurnCount, 0)
      assert.equal(supervisor.queuedTurnCount, 0)

      const resB = await supervisor.sendPrompt('v2-b', [{ type: 'text', text: 'complete' }])
      assert.equal(resB.stopReason, 'end_turn')
      assert.equal(spawnCount, 1)

      await supervisor.closeSession('v2-b')
      assert.equal(lastPeer?.killed.value, true)
    } finally {
      await supervisor.dispose()
    }
  })

  it('separates shared connections when spawn env differs', async () => {
    let spawnCount = 0
    let sessionCounter = 0
    const supervisor = new AcpSupervisor({
      spawnImpl: () => {
        spawnCount += 1
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Env Mock', version: '1.0.0' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
                authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: `env-${++sessionCounter}`, configOptions: [] },
            })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
        })
        return peer.child
      },
    })

    try {
      await supervisor.openSession('env-a', AGY_DRIVER, { cwd: '/repo-a', env: { PATH: '/one' } })
      await supervisor.openSession('env-b', AGY_DRIVER, { cwd: '/repo-b', env: { PATH: '/two' } })
      await supervisor.openSession('env-a2', AGY_DRIVER, { cwd: '/repo-c', env: { PATH: '/one' } })
      assert.equal(spawnCount, 2)
      assert.equal(supervisor.activeConnectionCount, 2)
      assert.equal(supervisor.activeSessionCount, 3)
    } finally {
      await supervisor.dispose()
    }
  })

  it('rejects a sendPrompt promptly when the caller signal is already aborted', async () => {
    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Abort Mock', version: '1.0.0' },
            agentCapabilities: { sessionCapabilities: { close: {} } },
            authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
          },
        })
      } else if (msg.method === 'session/new') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'abort-sid', configOptions: [] } })
      }
    })
    const client = new AcpClient({ transport: peer.transport })
    try {
      await client.initialize({ preferredVersion: 1 })
      const created = await client.createSession({ cwd: '/repo' })
      await assert.rejects(() =>
        client.sendPrompt(created.sessionId, [{ type: 'text', text: 'x' }], {
          signal: AbortSignal.abort(),
        }),
      )
    } finally {
      client.close()
    }
  })
})

describe('packages/acp-runtime vendor plugin triggers', () => {
  it('AGY vendor plugin keeps originChildDriverSessionId and manage_subagents triggers', () => {
    const trigger = AGY_DRIVER.vendorPlugin?.isSubagentTriggerTool
    assert.ok(trigger)
    assert.equal(trigger({ originChildDriverSessionId: 'child-1' }), true)
    assert.equal(trigger({ name: 'manage_subagents' }), true)
    assert.equal(trigger({ name: 'agy:manage_subagents' }), true)
    assert.equal(trigger({ name: 'spawn_agent' }), true)
    assert.equal(trigger({ isSubagentTool: true }), true)
    assert.equal(trigger({ name: 'read_file', title: 'Read file' }), false)
  })
})
