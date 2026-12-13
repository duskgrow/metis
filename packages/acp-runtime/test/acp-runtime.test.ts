import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
})
