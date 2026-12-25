import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  AGY_DRIVER,
  AcpClient,
  AcpSupervisor,
  JsonRpcError,
  buildSpawnSpec,
  checkRecommendedVersion,
  createCustomAcpDriver,
  normalizeConfigOptions,
  normalizeInitializeResult,
  normalizeSessionUpdate,
  parseAgyModelsProbeOutput,
  parseAgyUsageProbeOutput,
  toWireMcpServers,
  validateMcpBudget,
  type AcpResumeSessionClientOptions,
  type AcpSpawnCommand,
  type AcpTransport,
  type ManagedChildProcess,
  type NormalizedSessionEvent,
} from '../src/index.ts'

const agyFixture = JSON.parse(
  readFileSync(new URL('./fixtures/agy-1.5.30.json', import.meta.url), 'utf8'),
) as Record<string, any>

const agy162Fixture = JSON.parse(
  readFileSync(new URL('./fixtures/agy-1.6.2.json', import.meta.url), 'utf8'),
) as Record<string, any>

const testSharedSpawnCwdRoot = mkdtempSync(join(tmpdir(), 'metis-acp-runtime-test-'))
const testSharedSpawnCwd = join(testSharedSpawnCwdRoot, 'acp-cwd')
after(() => {
  safeRemoveTree(testSharedSpawnCwdRoot)
})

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

    assert.equal(AGY_DRIVER.minRecommendedVersion, '1.6.2')
    assert.equal(AGY_DRIVER.lastVerifiedVersion, '1.6.2')
    assert.equal(checkRecommendedVersion('1.5.20', AGY_DRIVER.minRecommendedVersion) !== undefined, true)
    assert.equal(checkRecommendedVersion('1.5.30', AGY_DRIVER.minRecommendedVersion) !== undefined, true)
    assert.equal(checkRecommendedVersion('1.6.2', AGY_DRIVER.minRecommendedVersion), undefined)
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
      sharedSpawnCwd: testSharedSpawnCwd,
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
      sharedSpawnCwd: testSharedSpawnCwd,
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
      sharedSpawnCwd: testSharedSpawnCwd,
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
      sharedSpawnCwd: testSharedSpawnCwd,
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
      sharedSpawnCwd: testSharedSpawnCwd,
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
      sharedSpawnCwd: testSharedSpawnCwd,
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
      sharedSpawnCwd: testSharedSpawnCwd,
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
      sharedSpawnCwd: testSharedSpawnCwd,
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
      sharedSpawnCwd: testSharedSpawnCwd,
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
      sharedSpawnCwd: testSharedSpawnCwd,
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

describe('packages/acp-runtime Milestone 2 Layer 1 capabilities', () => {
  it('detects supportsSessionOptions across v1.39 and v2 initialize shapes and advertises client plan capability', async () => {
    const v1 = normalizeInitializeResult({
      protocolVersion: 1,
      agentInfo: { name: 'v1-agent', version: '1.39.0' },
      agentCapabilities: {
        sessionCapabilities: {
          options: {},
          fork: {},
        },
      },
    })
    assert.equal(v1.capabilities.supportsSessionOptions, true)

    const v2 = normalizeInitializeResult({
      protocolVersion: 2,
      info: { name: 'v2-agent', version: '2.0.0' },
      capabilities: {
        session: {
          options: {},
        },
      },
    })
    assert.equal(v2.capabilities.supportsSessionOptions, true)

    const v2Without = normalizeInitializeResult({
      protocolVersion: 2,
      info: { name: 'v2-minimal', version: '2.0.0' },
      capabilities: { session: {} },
    })
    assert.equal(v2Without.capabilities.supportsSessionOptions, false)

    const initParams: Record<string, unknown>[] = []
    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        initParams.push(msg.params as Record<string, unknown>)
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: 'cap-check', version: '2.0.0' },
            capabilities: { session: { options: {} } },
          },
        })
      }
    })
    const client = new AcpClient({ transport: peer.transport })
    try {
      await client.initialize({ preferredVersion: 2 })
      const caps = initParams[0]?.capabilities as Record<string, unknown> | undefined
      assert.deepEqual(caps?.plan, {})
      assert.deepEqual(caps?.elicitation, { form: {}, url: {} })
    } finally {
      client.close()
    }
  })

  it('supports AcpClient.getSessionOptions success and graceful -32601 fallback without poisoning the connection', async () => {
    const successPeer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: 'opts-agent', version: '2.0.0' },
            capabilities: { session: { options: {} } },
          },
        })
      } else if (msg.method === 'session/options') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            configOptions: [
              {
                id: 'model',
                name: 'Model',
                category: 'model',
                type: 'select',
                currentValue: 'sonnet-4',
                defaultValue: 'sonnet-4',
                options: [
                  {
                    name: 'Recommended',
                    options: [
                      { value: 'sonnet-4', name: 'Claude Sonnet 4', description: 'Balanced' },
                      { value: 'opus-4', name: 'Claude Opus 4' },
                    ],
                  },
                ],
              },
              {
                id: 'web_search',
                name: 'Web Search',
                description: 'Enable live web queries',
                type: 'boolean',
                currentValue: true,
                defaultValue: false,
              },
            ],
            modes: {
              currentModeId: 'default',
              availableModes: [
                { id: 'plan', name: 'Plan', description: 'Read-only planning' },
                { id: 'default', name: 'Default' },
              ],
            },
          },
        })
      }
    })
    const client = new AcpClient({ transport: successPeer.transport })
    try {
      await client.initialize({ preferredVersion: 2 })
      const res = await client.getSessionOptions({ cwd: '/workspace', additionalDirectories: ['/extra'] })
      assert.equal(res.supported, true)
      assert.equal(res.configOptions.length, 2)
      assert.equal(res.configOptions[0]?.type, 'select')
      assert.equal(res.configOptions[0]?.options[0]?.group, 'Recommended')
      assert.equal(res.configOptions[1]?.type, 'boolean')
      assert.equal(res.configOptions[1]?.currentValue, true)
      assert.equal(res.configOptions[1]?.defaultValue, false)
      assert.equal(res.modes?.currentModeId, 'default')
      assert.equal(res.modes?.availableModes.length, 2)
    } finally {
      client.close()
    }

    // -32601 Method Not Found should return supported: false and keep the connection usable
    const fallbackPeer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'legacy-agent', version: '1.0.0' },
            agentCapabilities: {},
          },
        })
      } else if (msg.method === 'session/options') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method not found: session/options' },
        })
      } else if (msg.method === 'session/new') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 'still-alive-1', configOptions: [] },
        })
      }
    })
    const fallbackClient = new AcpClient({ transport: fallbackPeer.transport })
    try {
      await fallbackClient.initialize({ preferredVersion: 1 })
      const res = await fallbackClient.getSessionOptions({ cwd: '/workspace' })
      assert.deepEqual(res, { supported: false, configOptions: [] })
      assert.equal(fallbackClient.isClosed, false)
      const created = await fallbackClient.createSession({ cwd: '/workspace' })
      assert.equal(created.sessionId, 'still-alive-1')
    } finally {
      fallbackClient.close()
    }
  })

  it('supports AcpSupervisor.getSessionOptions pre-session preview and closes temporary connection afterward', async () => {
    const supervisor = new AcpSupervisor({
      sharedSpawnCwd: testSharedSpawnCwd,
      spawnImpl: () => {
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 2,
                info: { name: 'sup-opts', version: '2.0.0' },
                capabilities: { session: { options: {} } },
              },
            })
          } else if (msg.method === 'session/options') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                configOptions: [
                  { id: 'fast_mode', name: 'Fast Mode', type: 'boolean', currentValue: false },
                ],
              },
            })
          }
        })
        return peer.child
      },
    })
    try {
      const res = await supervisor.getSessionOptions(AGY_DRIVER, { cwd: '/repo' })
      assert.equal(res.supported, true)
      assert.equal(res.configOptions[0]?.id, 'fast_mode')
      assert.equal(res.configOptions[0]?.currentValue, false)
      assert.equal(supervisor.activeConnectionCount, 0)
    } finally {
      await supervisor.dispose()
    }
  })

  it('normalizes strongly typed plan, plan_update, and plan_removed updates', () => {
    const initial = normalizeSessionUpdate('s-plan', {
      sessionUpdate: 'plan',
      planId: 'p-1',
      title: 'Rollout plan',
      entries: [
        { id: 'e-1', content: 'Design protocol', priority: 'high', status: 'completed' },
        { id: 'e-2', content: 'Implement client', priority: 'MEDIUM', status: 'in-progress' },
        { content: 'Run tests', status: 'todo' },
        { content: 'Legacy cleanup', priority: 'low', status: 'canceled' },
        { content: 'Broken step', status: 'error' },
        { content: '' },
      ],
    })
    assert.equal(initial.length, 1)
    assert.deepEqual(initial[0], {
      kind: 'plan',
      sessionId: 's-plan',
      planId: 'p-1',
      title: 'Rollout plan',
      entries: [
        { id: 'e-1', content: 'Design protocol', priority: 'high', status: 'completed' },
        { id: 'e-2', content: 'Implement client', priority: 'medium', status: 'in_progress' },
        { content: 'Run tests', status: 'pending' },
        { content: 'Legacy cleanup', priority: 'low', status: 'cancelled' },
        { content: 'Broken step', status: 'failed' },
      ],
    })

    const updated = normalizeSessionUpdate('s-plan', {
      sessionUpdate: 'plan_update',
      plan: {
        id: 'p-1',
        title: 'Updated plan',
        entries: [{ title: 'Ship release', priority: 'high', status: 'done' }],
      },
    })
    assert.deepEqual(updated[0], {
      kind: 'plan',
      sessionId: 's-plan',
      planId: 'p-1',
      title: 'Updated plan',
      entries: [{ content: 'Ship release', priority: 'high', status: 'completed' }],
    })

    const removed = normalizeSessionUpdate('s-plan', {
      sessionUpdate: 'plan_removed',
      planId: 'p-1',
    })
    assert.deepEqual(removed[0], {
      kind: 'plan',
      sessionId: 's-plan',
      planId: 'p-1',
      entries: [],
      removed: true,
    })
  })

  it('normalizes select (flat & grouped) and boolean configOptions and sends boolean setConfigOption', async () => {
    const normalized = normalizeConfigOptions([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'm-a',
        defaultValue: 'm-a',
        options: [
          { value: 'm-a', name: 'Model A', group: 'Fast' },
          {
            name: 'Reasoning',
            options: [{ value: 'm-b', name: 'Model B', description: 'Deep' }],
          },
        ],
      },
      {
        id: 'strict_sandbox',
        name: 'Strict Sandbox',
        description: 'Restrict network access',
        type: 'boolean',
        currentValue: true,
        defaultValue: false,
      },
      {
        id: 'inferred_bool',
        name: 'Inferred Bool',
        currentValue: false,
      },
    ])

    assert.equal(normalized.length, 3)
    assert.equal(normalized[0]?.options.length, 2)
    assert.equal(normalized[0]?.options[0]?.group, 'Fast')
    assert.equal(normalized[0]?.options[1]?.group, 'Reasoning')
    assert.equal(normalized[1]?.type, 'boolean')
    assert.equal(normalized[1]?.currentValue, true)
    assert.equal(normalized[1]?.defaultValue, false)
    assert.deepEqual(normalized[1]?.options, [])
    assert.equal(normalized[2]?.type, 'boolean')
    assert.equal(normalized[2]?.currentValue, false)

    const setRequests: Record<string, unknown>[] = []
    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: 'cfg-agent', version: '2.0.0' },
            capabilities: { session: {} },
          },
        })
      } else if (msg.method === 'session/set_config_option') {
        setRequests.push(msg.params as Record<string, unknown>)
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            configOptions: [
              { id: 'strict_sandbox', name: 'Strict Sandbox', type: 'boolean', currentValue: true },
            ],
          },
        })
      }
    })
    const client = new AcpClient({ transport: peer.transport })
    try {
      await client.initialize({ preferredVersion: 2 })
      const updated = await client.setConfigOption('s-cfg', 'strict_sandbox', true)
      assert.deepEqual(setRequests[0], {
        sessionId: 's-cfg',
        configId: 'strict_sandbox',
        value: true,
        type: 'boolean',
      })
      assert.equal(updated[0]?.type, 'boolean')
      assert.equal(updated[0]?.currentValue, true)
    } finally {
      client.close()
    }
  })

  it('handles elicitation/create (form + url) and routes elicitation/complete to the owning session', async () => {
    const receivedElicitations: Array<{ sessionKey: string; req: unknown }> = []
    const receivedEvents: Array<{ sessionKey: string; event: NormalizedSessionEvent }> = []
    let activePeer: MockAgentPeer | undefined
    let sessionSeq = 0

    const supervisor = new AcpSupervisor({
      sharedSpawnCwd: testSharedSpawnCwd,
      onEvent: (sessionKey, event) => {
        receivedEvents.push({ sessionKey, event })
      },
      onElicitationRequest: (sessionKey, req) => {
        receivedElicitations.push({ sessionKey, req })
        if (req.mode === 'form') {
          return { action: 'accept', content: { apiKey: 'secret-token', retries: 3 } }
        }
        return { action: 'accept' }
      },
      spawnImpl: () => {
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 2,
                info: { name: 'elic-agent', version: '2.0.0' },
                capabilities: { session: {} },
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: `drv-${++sessionSeq}`, configOptions: [] },
            })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
        })
        activePeer = peer
        return peer.child
      },
    })

    try {
      await supervisor.openSession('key-1', AGY_DRIVER, { cwd: '/repo-1' })
      await supervisor.openSession('key-2', AGY_DRIVER, { cwd: '/repo-2' })
      assert.ok(activePeer)

      // 1. Form elicitation targeting session drv-1
      activePeer.send({
        jsonrpc: '2.0',
        id: 'agent-req-1',
        method: 'elicitation/create',
        params: {
          elicitationId: 'el-form-1',
          sessionId: 'drv-1',
          mode: 'form',
          title: 'Credentials',
          message: 'Enter API token',
          requestedSchema: {
            type: 'object',
            properties: {
              apiKey: { type: 'string', format: 'password', minLength: 4 },
              retries: { type: 'integer', minimum: 1, maximum: 5, default: 2 },
              tags: { type: 'array', items: { type: 'string', enum: ['prod', 'dev'] } },
            },
            required: ['apiKey'],
          },
        },
      })

      // 2. URL elicitation targeting session drv-2
      activePeer.send({
        jsonrpc: '2.0',
        id: 'agent-req-2',
        method: 'elicitation/create',
        params: {
          elicitationId: 'el-url-2',
          sessionId: 'drv-2',
          mode: 'url',
          message: 'Complete OAuth login',
          url: 'https://auth.example.com/authorize?state=123',
        },
      })

      await new Promise((resolve) => setTimeout(resolve, 20))

      assert.equal(receivedElicitations.length, 2)
      assert.equal(receivedElicitations[0]?.sessionKey, 'key-1')
      const formReq = receivedElicitations[0]?.req as {
        elicitationId?: string
        mode: string
        schema?: { properties: Record<string, { type: string; format?: string }>; required?: string[] }
      }
      assert.equal(formReq.elicitationId, 'el-form-1')
      assert.equal(formReq.mode, 'form')
      assert.equal(formReq.schema?.properties.apiKey?.format, 'password')
      assert.deepEqual(formReq.schema?.required, ['apiKey'])

      assert.equal(receivedElicitations[1]?.sessionKey, 'key-2')
      const urlReq = receivedElicitations[1]?.req as {
        elicitationId?: string
        mode: string
        url?: string
      }
      assert.equal(urlReq.elicitationId, 'el-url-2')
      assert.equal(urlReq.mode, 'url')
      assert.equal(urlReq.url, 'https://auth.example.com/authorize?state=123')

      // 3. elicitation/complete notification WITHOUT sessionId should route via elicitationId -> key-2
      activePeer.send({
        jsonrpc: '2.0',
        method: 'elicitation/complete',
        params: { elicitationId: 'el-url-2' },
      })

      await new Promise((resolve) => setTimeout(resolve, 20))

      const completeEvents = receivedEvents.filter((entry) => entry.event.kind === 'elicitation_complete')
      assert.equal(completeEvents.length, 1)
      assert.equal(completeEvents[0]?.sessionKey, 'key-2')
      assert.deepEqual(completeEvents[0]?.event, {
        kind: 'elicitation_complete',
        elicitationId: 'el-url-2',
      })
    } finally {
      await supervisor.dispose()
    }
  })

  it('advertises session.compaction and session.notices in both v2 and v1 initialize capabilities', async () => {
    const v2Seen: Record<string, unknown>[] = []
    const v2Peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        v2Seen.push(msg.params as Record<string, unknown>)
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 2, info: { name: 'cap-v2' }, capabilities: { session: {} } },
        })
      }
    })
    const v2Client = new AcpClient({ transport: v2Peer.transport })
    try {
      await v2Client.initialize({ preferredVersion: 2 })
      const caps = v2Seen[0]?.capabilities as Record<string, unknown> | undefined
      assert.deepEqual(caps?.session, { compaction: {}, notices: {} })
      assert.deepEqual(caps?.elicitation, { form: {}, url: {} })
      assert.deepEqual(caps?.plan, {})
      assert.deepEqual(caps?.subagents, {})
    } finally {
      v2Client.close()
    }

    const v1Seen: Record<string, unknown>[] = []
    const v1Peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        v1Seen.push(msg.params as Record<string, unknown>)
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentInfo: { name: 'cap-v1' }, agentCapabilities: {} },
        })
      }
    })
    const v1Client = new AcpClient({ transport: v1Peer.transport })
    try {
      await v1Client.initialize({ preferredVersion: 1 })
      const clientCaps = v1Seen[0]?.clientCapabilities as Record<string, unknown> | undefined
      assert.deepEqual(clientCaps?.session, { compaction: {}, notices: {} })
      assert.deepEqual(clientCaps?.elicitation, { form: {}, url: {} })
      assert.deepEqual(clientCaps?.plan, {})
      assert.deepEqual(clientCaps?.subagents, {})
    } finally {
      v1Client.close()
    }
  })

  it('normalizes ACP notice updates across severities, field aliases, and actionUrl sanitization', () => {
    const warnNotice = normalizeSessionUpdate('s-notice', {
      sessionUpdate: 'notice',
      severity: 'warn',
      title: 'Approaching Rate Limit',
      description: 'You have 10% quota remaining.',
      code: 'RATE_LIMIT_WARN',
      actionUrl: 'https://status.example.com/quota',
    })
    assert.deepEqual(warnNotice, [
      {
        kind: 'notice',
        sessionId: 's-notice',
        severity: 'warning',
        title: 'Approaching Rate Limit',
        message: 'You have 10% quota remaining.',
        code: 'RATE_LIMIT_WARN',
        actionUrl: 'https://status.example.com/quota',
      },
    ])

    const fatalByType = normalizeSessionUpdate('s-notice', {
      type: 'notice',
      severity: 'fatal',
      message: 'Backend session expired',
      code: 'SESSION_EXPIRED',
      url: 'javascript:alert(1)',
    })
    assert.deepEqual(fatalByType, [
      {
        kind: 'notice',
        sessionId: 's-notice',
        severity: 'error',
        message: 'Backend session expired',
        code: 'SESSION_EXPIRED',
      },
    ])

    const remoteHttpRejected = normalizeSessionUpdate('s-notice', {
      sessionUpdate: 'notice',
      severity: 'info',
      message: 'Check status',
      actionUrl: 'http://evil.example.com/phish',
    })
    assert.deepEqual(remoteHttpRejected, [
      {
        kind: 'notice',
        sessionId: 's-notice',
        severity: 'info',
        message: 'Check status',
      },
    ])

    const localhostAllowed = normalizeSessionUpdate('s-notice', {
      sessionUpdate: 'notice',
      severity: 'info',
      message: 'Local docs',
      actionUrl: 'http://localhost:4123/help',
    })
    assert.equal(localhostAllowed[0]?.kind, 'notice')
    if (localhostAllowed[0]?.kind === 'notice') {
      assert.equal(localhostAllowed[0].actionUrl, 'http://localhost:4123/help')
    }
  })

  it('normalizes compaction_update lifecycle variants and compaction_summary_chunk streams', () => {
    const started = normalizeSessionUpdate('s-cmp', {
      sessionUpdate: 'compaction_update',
      compactionId: 'cmp-1',
      status: 'in_progress',
      previousTokens: 120_000,
    })
    assert.deepEqual(started, [
      {
        kind: 'compaction_update',
        sessionId: 's-cmp',
        compactionId: 'cmp-1',
        status: 'started',
        beforeTokens: 120_000,
      },
    ])

    const completed = normalizeSessionUpdate('s-cmp', {
      sessionUpdate: 'compaction_update',
      compactionId: 'cmp-1',
      status: 'done',
      tokensBefore: 120_000,
      tokensAfter: 24_500,
      summary: 'Retained architecture constraints and active tasks.',
    })
    assert.deepEqual(completed, [
      {
        kind: 'compaction_update',
        sessionId: 's-cmp',
        compactionId: 'cmp-1',
        status: 'completed',
        beforeTokens: 120_000,
        afterTokens: 24_500,
        summary: 'Retained architecture constraints and active tasks.',
      },
    ])

    const failed = normalizeSessionUpdate('s-cmp', {
      sessionUpdate: 'compaction_update',
      compactionId: 'cmp-2',
      status: 'error',
      beforeTokens: 90_000,
      error: { message: 'Summary model timed out' },
    })
    assert.deepEqual(failed, [
      {
        kind: 'compaction_update',
        sessionId: 's-cmp',
        compactionId: 'cmp-2',
        status: 'failed',
        beforeTokens: 90_000,
        errorMessage: 'Summary model timed out',
      },
    ])

    const chunkFromContent = normalizeSessionUpdate('s-cmp', {
      sessionUpdate: 'compaction_summary_chunk',
      compactionId: 'cmp-1',
      content: { type: 'text', text: 'Kept files: ' },
    })
    const chunkFromDelta = normalizeSessionUpdate('s-cmp', {
      sessionUpdate: 'compaction_summary_chunk',
      compactionId: 'cmp-1',
      delta: 'runtime.ts, ',
    })
    const chunkFromText = normalizeSessionUpdate('s-cmp', {
      sessionUpdate: 'compaction_summary_chunk',
      compactionId: 'cmp-1',
      text: 'normalizer.ts',
    })
    assert.deepEqual(chunkFromContent, [
      { kind: 'compaction_summary_chunk', sessionId: 's-cmp', compactionId: 'cmp-1', text: 'Kept files: ' },
    ])
    assert.deepEqual(chunkFromDelta, [
      { kind: 'compaction_summary_chunk', sessionId: 's-cmp', compactionId: 'cmp-1', text: 'runtime.ts, ' },
    ])
    assert.deepEqual(chunkFromText, [
      { kind: 'compaction_summary_chunk', sessionId: 's-cmp', compactionId: 'cmp-1', text: 'normalizer.ts' },
    ])
  })

  it('normalizes token_usage, rich usage_update, and guards non-USD costCurrency from polluting costUsd', () => {
    const tokenUsage = normalizeSessionUpdate('s-usage', {
      sessionUpdate: 'token_usage',
      inputTokens: 4200,
      outputTokens: 650,
      thoughtTokens: 320,
      cachedReadTokens: 2100,
      cachedWriteTokens: 400,
      totalTokens: 5170,
      model: 'claude-sonnet-4-6',
      cost: { amount: 0.0185, currency: 'usd' },
    })
    assert.deepEqual(tokenUsage, [
      {
        kind: 'usage',
        sessionId: 's-usage',
        usage: {
          inputTokens: 4200,
          outputTokens: 650,
          thoughtTokens: 320,
          cachedReadTokens: 2100,
          cachedWriteTokens: 400,
          totalTokens: 5170,
          model: 'claude-sonnet-4-6',
          costUsd: 0.0185,
          costCurrency: 'USD',
        },
      },
    ])

    const eurUsage = normalizeSessionUpdate('s-usage', {
      sessionUpdate: 'usage_update',
      used: 18_000,
      size: 200_000,
      cost: { amount: 0.45, currency: 'EUR' },
    })
    assert.deepEqual(eurUsage, [
      {
        kind: 'usage',
        sessionId: 's-usage',
        usage: {
          contextUsedTokens: 18_000,
          contextWindowTokens: 200_000,
          costCurrency: 'EUR',
        },
      },
    ])

    const omittedCurrencyUsage = normalizeSessionUpdate('s-usage', {
      sessionUpdate: 'usage_update',
      used: 9_000,
      size: 100_000,
      cost: { amount: 0.02 },
    })
    assert.deepEqual(omittedCurrencyUsage, [
      {
        kind: 'usage',
        sessionId: 's-usage',
        usage: {
          contextUsedTokens: 9_000,
          contextWindowTokens: 100_000,
          costUsd: 0.02,
        },
      },
    ])

    const negativeCostUsage = normalizeSessionUpdate('s-usage', {
      sessionUpdate: 'usage_update',
      used: 10_000,
      size: 100_000,
      cost: { amount: -0.05, currency: 'USD' },
    })
    assert.deepEqual(negativeCostUsage, [
      {
        kind: 'usage',
        sessionId: 's-usage',
        usage: {
          contextUsedTokens: 10_000,
          contextWindowTokens: 100_000,
          costCurrency: 'USD',
        },
      },
    ])
  })
})

describe('packages/acp-runtime Wave 1C agy 1.6.2 alignment, _meta, stdio wire, resume & sharedSpawnCwd', () => {
  it('renegotiates and normalizes agy 1.6.2 golden fixture cleanly with built-in commands only', async () => {
    assert.equal(agy162Fixture.schemaVersion, 1)
    assert.equal(agy162Fixture.cliVersion, '1.6.2')
    assert.deepEqual(agy162Fixture.rpcSupport, {
      'auth/status': false,
      'session/options': false,
      'session/new': true,
      'session/list': true,
      'session/resume': true,
      'session/fork': true,
      'session/rewind': false,
      'session/close': true,
      'quota/status': false,
    })

    const expectedBuiltins = [
      'agy-customizations',
      'antigravity-guide',
      'boost',
      'browser',
      'compact',
      'goal',
      'grill-me',
      'learn',
      'plan',
      'run-workflow',
      'schedule',
      'swarm',
      'teamwork',
      'usage',
    ]
    assert.deepEqual(agy162Fixture.availableCommandNames, expectedBuiltins)

    const peers: MockAgentPeer[] = []
    const negotiated = await AcpClient.connectWithNegotiation(() => {
      const peer = createMockAgentPeer((msg, p) => {
        if (msg.method === 'initialize') {
          const params = msg.params as Record<string, unknown>
          const resp =
            params.protocolVersion === 2
              ? agy162Fixture.initializeV2Response
              : agy162Fixture.initializeV1Response
          p.send({ jsonrpc: '2.0', id: msg.id, result: resp })
        } else if (msg.method === 'session/new') {
          p.send({ jsonrpc: '2.0', id: msg.id, result: agy162Fixture.sessionNewResponse })
        }
      })
      peers.push(peer)
      return peer.transport
    })

    try {
      assert.equal(negotiated.renegotiatedAsV1, true)
      assert.equal(peers.length, 2)
      assert.equal(peers[0]?.killed.value, true)
      assert.equal(negotiated.capabilities.protocolVersion, 1)
      assert.equal(negotiated.capabilities.agentVersion, '1.6.2')
      assert.equal(negotiated.capabilities.supportsList, true)
      assert.equal(negotiated.capabilities.supportsResume, true)
      assert.equal(negotiated.capabilities.supportsFork, true)
      assert.equal(negotiated.capabilities.supportsClose, true)
      assert.equal(negotiated.capabilities.supportsAdditionalDirectories, true)
      assert.equal(negotiated.capabilities.supportsHttpMcp, true)
      assert.equal(negotiated.capabilities.supportsSessionOptions, false)
      assert.equal(negotiated.capabilities.supportsAuthStatus, false)
      assert.equal(negotiated.capabilities.supportsQuotaStatus, false)
      assert.equal(negotiated.capabilities.supportsRewind, false)
      assert.equal(
        negotiated.authMethods.some((m) => m.id === 'terminal-login' && m.type === 'terminal'),
        true,
      )

      const created = await negotiated.client.createSession({ cwd: '/workspace/demo' })
      assert.equal(created.sessionId, '00000000-0000-4000-8000-000000000002')
      assert.equal(created.configOptions.length, 3)
      assert.equal(created.configOptions[0]?.id, 'model')
      assert.equal(created.configOptions[0]?.currentValue, 'gemini-4-neon')
      assert.equal(created.configOptions[0]?.options.length, 8)
      assert.equal(created.configOptions[1]?.id, 'thought_level')
      assert.equal(created.configOptions[2]?.id, 'mode')
      assert.deepEqual(created.tier, { id: 'g1-ultra-tier', name: 'Google AI Ultra' })
    } finally {
      negotiated.client.close()
    }

    const usageEvents = normalizeSessionUpdate('s-162', agy162Fixture.initialUsageUpdate)
    assert.deepEqual(usageEvents, [
      { kind: 'usage', sessionId: 's-162', usage: { contextUsedTokens: 0, contextWindowTokens: 1_048_576 } },
    ])

    const cmdEvents = normalizeSessionUpdate('s-162', agy162Fixture.availableCommandsUpdate)
    assert.equal(cmdEvents.length, 1)
    assert.equal(cmdEvents[0]?.kind, 'available_commands')
    if (cmdEvents[0]?.kind === 'available_commands') {
      assert.deepEqual(
        cmdEvents[0].commands.map((c) => c.name),
        expectedBuiltins,
      )
    }
  })

  it('preserves _meta on AcpToolCallSnapshot for tool_call and tool_call_update', () => {
    const startEvents = normalizeSessionUpdate('s-meta', {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-meta-1',
      status: 'in_progress',
      _meta: {
        antigravity: { toolName: 'call_mcp_tool', serverName: 'metis' },
        traceId: 'trace-1',
      },
    })
    assert.equal(startEvents.length, 1)
    assert.equal(startEvents[0]?.kind, 'tool_call')
    if (startEvents[0]?.kind === 'tool_call') {
      assert.equal(startEvents[0].tool.name, 'call_mcp_tool')
      assert.deepEqual(startEvents[0].tool._meta, {
        antigravity: { toolName: 'call_mcp_tool', serverName: 'metis' },
        traceId: 'trace-1',
      })
    }

    const updateEvents = normalizeSessionUpdate('s-meta', {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-meta-1',
      status: 'completed',
      _meta: {
        claudeCode: { toolName: 'Bash', parentToolUseId: 'parent-tc-0' },
      },
    })
    assert.equal(updateEvents.length, 1)
    assert.equal(updateEvents[0]?.kind, 'tool_call')
    if (updateEvents[0]?.kind === 'tool_call') {
      assert.equal(updateEvents[0].tool.name, 'Bash')
      assert.equal(updateEvents[0].tool.parentToolCallId, 'parent-tc-0')
      assert.deepEqual(updateEvents[0].tool._meta, {
        claudeCode: { toolName: 'Bash', parentToolUseId: 'parent-tc-0' },
      })
    }

    const noMetaEvents = normalizeSessionUpdate('s-meta', {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-plain',
      name: 'read_file',
    })
    assert.equal(noMetaEvents.length, 1)
    assert.equal(noMetaEvents[0]?.kind, 'tool_call')
    if (noMetaEvents[0]?.kind === 'tool_call') {
      assert.equal('_meta' in noMetaEvents[0].tool, false)
    }
  })

  it('serializes toWireMcpServers with v1 omission vs v2 type: stdio across createSession, forkSession, and resumeSession', async () => {
    const servers = [
      { name: 'local-stdio', command: 'node', args: ['server.mjs'], env: [{ name: 'FOO', value: 'bar' }] },
      { transport: 'http' as const, name: 'remote-http', url: 'https://mcp.example.com' },
    ]

    assert.deepEqual(toWireMcpServers(servers), [
      { name: 'local-stdio', command: 'node', args: ['server.mjs'], env: [{ name: 'FOO', value: 'bar' }] },
      { type: 'http', name: 'remote-http', url: 'https://mcp.example.com', headers: [] },
    ])
    assert.deepEqual(toWireMcpServers(servers, 1), [
      { name: 'local-stdio', command: 'node', args: ['server.mjs'], env: [{ name: 'FOO', value: 'bar' }] },
      { type: 'http', name: 'remote-http', url: 'https://mcp.example.com', headers: [] },
    ])
    assert.deepEqual(toWireMcpServers(servers, 2), [
      {
        type: 'stdio',
        name: 'local-stdio',
        command: 'node',
        args: ['server.mjs'],
        env: [{ name: 'FOO', value: 'bar' }],
      },
      { type: 'http', name: 'remote-http', url: 'https://mcp.example.com', headers: [] },
    ])

    // Verify AcpClient wire frames on ACP v1 vs ACP v2
    for (const protocolVersion of [1, 2] as const) {
      const peer = createMockAgentPeer((msg, p) => {
        if (msg.method === 'initialize') {
          p.send({
            jsonrpc: '2.0',
            id: msg.id,
            result:
              protocolVersion === 2
                ? { protocolVersion: 2, info: { name: 'v2-mock', version: '2.0.0' }, capabilities: { session: { fork: {}, resume: {} } } }
                : { protocolVersion: 1, agentInfo: { name: 'v1-mock', version: '1.6.2' }, agentCapabilities: { sessionCapabilities: { fork: {}, resume: {} } } },
          })
        } else if (msg.method === 'session/new') {
          p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sid-new-${protocolVersion}`, configOptions: [] } })
        } else if (msg.method === 'session/fork') {
          p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sid-fork-${protocolVersion}` } })
        } else if (msg.method === 'session/resume') {
          p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: (msg.params as { sessionId: string }).sessionId } })
        }
      })

      const client = new AcpClient({ transport: peer.transport })
      try {
        await client.initialize({ preferredVersion: protocolVersion })
        const expectedWireServers = toWireMcpServers(servers, protocolVersion)

        await client.createSession({ cwd: '/repo', mcpServers: servers })
        await client.forkSession(`sid-new-${protocolVersion}`, { cwd: '/repo-fork', mcpServers: servers })

        // Legacy boolean call
        await client.resumeSession(`sid-new-${protocolVersion}`, true)

        // Options object call
        const resumeOptions: AcpResumeSessionClientOptions = {
          cwd: '/repo-resume',
          additionalDirectories: ['/extra-a', '/extra-b'],
          mcpServers: servers,
          replayFromStart: true,
        }
        await client.resumeSession(`sid-new-${protocolVersion}`, resumeOptions)

        const newReq = peer.received.find((m) => m.method === 'session/new')
        assert.deepEqual((newReq?.params as Record<string, unknown>)?.mcpServers, expectedWireServers)

        const forkReq = peer.received.find((m) => m.method === 'session/fork')
        assert.deepEqual((forkReq?.params as Record<string, unknown>)?.mcpServers, expectedWireServers)

        const resumeReqs = peer.received.filter((m) => m.method === 'session/resume')
        assert.equal(resumeReqs.length, 2)
        assert.deepEqual(
          resumeReqs[0]?.params,
          protocolVersion === 2
            ? { sessionId: `sid-new-${protocolVersion}`, replayFrom: { type: 'start' } }
            : { sessionId: `sid-new-${protocolVersion}` },
        )
        assert.deepEqual(resumeReqs[1]?.params, {
          sessionId: `sid-new-${protocolVersion}`,
          cwd: '/repo-resume',
          additionalDirectories: ['/extra-a', '/extra-b'],
          mcpServers: expectedWireServers,
          ...(protocolVersion === 2 ? { replayFrom: { type: 'start' } } : {}),
        })
      } finally {
        client.close()
      }
    }
  })

  it('forwards cwd, additionalDirectories, mcpServers, and replayFromStart in AcpSupervisor.resumeSession', async () => {
    const resumeParamsSeen: Record<string, unknown>[] = []
    const supervisor = new AcpSupervisor({
      sharedSpawnCwd: testSharedSpawnCwd,
      spawnImpl: () => {
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: agy162Fixture.initializeV1Response,
            })
          } else if (msg.method === 'session/resume') {
            resumeParamsSeen.push(msg.params as Record<string, unknown>)
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: (msg.params as { sessionId: string }).sessionId, configOptions: [] },
            })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
        })
        return peer.child
      },
    })

    try {
      const resumedWithMcp = await supervisor.resumeSession('res-1', AGY_DRIVER, {
        cwd: '/repo/alpha',
        additionalDirectories: ['/repo/shared'],
        driverSessionId: 'drv-alpha',
        mcpServers: [
          { name: 'metis-tools', command: 'node', args: ['tools.mjs'] },
          { transport: 'http', name: 'docs', url: 'https://docs.example.com/mcp' },
        ],
        replayFromStart: true,
      })
      assert.equal(resumedWithMcp.resumed, true)
      assert.deepEqual(resumeParamsSeen[0], {
        sessionId: 'drv-alpha',
        cwd: '/repo/alpha',
        additionalDirectories: ['/repo/shared'],
        mcpServers: [
          { name: 'metis-tools', command: 'node', args: ['tools.mjs'], env: [] },
          { type: 'http', name: 'docs', url: 'https://docs.example.com/mcp', headers: [] },
        ],
      })

      const resumedMinimal = await supervisor.resumeSession('res-2', AGY_DRIVER, {
        cwd: '/repo/beta',
        driverSessionId: 'drv-beta',
      })
      assert.equal(resumedMinimal.resumed, true)
      assert.deepEqual(resumeParamsSeen[1], {
        sessionId: 'drv-beta',
        cwd: '/repo/beta',
        mcpServers: [],
      })
    } finally {
      await supervisor.dispose()
    }
  })

  it('isolates sharedSpawnCwd across explicit option, METIS_HOME, and FS error fallback without ever using homedir/tmpdir/process.cwd', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-acp-cwd-isolation-'))
    const prevMetisHome = process.env.METIS_HOME

    const makeMockSpawn = (recordedCwds: Array<string | undefined>) => (spec: { cwd?: string }) => {
      recordedCwds.push(spec.cwd)
      const peer = createMockAgentPeer((msg, p) => {
        if (msg.method === 'initialize') {
          p.send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 2,
              info: { name: 'cwd-mock', version: '2.0.0' },
              capabilities: { session: { close: {}, options: {} }, auth: { status: {} } },
            },
          })
        } else if (msg.method === 'session/new') {
          p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `cwd-sid-${recordedCwds.length}` } })
        } else if (msg.method === 'session/options') {
          p.send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } })
        } else if (msg.method === 'auth/status') {
          p.send({ jsonrpc: '2.0', id: msg.id, result: { state: 'authenticated', accounts: [] } })
        } else if (msg.method === 'session/close') {
          p.send({ jsonrpc: '2.0', id: msg.id, result: null })
        }
      })
      return peer.child
    }

    try {
      // 1. Priority 1: explicit sharedSpawnCwd option lazily creates a dedicated empty directory
      const explicitDir = join(tempRoot, 'explicit-nested', 'acp-cwd')
      const explicitCwds: Array<string | undefined> = []
      const explicitSupervisor = new AcpSupervisor({
        sharedSpawnCwd: explicitDir,
        spawnImpl: makeMockSpawn(explicitCwds),
      })
      try {
        await explicitSupervisor.openSession('s-explicit', AGY_DRIVER, {
          cwd: '/repo/project-a',
          env: { METIS_HOME: join(tempRoot, 'ignored-metis-home') },
        })
        assert.equal(explicitCwds[0], resolve(explicitDir))
        assert.equal(statSync(explicitDir).isDirectory(), true)
        assert.notEqual(explicitCwds[0], homedir())
        assert.notEqual(explicitCwds[0], tmpdir())
        assert.notEqual(explicitCwds[0], process.cwd())
      } finally {
        await explicitSupervisor.dispose()
      }

      // 2. Priority 2a: env.METIS_HOME resolves to <METIS_HOME>/acp-cwd
      const envMetisHome = join(tempRoot, 'env-metis-home')
      const envCwds: Array<string | undefined> = []
      const envSupervisor = new AcpSupervisor({
        spawnImpl: makeMockSpawn(envCwds),
      })
      try {
        await envSupervisor.openSession('s-env', AGY_DRIVER, {
          cwd: '/repo/project-b',
          env: { METIS_HOME: envMetisHome },
        })
        const expectedEnvCwd = join(resolve(envMetisHome), 'acp-cwd')
        assert.equal(envCwds[0], expectedEnvCwd)
        assert.equal(statSync(expectedEnvCwd).isDirectory(), true)
      } finally {
        await envSupervisor.dispose()
      }

      // 2b. Priority 2b: process.env.METIS_HOME used by getSessionOptions & getAuthStatus when cwd omitted
      const procMetisHome = join(tempRoot, 'proc-metis-home')
      process.env.METIS_HOME = procMetisHome
      const procCwds: Array<string | undefined> = []
      const procSupervisor = new AcpSupervisor({
        spawnImpl: makeMockSpawn(procCwds),
      })
      try {
        await procSupervisor.getSessionOptions(AGY_DRIVER)
        await procSupervisor.getAuthStatus(AGY_DRIVER)
        const expectedProcCwd = join(resolve(procMetisHome), 'acp-cwd')
        assert.deepEqual(procCwds, [expectedProcCwd, expectedProcCwd])
        assert.equal(statSync(expectedProcCwd).isDirectory(), true)
      } finally {
        await procSupervisor.dispose()
      }

      // 3. FS error fallback: when primary path is blocked by a regular file, falls back to per-uid tmpdir directory
      const blockingFile = join(tempRoot, 'not-a-directory')
      writeFileSync(blockingFile, 'blocker', 'utf8')
      const fallbackCwds: Array<string | undefined> = []
      const fallbackSupervisor = new AcpSupervisor({
        sharedSpawnCwd: blockingFile,
        spawnImpl: makeMockSpawn(fallbackCwds),
      })
      try {
        await fallbackSupervisor.openSession('s-fallback', AGY_DRIVER, { cwd: '/repo/project-c' })
        const expectedFallbackName =
          typeof process.getuid === 'function'
            ? `metis-acp-cwd-${process.getuid()}`
            : 'metis-acp-cwd'
        const expectedFallback = join(tmpdir(), expectedFallbackName)
        assert.equal(fallbackCwds[0], expectedFallback)
        const fallbackStat = lstatSync(expectedFallback)
        assert.equal(fallbackStat.isSymbolicLink(), false)
        assert.equal(fallbackStat.isDirectory(), true)
        assert.notEqual(fallbackCwds[0], homedir())
        assert.notEqual(fallbackCwds[0], tmpdir())
        assert.notEqual(fallbackCwds[0], process.cwd())
      } finally {
        await fallbackSupervisor.dispose()
      }

      // 4. Symlink safety: /tmp fallback refuses to follow a pre-existing symlink
      if (process.platform !== 'win32') {
        const prevTmpdir = process.env.TMPDIR
        const isolatedTmp = join(tempRoot, 'isolated-tmp')
        const symlinkTarget = join(tempRoot, 'symlink-target')
        mkdirSync(isolatedTmp, { recursive: true })
        mkdirSync(symlinkTarget, { recursive: true })
        const fallbackName =
          typeof process.getuid === 'function'
            ? `metis-acp-cwd-${process.getuid()}`
            : 'metis-acp-cwd'
        symlinkSync(symlinkTarget, join(isolatedTmp, fallbackName))
        process.env.TMPDIR = isolatedTmp
        const symlinkSupervisor = new AcpSupervisor({
          sharedSpawnCwd: blockingFile,
          spawnImpl: makeMockSpawn([]),
        })
        try {
          await assert.rejects(
            () => symlinkSupervisor.openSession('s-symlink', AGY_DRIVER, { cwd: '/repo/project-d' }),
            /not a real directory/,
          )
        } finally {
          await symlinkSupervisor.dispose()
          if (prevTmpdir === undefined) {
            delete process.env.TMPDIR
          } else {
            process.env.TMPDIR = prevTmpdir
          }
        }
      }
    } finally {
      if (prevMetisHome === undefined) {
        delete process.env.METIS_HOME
      } else {
        process.env.METIS_HOME = prevMetisHome
      }
      safeRemoveTree(tempRoot)
    }
  })
})

describe('packages/acp-runtime Wave 2A-1B _meta, per-profile extraArgs pooling & delegated turn anti-deadlock', () => {
  it('sends wire _meta in AcpClient createSession, resumeSession, and forkSession only when non-empty', async () => {
    const capturedNew: Record<string, unknown>[] = []
    const capturedResume: Record<string, unknown>[] = []
    const capturedFork: Record<string, unknown>[] = []
    let seq = 0

    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: agy162Fixture.initializeV1Response,
        })
      } else if (msg.method === 'session/new') {
        capturedNew.push(msg.params as Record<string, unknown>)
        p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sid-new-${++seq}`, configOptions: [] } })
      } else if (msg.method === 'session/resume') {
        capturedResume.push(msg.params as Record<string, unknown>)
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: (msg.params as { sessionId: string }).sessionId, configOptions: [] },
        })
      } else if (msg.method === 'session/fork') {
        capturedFork.push(msg.params as Record<string, unknown>)
        p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sid-fork-${++seq}` } })
      }
    })

    const meta = {
      antigravity: {
        eagerMcpServers: ['metis'],
        systemPrompt: { append: 'Always verify tests before finishing.' },
      },
    }

    const client = new AcpClient({ transport: peer.transport })
    try {
      await client.initialize({ preferredVersion: 1 })

      // session/new: with meta, without meta, empty {}, all-undefined {}
      await client.createSession({ cwd: '/repo/a', meta })
      await client.createSession({ cwd: '/repo/b' })
      await client.createSession({ cwd: '/repo/c', meta: {} })
      await client.createSession({ cwd: '/repo/d', meta: { ignored: undefined } })

      assert.deepEqual(capturedNew[0]?._meta, meta)
      assert.equal('_meta' in (capturedNew[1] ?? {}), false)
      assert.equal('_meta' in (capturedNew[2] ?? {}), false)
      assert.equal('_meta' in (capturedNew[3] ?? {}), false)

      // session/resume: with meta, without meta, empty {}, legacy boolean
      await client.resumeSession('sid-new-1', { cwd: '/repo/a', meta })
      await client.resumeSession('sid-new-1', { cwd: '/repo/b' })
      await client.resumeSession('sid-new-1', { cwd: '/repo/c', meta: {} })
      await client.resumeSession('sid-new-1', true)

      assert.deepEqual(capturedResume[0]?._meta, meta)
      assert.equal('_meta' in (capturedResume[1] ?? {}), false)
      assert.equal('_meta' in (capturedResume[2] ?? {}), false)
      assert.equal('_meta' in (capturedResume[3] ?? {}), false)

      // session/fork: with meta, without meta, empty {}
      await client.forkSession('sid-new-1', { cwd: '/repo/a', meta })
      await client.forkSession('sid-new-1', { cwd: '/repo/b' })
      await client.forkSession('sid-new-1', { cwd: '/repo/c', meta: {} })

      assert.deepEqual(capturedFork[0]?._meta, meta)
      assert.equal('_meta' in (capturedFork[1] ?? {}), false)
      assert.equal('_meta' in (capturedFork[2] ?? {}), false)
    } finally {
      client.close()
    }
  })

  it('forwards _meta through AcpSupervisor openSession, resumeSession (happy path & fallbacks), and forkSession', async () => {
    const capturedNew: Array<{ readonly args: readonly string[]; readonly params: Record<string, unknown> }> = []
    const capturedResume: Array<{ readonly args: readonly string[]; readonly params: Record<string, unknown> }> = []
    const capturedFork: Record<string, unknown>[] = []
    let resumeMode: 'ok' | 'rpc_error' | 'close_connection' = 'ok'
    let seq = 0

    const supervisor = new AcpSupervisor({
      sharedSpawnCwd: testSharedSpawnCwd,
      spawnImpl: (spec) => {
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: agy162Fixture.initializeV1Response,
            })
          } else if (msg.method === 'session/new') {
            capturedNew.push({ args: spec.args, params: msg.params as Record<string, unknown> })
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sup-new-${++seq}`, configOptions: [] } })
          } else if (msg.method === 'session/resume') {
            capturedResume.push({ args: spec.args, params: msg.params as Record<string, unknown> })
            if (resumeMode === 'ok') {
              p.send({
                jsonrpc: '2.0',
                id: msg.id,
                result: { sessionId: (msg.params as { sessionId: string }).sessionId, configOptions: [] },
              })
            } else if (resumeMode === 'rpc_error') {
              p.send({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32001, message: 'Session expired' },
              })
            } else {
              // Simulate transport drop during session/resume
              peer.transport.dispose()
            }
          } else if (msg.method === 'session/fork') {
            capturedFork.push(msg.params as Record<string, unknown>)
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sup-fork-${++seq}` } })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
        })
        return peer.child
      },
    })

    const meta = {
      antigravity: {
        eagerMcpServers: ['metis'],
        systemPrompt: { append: 'Metis delegated worker instructions.' },
      },
    }

    try {
      // 1. openSession with and without meta
      await supervisor.openSession('open-with-meta', AGY_DRIVER, { cwd: '/repo/1', meta })
      await supervisor.openSession('open-no-meta', AGY_DRIVER, { cwd: '/repo/2' })
      assert.deepEqual(capturedNew[0]?.params._meta, meta)
      assert.equal('_meta' in (capturedNew[1]?.params ?? {}), false)

      // 2. forkSession with and without meta
      await supervisor.forkSession('open-with-meta', {
        cwd: '/repo/1',
        newSessionKey: 'fork-with-meta',
        meta,
      })
      await supervisor.forkSession('open-with-meta', {
        cwd: '/repo/1',
        newSessionKey: 'fork-no-meta',
      })
      assert.deepEqual(capturedFork[0]?._meta, meta)
      assert.equal('_meta' in (capturedFork[1] ?? {}), false)

      // 3. resumeSession happy path with meta
      resumeMode = 'ok'
      const resumedOk = await supervisor.resumeSession('res-ok', AGY_DRIVER, {
        cwd: '/repo/3',
        driverSessionId: 'drv-res-ok',
        meta,
      })
      assert.equal(resumedOk.resumed, true)
      assert.deepEqual(capturedResume[0]?.params._meta, meta)

      // 4. resumeSession fallback to session/new on RPC error preserves meta
      resumeMode = 'rpc_error'
      const resumedFallback = await supervisor.resumeSession('res-fallback', AGY_DRIVER, {
        cwd: '/repo/4',
        driverSessionId: 'drv-res-expired',
        meta,
      })
      assert.equal(resumedFallback.resumed, false)
      assert.deepEqual(capturedResume[1]?.params._meta, meta)
      assert.deepEqual(capturedNew[2]?.params._meta, meta)

      // 5. resumeSession fallback when connection drops mid-resume preserves both meta & extraArgs
      resumeMode = 'close_connection'
      const resumedAfterCrash = await supervisor.resumeSession('res-crash-fallback', AGY_DRIVER, {
        cwd: '/repo/5',
        driverSessionId: 'drv-res-crash',
        extraArgs: ['--agent', 'metis-coder'],
        meta,
      })
      assert.equal(resumedAfterCrash.resumed, false)
      assert.deepEqual(capturedResume[2]?.args, ['acp', '--agent', 'metis-coder'])
      assert.deepEqual(capturedResume[2]?.params._meta, meta)
      assert.deepEqual(capturedNew[3]?.args, ['acp', '--agent', 'metis-coder'])
      assert.deepEqual(capturedNew[3]?.params._meta, meta)
    } finally {
      await supervisor.dispose()
    }
  })

  it('appends extraArgs in buildSpawnSpec before outer sandbox wrapping while stripping --sandbox', () => {
    const driver = createCustomAcpDriver({
      id: 'sandboxed-agy',
      displayName: 'Sandboxed AGY',
      command: 'agy',
      args: ['acp', '--sandbox'],
    })

    const plain = buildSpawnSpec(driver, { extraArgs: ['--agent', 'metis-coder'] })
    assert.deepEqual(plain.args, ['acp', '--sandbox', '--agent', 'metis-coder'])

    const wrapped = buildSpawnSpec(driver, {
      extraArgs: ['--agent', 'metis-coder', '--sandbox'],
      cwd: '/repo',
      sandbox: { mode: 'workspace-write', cwd: '/repo' },
      sandboxWrapper: (spec, sb) => ({
        command: 'bwrap',
        args: ['--bind', sb.cwd, sb.cwd, '--', spec.command, ...spec.args],
        cwd: spec.cwd,
      }),
    })
    assert.equal(wrapped.command, 'bwrap')
    assert.deepEqual(wrapped.args, [
      '--bind',
      '/repo',
      '/repo',
      '--',
      'agy',
      'acp',
      '--agent',
      'metis-coder',
    ])
  })

  it('pools shared connections per extraArgs profile, multiplexes within same profile, and isolates auth/options probes from custom profiles', async () => {
    interface SpawnedRecord {
      readonly spec: AcpSpawnCommand
      readonly peer: MockAgentPeer
      readonly methods: string[]
    }
    const spawned: SpawnedRecord[] = []
    let sidSeq = 0

    const supervisor = new AcpSupervisor({
      sharedSpawnCwd: testSharedSpawnCwd,
      spawnImpl: (spec) => {
        const methods: string[] = []
        const peer = createMockAgentPeer((msg, p) => {
          if (typeof msg.method === 'string') {
            methods.push(msg.method)
          }
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 2,
                info: { name: 'agy-mock', version: '1.6.2' },
                capabilities: {
                  session: { close: {}, resume: {}, options: {} },
                  auth: { status: {}, logout: {} },
                },
                authMethods: [{ id: 'oauth', name: 'OAuth', type: 'agent' }],
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `pool-sid-${++sidSeq}`, configOptions: [] } })
          } else if (msg.method === 'session/resume') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: (msg.params as { sessionId: string }).sessionId, configOptions: [] },
            })
          } else if (msg.method === 'auth/status') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { state: 'authenticated', accounts: [] } })
          } else if (msg.method === 'auth/login') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })
          } else if (msg.method === 'auth/logout') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })
          } else if (msg.method === 'session/options') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          }
        })
        spawned.push({ spec, peer, methods })
        return peer.child
      },
    })

    try {
      // 1. Custom profile 1: metis-image-gen
      await supervisor.openSession('img-1', AGY_DRIVER, {
        cwd: '/repo/img',
        extraArgs: ['--agent', 'metis-image-gen'],
      })
      assert.equal(spawned.length, 1)
      assert.deepEqual(spawned[0]?.spec.args, ['acp', '--agent', 'metis-image-gen'])

      // 2. Custom profile 2: metis-coder (2 sessions + 1 resume multiplex on one separate process)
      await supervisor.openSession('coder-1', AGY_DRIVER, {
        cwd: '/repo/code-a',
        extraArgs: ['--agent', 'metis-coder'],
      })
      await supervisor.openSession('coder-2', AGY_DRIVER, {
        cwd: '/repo/code-b',
        extraArgs: ['--agent', 'metis-coder'],
      })
      await supervisor.resumeSession('coder-3', AGY_DRIVER, {
        cwd: '/repo/code-c',
        driverSessionId: 'drv-coder-existing',
        extraArgs: ['--agent', 'metis-coder'],
      })
      assert.equal(spawned.length, 2)
      assert.deepEqual(spawned[1]?.spec.args, ['acp', '--agent', 'metis-coder'])
      assert.equal(supervisor.activeConnectionCount, 2)
      assert.equal(supervisor.activeSessionCount, 4)

      // 3. Generic auth/* and session/options probes must NOT reuse custom-profile connections
      const authStatus = await supervisor.getAuthStatus(AGY_DRIVER)
      assert.equal(authStatus.state, 'authenticated')
      assert.equal(spawned.length, 3)
      assert.deepEqual(spawned[2]?.spec.args, ['acp'])
      assert.equal(spawned[2]?.peer.killed.value, true)

      const authLogin = await supervisor.authenticate(AGY_DRIVER, 'oauth')
      assert.equal(authLogin.ok, true)
      assert.equal(spawned.length, 4)
      assert.deepEqual(spawned[3]?.spec.args, ['acp'])
      assert.equal(spawned[3]?.peer.killed.value, true)

      const sessionOpts = await supervisor.getSessionOptions(AGY_DRIVER, { cwd: '/repo/probe' })
      assert.equal(sessionOpts.supported, true)
      assert.equal(spawned.length, 5)
      assert.deepEqual(spawned[4]?.spec.args, ['acp'])
      assert.equal(spawned[4]?.peer.killed.value, true)

      // Neither custom-profile connection ever received auth/* or session/options
      assert.equal(spawned[0]?.methods.some((m) => m.startsWith('auth/') || m === 'session/options'), false)
      assert.equal(spawned[1]?.methods.some((m) => m.startsWith('auth/') || m === 'session/options'), false)
      assert.equal(spawned[0]?.peer.killed.value, false)
      assert.equal(spawned[1]?.peer.killed.value, false)

      // 4. Default profile (omitted extraArgs and explicit empty []) share a single third pooled process
      await supervisor.openSession('default-1', AGY_DRIVER, { cwd: '/repo/def-1' })
      await supervisor.openSession('default-2', AGY_DRIVER, { cwd: '/repo/def-2', extraArgs: [] })
      assert.equal(spawned.length, 6)
      assert.deepEqual(spawned[5]?.spec.args, ['acp'])
      assert.equal(supervisor.activeConnectionCount, 3)
      assert.equal(supervisor.activeSessionCount, 6)

      // 5. Now that a default connection is live, generic auth/* & session/options reuse it without spawning
      await supervisor.getAuthStatus(AGY_DRIVER)
      await supervisor.getSessionOptions(AGY_DRIVER, { cwd: '/repo/def-1' })
      assert.equal(spawned.length, 6)
      assert.equal(spawned[5]?.methods.includes('auth/status'), true)
      assert.equal(spawned[5]?.methods.includes('session/options'), true)
    } finally {
      await supervisor.dispose()
    }
  })

  it('prevents parent-child turn deadlock via separate delegated turn concurrency pool', async () => {
    const pendingBySession = new Map<string, () => void>()
    const startedOrder: string[] = []
    let parentTurnStartedResolve!: () => void
    const parentTurnStarted = new Promise<void>((resolve) => {
      parentTurnStartedResolve = resolve
    })
    let childTurnStartedResolve!: () => void
    const childTurnStarted = new Promise<void>((resolve) => {
      childTurnStartedResolve = resolve
    })

    const supervisor = new AcpSupervisor({
      maxConcurrentTurns: 1,
      sharedSpawnCwd: testSharedSpawnCwd,
      spawnImpl: () => {
        let nextSid = 0
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 2,
                info: { name: 'delegation-mock', version: '2.0.0' },
                capabilities: { session: { close: {} } },
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `del-sid-${++nextSid}` } })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          } else if (msg.method === 'session/prompt') {
            const params = msg.params as { sessionId: string; prompt: Array<{ text?: string }> }
            const label = params.prompt[0]?.text ?? params.sessionId
            startedOrder.push(label)
            p.send({ jsonrpc: '2.0', id: msg.id, result: { messageId: `msg-${label}` } })

            const finish = () => {
              p.send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: params.sessionId,
                  update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
                },
              })
            }
            pendingBySession.set(label, finish)

            if (label === 'parent-1') {
              parentTurnStartedResolve()
              // Synchronously delegate a child turn while holding the sole parent turn slot!
              void supervisor
                .sendPrompt('child-1', [{ type: 'text', text: 'child-1' }], { isDelegatedTurn: true })
                .then(() => {
                  // Only complete parent-1 AFTER child-1 has finished.
                  pendingBySession.get('parent-1')?.()
                })
            } else if (label === 'child-1') {
              childTurnStartedResolve()
            }
          }
        })
        return peer.child
      },
    })

    try {
      await supervisor.openSession('parent-1', AGY_DRIVER, { cwd: '/repo/p1' })
      await supervisor.openSession('parent-2', AGY_DRIVER, { cwd: '/repo/p2' })
      await supervisor.openSession('child-1', AGY_DRIVER, { cwd: '/repo/c1' })

      const parent1Promise = supervisor.sendPrompt('parent-1', [{ type: 'text', text: 'parent-1' }])
      await parentTurnStarted

      // Queue a second top-level parent turn: it must wait on userTurnPool (maxConcurrentTurns: 1)
      const parent2Promise = supervisor.sendPrompt('parent-2', [{ type: 'text', text: 'parent-2' }])

      // Child turn initiated from inside parent-1 must acquire a delegated slot without deadlocking!
      await Promise.race([
        childTurnStarted,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Deadlock: delegated child turn never started')), 2_000),
        ),
      ])

      assert.equal(supervisor.runningTurnCount, 1)
      assert.equal(supervisor.queuedTurnCount, 1)
      assert.equal(supervisor.runningDelegatedTurnCount, 1)
      assert.equal(supervisor.queuedDelegatedTurnCount, 0)
      assert.deepEqual(startedOrder, ['parent-1', 'child-1'])

      // Finish child-1 -> unblocks parent-1 -> dequeues parent-2
      pendingBySession.get('child-1')?.()
      const parent1Res = await parent1Promise
      assert.equal(parent1Res.stopReason, 'end_turn')

      await new Promise((r) => setTimeout(r, 20))
      assert.equal(supervisor.runningTurnCount, 1)
      assert.equal(supervisor.queuedTurnCount, 0)
      assert.equal(supervisor.runningDelegatedTurnCount, 0)
      assert.deepEqual(startedOrder, ['parent-1', 'child-1', 'parent-2'])

      pendingBySession.get('parent-2')?.()
      const parent2Res = await parent2Promise
      assert.equal(parent2Res.stopReason, 'end_turn')
      assert.equal(supervisor.runningTurnCount, 0)
      assert.equal(supervisor.queuedTurnCount, 0)
      assert.equal(supervisor.runningDelegatedTurnCount, 0)
      assert.equal(supervisor.queuedDelegatedTurnCount, 0)
    } finally {
      await supervisor.dispose()
    }
  })

  it('enforces maxConcurrentDelegatedTurns FIFO limit, abort while queued, and dispose rejection', async () => {
    const pendingFinish = new Map<string, () => void>()
    const started: string[] = []

    const supervisor = new AcpSupervisor({
      maxConcurrentTurns: 1,
      maxConcurrentDelegatedTurns: 2,
      sharedSpawnCwd: testSharedSpawnCwd,
      spawnImpl: () => {
        let nextSid = 0
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 2,
                info: { name: 'delegated-pool-mock', version: '2.0.0' },
                capabilities: { session: { close: {} } },
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `dp-sid-${++nextSid}` } })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          } else if (msg.method === 'session/prompt') {
            const params = msg.params as { sessionId: string; prompt: Array<{ text?: string }> }
            const label = params.prompt[0]?.text ?? params.sessionId
            started.push(label)
            p.send({ jsonrpc: '2.0', id: msg.id, result: { messageId: `msg-${label}` } })
            pendingFinish.set(label, () => {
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
        })
        return peer.child
      },
    })

    try {
      for (const key of ['d1', 'd2', 'd3', 'd4', 'd5']) {
        await supervisor.openSession(key, AGY_DRIVER, { cwd: `/repo/${key}` })
      }

      const d1 = supervisor.sendPrompt('d1', [{ type: 'text', text: 'd1' }], { isDelegatedTurn: true })
      const d2 = supervisor.sendPrompt('d2', [{ type: 'text', text: 'd2' }], { isDelegatedTurn: true })
      const abortD3 = new AbortController()
      const d3 = supervisor.sendPrompt('d3', [{ type: 'text', text: 'd3' }], {
        isDelegatedTurn: true,
        signal: abortD3.signal,
      })
      const d4 = supervisor.sendPrompt('d4', [{ type: 'text', text: 'd4' }], { isDelegatedTurn: true })

      await new Promise((r) => setTimeout(r, 20))
      assert.equal(supervisor.runningDelegatedTurnCount, 2)
      assert.equal(supervisor.queuedDelegatedTurnCount, 2)
      assert.deepEqual(started, ['d1', 'd2'])

      // Abort d3 while queued -> rejects cleanly with -32800 and leaves d4 next in FIFO order
      abortD3.abort()
      await assert.rejects(
        () => d3,
        (err: unknown) => err instanceof JsonRpcError && err.code === -32800,
      )
      assert.equal(supervisor.queuedDelegatedTurnCount, 1)

      // Finish d1 -> d4 dequeues immediately
      pendingFinish.get('d1')?.()
      await d1
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(supervisor.runningDelegatedTurnCount, 2)
      assert.equal(supervisor.queuedDelegatedTurnCount, 0)
      assert.deepEqual(started, ['d1', 'd2', 'd4'])

      // Queue d5 and dispose supervisor while d5 is queued -> rejects with -32099
      const d5 = supervisor.sendPrompt('d5', [{ type: 'text', text: 'd5' }], { isDelegatedTurn: true })
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(supervisor.queuedDelegatedTurnCount, 1)

      const disposePromise = supervisor.dispose()
      await assert.rejects(
        () => d5,
        (err: unknown) => err instanceof JsonRpcError && err.code === -32099,
      )
      await Promise.allSettled([d2, d4])
      await disposePromise
    } finally {
      await supervisor.dispose()
    }
  })

  it('AcpSupervisor tracks activeTurns counter so overlapping turns keep running=true and block reapIdleSessions until all turns finish', async () => {
    let fakeNow = 10_000
    const pendingResolvers = new Map<string, () => void>()
    const supervisor = new AcpSupervisor({
      sharedSpawnCwd: testSharedSpawnCwd,
      now: () => fakeNow,
      idleTimeoutMs: 50,
      spawnImpl: () => {
        const peer = createMockAgentPeer((msg, p) => {
          if (msg.method === 'initialize') {
            p.send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'overlap-v1-mock', version: '1.0.0' },
                agentCapabilities: { sessionCapabilities: { close: {} } },
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'drv-overlap-1' } })
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: null })
          } else if (msg.method === 'session/prompt') {
            const params = msg.params as { prompt: Array<{ text?: string }> }
            const label = params.prompt[0]?.text ?? String(msg.id)
            pendingResolvers.set(label, () => {
              p.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
            })
          }
        })
        return peer.child
      },
    })

    try {
      await supervisor.openSession('overlap-1', AGY_DRIVER, { cwd: '/repo/overlap' })
      const p1 = supervisor.sendPrompt('overlap-1', [{ type: 'text', text: 'turn-1' }])
      const p2 = supervisor.sendPrompt('overlap-1', [{ type: 'text', text: 'turn-2' }])
      await new Promise((r) => setTimeout(r, 20))

      assert.equal(supervisor.getSession('overlap-1')?.activeTurns, 2)
      assert.equal(supervisor.getSession('overlap-1')?.running, true)

      // Complete turn-1 while turn-2 is still active
      pendingResolvers.get('turn-1')?.()
      await p1

      // Advance clock past idleTimeoutMs: session must remain running=true and NOT be reaped
      fakeNow += 5_000
      assert.equal(supervisor.getSession('overlap-1')?.activeTurns, 1)
      assert.equal(supervisor.getSession('overlap-1')?.running, true)
      const reapedMid = await supervisor.reapIdleSessions()
      assert.deepEqual(reapedMid, [])
      assert.ok(supervisor.getSession('overlap-1'))

      // Complete turn-2 -> activeTurns drops to 0, running=false, and subsequent idle reap succeeds
      pendingResolvers.get('turn-2')?.()
      await p2
      assert.equal(supervisor.getSession('overlap-1')?.activeTurns, 0)
      assert.equal(supervisor.getSession('overlap-1')?.running, false)

      fakeNow += 5_000
      const reapedAfter = await supervisor.reapIdleSessions()
      assert.deepEqual(reapedAfter, ['overlap-1'])
    } finally {
      await supervisor.dispose()
    }
  })

  it('AcpClient keys activeTurns by turnId so Turn 1 cleanup does not clobber Turn 2 tracker on the same sessionId', async () => {
    const finishV2Prompt = new Map<string, () => void>()
    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 2,
            info: { name: 'overlap-v2-mock', version: '2.0.0' },
            capabilities: { session: { close: {} } },
          },
        })
      } else if (msg.method === 'session/new') {
        p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'v2-same-sid' } })
      } else if (msg.method === 'session/prompt') {
        const params = msg.params as { sessionId: string; prompt: Array<{ text?: string }> }
        const label = params.prompt[0]?.text ?? String(msg.id)
        p.send({ jsonrpc: '2.0', id: msg.id, result: { messageId: `msg-${label}` } })
        finishV2Prompt.set(label, () => {
          p.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `reply-${label}` },
              },
            },
          })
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
    })

    const client = new AcpClient({ transport: peer.transport })
    try {
      await client.initialize()
      const created = await client.createSession({ cwd: '/repo/v2-overlap' })

      const turn1Promise = client.sendPrompt(created.sessionId, [{ type: 'text', text: 'alpha' }])
      const turn2Promise = client.sendPrompt(created.sessionId, [{ type: 'text', text: 'beta' }])
      await new Promise((r) => setTimeout(r, 20))

      // Finish turn 1 first -> its finally deletes ONLY turn 1's turnId, leaving turn 2 intact
      finishV2Prompt.get('alpha')?.()
      const res1 = await turn1Promise
      assert.equal(res1.stopReason, 'end_turn')
      assert.equal(res1.telemetry.outputChars, 'reply-alpha'.length)

      // Finish turn 2 -> its tracker still receives agent_message_chunk and settles via state_update:idle
      finishV2Prompt.get('beta')?.()
      const res2 = await turn2Promise
      assert.equal(res2.stopReason, 'end_turn')
      assert.equal(res2.telemetry.outputChars, 'reply-beta'.length)
      assert.notEqual(res1.turnId, res2.turnId)
    } finally {
      client.close()
    }
  })
})
