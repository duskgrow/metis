import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import {
  makeAcpSubagentSessionId,
  type ManagedChildProcess,
} from '@metis/acp-runtime'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'

function createFakeAcpProcess(opts: {
  readonly driverSessionId: string
  readonly model?: string
  readonly thoughtLevel?: string
  readonly contextWindowTokens?: number
  readonly onPrompt?: (
    send: (frame: Record<string, unknown>) => void,
    sessionId: string,
    text: string,
  ) => void
}): () => ManagedChildProcess {
  return () => {
    const clientToAgent = new PassThrough()
    const agentToClient = new PassThrough()
    let closed = false

    const send = (frame: Record<string, unknown>) => {
      if (closed || agentToClient.writableEnded) return
      agentToClient.write(JSON.stringify(frame) + '\n')
    }

    let buf = ''
    clientToAgent.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let idx = buf.indexOf('\n')
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) {
          idx = buf.indexOf('\n')
          continue
        }
        const msg = JSON.parse(line) as Record<string, unknown>
        if (msg.method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'Fake Telemetry ACP', version: '2.0.0' },
              agentCapabilities: { subagents: {} },
              authMethods: [],
            },
          })
        } else if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: opts.driverSessionId,
              configOptions: [
                ...(opts.model
                  ? [
                      {
                        id: 'model',
                        name: 'Model',
                        type: 'select',
                        currentValue: opts.model,
                        options: [{ value: opts.model, name: opts.model }],
                      },
                    ]
                  : []),
                ...(opts.thoughtLevel
                  ? [
                      {
                        id: 'thought_level',
                        name: 'Thought Level',
                        type: 'select',
                        currentValue: opts.thoughtLevel,
                        options: [{ value: opts.thoughtLevel, name: opts.thoughtLevel }],
                      },
                    ]
                  : []),
              ],
            },
          })
        } else if (msg.method === 'session/prompt') {
          const p = msg.params as { sessionId: string; prompt: Array<{ text?: string }> }
          const text = p.prompt?.[0]?.text ?? ''
          if (opts.contextWindowTokens) {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: p.sessionId,
                update: {
                  sessionUpdate: 'usage_update',
                  used: 5000,
                  size: opts.contextWindowTokens,
                },
              },
            })
          }
          opts.onPrompt?.(send, p.sessionId, text)
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn' },
          })
        }
        idx = buf.indexOf('\n')
      }
    })

    return {
      stdin: clientToAgent,
      stdout: agentToClient,
      kill: () => {
        closed = true
        agentToClient.end()
        clientToAgent.end()
        return true
      },
    }
  }
}

describe('MetisAcpService subagent model & turn telemetry hydration', () => {
  it('hydrates agy-brain child model, usage, contextWindow inheritance, and lastTelemetry', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'metis-acp-sub-tel-'))
    const workdir = join(tmp, 'repo')
    const brainDir = join(tmp, 'brain')
    mkdirSync(workdir, { recursive: true })
    mkdirSync(brainDir, { recursive: true })

    const parentDrvId = 'agy-parent-drv-1'
    const childSameModel = 'agy-child-same-model'
    const childDiffModel = 'agy-child-diff-model'
    const childFallbackModel = 'agy-child-fallback-model'

    const service = new MetisAcpService({
      configFile: join(tmp, 'acp-engines.json'),
      sessionsDir: join(tmp, 'acp-sessions'),
      agyBrainDir: brainDir,
      spawnImpl: createFakeAcpProcess({
        driverSessionId: parentDrvId,
        model: 'gemini-4-pro',
        thoughtLevel: 'high',
        contextWindowTokens: 1_000_000,
      }),
      discoverAgySubagents: async () => [
        {
          childDriverSessionId: childSameModel,
          parentDriverSessionId: parentDrvId,
          title: 'Same Model Worker',
          role: 'Same Model Worker',
          typeName: 'research',
          model: 'gemini-4-pro',
          state: 'idle',
          createdAtMs: 1_000,
          updatedAtMs: 11_000,
          lastTurnCompleted: true,
          usage: {
            contextUsedTokens: 42_000,
            uncachedInputTokens: 6_000,
            cacheReadTokens: 36_000,
            cacheWriteTokens: 1_000,
            outputTokens: 1_500,
            totalMs: 10_000,
            turnCount: 3,
          },
        },
        {
          childDriverSessionId: childDiffModel,
          parentDriverSessionId: parentDrvId,
          title: 'Flash Worker',
          role: 'Flash Worker',
          typeName: 'research',
          model: 'gemini-4-flash',
          state: 'idle',
          createdAtMs: 2_000,
          updatedAtMs: 7_000,
          lastTurnCompleted: true,
          usage: {
            contextUsedTokens: 18_500,
            uncachedInputTokens: 2_500,
            cacheReadTokens: 16_000,
            outputTokens: 500,
            totalMs: 5_000,
            turnCount: 1,
          },
        },
        {
          childDriverSessionId: childFallbackModel,
          parentDriverSessionId: parentDrvId,
          title: 'Early Running Worker',
          role: 'Early Running Worker',
          typeName: 'research',
          state: 'running',
          createdAtMs: 3_000,
          updatedAtMs: 4_000,
        },
      ],
      readAgySubagentTranscript: async () => [],
    })

    try {
      const parent = await service.createSession({ driverId: 'agy', cwd: workdir })
      await service.sendPrompt({ sessionId: parent.sessionId, text: 'Run subagents' })

      const sessions = service.listSessions()
      const sameChild = sessions.find(
        (s) => s.sessionId === makeAcpSubagentSessionId('agy', childSameModel),
      )
      const diffChild = sessions.find(
        (s) => s.sessionId === makeAcpSubagentSessionId('agy', childDiffModel),
      )
      const fallbackChild = sessions.find(
        (s) => s.sessionId === makeAcpSubagentSessionId('agy', childFallbackModel),
      )

      assert.ok(sameChild)
      assert.equal(sameChild.model, 'gemini-4-pro')
      assert.equal(sameChild.usage?.contextUsedTokens, 42_000)
      // Inherits parent contextWindowTokens ONLY because models match.
      assert.equal(sameChild.usage?.contextWindowTokens, 1_000_000)
      assert.equal(sameChild.usage?.inputTokens, 6_000)
      assert.equal(sameChild.usage?.cachedReadTokens, 36_000)
      assert.equal(sameChild.usage?.cachedWriteTokens, 1_000)
      assert.equal(sameChild.usage?.outputTokens, 1_500)
      assert.equal(sameChild.lastTelemetry?.totalMs, 10_000)
      // Must NOT fabricate llmMs, toolDurationMs, or estimatedTokPerSec from wall-clock totalMs.
      assert.equal(sameChild.lastTelemetry?.llmMs, undefined)
      assert.equal(sameChild.lastTelemetry?.toolDurationMs, undefined)
      assert.equal(sameChild.lastTelemetry?.estimatedTokPerSec, undefined)

      assert.ok(diffChild)
      assert.equal(diffChild.model, 'gemini-4-flash')
      assert.equal(diffChild.usage?.contextUsedTokens, 18_500)
      // Must NOT invent or inherit mismatched model contextWindowTokens.
      assert.equal(diffChild.usage?.contextWindowTokens, undefined)
      assert.equal(diffChild.usage?.outputTokens, 500)
      assert.equal(diffChild.lastTelemetry?.llmMs, undefined)
      assert.equal(diffChild.lastTelemetry?.toolDurationMs, undefined)
      assert.equal(diffChild.lastTelemetry?.estimatedTokPerSec, undefined)

      assert.ok(fallbackChild)
      // Falls back to parent model while child transcript has no model yet.
      assert.equal(fallbackChild.model, 'gemini-4-pro')
    } finally {
      await service.dispose()
      await safeRemoveTree(tmp)
    }
  })

  it('hydrates protocol subagent model, thoughtLevel, usage, and lastTelemetry from parent fallback and child events', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'metis-acp-proto-sub-tel-'))
    const workdir = join(tmp, 'repo')
    mkdirSync(workdir, { recursive: true })
    writeFileSync(join(tmp, 'acp-engines.json'), JSON.stringify({ version: 1, engines: {}, customDrivers: [] }))

    const service = new MetisAcpService({
      configFile: join(tmp, 'acp-engines.json'),
      sessionsDir: join(tmp, 'acp-sessions'),
      spawnImpl: createFakeAcpProcess({
        driverSessionId: 'proto-parent-1',
        model: 'claude-sonnet-4-6',
        thoughtLevel: 'medium',
        contextWindowTokens: 200_000,
        onPrompt: (send, parentSessionId) => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: parentSessionId,
              update: {
                sessionUpdate: 'subagent_update',
                childSessionId: 'proto-child-1',
                title: 'Protocol Researcher',
                state: 'running',
              },
            },
          })
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'proto-child-1',
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: [
                  {
                    id: 'model',
                    name: 'Model',
                    type: 'select',
                    currentValue: 'claude-opus-4-6',
                    options: [{ value: 'claude-opus-4-6', name: 'Claude Opus' }],
                  },
                  {
                    id: 'reasoning_effort',
                    name: 'Effort',
                    type: 'select',
                    currentValue: 'high',
                    options: [{ value: 'high', name: 'High' }],
                  },
                ],
              },
            },
          })
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'proto-child-1',
              update: {
                sessionUpdate: 'usage_update',
                used: 31_000,
                size: 200_000,
                usage: {
                  inputTokens: 4_000,
                  outputTokens: 1_200,
                  cachedReadTokens: 27_000,
                },
              },
            },
          })
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: parentSessionId,
              update: {
                sessionUpdate: 'subagent_update',
                childSessionId: 'proto-child-1',
                state: 'idle',
                stopReason: 'end_turn',
              },
            },
          })
        },
      }),
    })

    service.saveCustomDriver({
      id: 'std-acp',
      displayName: 'Standard ACP',
      command: 'std-acp',
      args: ['--acp'],
    })

    try {
      const parent = await service.createSession({ driverId: 'std-acp', cwd: workdir })
      await service.sendPrompt({ sessionId: parent.sessionId, text: 'Delegate task' })

      const sessions = service.listSessions()
      const child = sessions.find(
        (s) => s.sessionId === makeAcpSubagentSessionId('std-acp', 'proto-child-1'),
      )
      assert.ok(child)
      assert.equal(child.model, 'claude-opus-4-6')
      assert.equal(child.thoughtLevel, 'high')
      assert.equal(child.usage?.contextUsedTokens, 31_000)
      assert.equal(child.usage?.contextWindowTokens, 200_000)
      assert.equal(child.usage?.inputTokens, 4_000)
      assert.equal(child.usage?.outputTokens, 1_200)
      assert.equal(child.usage?.cachedReadTokens, 27_000)
      assert.equal(child.lastTelemetry?.usage?.outputTokens, 1_200)
      assert.equal(child.lastTelemetry?.llmMs, undefined)
      assert.equal(child.lastTelemetry?.toolDurationMs, undefined)
      assert.equal(child.lastTelemetry?.estimatedTokPerSec, undefined)
    } finally {
      await service.dispose()
      await safeRemoveTree(tmp)
    }
  })

  it('reconciles lastTelemetry and contextWindowTokens during agy transcript hydration without fabricating llmMs/TPS', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'metis-acp-sub-hydrate-tel-'))
    const workdir = join(tmp, 'repo')
    const brainDir = join(tmp, 'brain')
    mkdirSync(workdir, { recursive: true })
    mkdirSync(brainDir, { recursive: true })

    const parentDrvId = 'agy-parent-drv-hydrate'
    const childDrvId = 'agy-child-hydrate-1'
    const childMetisId = makeAcpSubagentSessionId('agy', childDrvId)

    let nowMs = 10_000
    const service = new MetisAcpService({
      configFile: join(tmp, 'acp-engines.json'),
      sessionsDir: join(tmp, 'acp-sessions'),
      agyBrainDir: brainDir,
      now: () => nowMs,
      spawnImpl: createFakeAcpProcess({
        driverSessionId: parentDrvId,
        model: 'gemini-4-pro',
        contextWindowTokens: 1_000_000,
      }),
      discoverAgySubagents: async () => [
        {
          childDriverSessionId: childDrvId,
          parentDriverSessionId: parentDrvId,
          title: 'Hydrated Worker',
          role: 'Hydrated Worker',
          typeName: 'research',
          model: 'gemini-4-pro',
          state: 'running',
          createdAtMs: 10_000,
          updatedAtMs: 12_000,
        },
      ],
      readAgySubagentTranscript: async () => [
        {
          kind: 'usage',
          sessionId: childMetisId,
          usage: {
            contextUsedTokens: 25_000,
            inputTokens: 5_000,
            cachedReadTokens: 20_000,
            outputTokens: 800,
          },
        },
      ],
    })

    try {
      const parent = await service.createSession({ driverId: 'agy', cwd: workdir })
      await service.sendPrompt({ sessionId: parent.sessionId, text: 'Run worker' })

      nowMs = 15_000
      await service.hydrateSessionEvents(childMetisId, { force: true })

      const child = service.getSessionSummary(childMetisId)
      assert.ok(child)
      assert.equal(child.usage?.contextUsedTokens, 25_000)
      assert.equal(child.usage?.contextWindowTokens, 1_000_000)
      assert.equal(child.usage?.outputTokens, 800)
      assert.equal(child.lastTelemetry?.usage?.contextWindowTokens, 1_000_000)
      assert.equal(child.lastTelemetry?.usage?.outputTokens, 800)
      assert.equal(child.lastTelemetry?.llmMs, undefined)
      assert.equal(child.lastTelemetry?.toolDurationMs, undefined)
      assert.equal(child.lastTelemetry?.estimatedTokPerSec, undefined)
    } finally {
      await service.dispose()
      await safeRemoveTree(tmp)
    }
  })
})
