import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import {
  makeAcpSubagentSessionId,
  type ManagedChildProcess,
  type NormalizedSessionEvent,
} from '@metis/acp-runtime'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  ACP_ROUTES,
  MetisAcpService,
  coalesceSessionEvents,
  createAcpFetchHandler,
  type AcpSessionEventEnvelope,
  type AcpSessionSummary,
} from '../src/acp-service.ts'
import { createAcpEngineRuntime } from '../src/host-runtime.ts'
import { normalizeAcpEventsToMetis } from '../src/host-runtime-events.ts'

interface FakeSubagentController {
  readonly spawn: () => ManagedChildProcess
  readonly cancelledDriverSessionIds: string[]
  readonly emitNotification: (method: string, params: Record<string, unknown>) => void
}

function createFakeSubagentAcpController(
  driverSessionId = 'parent-drv-1',
): FakeSubagentController {
  const cancelledDriverSessionIds: string[] = []
  let activeSend: ((frame: Record<string, unknown>) => void) | undefined
  let seq = 0

  const spawn = (): ManagedChildProcess => {
    const clientToAgent = new PassThrough()
    const agentToClient = new PassThrough()
    let closed = false

    const send = (frame: Record<string, unknown>) => {
      if (closed || agentToClient.writableEnded) return
      agentToClient.write(JSON.stringify(frame) + '\n')
    }
    activeSend = send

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
              agentInfo: { name: 'Fake Subagent ACP', version: '2.0.0' },
              agentCapabilities: {
                subagents: {},
                sessionCapabilities: { close: {}, resume: {} },
              },
              authMethods: [],
            },
          })
        } else if (msg.method === 'session/new') {
          const sid = seq === 0 ? driverSessionId : `${driverSessionId}-${seq + 1}`
          seq += 1
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: sid,
              configOptions: [],
            },
          })
        } else if (msg.method === 'session/prompt') {
          const p = msg.params as { sessionId: string; prompt: Array<{ text?: string }> }
          const text = p.prompt?.[0]?.text ?? ''
          if (text.includes('SPAWN_STANDARD_SUBAGENTS')) {
            // Spawn child 1 (cancellable)
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: p.sessionId,
                update: {
                  sessionUpdate: 'subagent_update',
                  childSessionId: 'child-drv-1',
                  title: 'AGY Integration Researcher',
                  description: 'research',
                  state: 'running',
                  canCancel: true,
                },
              },
            })
            // Child-addressed events
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'child-drv-1',
                update: {
                  sessionUpdate: 'session_message',
                  messageId: 'sm-1',
                  senderSessionId: p.sessionId,
                  recipientSessionId: 'child-drv-1',
                  role: 'delegated_task',
                  content: { type: 'text', text: 'Inspect ACP adapter boundaries.' },
                },
              },
            })
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'child-drv-1',
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'child-tc-1',
                  title: 'read_file acp-service.ts',
                  kind: 'read',
                  status: 'completed',
                  rawInput: { path: 'acp-service.ts' },
                  rawOutput: 'ok',
                },
              },
            })
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'child-drv-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: 'child-m-1',
                  content: { type: 'text', text: 'Found all adapter touchpoints.' },
                },
              },
            })
            // Spawn child 2 (non-cancellable, enters requires_action)
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: p.sessionId,
                update: {
                  sessionUpdate: 'subagent_update',
                  childSessionId: 'child-drv-2',
                  title: 'Verifier',
                  description: 'verify',
                  state: 'requires_action',
                  canCancel: false,
                },
              },
            })
          }
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn' },
          })
        } else if (msg.method === 'session/cancel') {
          const p = msg.params as { sessionId?: string }
          if (p?.sessionId) cancelledDriverSessionIds.push(p.sessionId)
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
        closed = true
        agentToClient.end()
        return true
      },
    }
  }

  return {
    spawn,
    cancelledDriverSessionIds,
    emitNotification: (method, params) => {
      activeSend?.({ jsonrpc: '2.0', method, params })
    },
  }
}

function writeAgyBrainSubagent(
  brainDir: string,
  parentDriverId: string,
  childDriverId: string,
  meta: Record<string, unknown>,
  transcriptLines?: readonly Record<string, unknown>[],
  inboxMessages?: ReadonlyArray<{ readonly filename: string; readonly payload: Record<string, unknown> }>,
): string {
  const subDir = join(brainDir, parentDriverId, '.system_generated', 'subagents')
  mkdirSync(subDir, { recursive: true })
  writeFileSync(join(subDir, `${childDriverId}.json`), JSON.stringify(meta, null, 2), 'utf8')

  if (inboxMessages && inboxMessages.length > 0) {
    const msgDir = join(brainDir, parentDriverId, '.system_generated', 'messages')
    mkdirSync(msgDir, { recursive: true })
    for (const m of inboxMessages) {
      writeFileSync(join(msgDir, m.filename), JSON.stringify(m.payload), 'utf8')
    }
  }

  const logsDir = join(brainDir, childDriverId, '.system_generated', 'logs')
  mkdirSync(logsDir, { recursive: true })
  const transcriptPath = join(logsDir, 'transcript_full.jsonl')
  if (transcriptLines) {
    const content = transcriptLines.map((l) => JSON.stringify(l)).join('\n') + '\n'
    writeFileSync(transcriptPath, content, 'utf8')
  }
  return transcriptPath
}

describe('ACP subagents materialization, agy discovery/hydration, persistence, and guards', () => {
  it('materializes standard ACP subagent events as first-class child TrackedSessions and gates cancelSession', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-subagent-std-'))
    const workDir = join(dir, 'workspace')
    mkdirSync(workDir, { recursive: true })
    let clock = 1_700_000_000_000
    const ctrl = createFakeSubagentAcpController('parent-std-1')

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => clock,
      spawnImpl: () => ctrl.spawn(),
    })
    service.saveCustomDriver({
      id: 'std-acp',
      displayName: 'Standard ACP',
      command: 'std-acp',
      args: ['--acp'],
    })
    const handler = createAcpFetchHandler(service)

    try {
      const parent = await service.createSession({ driverId: 'std-acp', cwd: workDir })
      clock += 1_000
      await service.sendPrompt({
        sessionId: parent.sessionId,
        text: 'SPAWN_STANDARD_SUBAGENTS',
      })

      const child1Id = makeAcpSubagentSessionId('std-acp', 'child-drv-1')
      const child2Id = makeAcpSubagentSessionId('std-acp', 'child-drv-2')

      const sessions = service.listSessions()
      const parentSummary = sessions.find((s) => s.sessionId === parent.sessionId)
      const child1 = sessions.find((s) => s.sessionId === child1Id)
      const child2 = sessions.find((s) => s.sessionId === child2Id)

      assert.ok(parentSummary)
      assert.ok(child1)
      assert.ok(child2)

      assert.equal(child1.origin, 'subagent')
      assert.equal(child1.parentSessionId, parent.sessionId)
      assert.equal(child1.subagentMode, 'one-shot')
      assert.equal(child1.subagentLabel, 'AGY Integration Researcher')
      assert.equal(child1.subagentName, 'research')
      assert.equal(child1.subagentCanCancel, true)
      assert.equal(child1.state, 'running')
      assert.equal(child1.subagentTiming?.settledMs, 0)
      assert.equal(child1.subagentTiming?.active?.since, 1_700_000_001_000)

      assert.equal(child2.origin, 'subagent')
      assert.equal(child2.parentSessionId, parent.sessionId)
      assert.equal(child2.state, 'waiting_permission')
      assert.equal(child2.subagentCanCancel, false)

      assert.equal(parentSummary.subagentChildren?.length, 2)
      assert.equal(parentSummary.subagentChildren?.[0]?.id, child1Id)
      assert.equal(parentSummary.subagentChildren?.[0]?.label, 'AGY Integration Researcher')
      assert.equal(parentSummary.subagentChildren?.[0]?.name, 'research')
      assert.equal(parentSummary.subagentChildren?.[0]?.mode, 'one-shot')
      assert.equal(parentSummary.subagentChildren?.[1]?.id, child2Id)

      // Child-addressed events arrived on child1's event stream
      const evRes = await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(child1Id)}&sinceSeq=0`,
        ),
      )
      assert.equal(evRes.status, 200)
      const evBody = (await evRes.json()) as {
        session: AcpSessionSummary
        events: AcpSessionEventEnvelope[]
      }
      assert.equal(evBody.session.origin, 'subagent')
      assert.deepEqual(
        evBody.events.map((e) => e.event.kind),
        ['session_message', 'tool_call', 'message_chunk'],
      )

      // cancelSession on non-cancellable child2 returns HTTP 400 and NEVER cancels parent
      const cancelBlockedRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionCancel}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: child2Id }),
        }),
      )
      assert.equal(cancelBlockedRes.status, 400)
      const cancelBlockedBody = (await cancelBlockedRes.json()) as { code: string }
      assert.equal(cancelBlockedBody.code, 'SUBAGENT_NOT_CANCELLABLE')
      assert.deepEqual(ctrl.cancelledDriverSessionIds, [])

      // cancelSession on cancellable child1 sends session/cancel for child-drv-1 only
      const cancelAllowedRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionCancel}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: child1Id }),
        }),
      )
      assert.equal(cancelAllowedRes.status, 200)
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(ctrl.cancelledDriverSessionIds, ['child-drv-1'])

      // Transition child1 to idle after 2.5s and check settled timing
      clock += 2_500
      ctrl.emitNotification('session/update', {
        sessionId: 'parent-std-1',
        update: {
          sessionUpdate: 'subagent_update',
          childSessionId: 'child-drv-1',
          state: 'idle',
        },
      })
      await new Promise((r) => setTimeout(r, 20))

      const updatedChild1 = service.getSessionEvents(child1Id).session
      assert.equal(updatedChild1.state, 'idle')
      assert.equal(updatedChild1.subagentTiming?.settledMs, 2_500)
      assert.equal(updatedChild1.subagentTiming?.active, undefined)
      assert.equal(updatedChild1.subagentTiming?.lastTurnCompleted, true)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('discovers agy subagents from injected brainDir and hydrates child transcripts monotonically across polls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-subagent-agy-'))
    const workDir = join(dir, 'workspace')
    const brainDir = join(dir, 'brain')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(brainDir, { recursive: true })

    let clock = 1_700_100_000_000
    const parentDriverId = 'agy-parent-uuid-001'
    const childRunningId = 'agy-child-running-001'
    const childIdleId = 'agy-child-idle-002'
    const childErrId = 'agy-child-err-003'

    const ctrl = createFakeSubagentAcpController(parentDriverId)
    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      agyBrainDir: brainDir,
      now: () => clock,
      spawnImpl: () => ctrl.spawn(),
    })
    const handler = createAcpFetchHandler(service)

    try {
      const parent = await service.createSession({ driverId: 'agy', cwd: workDir })

      // Plant 3 agy subagents under brainDir: running, idle (replied), error
      const runningTranscriptPath = writeAgyBrainSubagent(
        brainDir,
        parentDriverId,
        childRunningId,
        {
          conversationId: childRunningId,
          state: 'SUBAGENT_STATE_ALIVE',
          spawnStepIndex: 1,
          createdAt: new Date(clock).toISOString(),
          subagentDescriptor: { role: 'Code Explorer', typeName: 'explore' },
        },
        [
          {
            step_index: 1,
            type: 'SYSTEM_MESSAGE',
            content: 'Map out ACP subagent routing.',
            created_at: new Date(clock).toISOString(),
          },
          {
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            thinking: 'Checking supervisor.ts first.',
            tool_calls: [{ name: 'read_file', args: { path: 'supervisor.ts' } }],
            created_at: new Date(clock + 100).toISOString(),
          },
        ],
      )

      writeAgyBrainSubagent(
        brainDir,
        parentDriverId,
        childIdleId,
        {
          conversationId: childIdleId,
          state: 'SUBAGENT_STATE_ALIVE',
          spawnStepIndex: 2,
          createdAt: new Date(clock + 50).toISOString(),
          subagentDescriptor: { role: 'Schema Checker', typeName: 'review' },
        },
        [
          {
            step_index: 1,
            type: 'SYSTEM_MESSAGE',
            content: 'Verify summary schema.',
            created_at: new Date(clock + 50).toISOString(),
          },
          {
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            content: 'Schema matches desktop bridge.',
            status: 'DONE',
            created_at: new Date(clock + 550).toISOString(),
          },
        ],
        [
          {
            filename: 'msg-1.json',
            payload: {
              id: 'inbox-1',
              sender: childIdleId,
              recipient: parentDriverId,
              content: 'Schema matches desktop bridge.',
              timestamp: new Date(clock + 550).toISOString(),
            },
          },
        ],
      )

      writeAgyBrainSubagent(
        brainDir,
        parentDriverId,
        childErrId,
        {
          conversationId: childErrId,
          state: 'SUBAGENT_STATE_ALIVE',
          spawnStepIndex: 3,
          createdAt: new Date(clock + 80).toISOString(),
          subagentDescriptor: { role: 'Build Runner', typeName: 'build' },
        },
        [
          {
            step_index: 1,
            type: 'ERROR_MESSAGE',
            error: 'Process exited with code 1',
            created_at: new Date(clock + 120).toISOString(),
          },
        ],
      )

      // GET /api/metis/acp/sessions triggers agy discovery
      clock += 200
      const listRes = await handler(new Request(`http://127.0.0.1${ACP_ROUTES.sessions}`))
      assert.equal(listRes.status, 200)
      const listBody = (await listRes.json()) as { sessions: AcpSessionSummary[] }

      const metisRunningId = makeAcpSubagentSessionId('agy', childRunningId)
      const metisIdleId = makeAcpSubagentSessionId('agy', childIdleId)
      const metisErrId = makeAcpSubagentSessionId('agy', childErrId)

      const sParent = listBody.sessions.find((s) => s.sessionId === parent.sessionId)
      const sRunning = listBody.sessions.find((s) => s.sessionId === metisRunningId)
      const sIdle = listBody.sessions.find((s) => s.sessionId === metisIdleId)
      const sErr = listBody.sessions.find((s) => s.sessionId === metisErrId)

      assert.ok(sParent)
      assert.ok(sRunning)
      assert.ok(sIdle)
      assert.ok(sErr)

      assert.equal(sRunning.origin, 'subagent')
      assert.equal(sRunning.parentSessionId, parent.sessionId)
      assert.equal(sRunning.subagentLabel, 'Code Explorer')
      assert.equal(sRunning.subagentName, 'explore')
      assert.equal(sRunning.state, 'running')
      assert.ok(sRunning.subagentTiming?.active)

      assert.equal(sIdle.state, 'idle')
      assert.equal(sIdle.subagentTiming?.lastTurnCompleted, true)

      assert.equal(sErr.state, 'error')
      assert.equal(sErr.subagentTiming?.lastTurnCompleted, false)

      assert.deepEqual(
        sParent.subagentChildren?.map((c) => c.id),
        [metisRunningId, metisIdleId, metisErrId],
      )

      // Parent event stream received synthetic agy-brain subagent events
      const parentEvRes = await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(parent.sessionId)}&sinceSeq=0`,
        ),
      )
      const parentEvBody = (await parentEvRes.json()) as { events: AcpSessionEventEnvelope[] }
      const syntheticSubagentEvents = parentEvBody.events.filter(
        (e) => e.event.kind === 'subagent' && e.event.source === 'agy-brain',
      )
      assert.equal(syntheticSubagentEvents.length, 3)

      // Poll 1: hydrate running child transcript (sinceSeq=0)
      const poll1Res = await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(metisRunningId)}&sinceSeq=0`,
        ),
      )
      assert.equal(poll1Res.status, 200)
      const poll1 = (await poll1Res.json()) as {
        session: AcpSessionSummary
        events: AcpSessionEventEnvelope[]
      }
      assert.deepEqual(
        poll1.events.map((e) => e.event.kind),
        ['session_message', 'thought_chunk', 'tool_call'],
      )
      assert.deepEqual(
        poll1.events.map((e) => e.seq),
        [1, 2, 3],
      )
      const initialTool = poll1.events[2]?.event
      assert.equal(initialTool?.kind, 'tool_call')
      assert.equal(initialTool.tool.status, 'in_progress')

      // Poll 2 with no file change returns zero duplicate events
      const poll2Res = await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(metisRunningId)}&sinceSeq=3`,
        ),
      )
      const poll2 = (await poll2Res.json()) as { events: AcpSessionEventEnvelope[] }
      assert.equal(poll2.events.length, 0)

      // Grow transcript with GENERIC tool completion + final PLANNER_RESPONSE (completed turn)
      clock += 600
      const grownLines = [
        {
          step_index: 1,
          type: 'SYSTEM_MESSAGE',
          content: 'Map out ACP subagent routing.',
          created_at: new Date(1_700_100_000_000).toISOString(),
        },
        {
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          thinking: 'Checking supervisor.ts first.',
          tool_calls: [{ name: 'read_file', args: { path: 'supervisor.ts' } }],
          created_at: new Date(1_700_100_000_100).toISOString(),
        },
        {
          step_index: 3,
          type: 'GENERIC',
          status: 'DONE',
          content: 'export function makeAcpSubagentSessionId...',
          created_at: new Date(clock - 100).toISOString(),
        },
        {
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          content: 'Routing uses makeAcpSubagentSessionId.',
          status: 'DONE',
          created_at: new Date(clock).toISOString(),
        },
      ]
      writeFileSync(
        runningTranscriptPath,
        grownLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8',
      )

      // Poll 3 using afterSeq=3 gets ONLY the new tool completion and final assistant chunk,
      // and transitions child state from running -> idle!
      const poll3Res = await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(metisRunningId)}&afterSeq=3`,
        ),
      )
      const poll3 = (await poll3Res.json()) as {
        session: AcpSessionSummary
        events: AcpSessionEventEnvelope[]
      }
      assert.deepEqual(
        poll3.events.map((e) => e.seq),
        [4, 5, 6],
      )
      assert.deepEqual(
        poll3.events.map((e) => e.event.kind),
        ['tool_call', 'message_chunk', 'state_update'],
      )
      const completedTool = poll3.events[0]?.event
      assert.equal(completedTool?.kind, 'tool_call')
      assert.equal(completedTool.tool.status, 'completed')
      assert.equal(completedTool.tool.rawOutput, 'export function makeAcpSubagentSessionId...')
      assert.equal(poll3.session.state, 'idle')
      assert.equal(poll3.session.subagentTiming?.lastTurnCompleted, true)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('emits tail update event when an in-place tool_call transitions from in_progress to completed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-subagent-inplace-'))
    const workDir = join(dir, 'workspace')
    mkdirSync(workDir, { recursive: true })

    let clock = 1_700_200_000_000
    let toolCompleted = false
    const ctrl = createFakeSubagentAcpController('agy-parent-inplace')
    const childDriverId = 'agy-child-inplace-1'

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => clock,
      spawnImpl: () => ctrl.spawn(),
      discoverAgySubagents: async (parentId) => [
        {
          childDriverSessionId: childDriverId,
          parentDriverSessionId: parentId,
          title: 'In-Place Tool Watcher',
          role: 'In-Place Tool Watcher',
          typeName: 'inspect',
          state: toolCompleted ? 'idle' : 'running',
          createdAtMs: 1_700_200_000_000,
          updatedAtMs: clock,
          ...(toolCompleted ? { lastTurnCompleted: true } : {}),
        },
      ],
      readAgySubagentTranscript: async (_childId, opts): Promise<NormalizedSessionEvent[]> => {
        const sid = opts?.sessionId ?? childDriverId
        return [
          {
            kind: 'tool_call',
            sessionId: sid,
            tool: {
              toolCallId: 'tc-inplace-1',
              name: 'grep',
              status: toolCompleted ? 'completed' : 'in_progress',
              rawInput: { q: 'subagent' },
              ...(toolCompleted ? { rawOutput: { matches: 3 } } : {}),
            },
          },
        ]
      },
    })
    const handler = createAcpFetchHandler(service)

    try {
      await service.createSession({ driverId: 'agy', cwd: workDir })
      await handler(new Request(`http://127.0.0.1${ACP_ROUTES.sessions}`))

      const childMetisId = makeAcpSubagentSessionId('agy', childDriverId)
      const p1Res = await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(childMetisId)}&sinceSeq=0`,
        ),
      )
      const p1 = (await p1Res.json()) as { events: AcpSessionEventEnvelope[] }
      assert.equal(p1.events.length, 1)
      assert.equal(p1.events[0]?.seq, 1)
      assert.equal(p1.events[0]?.event.kind, 'tool_call')
      assert.equal(p1.events[0]?.event.tool.status, 'in_progress')

      // Advance clock past throttle and flip tool to completed in-place at index 0
      toolCompleted = true
      clock += 1_000
      const p2Res = await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(childMetisId)}&sinceSeq=1`,
        ),
      )
      const p2 = (await p2Res.json()) as {
        session: AcpSessionSummary
        events: AcpSessionEventEnvelope[]
      }
      assert.equal(p2.events.length, 1)
      assert.equal(p2.events[0]?.seq, 2)
      assert.equal(p2.events[0]?.event.kind, 'tool_call')
      assert.equal(p2.events[0]?.event.tool.status, 'completed')
      assert.deepEqual(p2.events[0]?.event.tool.rawOutput, { matches: 3 })
      assert.equal(p2.session.state, 'idle')
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('does not regress persisted completed tool calls back to in_progress when hydrating modern snapshots', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-subagent-legacy-'))
    const workDir = join(dir, 'workspace')
    mkdirSync(workDir, { recursive: true })
    const configFile = join(dir, 'acp-engines.json')
    const clock = 1_700_300_000_000
    const parentDriverId = 'agy-parent-legacy'
    const childDriverId = 'agy-child-legacy'
    const childId = makeAcpSubagentSessionId('agy', childDriverId)

    const completedTool = {
      toolCallId: 'tc-legacy-1',
      name: 'run_command',
      title: 'Legacy command',
      status: 'completed' as const,
      rawInput: { CommandLine: 'pnpm test' },
      rawOutput: { exitCode: 0, output: 'ok' },
    }

    const makeDiscover = () => async (parentId: string) => [
      {
        childDriverSessionId: childDriverId,
        parentDriverSessionId: parentId,
        title: 'Legacy Tool Analyst',
        role: 'Legacy Tool Analyst',
        typeName: 'analysis',
        state: 'idle' as const,
        lastTurnCompleted: true,
        createdAtMs: clock,
        updatedAtMs: clock,
      },
    ]

    const service1 = new MetisAcpService({
      configFile,
      agyBrainDir: join(dir, 'brain'),
      now: () => clock,
      spawnImpl: () => createFakeSubagentAcpController(parentDriverId).spawn(),
      discoverAgySubagents: makeDiscover(),
      readAgySubagentTranscriptEntries: async (_childId, opts) => [
        {
          event: {
            kind: 'tool_call' as const,
            sessionId: opts?.sessionId ?? childDriverId,
            tool: completedTool,
          },
          timestampMs: clock - 1_000,
        },
      ],
    })
    try {
      await service1.createSession({ driverId: 'agy', cwd: workDir })
      const handler = createAcpFetchHandler(service1)
      await handler(new Request(`http://127.0.0.1${ACP_ROUTES.sessions}`))
      await handler(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(childId)}&sinceSeq=0`,
        ),
      )
      const before = service1
        .getSessionEvents(childId, 0)
        .events.filter((e) => e.event.kind === 'tool_call')
      assert.equal(before.length, 1)
      assert.equal(before[0]?.event.kind === 'tool_call' && before[0].event.tool.status, 'completed')
    } finally {
      await service1.dispose()
    }

    // Restart with a modern parser snapshot that emits in_progress + completed
    // for the same legacy toolCallId.
    const service2 = new MetisAcpService({
      configFile,
      agyBrainDir: join(dir, 'brain'),
      now: () => clock + 2_000,
      spawnImpl: () => createFakeSubagentAcpController(parentDriverId).spawn(),
      discoverAgySubagents: async () => [],
      readAgySubagentTranscriptEntries: async (_childId, opts) => {
        const sessionId = opts?.sessionId ?? childDriverId
        return [
          {
            event: {
              kind: 'tool_call' as const,
              sessionId,
              tool: {
                toolCallId: completedTool.toolCallId,
                name: completedTool.name,
                title: completedTool.title,
                status: 'in_progress' as const,
                rawInput: completedTool.rawInput,
              },
            },
            timestampMs: clock - 1_000,
          },
          {
            event: {
              kind: 'tool_call' as const,
              sessionId,
              tool: completedTool,
            },
            timestampMs: clock - 500,
          },
        ]
      },
    })
    try {
      await service2.ensurePersistedSessionsLoaded()
      await service2.hydrateSessionEvents(childId, { force: true })
      const after = service2
        .getSessionEvents(childId, 0)
        .events.filter((e) => e.event.kind === 'tool_call')
      assert.equal(after.length, 1)
      const finalTool = after[after.length - 1]?.event
      assert.equal(finalTool?.kind, 'tool_call')
      assert.equal(finalTool?.kind === 'tool_call' && finalTool.tool.status, 'completed')
    } finally {
      await service2.dispose()
      safeRemoveTree(dir)
    }
  })

  it('persists child subagent metadata & parent subagentChildren across restarts and enforces read-only + cascade guards', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-subagent-persist-'))
    const workDir = join(dir, 'workspace')
    const brainDir = join(dir, 'brain')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(brainDir, { recursive: true })
    const configFile = join(dir, 'acp-engines.json')
    const clock = Date.now() + 60_000

    const parentDriverId = 'agy-parent-persist'
    const childDriverId = 'agy-child-persist'
    const ctrl1 = createFakeSubagentAcpController(parentDriverId)

    let parentId = ''
    const childId = makeAcpSubagentSessionId('agy', childDriverId)

    const service1 = new MetisAcpService({
      configFile,
      agyBrainDir: brainDir,
      now: () => clock,
      spawnImpl: () => ctrl1.spawn(),
    })

    try {
      const parent = await service1.createSession({ driverId: 'agy', cwd: workDir })
      parentId = parent.sessionId

      writeAgyBrainSubagent(
        brainDir,
        parentDriverId,
        childDriverId,
        {
          conversationId: childDriverId,
          state: 'SUBAGENT_STATE_ALIVE',
          spawnStepIndex: 1,
          createdAt: new Date(clock).toISOString(),
          subagentDescriptor: { role: 'Persistent Analyst', typeName: 'analysis' },
        },
        [
          {
            step_index: 1,
            type: 'SYSTEM_MESSAGE',
            content: 'Analyze persistence contract.',
            created_at: new Date(clock).toISOString(),
          },
          {
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            content: 'Persistence verified.',
            status: 'DONE',
            created_at: new Date(clock + 1_200).toISOString(),
          },
        ],
      )

      const handler1 = createAcpFetchHandler(service1)
      await handler1(new Request(`http://127.0.0.1${ACP_ROUTES.sessions}`))
      await handler1(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(childId)}&sinceSeq=0`,
        ),
      )
    } finally {
      await service1.dispose()
    }

    // Restart service2 from persisted files on disk
    const ctrl2 = createFakeSubagentAcpController(parentDriverId)
    const service2 = new MetisAcpService({
      configFile,
      agyBrainDir: brainDir,
      now: () => clock + 5_000,
      spawnImpl: () => ctrl2.spawn(),
    })
    const handler2 = createAcpFetchHandler(service2)

    try {
      await service2.ensurePersistedSessionsLoaded()
      const sessions = service2.listSessions()
      const restoredParent = sessions.find((s) => s.sessionId === parentId)
      const restoredChild = sessions.find((s) => s.sessionId === childId)

      assert.ok(restoredParent)
      assert.ok(restoredChild)
      assert.equal(restoredChild.origin, 'subagent')
      assert.equal(restoredChild.parentSessionId, parentId)
      assert.equal(restoredChild.subagentMode, 'one-shot')
      assert.equal(restoredChild.subagentLabel, 'Persistent Analyst')
      assert.equal(restoredChild.subagentName, 'analysis')
      assert.equal(restoredChild.subagentCanCancel, false)
      assert.equal(restoredChild.subagentTiming?.settledMs, 1_200)
      assert.equal(restoredChild.subagentTiming?.lastTurnCompleted, true)
      assert.equal(restoredParent.subagentChildren?.length, 1)
      assert.equal(restoredParent.subagentChildren?.[0]?.id, childId)

      // Re-hydrating after restart does not duplicate persisted transcript events
      const evAfterRestartRes = await handler2(
        new Request(
          `http://127.0.0.1${ACP_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(childId)}&sinceSeq=0`,
        ),
      )
      const evAfterRestart = (await evAfterRestartRes.json()) as {
        events: AcpSessionEventEnvelope[]
      }
      assert.deepEqual(
        evAfterRestart.events.map((e) => e.event.kind),
        ['session_message', 'message_chunk', 'state_update'],
      )

      // sendPrompt (sync and async) rejected with HTTP 400 SUBAGENT_READ_ONLY
      const syncPromptRes = await handler2(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: childId, text: 'hello' }),
        }),
      )
      assert.equal(syncPromptRes.status, 400)
      const syncPromptBody = (await syncPromptRes.json()) as { code: string; error: string }
      assert.equal(syncPromptBody.code, 'SUBAGENT_READ_ONLY')

      const asyncPromptRes = await handler2(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionPrompt}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: childId, text: 'hello', async: true }),
        }),
      )
      assert.equal(asyncPromptRes.status, 400)
      const asyncPromptBody = (await asyncPromptRes.json()) as { code: string }
      assert.equal(asyncPromptBody.code, 'SUBAGENT_READ_ONLY')

      // Archive parent -> cascades archived=true to child
      const archRes = await handler2(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionArchive}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: parentId }),
        }),
      )
      assert.equal(archRes.status, 200)
      assert.equal(service2.getSessionEvents(parentId).session.archived, true)
      assert.equal(service2.getSessionEvents(childId).session.archived, true)

      // Restore parent -> cascades archived=false to child
      const restoreRes = await handler2(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionRestore}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: parentId }),
        }),
      )
      assert.equal(restoreRes.status, 200)
      assert.equal(service2.getSessionEvents(parentId).session.archived, false)
      assert.equal(service2.getSessionEvents(childId).session.archived, false)

      // Delete parent -> cascades deletion to child in memory and on disk
      const childFilePath = join(dir, 'acp-sessions', `${childId}.json`)
      assert.equal(existsSync(childFilePath), true)
      const delRes = await handler2(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessionDelete}`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: parentId }),
        }),
      )
      assert.equal(delRes.status, 200)
      assert.equal(service2.listSessions().length, 0)
      assert.equal(existsSync(childFilePath), false)
    } finally {
      await service2.dispose()
      safeRemoveTree(dir)
    }
  })

  it('archiveSession checks busy descendants, force-cancels subtree, returns affectedSessionIds, and keeps children archived across discovery sync', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-subagent-archive-busy-'))
    const workDir = join(dir, 'workspace')
    mkdirSync(workDir, { recursive: true })

    let clock = 1_700_400_000_000
    const ctrl = createFakeSubagentAcpController('agy-parent-busy-sub')
    const childDriverId = 'agy-child-busy-1'

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => clock,
      spawnImpl: () => ctrl.spawn(),
      discoverAgySubagents: async (parentId) => [
        {
          childDriverSessionId: childDriverId,
          parentDriverSessionId: parentId,
          title: 'Active Background Subagent',
          role: 'Active Background Subagent',
          typeName: 'research',
          state: 'running',
          createdAtMs: 1_700_400_000_000,
          updatedAtMs: clock,
        },
      ],
    })

    try {
      const handler = createAcpFetchHandler(service)
      const parent = await service.createSession({ driverId: 'agy', cwd: workDir })
      const childId = makeAcpSubagentSessionId('agy', childDriverId)
      const listBeforeRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessions}`),
      )
      const listBefore = ((await listBeforeRes.json()) as { sessions: AcpSessionSummary[] }).sessions
      assert.equal(listBefore.find((s) => s.sessionId === childId)?.state, 'running')
      assert.equal(listBefore.find((s) => s.sessionId === parent.sessionId)?.state, 'idle')

      // 1. Archiving idle parent while child subagent is running MUST fail with SESSION_BUSY without force
      await assert.rejects(
        () => service.archiveSession(parent.sessionId),
        (err: unknown) =>
          err instanceof Error &&
          (err as Error & { code?: string }).code === 'SESSION_BUSY',
      )
      await assert.rejects(
        () => service.deleteSession(parent.sessionId),
        (err: unknown) =>
          err instanceof Error &&
          (err as Error & { code?: string }).code === 'SESSION_BUSY',
      )

      // 2. Force-archiving parent cancels/archives both parent and descendant and reports affectedSessionIds
      const archived = await service.archiveSession(parent.sessionId, { force: true })
      assert.equal(archived.session.archived, true)
      assert.deepEqual(archived.affectedSessionIds.sort(), [childId, parent.sessionId].sort())
      assert.equal(service.getSessionEvents(childId).session.archived, true)
      assert.equal(service.getSessionEvents(childId).session.state, 'idle')

      // 3. Subsequent discovery sync reporting stale 'running' state must NOT resurrect archived child
      clock += 5_000
      const listAfterRes = await handler(
        new Request(`http://127.0.0.1${ACP_ROUTES.sessions}`),
      )
      const listAfter = ((await listAfterRes.json()) as { sessions: AcpSessionSummary[] }).sessions
      const childAfter = listAfter.find((s) => s.sessionId === childId)
      assert.ok(childAfter)
      assert.equal(childAfter.archived, true)
      assert.equal(childAfter.state, 'idle')

      // 4. Force delete removes both parent and descendant and reports affectedSessionIds
      const deleted = await service.deleteSession(parent.sessionId, { force: true })
      assert.equal(deleted.ok, true)
      assert.ok(deleted.affectedSessionIds?.includes(parent.sessionId))
      assert.ok(deleted.affectedSessionIds?.includes(childId))
      assert.equal(service.listSessions().length, 0)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('attributes child-originated leaked tool_calls unambiguously with originChildSessionId + isSubagentTool=false without duplicating child events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-subagent-leak-'))
    const workDir = join(dir, 'workspace')
    mkdirSync(workDir, { recursive: true })
    let clock = 1_700_500_000_000
    const parentDriverId = 'parent-leak-1'
    const childUuid = '030f41e5-d975-45b6-b955-b3402bb76288'
    const ctrl = createFakeSubagentAcpController(parentDriverId)

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => clock,
      spawnImpl: () => ctrl.spawn(),
    })
    service.saveCustomDriver({
      id: 'std-acp',
      displayName: 'Standard ACP',
      command: 'std-acp',
      args: ['--acp'],
    })

    try {
      const parent = await service.createSession({ driverId: 'std-acp', cwd: workDir })
      const expectedChildMetisId = makeAcpSubagentSessionId('std-acp', childUuid)

      // 1. Register child via subagent_update
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverId,
        update: {
          sessionUpdate: 'subagent_update',
          childSessionId: childUuid,
          title: 'Leak Check Researcher',
          description: 'research',
          state: 'running',
          canCancel: true,
        },
      })
      await new Promise((r) => setTimeout(r, 20))

      // 2. Genuine parent delegation tool call referencing childUuid
      clock += 500
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'toolu_delegate_01',
          name: 'Agent',
          title: 'Spawn researcher',
          status: 'in_progress',
          content: [{ type: 'session', sessionId: childUuid }],
        },
      })

      // 3. Leaked child-originated tool calls on parent stream (including one whose toolName is Agent!)
      clock += 500
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `${childUuid}:call_read_1`,
          name: 'read_file',
          kind: 'read',
          title: 'Read protocol',
          status: 'in_progress',
          rawInput: { path: 'packages/protocol/src/runtime.ts' },
        },
      })
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: `${childUuid}:call_read_1`,
          name: 'read_file',
          kind: 'read',
          status: 'completed',
          rawOutput: 'ok',
        },
      })
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `${childUuid}:call_nested_agent`,
          name: 'Agent',
          title: 'Nested child call',
          status: 'in_progress',
          content: [{ type: 'session', sessionId: childUuid }],
        },
      })

      // 4. Child's own stream receives a direct tool call (including one prefixed with its own UUID)
      ctrl.emitNotification('session/update', {
        sessionId: childUuid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `${childUuid}:call_self_1`,
          name: 'grep',
          kind: 'search',
          status: 'completed',
        },
      })

      await new Promise((r) => setTimeout(r, 30))

      const parentRaw = service.getSessionEvents(parent.sessionId, 0)
      const parentToolEnvelopes = parentRaw.events.filter((e) => e.event.kind === 'tool_call')
      // getSessionEvents(..., 0) coalesces consecutive updates for the same toolCallId,
      // yielding 3 tool_call envelopes: delegate, merged leaked read_file, and leaked nested Agent.
      assert.equal(parentToolEnvelopes.length, 3)

      // Parent delegation tool has delegatedChildSessionId + isSubagentTool: true
      const delegateEv = parentToolEnvelopes[0]?.event
      assert.equal(delegateEv?.kind, 'tool_call')
      if (delegateEv?.kind === 'tool_call') {
        assert.equal(delegateEv.tool.toolCallId, 'toolu_delegate_01')
        assert.equal(delegateEv.tool.isSubagentTool, true)
        assert.equal(delegateEv.tool.delegatedChildSessionId, expectedChildMetisId)
        assert.equal(delegateEv.tool.originChildSessionId, undefined)
      }

      // Leaked read_file (coalesced to completed) & nested Agent on parent stream BOTH have
      // originChildSessionId + isSubagentTool: false + NO delegatedChildSessionId
      for (const env of parentToolEnvelopes.slice(1)) {
        assert.equal(env.event.kind, 'tool_call')
        if (env.event.kind === 'tool_call') {
          assert.equal(env.event.tool.originChildDriverSessionId, childUuid)
          assert.equal(env.event.tool.originChildSessionId, expectedChildMetisId)
          assert.equal(env.event.tool.isSubagentTool, false)
          assert.equal(env.event.tool.delegatedChildSessionId, undefined)
        }
      }
      const mergedRead = parentToolEnvelopes.find(
        (e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === `${childUuid}:call_read_1`,
      )
      assert.ok(mergedRead && mergedRead.event.kind === 'tool_call')
      assert.equal(mergedRead.event.tool.status, 'completed')

      // Direct coalesceSessionEvents regression guard: follow-up update cannot flip a
      // child-originated tool into a delegated subagent call
      const coalesced = coalesceSessionEvents([
        {
          seq: 1,
          timestamp: clock,
          event: {
            kind: 'tool_call',
            sessionId: parent.sessionId,
            tool: {
              toolCallId: `${childUuid}:call_merge`,
              name: 'read_file',
              status: 'in_progress',
              originChildDriverSessionId: childUuid,
              originChildSessionId: expectedChildMetisId,
              isSubagentTool: false,
            },
          },
        },
        {
          seq: 2,
          timestamp: clock + 50,
          event: {
            kind: 'tool_call',
            sessionId: parent.sessionId,
            tool: {
              toolCallId: `${childUuid}:call_merge`,
              name: 'read_file',
              status: 'completed',
              isSubagentTool: true,
              delegatedChildSessionId: expectedChildMetisId,
            },
          },
        },
      ])
      assert.equal(coalesced.length, 1)
      const mergedGuarded = coalesced[0]?.event
      assert.ok(mergedGuarded && mergedGuarded.kind === 'tool_call')
      assert.equal(mergedGuarded.tool.status, 'completed')
      assert.equal(mergedGuarded.tool.originChildSessionId, expectedChildMetisId)
      assert.equal(mergedGuarded.tool.isSubagentTool, false)
      assert.equal(mergedGuarded.tool.delegatedChildSessionId, undefined)

      // Child's own event stream has ONLY its own direct tool call (no duplicate from parent leak)
      // and self-UUID prefix was stripped!
      const childRaw = service.getSessionEvents(expectedChildMetisId, 0)
      const childTools = childRaw.events.filter((e) => e.event.kind === 'tool_call')
      assert.equal(childTools.length, 1)
      if (childTools[0]?.event.kind === 'tool_call') {
        assert.equal(childTools[0].event.tool.toolCallId, `${childUuid}:call_self_1`)
        assert.equal(childTools[0].event.tool.originChildDriverSessionId, undefined)
        assert.equal(childTools[0].event.tool.originChildSessionId, undefined)
      }

      // Child timing was kept fresh by parent-leaked activity
      assert.equal(childRaw.session.lastActivityMs, clock)

      // End-to-end normalization through normalizeAcpEventsToMetis
      const normalizedParent = normalizeAcpEventsToMetis(parent.sessionId, parentRaw.events, undefined, {
        driverId: 'std-acp',
      })
      const normTools = normalizedParent.filter((e) => e.kind === 'tool_call')
      const normDelegate = normTools.find((t) => t.callId === 'toolu_delegate_01')
      const normLeaked = normTools.find((t) => t.callId === `${childUuid}:call_read_1`)
      assert.ok(normDelegate && normLeaked)
      assert.equal(normDelegate.isSubagent, true)
      assert.equal(normDelegate.delegatedChildSessionId, expectedChildMetisId)
      assert.equal(normDelegate.originChildSessionId, undefined)
      assert.equal(normLeaked.isSubagent, false)
      assert.equal(normLeaked.originChildSessionId, expectedChildMetisId)
      assert.equal(normLeaked.delegatedChildSessionId, undefined)
      assert.equal(normLeaked.toolKind, 'read')
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('keeps agy parent UUID-prefixed tool calls as normal parent tools and correlates delegatedChildSessionId from conversationId output & Role sync', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-agy-parent-uuid-'))
    const workDir = join(dir, 'workspace')
    const brainDir = join(dir, 'brain')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(brainDir, { recursive: true })

    let clock = 1_700_600_000_000
    const parentDriverUuid = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb'
    const childDriverUuid1 = 'cccccccc-4444-5555-6666-dddddddddddd'
    const childDriverUuid2 = 'eeeeeeee-7777-8888-9999-ffffffffffff'
    const ctrl = createFakeSubagentAcpController(parentDriverUuid)

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      agyBrainDir: brainDir,
      now: () => clock,
      spawnImpl: () => ctrl.spawn(),
    })

    try {
      const parent = await service.createSession({ driverId: 'agy', cwd: workDir })
      const runtime = createAcpEngineRuntime(service)

      // 1. Normal parent tool call prefixed with parentDriverUuid (must NOT become originChildSessionId)
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverUuid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `${parentDriverUuid}:step-1-read`,
          name: 'read_file',
          kind: 'read',
          title: 'Read README',
          status: 'in_progress',
          rawInput: { Path: 'README.md' },
        },
      })
      clock += 100
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverUuid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm-1',
          content: { type: 'text', text: 'Inspecting workspace...' },
        },
      })
      clock += 100
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverUuid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: `${parentDriverUuid}:step-1-read`,
          status: 'completed',
          rawOutput: '# Metis',
        },
      })

      // 2. Parent delegation tool call with parentDriverUuid prefix whose output contains child conversationId
      clock += 100
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverUuid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `${parentDriverUuid}:step-2-delegate`,
          name: 'invoke_subagent',
          title: 'Launch auditor',
          status: 'in_progress',
          rawInput: { Role: 'Code Auditor', TypeName: 'research', Prompt: 'Audit code' },
        },
      })
      clock += 100
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverUuid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: `${parentDriverUuid}:step-2-delegate`,
          status: 'completed',
          rawOutput: { conversationId: childDriverUuid1, status: 'started' },
        },
      })

      // 3. Second parent delegation tool call without conversationId in output (correlated via syncAgySubagentsForParent Role match)
      clock += 100
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverUuid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `${parentDriverUuid}:step-3-delegate-role`,
          name: 'invoke_subagent',
          title: 'Launch verifier',
          status: 'in_progress',
          rawInput: { Role: 'Unique Verifier', TypeName: 'verify', Prompt: 'Verify build' },
        },
      })

      writeAgyBrainSubagent(
        brainDir,
        parentDriverUuid,
        childDriverUuid2,
        {
          conversationId: childDriverUuid2,
          state: 'SUBAGENT_STATE_ALIVE',
          spawnStepIndex: 3,
          createdAt: new Date(clock).toISOString(),
          subagentDescriptor: { role: 'Unique Verifier', typeName: 'verify' },
        },
        [
          {
            step_index: 1,
            type: 'SYSTEM_MESSAGE',
            content: 'Verify build',
            created_at: new Date(clock).toISOString(),
          },
        ],
      )

      await new Promise((r) => setTimeout(r, 40))
      clock += 3_000
      await service.hydrateSessionEvents(parent.sessionId)

      const res = await runtime.getSessionEvents({ sessionId: parent.sessionId, sinceSeq: 0 })
      const tools = res.events.filter((e) => e.kind === 'tool_call')

      const readTool = tools.find((t) => t.callId === `${parentDriverUuid}:step-1-read`)
      assert.ok(readTool && readTool.kind === 'tool_call')
      assert.equal(readTool.status, 'done')
      assert.equal(readTool.originChildSessionId, undefined)
      assert.equal(readTool.isSubagent, undefined)
      assert.equal(readTool.toolKind, 'read')

      // Only ONE coalesced snapshot for step-1-read despite interleaved message_chunk!
      assert.equal(
        tools.filter((t) => t.callId === `${parentDriverUuid}:step-1-read`).length,
        1,
      )

      const del1 = tools.find((t) => t.callId === `${parentDriverUuid}:step-2-delegate`)
      assert.ok(del1 && del1.kind === 'tool_call')
      assert.equal(del1.originChildSessionId, undefined)
      assert.equal(del1.isSubagent, true)
      assert.equal(del1.delegatedChildSessionId, makeAcpSubagentSessionId('agy', childDriverUuid1))

      const del2 = tools.find((t) => t.callId === `${parentDriverUuid}:step-3-delegate-role`)
      assert.ok(del2 && del2.kind === 'tool_call')
      assert.equal(del2.originChildSessionId, undefined)
      assert.equal(del2.isSubagent, true)
      assert.equal(del2.delegatedChildSessionId, makeAcpSubagentSessionId('agy', childDriverUuid2))
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })

  it('coalesceSessionEvents supersedes stale in_progress tool snapshots across interleaved chunks while keeping seq monotonic', () => {
    const coalesced = coalesceSessionEvents([
      {
        seq: 1,
        timestamp: 1_000,
        event: {
          kind: 'tool_call',
          sessionId: 's1',
          tool: {
            toolCallId: 'tc-interleaved',
            name: 'run_command',
            title: 'Run tests',
            status: 'in_progress',
            rawInput: { CommandLine: 'pnpm test' },
          },
        },
      },
      {
        seq: 2,
        timestamp: 1_100,
        event: { kind: 'thought_chunk', sessionId: 's1', messageId: 't1', text: 'Waiting...' },
      },
      {
        seq: 3,
        timestamp: 1_200,
        event: { kind: 'message_chunk', sessionId: 's1', role: 'assistant', messageId: 'm1', text: 'Running' },
      },
      {
        seq: 4,
        timestamp: 1_300,
        event: { kind: 'usage', sessionId: 's1', usage: { inputTokens: 200 } },
      },
      {
        seq: 5,
        timestamp: 1_800,
        event: {
          kind: 'tool_call',
          sessionId: 's1',
          tool: {
            toolCallId: 'tc-interleaved',
            status: 'completed',
            rawOutput: { exitCode: 0, output: 'ok' },
            exitCode: 0,
          },
        },
      },
    ])

    assert.equal(coalesced.length, 4)
    assert.deepEqual(
      coalesced.map((e) => ({ seq: e.seq, kind: e.event.kind })),
      [
        { seq: 2, kind: 'thought_chunk' },
        { seq: 3, kind: 'message_chunk' },
        { seq: 4, kind: 'usage' },
        { seq: 5, kind: 'tool_call' },
      ],
    )
    const finalTool = coalesced[3]
    assert.equal(finalTool?.timestamp, 1_000)
    assert.ok(finalTool?.event.kind === 'tool_call')
    assert.equal(finalTool.event.tool.status, 'completed')
    assert.equal(finalTool.event.tool.name, 'run_command')
    assert.equal(finalTool.event.tool.title, 'Run tests')
    assert.deepEqual(finalTool.event.tool.rawInput, { CommandLine: 'pnpm test' })
    assert.equal(finalTool.event.tool.exitCode, 0)
  })

  it('emitSubagentUpdate broadcasts host-delegated ACP and cross-engine DSH children onto parent stream and correlates metis-agents delegation tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-delegation-subagent-'))
    const workDir = join(dir, 'workspace')
    mkdirSync(workDir, { recursive: true })
    let clock = 1_700_600_000_000
    const parentDriverId = 'parent-deleg-1'
    const ctrl = createFakeSubagentAcpController(parentDriverId)

    const service = new MetisAcpService({
      configFile: join(dir, 'acp-engines.json'),
      now: () => clock,
      spawnImpl: () => ctrl.spawn(),
    })

    try {
      const parent = await service.createSession({ driverId: 'agy', cwd: workDir })

      // 1. Tool call for AGY hashed mcp_metis-agents_agent_spawn starts before output arrives
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-deleg-spawn',
          name: 'mcp_metis-agents_f40692af_agent_spawn',
          title: 'Spawn explorer',
          status: 'in_progress',
          rawInput: { role: 'explorer', title: 'Codebase Scout', prompt: 'Inspect repo' },
        },
      })
      // 2. Host delegation broadcasts running cross-engine DSH child immediately
      clock += 200
      service.emitSubagentUpdate(parent.sessionId, {
        childSessionId: 'ses-dsh-child-42',
        roleId: 'explorer',
        title: 'Codebase Scout',
        subagentMode: 'one-shot',
        state: 'running',
        cwd: workDir,
        engine: 'dsh',
        model: 'deepseek-chat',
        canCancel: true,
        createdAtMs: clock,
      })

      // 3. Tool call completes with {"child_session_id": "ses-dsh-child-42"}
      clock += 300
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-deleg-spawn',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: JSON.stringify({
                  child_session_id: 'ses-dsh-child-42',
                  status: 'completed',
                  reply: 'Mapped all modules.',
                }),
              },
            },
          ],
        },
      })

      // 3b. Lazy call_mcp_tool(metis-agents, agent_spawn) whose completion update omits rawInput
      clock += 50
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-lazy-spawn',
          name: 'call_mcp_tool',
          title: 'Spawn lazy',
          status: 'in_progress',
          rawInput: {
            ServerName: 'metis-agents',
            ToolName: 'agent_spawn',
            Arguments: { role: 'explorer', prompt: 'Lazy check' },
          },
        },
      })
      clock += 50
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-lazy-spawn',
          name: 'call_mcp_tool',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: JSON.stringify({ child_session_id: 'ses-dsh-lazy-7', status: 'running' }),
              },
            },
          ],
        },
      })

      // 4. Management tool (agent_status) even with referencedSessionIds + kind:'subagent' must NOT become isSubagentTool
      clock += 100
      ctrl.emitNotification('session/update', {
        sessionId: parentDriverId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-deleg-status',
          name: 'mcp_metis-agents_f40692af_agent_status',
          kind: 'subagent',
          title: 'Check status',
          status: 'completed',
          rawInput: { child_session_id: 'ses-dsh-child-42' },
          content: [
            { type: 'session', sessionId: 'ses-dsh-child-42' },
            {
              type: 'content',
              content: {
                type: 'text',
                text: JSON.stringify({
                  child_session_id: 'ses-dsh-child-42',
                  status: 'completed',
                }),
              },
            },
          ],
        },
      })

      await new Promise((r) => setTimeout(r, 20))

      const feed = service.getSessionEvents(parent.sessionId)
      // Parent subagentChildren includes the cross-engine DSH child
      assert.ok(
        feed.session.subagentChildren?.some(
          (c) => c.id === 'ses-dsh-child-42' && c.label === 'Codebase Scout',
        ),
        'expected emitSubagentUpdate to upsert child into parent.subagentChildren',
      )

      const subagentEv = feed.events.find((e) => e.event.kind === 'subagent')
      assert.ok(subagentEv && subagentEv.event.kind === 'subagent')
      assert.equal(subagentEv.event.childSessionId, 'ses-dsh-child-42')
      assert.equal(subagentEv.event.source, 'metis-delegation')
      assert.equal(subagentEv.event.state, 'running')
      assert.equal(
        (subagentEv.event.payload as { childMetisSessionId?: string } | undefined)
          ?.childMetisSessionId,
        'ses-dsh-child-42',
      )

      const spawnToolEv = [...feed.events]
        .reverse()
        .find(
          (e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'tc-deleg-spawn',
        )
      assert.ok(spawnToolEv && spawnToolEv.event.kind === 'tool_call')
      assert.equal(spawnToolEv.event.tool.isSubagentTool, true)
      assert.equal(
        spawnToolEv.event.tool.delegatedChildSessionId,
        'ses-dsh-child-42',
        'cross-engine DSH child_session_id must be preserved verbatim without acp-agy-sub- mangling',
      )

      const lazyToolEv = [...feed.events]
        .reverse()
        .find(
          (e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'tc-lazy-spawn',
        )
      assert.ok(lazyToolEv && lazyToolEv.event.kind === 'tool_call')
      assert.equal(lazyToolEv.event.tool.isSubagentTool, true)
      assert.equal(lazyToolEv.event.tool.delegatedChildSessionId, 'ses-dsh-lazy-7')

      const statusToolEv = [...feed.events]
        .reverse()
        .find(
          (e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'tc-deleg-status',
        )
      assert.ok(statusToolEv && statusToolEv.event.kind === 'tool_call')
      assert.notEqual(statusToolEv.event.tool.isSubagentTool, true)
      assert.equal(statusToolEv.event.tool.delegatedChildSessionId, undefined)
    } finally {
      await service.dispose()
      safeRemoveTree(dir)
    }
  })
})
