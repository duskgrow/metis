import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  MetisAcpService,
  buildCompactTranscriptRecoveryDigest,
  createAcpFetchHandler,
  type AcpSessionEventEnvelope,
  type PersistedAcpSessionFile,
} from '../src/acp-service.ts'
import { HostLifecycleCoordinator } from '../src/host-lifecycle-coordinator.ts'

function createFakeAcpChildForRecovery(options: {
  readonly supportResume?: boolean
  readonly holdFirstPrompt?: boolean
  readonly requestPermissionOnFirstPrompt?: boolean
  readonly onPromptText?: (text: string, promptIndex: number) => void
} = {}): {
  readonly spawn: () => ManagedChildProcess
  readonly releaseHeldPrompt: () => void
  readonly receivedPrompts: string[]
} {
  const receivedPrompts: string[] = []
  let releaseHeld: (() => void) | null = null
  let sessionSeq = 0

  const spawn = (): ManagedChildProcess => {
    const clientToAgent = new PassThrough()
    const agentToClient = new PassThrough()
    const send = (frame: Record<string, unknown>) => {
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
              agentInfo: { name: 'Fake Recovery ACP', version: '1.0.0' },
              agentCapabilities: {
                sessionCapabilities: options.supportResume === false ? {} : { resume: {} },
              },
            },
          })
        } else if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: `driver-sess-${++sessionSeq}`,
              configOptions: [],
            },
          })
        } else if (msg.method === 'session/resume') {
          if (options.supportResume === false) {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: 'Method not found: session/resume' },
            })
          } else {
            const params = msg.params as { sessionId?: string }
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: params.sessionId ?? `driver-sess-${++sessionSeq}`,
                configOptions: [],
              },
            })
          }
        } else if (msg.method === 'session/prompt') {
          const params = msg.params as {
            sessionId: string
            prompt?: Array<{ type: string; text?: string }>
          }
          const text = (params.prompt ?? [])
            .map((p) => (p.type === 'text' ? (p.text ?? '') : ''))
            .join('\n')
          const promptIndex = receivedPrompts.length
          receivedPrompts.push(text)
          options.onPromptText?.(text, promptIndex)

          const completeTurn = () => {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `Reply #${promptIndex + 1}` },
                },
              },
            })
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn' },
            })
          }

          if (options.requestPermissionOnFirstPrompt && promptIndex === 0) {
            releaseHeld = completeTurn
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'tc-perm-1',
                  title: 'Run shell command',
                  kind: 'execute',
                  status: 'in_progress',
                },
              },
            })
            send({
              jsonrpc: '2.0',
              id: 'perm-req-1',
              method: 'session/request_permission',
              params: {
                sessionId: params.sessionId,
                toolCall: {
                  toolCallId: 'tc-perm-1',
                  title: 'Run shell command',
                  kind: 'execute',
                },
                options: [
                  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
                ],
              },
            })
          } else if (options.holdFirstPrompt && promptIndex === 0) {
            releaseHeld = completeTurn
          } else {
            setTimeout(completeTurn, 5)
          }
        } else if (msg.method === 'session/cancel') {
          if (releaseHeld) {
            const fn = releaseHeld
            releaseHeld = null
            fn()
          }
        }
        idx = buf.indexOf('\n')
      }
    })

    const proc: ManagedChildProcess = {
      pid: 42424,
      stdin: clientToAgent,
      stdout: agentToClient,
      stderr: new PassThrough(),
      kill() {
        agentToClient.end()
        return true
      },
      on() {
        return proc
      },
      once() {
        return proc
      },
      off() {
        return proc
      },
    }
    return proc
  }

  return {
    spawn,
    releaseHeldPrompt: () => {
      const fn = releaseHeld
      releaseHeld = null
      fn?.()
    },
    receivedPrompts,
  }
}

function createTestAcpService(
  metisHome: string,
  spawnImpl: () => ManagedChildProcess,
): MetisAcpService {
  return new MetisAcpService({
    configFile: join(metisHome, 'acp-engines.json'),
    metisHome,
    spawnImpl,
    startupQuotaWarmupDelayMs: null,
    backgroundSlimmingEnabled: false,
    execCommand: async (cmd, args) => {
      if ((cmd === 'which' || cmd === 'where') && args[0] === 'agy') {
        return { ok: true, stdout: '/usr/bin/agy\n', stderr: '' }
      }
      if (cmd === 'agy' && args[0] === '--version') {
        return { ok: true, stdout: '1.5.30\n', stderr: '' }
      }
      return { ok: false, stdout: '', stderr: 'not found' }
    },
  })
}

describe('MetisAcpService restart persistence, dangling tool closure & amnesia recovery digest', () => {
  it('closes dangling in_progress tool_calls and appends single idempotent system_notice on cold reload after crash', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-acp-crash-close-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspaceDir = join(tempDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const sessionsDir = join(metisHome, 'acp-sessions')
    mkdirSync(sessionsDir, { recursive: true })

    const crashedSession: PersistedAcpSessionFile = {
      version: 1,
      sessionId: 'acp-agy-crashed-1',
      driverId: 'agy',
      driverName: 'Antigravity',
      cwd: workspaceDir,
      state: 'running',
      createdAtMs: 1_700_000_000_000,
      lastActivityMs: 1_700_000_005_000,
      archived: false,
      driverSessionId: 'driver-old-1',
      configOptions: [],
      availableCommands: [],
      hasPriorUserMessage: true,
      nextSeq: 4,
      events: [
        {
          seq: 1,
          timestamp: 1_700_000_001_000,
          event: {
            kind: 'message_chunk',
            sessionId: 'acp-agy-crashed-1',
            role: 'user',
            text: 'Run full test suite',
          },
        },
        {
          seq: 2,
          timestamp: 1_700_000_002_000,
          event: {
            kind: 'tool_call',
            sessionId: 'acp-agy-crashed-1',
            tool: {
              toolCallId: 'tc-open-1',
              name: 'run_command',
              title: 'pnpm test',
              status: 'in_progress',
              streaming: true,
              outputTail: 'running tests...',
            },
          },
        },
        {
          seq: 3,
          timestamp: 1_700_000_003_000,
          event: {
            kind: 'tool_call',
            sessionId: 'acp-agy-crashed-1',
            tool: {
              toolCallId: 'tc-done-1',
              name: 'read_file',
              title: 'Read README',
              status: 'completed',
              streaming: false,
              outputTail: 'ok',
            },
          },
        },
      ],
    }
    writeFileSync(
      join(sessionsDir, 'acp-agy-crashed-1.json'),
      JSON.stringify(crashedSession),
      'utf8',
    )

    const fake = createFakeAcpChildForRecovery()
    const svc1 = createTestAcpService(metisHome, fake.spawn)
    try {
      await svc1.ensurePersistedSessionsLoaded()
      const eventsRes = svc1.getSessionEvents('acp-agy-crashed-1', 0)
      assert.equal(eventsRes.session.state, 'idle')

      const openTool = eventsRes.events.find(
        (e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'tc-open-1',
      )
      assert.ok(openTool && openTool.event.kind === 'tool_call')
      assert.equal(openTool.event.tool.status, 'failed')
      assert.equal(openTool.event.tool.streaming, false)
      assert.ok(
        openTool.event.tool.outputTail?.includes('[metis] Tool execution interrupted by host restart'),
      )

      const doneTool = eventsRes.events.find(
        (e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'tc-done-1',
      )
      assert.ok(doneTool && doneTool.event.kind === 'tool_call')
      assert.equal(doneTool.event.tool.status, 'completed')

      const notices = eventsRes.events.filter(
        (e) => e.event.kind === 'system_notice' && e.event.code === 'HOST_RESTART_INTERRUPTED',
      )
      assert.equal(notices.length, 1)
    } finally {
      await svc1.dispose()
    }

    // Second restart must NOT duplicate the interruption notice
    const svc2 = createTestAcpService(metisHome, fake.spawn)
    try {
      await svc2.ensurePersistedSessionsLoaded()
      const eventsRes2 = svc2.getSessionEvents('acp-agy-crashed-1', 0)
      const notices2 = eventsRes2.events.filter(
        (e) => e.event.kind === 'system_notice' && e.event.code === 'HOST_RESTART_INTERRUPTED',
      )
      assert.equal(notices2.length, 1)
    } finally {
      await svc2.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('F5: preserves pendingRestartClosure across unhydrated restarts and emits a fresh notice after a subsequent turn crashes', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-acp-f5-closure-'))
    const metisHome = join(tempDir, 'metis-home')
    const sessionsDir = join(metisHome, 'acp-sessions')
    const workspaceDir = join(tempDir, 'workspace')
    mkdirSync(sessionsDir, { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })

    const crashedFile: PersistedAcpSessionFile = {
      version: 1,
      sessionId: 'acp-agy-f5-1',
      driverId: 'agy',
      driverName: 'Antigravity',
      cwd: workspaceDir,
      state: 'running',
      createdAtMs: 1_700_000_000_000,
      lastActivityMs: 1_700_000_005_000,
      archived: false,
      configOptions: [],
      availableCommands: [],
      nextSeq: 3,
      events: [
        {
          seq: 1,
          timestamp: 1_700_000_001_000,
          event: { kind: 'message_chunk', sessionId: 'acp-agy-f5-1', role: 'user', text: 'Turn 1' },
        },
        {
          seq: 2,
          timestamp: 1_700_000_002_000,
          event: {
            kind: 'tool_call',
            sessionId: 'acp-agy-f5-1',
            tool: { toolCallId: 'tc-unopened-1', name: 'run_command', status: 'in_progress', streaming: true },
          },
        },
      ],
    }
    const sessionFilePath = join(sessionsDir, 'acp-agy-f5-1.json')
    writeFileSync(sessionFilePath, JSON.stringify(crashedFile), 'utf8')

    // Restart #1: loads persisted sessions into SQLite sessionIndex, NEVER hydrates/opens acp-agy-f5-1, then exits.
    const fake1 = createFakeAcpChildForRecovery()
    const svc1 = createTestAcpService(metisHome, fake1.spawn)
    try {
      await svc1.ensurePersistedSessionsLoaded()
      assert.equal(svc1.getSessionSummary('acp-agy-f5-1')?.state, 'idle')
    } finally {
      await svc1.dispose()
    }

    // Restart #2: hits sessionIndex cache -> finally opens acp-agy-f5-1 -> dangling tool MUST STILL be closed!
    const fake2 = createFakeAcpChildForRecovery()
    const svc2 = createTestAcpService(metisHome, fake2.spawn)
    try {
      await svc2.connectEngine('agy')
      await svc2.ensurePersistedSessionsLoaded()
      const ev2 = svc2.getSessionEvents('acp-agy-f5-1', 0)
      const closedTool = ev2.events.find(
        (e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'tc-unopened-1',
      )
      assert.ok(closedTool && closedTool.event.kind === 'tool_call')
      assert.equal(closedTool.event.tool.status, 'failed')
      assert.equal(closedTool.event.tool.streaming, false)
      const notices2 = ev2.events.filter(
        (e) => e.event.kind === 'system_notice' && e.event.code === 'HOST_RESTART_INTERRUPTED',
      )
      assert.equal(notices2.length, 1)

      // Start a NEW turn (clears prior interruptedByRestartAtMs), complete it, then simulate a 2nd crash on disk
      await svc2.sendPrompt({ sessionId: 'acp-agy-f5-1', text: 'Turn 2 after recovery' })
    } finally {
      await svc2.dispose()
    }

    // Simulate a 2nd crash mid-turn (new dangling tool_call + state='running') on the saved file
    const savedRaw = JSON.parse(readFileSync(sessionFilePath, 'utf8')) as PersistedAcpSessionFile
    assert.equal(
      savedRaw.interruptedByRestartAtMs,
      undefined,
      'starting a new turn must clear prior interruptedByRestartAtMs',
    )
    const secondCrash: PersistedAcpSessionFile = {
      ...savedRaw,
      state: 'running',
      nextSeq: savedRaw.nextSeq + 1,
      events: [
        ...savedRaw.events,
        {
          seq: savedRaw.nextSeq,
          timestamp: 1_700_000_020_000,
          event: {
            kind: 'tool_call',
            sessionId: 'acp-agy-f5-1',
            tool: { toolCallId: 'tc-crash-2', name: 'run_command', status: 'in_progress', streaming: true },
          },
        },
      ],
    }
    writeFileSync(sessionFilePath, JSON.stringify(secondCrash), 'utf8')

    // Restart #3: MUST close tc-crash-2 AND emit a 2nd HOST_RESTART_INTERRUPTED notice!
    const fake3 = createFakeAcpChildForRecovery()
    const svc3 = createTestAcpService(metisHome, fake3.spawn)
    try {
      await svc3.ensurePersistedSessionsLoaded()
      const ev3 = svc3.getSessionEvents('acp-agy-f5-1', 0)
      const closedTool2 = ev3.events.find(
        (e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'tc-crash-2',
      )
      assert.ok(closedTool2 && closedTool2.event.kind === 'tool_call')
      assert.equal(closedTool2.event.tool.status, 'failed')
      const notices3 = ev3.events.filter(
        (e) => e.event.kind === 'system_notice' && e.event.code === 'HOST_RESTART_INTERRUPTED',
      )
      assert.equal(notices3.length, 2)
    } finally {
      await svc3.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('persists promptQueue across dispose(), restores as queuePaused=true, and drains on resume_queue or new user prompt', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-acp-queue-persist-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspaceDir = join(tempDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const fake1 = createFakeAcpChildForRecovery({ holdFirstPrompt: true })
    const svc1 = createTestAcpService(metisHome, fake1.spawn)

    let sessionId = ''
    try {
      await svc1.connectEngine('agy')
      const created = await svc1.createSession({ driverId: 'agy', cwd: workspaceDir })
      sessionId = created.sessionId

      // Start a held turn, then queue two follow-up prompts
      svc1.startPromptAsync({ sessionId, text: 'First in-flight turn' })
      await new Promise((r) => setTimeout(r, 40))

      const q1 = svc1.startPromptAsync({ sessionId, text: 'Queued message 1' })
      // Internal system_execution prompts queued behind an active turn must NOT persist as plain user text
      const qSys = svc1.startPromptAsync(
        { sessionId, text: 'Internal system execution turn' },
        { promptOrigin: 'system_execution', executionContextWireText: '<METIS_EXECUTION_CONTEXT />' },
      )
      const q2 = svc1.startPromptAsync({ sessionId, text: 'Queued message 2' })
      assert.equal(q1.queued, true)
      assert.equal(qSys.queued, true)
      assert.equal(q2.queued, true)

      // Dispose while queue is non-empty -> must persist user promptQueue to disk and drop system_execution!
      await svc1.dispose()
    } catch (err) {
      await svc1.dispose().catch(() => {})
      throw err
    }

    // Boot new MetisAcpService and verify promptQueue restored as paused
    const fake2 = createFakeAcpChildForRecovery({ holdFirstPrompt: true })
    const svc2 = createTestAcpService(metisHome, fake2.spawn)
    try {
      await svc2.ensurePersistedSessionsLoaded()
      const summary = svc2.getSessionSummary(sessionId)
      assert.ok(summary)
      assert.equal(summary.queuedCount, 2)
      assert.equal(summary.queuePaused, true)
      assert.equal(summary.queuePausedReason, 'host_restart')
      assert.deepEqual(
        summary.queuedMessages?.map((m) => m.text),
        ['Queued message 1', 'Queued message 2'],
      )
      assert.equal(fake2.receivedPrompts.length, 0, 'paused queue must NOT auto-drain on boot')

      // Trigger resume_queue -> first queued prompt starts running while 2nd remains queued;
      // F10: summary MUST explicitly emit queuePaused: false (not undefined) while queuedCount >= 1!
      const resumeRes = svc2.updateSessionQueue({
        sessionId,
        itemId: summary.queuedMessages![0]!.id,
        action: { kind: 'resume_queue' },
      })
      assert.equal(resumeRes.queuePaused, false)

      const firstDeadline = Date.now() + 2_000
      while (fake2.receivedPrompts.length < 1 && Date.now() < firstDeadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      const midDrain = svc2.getSessionSummary(sessionId)
      assert.equal(midDrain?.queuedCount, 1)
      assert.equal(midDrain?.queuePaused, false)
      assert.equal(midDrain?.queuePausedReason, undefined)

      // Release held first resumed prompt -> 2nd queued prompt drains automatically
      fake2.releaseHeldPrompt()
      const deadline = Date.now() + 2_000
      while (fake2.receivedPrompts.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.deepEqual(fake2.receivedPrompts, ['Queued message 1', 'Queued message 2'])
      const afterDrain = svc2.getSessionSummary(sessionId)
      assert.equal(afterDrain?.queuedCount, 0)
      assert.equal(afterDrain?.queuePaused, undefined)
    } finally {
      await svc2.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('injects <= 6 KiB <METIS_SESSION_RECOVERY_DIGEST> when supervisor.resumeSession falls back to session/new (resumed=false)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-acp-amnesia-digest-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspaceDir = join(tempDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const sessionsDir = join(metisHome, 'acp-sessions')
    mkdirSync(sessionsDir, { recursive: true })

    // Also unit-test pure byte bounding on buildCompactTranscriptRecoveryDigest
    const largeEvents: AcpSessionEventEnvelope[] = Array.from({ length: 12 }, (_, idx) => ({
      seq: idx + 1,
      timestamp: 1_700_000_000_000 + idx * 1_000,
      event: {
        kind: 'message_chunk',
        sessionId: 's-bound',
        role: idx % 2 === 0 ? 'user' : 'assistant',
        text: `Turn ${idx + 1}: ` + '长上下文内容'.repeat(200),
      },
    }))
    const boundedDigest = buildCompactTranscriptRecoveryDigest(largeEvents, 6_144)
    assert.ok(boundedDigest.startsWith('<METIS_SESSION_RECOVERY_DIGEST>'))
    assert.ok(boundedDigest.endsWith('</METIS_SESSION_RECOVERY_DIGEST>'))
    assert.ok(Buffer.byteLength(boundedDigest, 'utf8') <= 6_144)

    // Seed a persisted session with prior turns, then resume against a driver with NO session/resume support
    const persisted: PersistedAcpSessionFile = {
      version: 1,
      sessionId: 'acp-agy-amnesia-1',
      driverId: 'agy',
      driverName: 'Antigravity',
      cwd: workspaceDir,
      state: 'idle',
      createdAtMs: 1_700_000_000_000,
      lastActivityMs: 1_700_000_005_000,
      archived: false,
      driverSessionId: 'expired-driver-sess-1',
      configOptions: [],
      availableCommands: [],
      hasPriorUserMessage: true,
      nextSeq: 4,
      events: [
        {
          seq: 1,
          timestamp: 1_700_000_001_000,
          event: {
            kind: 'message_chunk',
            sessionId: 'acp-agy-amnesia-1',
            role: 'user',
            text: 'Implement feature Alpha in src/alpha.ts',
          },
        },
        {
          seq: 2,
          timestamp: 1_700_000_002_000,
          event: {
            kind: 'tool_call',
            sessionId: 'acp-agy-amnesia-1',
            tool: {
              toolCallId: 'tc-alpha',
              name: 'write_file',
              title: 'Write src/alpha.ts',
              status: 'completed',
              outputTail: 'wrote 42 lines',
            },
          },
        },
        {
          seq: 3,
          timestamp: 1_700_000_003_000,
          event: {
            kind: 'message_chunk',
            sessionId: 'acp-agy-amnesia-1',
            role: 'assistant',
            text: 'Created src/alpha.ts and next we will add unit tests.',
          },
        },
      ],
    }
    writeFileSync(
      join(sessionsDir, 'acp-agy-amnesia-1.json'),
      JSON.stringify(persisted),
      'utf8',
    )

    const fake = createFakeAcpChildForRecovery({ supportResume: false })
    const svc = createTestAcpService(metisHome, fake.spawn)
    try {
      await svc.connectEngine('agy')
      await svc.ensurePersistedSessionsLoaded()
      await svc.sendPrompt({
        sessionId: 'acp-agy-amnesia-1',
        text: 'Continue adding unit tests',
      })
      assert.equal(fake.receivedPrompts.length, 1)
      const firstWire = fake.receivedPrompts[0]!
      assert.ok(firstWire.includes('<METIS_SESSION_RECOVERY_DIGEST>'))
      assert.ok(firstWire.includes('Implement feature Alpha in src/alpha.ts'))
      assert.ok(firstWire.includes('Write src/alpha.ts'))
      assert.ok(firstWire.includes('Continue adding unit tests'))

      // Second prompt after session is live must NOT re-inject the digest
      await svc.sendPrompt({
        sessionId: 'acp-agy-amnesia-1',
        text: 'Now run lint',
      })
      assert.equal(fake.receivedPrompts.length, 2)
      assert.equal(fake.receivedPrompts[1]!.includes('<METIS_SESSION_RECOVERY_DIGEST>'), false)
    } finally {
      await svc.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('F11: cancelSession(sid, { preserveQueue: true }) during active startPromptAsync preserves promptQueue across abort, finally, dispose, and cold reload', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-acp-f11-preserve-queue-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspaceDir = join(tempDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const fake1 = createFakeAcpChildForRecovery({ holdFirstPrompt: true })
    const svc1 = createTestAcpService(metisHome, fake1.spawn)

    let sessionId = ''
    try {
      await svc1.connectEngine('agy')
      const created = await svc1.createSession({ driverId: 'agy', cwd: workspaceDir })
      sessionId = created.sessionId

      svc1.startPromptAsync({ sessionId, text: 'Long running turn parked by drain' })
      const startedDeadline = Date.now() + 2_000
      while (fake1.receivedPrompts.length < 1 && Date.now() < startedDeadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(fake1.receivedPrompts.length, 1)

      const q1 = svc1.startPromptAsync({ sessionId, text: 'Queued user follow-up A' })
      const q2 = svc1.startPromptAsync({ sessionId, text: 'Queued user follow-up B' })
      assert.equal(q1.queued, true)
      assert.equal(q2.queued, true)

      // Planned graceful drain cancels the active turn via preserveQueue=true.
      // activeLaunchAbort.abort('host_drain') must NOT re-entrantly wipe promptQueue!
      svc1.cancelSession(sessionId, { preserveQueue: true })
      await new Promise((r) => setTimeout(r, 80))

      const afterCancel = svc1.getSessionSummary(sessionId)
      assert.equal(afterCancel?.queuedCount, 2)
      assert.equal(afterCancel?.queuePaused, true)
      assert.equal(afterCancel?.queuePausedReason, 'host_restart')
      assert.deepEqual(
        afterCancel?.queuedMessages?.map((m) => m.text),
        ['Queued user follow-up A', 'Queued user follow-up B'],
      )
      assert.equal(
        fake1.receivedPrompts.length,
        1,
        'preserveQueue cancel must NOT dequeue or launch queued prompts',
      )

      await svc1.dispose()
    } catch (err) {
      await svc1.dispose().catch(() => {})
      throw err
    }

    const fake2 = createFakeAcpChildForRecovery()
    const svc2 = createTestAcpService(metisHome, fake2.spawn)
    try {
      await svc2.ensurePersistedSessionsLoaded()
      const reloaded = svc2.getSessionSummary(sessionId)
      assert.ok(reloaded)
      assert.equal(reloaded.queuedCount, 2)
      assert.equal(reloaded.queuePaused, true)
      assert.equal(reloaded.queuePausedReason, 'host_restart')
      assert.deepEqual(
        reloaded.queuedMessages?.map((m) => m.text),
        ['Queued user follow-up A', 'Queued user follow-up B'],
      )
    } finally {
      await svc2.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('F12: pauseQueuesForDrain freezes promptQueue draining when a short turn finishes during drain and guards legacy /api/metis/acp/sessions/prompt', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-acp-f12-drain-queue-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspaceDir = join(tempDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const fake1 = createFakeAcpChildForRecovery({ holdFirstPrompt: true })
    const svc1 = createTestAcpService(metisHome, fake1.spawn)

    let sessionId = ''
    try {
      await svc1.connectEngine('agy')
      const created = await svc1.createSession({ driverId: 'agy', cwd: workspaceDir })
      sessionId = created.sessionId

      svc1.startPromptAsync({ sessionId, text: 'Short turn finishing during drain' })
      const startedDeadline = Date.now() + 2_000
      while (fake1.receivedPrompts.length < 1 && Date.now() < startedDeadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(fake1.receivedPrompts.length, 1)

      svc1.startPromptAsync({ sessionId, text: 'Queued during drain 1' })
      svc1.startPromptAsync({ sessionId, text: 'Queued during drain 2' })

      // Simulate HostLifecycleCoordinator entering drain
      let drainActiveSessions = 1
      let notifyDrainActivity: (() => void) | null = null
      const coordinator = new HostLifecycleCoordinator({
        defaultDrainTimeoutMs: 5_000,
        pauseAutopilotForDrain: () => svc1.pauseQueuesForDrain(),
        countActiveExecutionUnits: async () => ({
          activeSessions: drainActiveSessions,
          activeIntegrations: 0,
        }),
        subscribeActivityChange: (listener) => {
          notifyDrainActivity = listener
          return () => {
            notifyDrainActivity = null
          }
        },
        disposeAllServicesAsync: async () => {},
      })
      const drainTask = coordinator.drainAndPark({ reason: 'SIGTERM' })
      await new Promise((r) => setTimeout(r, 10))

      // Legacy ACP prompt route must reject with 503 SERVER_DRAINING during drain
      const acpFetch = createAcpFetchHandler(svc1, {
        getLifecycleCoordinator: () => coordinator,
      })
      const promptRes = await acpFetch(
        new Request('http://127.0.0.1/api/metis/acp/sessions/prompt', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, text: 'New prompt while draining' }),
        }),
      )
      assert.equal(promptRes.status, 503)
      const promptBody = (await promptRes.json()) as { code?: string }
      assert.equal(promptBody.code, 'SERVER_DRAINING')

      // Direct updateSessionQueue(resume_queue) must also reject while drainQueuesPaused=true
      assert.throws(
        () =>
          svc1.updateSessionQueue({
            sessionId,
            itemId: '',
            action: { kind: 'resume_queue' },
          }),
        (err: unknown) =>
          err instanceof Error &&
          'code' in err &&
          (err as { code?: string }).code === 'SERVER_DRAINING',
      )

      // Release the active short turn -> MUST complete cleanly WITHOUT popping queued prompts!
      fake1.releaseHeldPrompt()
      await new Promise((r) => setTimeout(r, 80))

      assert.equal(
        fake1.receivedPrompts.length,
        1,
        'F12: drainPromptQueueIfIdle must NOT launch queued turns while host is draining',
      )
      assert.equal(svc1.getSessionSummary(sessionId)?.queuedCount, 2)
      assert.equal(svc1.resumePromptQueueIfIdle(sessionId), false)

      await svc1.dispose()
      drainActiveSessions = 0
      notifyDrainActivity?.()
      await drainTask
    } catch (err) {
      await svc1.dispose().catch(() => {})
      throw err
    }

    // Cold reload verifies both queued prompts survived intact as paused
    const fake2 = createFakeAcpChildForRecovery()
    const svc2 = createTestAcpService(metisHome, fake2.spawn)
    try {
      await svc2.ensurePersistedSessionsLoaded()
      const reloaded = svc2.getSessionSummary(sessionId)
      assert.equal(reloaded?.queuedCount, 2)
      assert.equal(reloaded?.queuePaused, true)
      assert.deepEqual(
        reloaded?.queuedMessages?.map((m) => m.text),
        ['Queued during drain 1', 'Queued during drain 2'],
      )
    } finally {
      await svc2.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it("F16: startPromptAsync with promptOrigin: 'user' unpauses restart-paused promptQueue and drains FIFO", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-acp-f16-user-unpause-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspaceDir = join(tempDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const fake1 = createFakeAcpChildForRecovery({ holdFirstPrompt: true })
    const svc1 = createTestAcpService(metisHome, fake1.spawn)

    let sessionId = ''
    try {
      await svc1.connectEngine('agy')
      const created = await svc1.createSession({ driverId: 'agy', cwd: workspaceDir })
      sessionId = created.sessionId

      svc1.startPromptAsync({ sessionId, text: 'Initial held turn' })
      const startedDeadline = Date.now() + 2_000
      while (fake1.receivedPrompts.length < 1 && Date.now() < startedDeadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      svc1.startPromptAsync({ sessionId, text: 'Queued before restart 1' })
      svc1.startPromptAsync({ sessionId, text: 'Queued before restart 2' })
      await svc1.dispose()
    } catch (err) {
      await svc1.dispose().catch(() => {})
      throw err
    }

    const fake2 = createFakeAcpChildForRecovery({ holdFirstPrompt: true })
    const svc2 = createTestAcpService(metisHome, fake2.spawn)
    try {
      await svc2.ensurePersistedSessionsLoaded()
      const before = svc2.getSessionSummary(sessionId)
      assert.equal(before?.queuedCount, 2)
      assert.equal(before?.queuePaused, true)
      assert.equal(before?.queuePausedReason, 'host_restart')

      // Simulate MetisHostRuntime.sendPromptInternal attaching promptOrigin: 'user' (with Work/Skills context)
      const accepted = svc2.startPromptAsync(
        { sessionId, text: 'New user message after restart' },
        {
          promptOrigin: 'user',
          wirePrefixText: '<METIS_CONTEXT>attached</METIS_CONTEXT>',
        },
      )
      assert.equal(accepted.accepted, true)
      assert.equal(accepted.queued, true)

      const firstDeadline = Date.now() + 2_000
      while (fake2.receivedPrompts.length < 1 && Date.now() < firstDeadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      const midDrain = svc2.getSessionSummary(sessionId)
      assert.equal(midDrain?.queuePaused, false, 'F16: promptOrigin=user must unpause restart-paused queue')
      assert.equal(midDrain?.queuePausedReason, undefined)
      assert.equal(midDrain?.queuedCount, 2)

      // Release held first resumed prompt -> remaining 2 prompts drain in strict FIFO order
      fake2.releaseHeldPrompt()
      const allDeadline = Date.now() + 2_000
      while (fake2.receivedPrompts.length < 3 && Date.now() < allDeadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(fake2.receivedPrompts.length, 3)
      assert.equal(fake2.receivedPrompts[0], 'Queued before restart 1')
      assert.equal(fake2.receivedPrompts[1], 'Queued before restart 2')
      assert.ok(fake2.receivedPrompts[2]!.includes('New user message after restart'))
      assert.equal(svc2.getSessionSummary(sessionId)?.queuedCount, 0)
    } finally {
      await svc2.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it("F17: primary session in state==='requires_action' (tool approval wait) persists active state across dispose & crash, closes dangling tool_call, and emits HOST_RESTART_INTERRUPTED", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-acp-f17-requires-action-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspaceDir = join(tempDir, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    const fake1 = createFakeAcpChildForRecovery({ requestPermissionOnFirstPrompt: true })
    const svc1 = createTestAcpService(metisHome, fake1.spawn)

    let sessionId = ''
    try {
      await svc1.connectEngine('agy')
      const created = await svc1.createSession({ driverId: 'agy', cwd: workspaceDir })
      sessionId = created.sessionId

      svc1.startPromptAsync({ sessionId, text: 'Run a shell tool that awaits approval' })
      const waitDeadline = Date.now() + 2_000
      while (
        svc1.getSessionSummary(sessionId)?.state !== 'requires_action' &&
        Date.now() < waitDeadline
      ) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(
        svc1.getSessionSummary(sessionId)?.state,
        'requires_action',
        'primary non-subagent session waiting on tool permission must enter requires_action',
      )

      await svc1.dispose()
    } catch (err) {
      await svc1.dispose().catch(() => {})
      throw err
    }

    // Verify raw persisted JSON preserved state='requires_action' and pendingRestartClosure=true
    const persistedPath = join(metisHome, 'acp-sessions', `${sessionId}.json`)
    const rawPersisted = JSON.parse(readFileSync(persistedPath, 'utf8')) as PersistedAcpSessionFile
    assert.equal(rawPersisted.state, 'requires_action')
    assert.equal(rawPersisted.pendingRestartClosure, true)

    // Also seed a second SIGKILL crash fixture with state='requires_action' and NO pendingRestartClosure flag
    const crashedReqActionId = 'acp-agy-f17-crash-req-action'
    const crashFixture: PersistedAcpSessionFile = {
      version: 1,
      sessionId: crashedReqActionId,
      driverId: 'agy',
      driverName: 'Antigravity',
      cwd: workspaceDir,
      state: 'requires_action',
      createdAtMs: 1_700_000_000_000,
      lastActivityMs: 1_700_000_002_000,
      archived: false,
      configOptions: [],
      availableCommands: [],
      nextSeq: 2,
      events: [
        {
          seq: 1,
          timestamp: 1_700_000_001_000,
          event: {
            kind: 'tool_call',
            sessionId: crashedReqActionId,
            tool: {
              toolCallId: 'tc-crash-perm-1',
              name: 'run_command',
              title: 'Run build',
              status: 'pending',
            },
          },
        },
      ],
    }
    writeFileSync(
      join(metisHome, 'acp-sessions', `${crashedReqActionId}.json`),
      JSON.stringify(crashFixture),
      'utf8',
    )

    // Cold reload and verify BOTH dispose-interrupted and SIGKILL-crashed requires_action sessions
    // close their dangling tool_calls and emit a single HOST_RESTART_INTERRUPTED notice!
    const fake2 = createFakeAcpChildForRecovery()
    const svc2 = createTestAcpService(metisHome, fake2.spawn)
    try {
      await svc2.ensurePersistedSessionsLoaded()

      for (const [sid, toolCallId] of [
        [sessionId, 'tc-perm-1'],
        [crashedReqActionId, 'tc-crash-perm-1'],
      ] as const) {
        const res = await svc2.getSessionEventsAsync(sid, { sinceSeq: 0, waitMs: 0 })
        const toolEvent = res.events.find(
          (e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === toolCallId,
        )
        assert.ok(toolEvent && toolEvent.event.kind === 'tool_call', `expected closed tool_call for ${sid}`)
        assert.equal(toolEvent.event.tool.status, 'failed')
        const notices = res.events.filter(
          (e) => e.event.kind === 'system_notice' && e.event.code === 'HOST_RESTART_INTERRUPTED',
        )
        assert.equal(notices.length, 1, `expected single HOST_RESTART_INTERRUPTED notice for ${sid}`)
      }
    } finally {
      await svc2.dispose()
      safeRemoveTree(tempDir)
    }
  })
})
