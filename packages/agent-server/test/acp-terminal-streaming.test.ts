import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'
import { normalizeAcpEventsToMetis } from '../src/host-runtime-events.ts'

function createTerminalStreamingAgentChild(seenInitCaps: { terminal?: unknown }): ManagedChildProcess {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  const send = (frame: Record<string, unknown>): void => {
    agentToClient.write(`${JSON.stringify(frame)}\n`)
  }

  let sessionSeq = 0
  let activeSessionId = ''
  let activePromptRpcId: unknown
  let activeTerminalId = ''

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
        const params = msg.params as Record<string, unknown> | undefined
        const caps = (params?.capabilities ?? params?.clientCapabilities) as
          | Record<string, unknown>
          | undefined
        seenInitCaps.terminal = caps?.terminal
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'Terminal Test Agent', version: '1.0.0' },
            agentCapabilities: {
              sessionCapabilities: { close: {} },
            },
          },
        })
      } else if (msg.method === 'session/new') {
        activeSessionId = `drv-term-sess-${++sessionSeq}`
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: activeSessionId,
            configOptions: [],
          },
        })
      } else if (msg.method === 'session/prompt') {
        activePromptRpcId = msg.id
        // Agent requests client to spawn a real node script printing ANSI lines across two ticks
        send({
          jsonrpc: '2.0',
          id: 'term-create-1',
          method: 'terminal/create',
          params: {
            sessionId: activeSessionId,
            command: process.execPath,
            args: [
              '-e',
              [
                'process.stdout.write("\\x1b[33mstep 1: starting\\x1b[0m\\n");',
                'setTimeout(() => {',
                '  process.stdout.write("chunk-padding-".repeat(60) + "\\n");',
                '  process.stdout.write("\\x1b[32mstep 2: complete\\x1b[0m\\n");',
                '  process.exit(0);',
                '}, 80);',
              ].join(''),
            ],
          },
        })
      } else if (msg.id === 'term-create-1') {
        const res = msg.result as { terminalId: string }
        activeTerminalId = res.terminalId
        // Link terminal to tool_call via ACP { type: 'terminal', terminalId } block
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-live-term',
              name: 'bash',
              kind: 'execute',
              title: 'Run streaming check',
              status: 'in_progress',
              rawInput: { command: 'node check.js', cwd: '/repo' },
              content: [{ type: 'terminal', terminalId: activeTerminalId }],
            },
          },
        })
        // Wait for process exit via terminal/wait_for_exit
        send({
          jsonrpc: '2.0',
          id: 'term-wait-1',
          method: 'terminal/wait_for_exit',
          params: {
            sessionId: activeSessionId,
            terminalId: activeTerminalId,
          },
        })
      } else if (msg.id === 'term-wait-1') {
        send({
          jsonrpc: '2.0',
          id: 'term-out-1',
          method: 'terminal/output',
          params: {
            sessionId: activeSessionId,
            terminalId: activeTerminalId,
          },
        })
      } else if (msg.id === 'term-out-1') {
        send({
          jsonrpc: '2.0',
          id: 'term-rel-1',
          method: 'terminal/release',
          params: {
            sessionId: activeSessionId,
            terminalId: activeTerminalId,
          },
        })
      } else if (msg.id === 'term-rel-1') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-live-term',
              status: 'completed',
            },
          },
        })
        send({
          jsonrpc: '2.0',
          id: activePromptRpcId,
          result: { stopReason: 'end_turn' },
        })
      } else if (msg.method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
      idx = buf.indexOf('\n')
    }
  })

  return {
    stdin: clientToAgent,
    stdout: agentToClient,
    kill: () => {
      agentToClient.end()
      clientToAgent.end()
      return true
    },
  }
}

describe('MetisAcpService live ACP terminal/* streaming integration', () => {
  it('streams live terminal output updates onto tracked tool_call events and lifts 500-char cap', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'metis-acp-term-stream-'))
    const seenInitCaps: { terminal?: unknown } = {}

    const service = new MetisAcpService({
      configFile: join(tmpDir, 'acp-engines.json'),
      sessionsDir: join(tmpDir, 'acp-sessions'),
      spawnImpl: () => createTerminalStreamingAgentChild(seenInitCaps),
    })

    try {
      const created = await service.createSession({
        driverId: 'codex-acp',
        cwd: tmpDir,
      })
      assert.equal(seenInitCaps.terminal, true)

      const promptPromise = service.sendPrompt({
        sessionId: created.sessionId,
        text: 'run streaming check',
      })

      // Wait until live streaming updates arrive and turn completes
      let cursor = 0
      const observedToolEvents: Array<{
        readonly seq: number
        readonly textContent?: string
        readonly streaming?: boolean
        readonly status?: string
        readonly exitCode?: number
      }> = []
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const res = await service.getSessionEventsAsync(created.sessionId, {
          sinceSeq: cursor,
          waitMs: 500,
        })
        for (const env of res.events) {
          cursor = Math.max(cursor, env.seq)
          if (env.event.kind === 'tool_call' && env.event.tool.toolCallId === 'tc-live-term') {
            observedToolEvents.push({
              seq: env.seq,
              textContent: env.event.tool.textContent,
              streaming: env.event.tool.streaming,
              status: env.event.tool.status,
              exitCode: env.event.tool.exitCode,
            })
          }
        }
        if (observedToolEvents.some((e) => e.status === 'completed')) {
          break
        }
      }

      await promptPromise

      // Must have received intermediate streaming update(s) and final completed state
      assert.equal(observedToolEvents.length >= 2, true)
      assert.equal(
        observedToolEvents.some(
          (e) =>
            e.textContent?.includes('\u001b[33mstep 1: starting\u001b[0m') &&
            e.status !== 'completed',
        ),
        true,
      )
      const finalTool = observedToolEvents[observedToolEvents.length - 1]!
      assert.equal(finalTool.status, 'completed')
      assert.equal(finalTool.streaming, false)
      assert.equal(finalTool.exitCode, 0)
      assert.equal(finalTool.textContent?.includes('\u001b[32mstep 2: complete\u001b[0m'), true)
      assert.equal((finalTool.textContent?.length ?? 0) > 500, true)

      // Normalized Metis events preserve full outputTail & ANSI-intact execute viewPayload
      const fullSnapshot = service.getSessionEvents(created.sessionId, 0)
      const normalized = normalizeAcpEventsToMetis(created.sessionId, fullSnapshot.events)
      const toolEvent = normalized.find(
        (e) => e.kind === 'tool_call' && e.callId === 'tc-live-term',
      )
      assert.ok(toolEvent && toolEvent.kind === 'tool_call')
      assert.equal(toolEvent.outputPreview?.length, 500)
      assert.equal((toolEvent.outputTail?.length ?? 0) > 500, true)
      assert.equal(toolEvent.outputTail?.includes('\u001b[32mstep 2: complete\u001b[0m'), true)
      assert.ok(toolEvent.viewPayload && toolEvent.viewPayload.kind === 'execute')
      assert.equal(toolEvent.viewPayload.command, 'node check.js')
      assert.equal(toolEvent.viewPayload.cwd, '/repo')
      assert.equal(toolEvent.viewPayload.exitCode, 0)
      assert.equal(
        toolEvent.viewPayload.combined?.includes('\u001b[33mstep 1: starting\u001b[0m'),
        true,
      )
      assert.equal(
        toolEvent.viewPayload.combined?.includes('\u001b[32mstep 2: complete\u001b[0m'),
        true,
      )
    } finally {
      await service.dispose()
      safeRemoveTree(tmpDir)
    }
  })
})
