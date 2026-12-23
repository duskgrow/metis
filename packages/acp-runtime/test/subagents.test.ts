import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { mkdir, mkdtemp, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { after, describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  AcpClient,
  AcpSupervisor,
  createCustomAcpDriver,
  discoverAgySubagents,
  getChildSessionKey,
  makeAcpSubagentSessionId,
  normalizeSessionUpdate,
  readAgySubagentTranscript,
  type AcpTransport,
  type ManagedChildProcess,
  type NormalizedSessionEvent,
} from '../src/index.ts'

interface MockAgentPeer {
  readonly transport: AcpTransport
  readonly child: ManagedChildProcess
  readonly received: Record<string, unknown>[]
  readonly killed: { value: boolean }
  send(frame: Record<string, unknown>): void
}

const testSharedSpawnCwdRoot = mkdtempSync(join(tmpdir(), 'metis-acp-subagents-cwd-'))
const testSharedSpawnCwd = join(testSharedSpawnCwdRoot, 'acp-cwd')
after(() => {
  safeRemoveTree(testSharedSpawnCwdRoot)
})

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

describe('packages/acp-runtime subagent normalizer', () => {
  it('parses subagent_update, subagent_spawned, and subagent_state_update with structured fields', () => {
    const running = normalizeSessionUpdate('parent-1', {
      sessionUpdate: 'subagent_update',
      sessionId: 'child-1',
      title: 'Research Worker',
      description: 'Inspect ACP files',
      cwd: '/workspace/metis',
      state: { state: 'in_progress' },
      capabilities: { cancel: true },
    })
    assert.equal(running.length, 1)
    const ev1 = running[0]
    assert.equal(ev1?.kind, 'subagent')
    if (ev1?.kind === 'subagent') {
      assert.equal(ev1.sessionId, 'parent-1')
      assert.equal(ev1.childSessionId, 'child-1')
      assert.equal(ev1.title, 'Research Worker')
      assert.equal(ev1.description, 'Inspect ACP files')
      assert.equal(ev1.cwd, '/workspace/metis')
      assert.equal(ev1.state, 'running')
      assert.equal(ev1.canCancel, true)
      assert.equal(ev1.source, 'protocol')
      assert.ok(ev1.payload)
    }

    const waiting = normalizeSessionUpdate('parent-1', {
      sessionUpdate: 'subagent_state_update',
      subagentSessionId: 'child-1',
      state: 'waiting_permission',
    })
    assert.equal(waiting[0]?.kind === 'subagent' && waiting[0].state, 'requires_action')

    const killed = normalizeSessionUpdate('parent-1', {
      sessionUpdate: 'subagent_update',
      childSessionId: 'child-1',
      state: 'killed',
      capabilities: { cancel: false },
    })
    assert.equal(killed[0]?.kind === 'subagent' && killed[0].state, 'idle')
    assert.equal(killed[0]?.kind === 'subagent' && killed[0].stopReason, 'cancelled')
    assert.equal(killed[0]?.kind === 'subagent' && killed[0].canCancel, false)

    const failed = normalizeSessionUpdate('parent-1', {
      sessionUpdate: 'subagent_update',
      childSessionId: 'child-2',
      name: 'Verifier',
      task: 'Run checks',
      state: { state: 'failed', error: { message: 'Command timed out' } },
    })
    assert.equal(failed[0]?.kind === 'subagent' && failed[0].title, 'Verifier')
    assert.equal(failed[0]?.kind === 'subagent' && failed[0].description, 'Run checks')
    assert.equal(failed[0]?.kind === 'subagent' && failed[0].state, 'error')
    assert.equal(failed[0]?.kind === 'subagent' && failed[0].errorMessage, 'Command timed out')

    const spawned = normalizeSessionUpdate('parent-1', {
      sessionUpdate: 'subagent_spawned',
      childSessionId: 'child-3',
      title: null,
    })
    assert.equal(spawned[0]?.kind === 'subagent' && spawned[0].state, 'running')
    assert.equal(spawned[0]?.kind === 'subagent' && spawned[0].title, null)
  })

  it('parses session_message and session_message_chunk', () => {
    const msgEvents = normalizeSessionUpdate('child-1', {
      sessionUpdate: 'session_message',
      messageId: 'm-1',
      senderSessionId: 'parent-1',
      recipientSessionId: 'child-1',
      role: 'delegated_task',
      content: [
        { type: 'text', text: 'Investigate ' },
        { type: 'content', content: { type: 'text', text: 'subagents' } },
      ],
    })
    assert.deepEqual(msgEvents, [
      {
        kind: 'session_message',
        sessionId: 'child-1',
        messageId: 'm-1',
        senderSessionId: 'parent-1',
        recipientSessionId: 'child-1',
        role: 'delegated_task',
        text: 'Investigate subagents',
      },
    ])

    const chunkEvents = normalizeSessionUpdate('child-1', {
      sessionUpdate: 'session_message_chunk',
      content: 'partial reply',
      role: 'child_reply',
    })
    assert.deepEqual(chunkEvents, [
      {
        kind: 'session_message',
        sessionId: 'child-1',
        role: 'child_reply',
        isChunk: true,
        text: 'partial reply',
      },
    ])
  })

  it('extracts referencedSessionIds, textContent, claudeCode metadata, UUID-prefixed toolCallId, and isSubagentTool', () => {
    const childUuid = '030f41e5-d975-45b6-b955-b3402bb76288'
    const events = normalizeSessionUpdate('parent-1', {
      sessionUpdate: 'tool_call',
      toolCallId: `${childUuid}:call_abc123`,
      title: 'Delegate research',
      status: 'in_progress',
      _meta: {
        claudeCode: {
          parentToolUseId: 'toolu_parent_01',
          toolName: 'Agent',
        },
      },
      content: [
        { type: 'session', sessionId: childUuid },
        { type: 'content', content: { type: 'text', text: 'Spawning research subagent' } },
        { type: 'text', text: 'Working on files' },
      ],
    })

    assert.equal(events.length, 1)
    const ev = events[0]
    assert.equal(ev?.kind, 'tool_call')
    if (ev?.kind === 'tool_call') {
      assert.equal(ev.tool.name, 'Agent')
      assert.equal(ev.tool.parentToolCallId, 'toolu_parent_01')
      assert.deepEqual(ev.tool.referencedSessionIds, [childUuid])
      assert.equal(ev.tool.textContent, 'Spawning research subagent\nWorking on files')
      assert.equal(ev.tool.originChildDriverSessionId, childUuid)
      assert.equal(ev.tool.isSubagentTool, true)
    }

    const invokeSub = normalizeSessionUpdate('parent-1', {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-invoke-1',
      name: 'invoke_subagent',
      status: 'completed',
      content: [{ type: 'text', text: 'Done' }],
    })
    assert.equal(invokeSub[0]?.kind === 'tool_call' && invokeSub[0].tool.isSubagentTool, true)
    assert.equal(invokeSub[0]?.kind === 'tool_call' && invokeSub[0].tool.originChildDriverSessionId, undefined)
  })
})

describe('packages/acp-runtime subagent handshake & supervisor routing', () => {
  it('advertises subagents capability in v1 clientCapabilities', async () => {
    let seenInitParams: Record<string, unknown> | undefined
    const peer = createMockAgentPeer((msg, p) => {
      if (msg.method === 'initialize') {
        seenInitParams = msg.params as Record<string, unknown>
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'claude-agent-acp', version: '1.0.0' },
            agentCapabilities: { subagents: {} },
          },
        })
      }
    })
    const client = new AcpClient({ transport: peer.transport })
    try {
      const init = await client.initialize({ preferredVersion: 1 })
      assert.equal(init.capabilities.supportsSubagents, true)
      const clientCaps = seenInitParams?.clientCapabilities as Record<string, unknown> | undefined
      assert.deepEqual(clientCaps?.subagents, {})
    } finally {
      client.close()
    }
  })

  it('registers child sessions on subagent_update, flushes pendingEvents, routes child permissions, and cancels child without closing parent', async () => {
    const driver = createCustomAcpDriver({
      id: 'claude-agent-acp',
      displayName: 'Claude Code (ACP)',
      command: 'claude-agent-acp',
    })

    const receivedEvents: Array<{ readonly key: string; readonly event: NormalizedSessionEvent }> = []
    const permRoutes: Array<{ readonly key: string; readonly sessionId: string; readonly title?: string }> = []
    const cancelCalls: string[] = []
    let activePeer: MockAgentPeer | undefined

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
                agentInfo: { name: 'Claude ACP', version: '1.0.0' },
                agentCapabilities: { subagents: {}, sessionCapabilities: { close: {} } },
                authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'drv-parent-1' } })
          } else if (msg.method === 'session/cancel') {
            const params = msg.params as Record<string, unknown>
            if (typeof params.sessionId === 'string') cancelCalls.push(params.sessionId)
          } else if (msg.method === 'session/close') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: {} })
          }
        })
        activePeer = peer
        return peer.child
      },
      onEvent: (sessionKey, event) => {
        receivedEvents.push({ key: sessionKey, event })
      },
      onPermissionRequest: (sessionKey, req) => {
        permRoutes.push({ key: sessionKey, sessionId: req.sessionId, title: req.title })
        return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
      },
    })

    try {
      await supervisor.openSession('acp-claude-root', driver, { cwd: '/workspace/metis' })
      // Wait for registrationGrace to flush for the root session.
      await new Promise<void>((resolve) => setImmediate(resolve))

      const childDriverId = 'drv-child-99'
      const expectedChildKey = makeAcpSubagentSessionId('claude-agent-acp', childDriverId)
      assert.equal(getChildSessionKey('claude-agent-acp', childDriverId), expectedChildKey)
      assert.equal(expectedChildKey.startsWith('acp-'), true)

      // 1. Emit a child event BEFORE the parent's subagent_update (must buffer in pendingEvents).
      activePeer!.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: childDriverId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Early child thought' },
          },
        },
      })

      // 2. Emit parent subagent_update announcing childDriverId.
      activePeer!.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'drv-parent-1',
          update: {
            sessionUpdate: 'subagent_update',
            childSessionId: childDriverId,
            title: 'Code Explorer',
            state: { state: 'running' },
            capabilities: { cancel: true },
          },
        },
      })

      // 3. Emit subsequent child stream update.
      activePeer!.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: childDriverId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Found 3 files' },
          },
        },
      })

      // 4. Emit child permission request.
      activePeer!.send({
        jsonrpc: '2.0',
        id: 'perm-child-1',
        method: 'session/request_permission',
        params: {
          sessionId: childDriverId,
          toolCall: { toolCallId: 'tc-child-1', title: 'Run tests' },
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
        },
      })

      await new Promise<void>((resolve) => setTimeout(resolve, 25))

      // Verify ordering: parent subagent announcement first, then flushed early thought, then message.
      const subIdx = receivedEvents.findIndex(
        (e) => e.key === 'acp-claude-root' && e.event.kind === 'subagent' && e.event.childSessionId === childDriverId,
      )
      const earlyThoughtIdx = receivedEvents.findIndex(
        (e) => e.key === expectedChildKey && e.event.kind === 'thought_chunk' && e.event.text === 'Early child thought',
      )
      const childMsgIdx = receivedEvents.findIndex(
        (e) => e.key === expectedChildKey && e.event.kind === 'message_chunk' && e.event.text === 'Found 3 files',
      )
      assert.ok(subIdx >= 0, 'parent subagent event delivered')
      assert.ok(earlyThoughtIdx > subIdx, 'early child event flushed right after parent subagent announcement')
      assert.ok(childMsgIdx > earlyThoughtIdx, 'subsequent child event delivered to childSessionKey')

      // Verify child permission routed to childSessionKey and replied with selected (not auto-cancelled).
      assert.deepEqual(permRoutes, [
        { key: expectedChildKey, sessionId: childDriverId, title: 'Run tests' },
      ])
      const permResp = activePeer!.received.find((m) => m.id === 'perm-child-1')
      assert.deepEqual(permResp?.result, { outcome: { outcome: 'selected', optionId: 'allow_once' } })

      // Verify registered child is accessible via getSession and cancelSession cancels only the child.
      const childManaged = supervisor.getSession(expectedChildKey)
      assert.equal(childManaged?.sessionId, childDriverId)
      assert.equal(childManaged?.parentSessionKey, 'acp-claude-root')
      assert.equal(childManaged?.isSubagent, true)

      assert.equal(supervisor.cancelSession(expectedChildKey), true)
      await new Promise<void>((resolve) => setTimeout(resolve, 15))
      assert.deepEqual(cancelCalls, [childDriverId])
      // Parent session remains open and active.
      assert.equal(supervisor.getSession('acp-claude-root')?.sessionId, 'drv-parent-1')
      assert.equal(supervisor.activeSessionCount, 1)

      // Closing parent cleans up child session registration too.
      await supervisor.closeSession('acp-claude-root')
      assert.equal(supervisor.getSession(expectedChildKey), undefined)
    } finally {
      await supervisor.dispose()
    }
  })

  it('falls back to the unambiguous root session when a permission request arrives for an unmapped child sessionId', async () => {
    const driver = createCustomAcpDriver({
      id: 'agy',
      displayName: 'AGY',
      command: 'agy',
    })
    const permRoutes: string[] = []
    let activePeer: MockAgentPeer | undefined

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
                agentInfo: { name: 'AGY', version: '1.5.30' },
                agentCapabilities: {},
                authMethods: [{ id: 'terminal-login', name: 'Login', type: 'terminal' }],
              },
            })
          } else if (msg.method === 'session/new') {
            p.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'drv-root' } })
          }
        })
        activePeer = peer
        return peer.child
      },
      onPermissionRequest: (sessionKey) => {
        permRoutes.push(sessionKey)
        return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
      },
    })

    try {
      await supervisor.openSession('acp-agy-root', driver, { cwd: '/workspace/metis' })
      activePeer!.send({
        jsonrpc: '2.0',
        id: 'perm-unmapped',
        method: 'session/request_permission',
        params: {
          sessionId: 'unannounced-child-uuid',
          toolCall: { toolCallId: 'unannounced-child-uuid:call_1', title: 'Run shell' },
          options: [{ optionId: 'allow_once', name: 'Allow once' }],
        },
      })
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
      assert.deepEqual(permRoutes, ['acp-agy-root'])
      const resp = activePeer!.received.find((m) => m.id === 'perm-unmapped')
      assert.deepEqual(resp?.result, { outcome: { outcome: 'selected', optionId: 'allow_once' } })
    } finally {
      await supervisor.dispose()
    }
  })
})

describe('packages/acp-runtime agy subagent bridge', () => {
  it('discovers subagents and derives running, idle, cancelled, and error states despite SUBAGENT_STATE_ALIVE', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-brain-'))
    const parentId = '14816a42-a9b5-4c6c-90c0-0c2ae27ae3eb'
    const childReplied = '030f41e5-d975-45b6-b955-b3402bb76288'
    const childRunning = '1fde03c2-04f4-44c9-940b-d5a79ed289dd'
    const childError = 'b75c210e-33d2-4f8c-8a14-2af00b521229'
    const childKilled = 'c91d210e-33d2-4f8c-8a14-2af00b521229'
    const childStaleIdle = 'd02e210e-33d2-4f8c-8a14-2af00b521229'

    try {
      const subDir = join(brainDir, parentId, '.system_generated', 'subagents')
      const msgDir = join(brainDir, parentId, '.system_generated', 'messages')
      await mkdir(subDir, { recursive: true })
      await mkdir(msgDir, { recursive: true })

      const writeSub = async (id: string, data: Record<string, unknown>): Promise<void> => {
        await writeFile(join(subDir, `${id}.json`), JSON.stringify(data), 'utf8')
      }

      await writeSub(childReplied, {
        conversationId: childReplied,
        subagentDescriptor: { typeName: 'research', role: 'ACP Runtime Researcher' },
        state: 'SUBAGENT_STATE_ALIVE',
        spawnStepIndex: 10,
        workspaceUris: ['file:///home/duskgrow/project/metis'],
      })
      await writeSub(childRunning, {
        conversationId: childRunning,
        subagentDescriptor: { typeName: 'research', role: 'Live Scanner' },
        state: 'SUBAGENT_STATE_ALIVE',
        spawnStepIndex: 20,
      })
      await writeSub(childError, {
        conversationId: childError,
        subagentDescriptor: { typeName: 'builder' },
        state: 'SUBAGENT_STATE_ALIVE',
        spawnStepIndex: 30,
      })
      await writeSub(childKilled, {
        conversationId: childKilled,
        subagentDescriptor: { typeName: 'verifier', role: 'Cancelled Verifier' },
        state: 'SUBAGENT_STATE_KILLED',
        spawnStepIndex: 40,
      })
      await writeSub(childStaleIdle, {
        conversationId: childStaleIdle,
        subagentDescriptor: { typeName: 'research', role: 'Historical Worker' },
        state: 'SUBAGENT_STATE_ALIVE',
        spawnStepIndex: 50,
      })

      // Parent inbox: reply from childReplied + read-state noise file + system error for childError
      await writeFile(
        join(msgDir, 'reply-1.json'),
        JSON.stringify({
          id: 'msg-1',
          recipient: parentId,
          sender: childReplied,
          priority: 'MESSAGE_PRIORITY_HIGH',
          timestamp: '2026-12-16T10:05:00.000Z',
          content: 'Completed research report on ACP subagents.',
          sourceMetadata: {
            conversationId: childReplied,
            stepIndex: 109,
            tool: {
              conversationId: childReplied,
              stepIndex: 109,
              toolCall: { id: 'tc-1', name: 'send_message', argumentsJson: '{}' },
            },
          },
        }),
        'utf8',
      )
      await writeFile(join(msgDir, 'read_state.json'), JSON.stringify({ [childReplied]: true }), 'utf8')
      await writeFile(
        join(msgDir, 'sys-err.json'),
        JSON.stringify({
          id: 'msg-err',
          recipient: parentId,
          sender: 'system',
          timestamp: '2026-12-16T10:06:00.000Z',
          content: `Subagent ${childError} failed with exit code 1`,
          sourceMetadata: { conversationId: childError },
        }),
        'utf8',
      )

      // Child running transcript (mid-tool-call, fresh mtime)
      const runningLogs = join(brainDir, childRunning, '.system_generated', 'logs')
      await mkdir(runningLogs, { recursive: true })
      const runningTranscriptPath = join(runningLogs, 'transcript_full.jsonl')
      await writeFile(
        runningTranscriptPath,
        [
          JSON.stringify({
            step_index: 0,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            created_at: '2026-12-16T10:00:00.000Z',
            content: 'Scan repository files',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-16T10:00:05.000Z',
            thinking: 'Checking files',
            tool_calls: [{ name: 'read_file', args: { Path: '/repo/a.ts' } }],
          }),
        ].join('\n') + '\n',
        'utf8',
      )

      // Stale child transcript (old mtime, mid-turn)
      const staleLogs = join(brainDir, childStaleIdle, '.system_generated', 'logs')
      await mkdir(staleLogs, { recursive: true })
      const stalePath = join(staleLogs, 'transcript_full.jsonl')
      await writeFile(
        stalePath,
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-15T00:00:00.000Z',
          content: 'Old task',
        }) + '\n',
        'utf8',
      )
      const oldDate = new Date('2026-12-15T00:00:00.000Z')
      await utimes(stalePath, oldDate, oldDate)

      const nowMs = Date.parse('2026-12-16T10:00:08.000Z')
      const freshDate = new Date(nowMs - 2_000)
      await utimes(runningTranscriptPath, freshDate, freshDate)

      const snapshots = await discoverAgySubagents(parentId, {
        brainDir,
        parentState: 'idle',
        now: () => nowMs,
      })

      assert.equal(snapshots.length, 5)
      assert.deepEqual(
        snapshots.map((s) => s.childDriverSessionId),
        [childReplied, childRunning, childError, childKilled, childStaleIdle],
      )

      // 1. Replied -> idle + lastTurnCompleted + cwd + replyPreview
      assert.equal(snapshots[0]?.title, 'ACP Runtime Researcher')
      assert.equal(snapshots[0]?.typeName, 'research')
      assert.equal(snapshots[0]?.state, 'idle')
      assert.equal(snapshots[0]?.lastTurnCompleted, true)
      assert.equal(snapshots[0]?.cwd, '/home/duskgrow/project/metis')
      assert.equal(snapshots[0]?.replyPreview, 'Completed research report on ACP subagents.')

      // 2. Actively running with fresh mtime -> running
      assert.equal(snapshots[1]?.state, 'running')

      // 3. System error notice -> error with title fallback to typeName
      assert.equal(snapshots[2]?.title, 'builder')
      assert.equal(snapshots[2]?.state, 'error')
      assert.match(snapshots[2]?.errorMessage ?? '', /failed/)

      // 4. Killed -> idle with stopReason cancelled
      assert.equal(snapshots[3]?.state, 'idle')
      assert.equal(snapshots[3]?.stopReason, 'cancelled')

      // 5. Stale ALIVE when parent is idle -> idle (never spins forever)
      assert.equal(snapshots[4]?.state, 'idle')

      // Missing parent returns [] gracefully
      assert.deepEqual(await discoverAgySubagents('non-existent-id', { brainDir }), [])
    } finally {
      await safeRemoveTree(brainDir)
    }
  })

  it('parses real-schema transcript_full.jsonl into NormalizedSessionEvent[] and tolerates corrupt trailing lines', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-transcript-'))
    const parentId = '14816a42-a9b5-4c6c-90c0-0c2ae27ae3eb'
    const childId = '030f41e5-d975-45b6-b955-b3402bb76288'

    try {
      const logsDir = join(brainDir, childId, '.system_generated', 'logs')
      await mkdir(logsDir, { recursive: true })
      const lines = [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-16T10:00:00.000Z',
          content: 'Inspect packages/acp-runtime and summarize.',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-16T10:00:02.000Z',
          model: 'gemini-4-hydrogen',
          input_tokens: 1000,
          output_tokens: 200,
          thinking: 'Let me read normalizer.ts and run tests.',
          tool_calls: [
            { name: 'read_file', args: { Path: '/repo/src/normalizer.ts' } },
            { name: 'run_command', args: { CommandLine: 'pnpm test', toolSummary: 'Run unit tests' } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-16T10:00:03.000Z',
          content: 'export function normalizeSessionUpdate() {}',
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'ERROR',
          error: 'Exit code 1',
          exit_code: 1,
          created_at: '2026-12-16T10:00:04.000Z',
          content: '1 test failed',
        }),
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-16T10:00:06.000Z',
          thinking: 'Sending findings back.',
          tool_calls: [
            { name: 'send_message', args: { Recipient: parentId, Message: 'Summary of findings' } },
          ],
        }),
        JSON.stringify({
          step_index: 5,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-16T10:00:07.000Z',
          content: 'Message delivered.',
        }),
        JSON.stringify({
          step_index: 6,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-16T10:00:08.000Z',
          content: 'All done and reported back to parent.',
        }),
        '{"step_index": 7, "type": "PLANNER_RESPONSE", "truncated_partial_json',
      ]
      await writeFile(join(logsDir, 'transcript_full.jsonl'), lines.join('\n'), 'utf8')

      const events = await readAgySubagentTranscript(childId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${childId}`,
      })

      assert.equal(events[0]?.kind, 'session_message')
      if (events[0]?.kind === 'session_message') {
        assert.equal(events[0].sessionId, `acp-agy-sub-${childId}`)
        assert.equal(events[0].role, 'delegated_task')
        assert.equal(events[0].senderSessionId, parentId)
        assert.equal(events[0].text, 'Inspect packages/acp-runtime and summarize.')
      }

      const thoughts = events.filter((e) => e.kind === 'thought_chunk')
      assert.equal(thoughts.length, 2)
      assert.equal(thoughts[0]?.kind === 'thought_chunk' && thoughts[0].text, 'Let me read normalizer.ts and run tests.')

      const toolCalls = events.filter((e) => e.kind === 'tool_call')
      // 3 started + 3 completed = 6 tool_call events
      assert.equal(toolCalls.length, 6)
      const failedRunCmd = toolCalls.find(
        (e) => e.kind === 'tool_call' && e.tool.name === 'run_command' && e.tool.status === 'failed',
      )
      assert.ok(failedRunCmd && failedRunCmd.kind === 'tool_call')
      assert.equal(failedRunCmd.tool.title, 'Run unit tests')
      assert.match(failedRunCmd.tool.textContent ?? '', /Exit code 1/)

      const replies = events.filter((e) => e.kind === 'session_message' && e.role === 'child_reply')
      assert.equal(replies.length, 1)
      assert.equal(replies[0]?.kind === 'session_message' && replies[0].text, 'Summary of findings')

      const assistantMsgs = events.filter((e) => e.kind === 'message_chunk' && e.role === 'assistant')
      assert.equal(assistantMsgs.length, 1)
      assert.equal(
        assistantMsgs[0]?.kind === 'message_chunk' && assistantMsgs[0].text,
        'All done and reported back to parent.',
      )
    } finally {
      await safeRemoveTree(brainDir)
    }
  })

  it('resolves background task tool calls from completion notices and keeps state running while waiting', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-background-'))
    const parentId = 'parent-bg-001'
    const childId = 'child-bg-001'
    const okChildId = 'child-bg-cancel-001'

    try {
      const subDir = join(brainDir, parentId, '.system_generated', 'subagents')
      const logsDir = join(brainDir, childId, '.system_generated', 'logs')
      const cancelLogsDir = join(brainDir, okChildId, '.system_generated', 'logs')
      await mkdir(subDir, { recursive: true })
      await mkdir(logsDir, { recursive: true })
      await mkdir(cancelLogsDir, { recursive: true })

      const writeMeta = async (id: string, role: string, spawnStepIndex: number): Promise<void> => {
        await writeFile(
          join(subDir, `${id}.json`),
          JSON.stringify({
            conversationId: id,
            subagentDescriptor: { typeName: 'builder', role },
            state: 'SUBAGENT_STATE_ALIVE',
            spawnStepIndex,
          }),
          'utf8',
        )
      }
      await writeMeta(childId, 'Background Builder', 1)
      await writeMeta(okChildId, 'Cancelled Builder', 2)

      const transcriptPath = join(logsDir, 'transcript_full.jsonl')
      const baseLines = [
        {
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-19T01:00:00.000Z',
          content: 'Run the test suite.',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-19T01:00:01.000Z',
          tool_calls: [
            {
              name: 'run_command',
              args: { CommandLine: 'pnpm test', toolSummary: 'Run tests' },
            },
          ],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: '2026-12-19T01:00:02.000Z',
          content: `Created At: 2026-12-19T01:00:02.000Z\nTool is running as a background task with task id: ${childId}/task-2\nTask Description: pnpm test`,
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-19T01:00:03.000Z',
          content: 'Waiting for the test command to finish.',
        },
      ]
      await writeFile(
        transcriptPath,
        baseLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8',
      )

      // A "Waiting for ..." planner response with an unfinished background task
      // must not be reported as a completed turn.
      const waitingSnaps = await discoverAgySubagents(parentId, { brainDir })
      const waitingSnap = waitingSnaps.find((s) => s.childDriverSessionId === childId)
      assert.equal(waitingSnap?.state, 'running')
      assert.notEqual(waitingSnap?.lastTurnCompleted, true)

      const doneLines = [
        ...baseLines,
        {
          step_index: 4,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-19T01:00:08.000Z',
          content: `The following is a <SYSTEM_MESSAGE>\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T01:00:08.000Z sender=${childId}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "${childId}/task-2" finished with result:\nDuration: 5s\nCommand exited with code 0.\n\nCommand output:\nall green`,
        },
        {
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-19T01:00:09.000Z',
          content: 'Tests passed.',
        },
      ]
      await writeFile(
        transcriptPath,
        doneLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8',
      )
      const doneSnaps = await discoverAgySubagents(parentId, { brainDir })
      const doneSnap = doneSnaps.find((s) => s.childDriverSessionId === childId)
      assert.equal(doneSnap?.state, 'idle')
      assert.equal(doneSnap?.lastTurnCompleted, true)

      const events = await readAgySubagentTranscript(childId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${childId}`,
      })
      const runToolEvents = events.filter(
        (e) => e.kind === 'tool_call' && e.tool.toolCallId === 'agy-step-1-tc-0',
      )
      const finalRunTool = runToolEvents[runToolEvents.length - 1]
      assert.ok(finalRunTool && finalRunTool.kind === 'tool_call')
      assert.equal(finalRunTool.tool.status, 'completed')
      assert.match(finalRunTool.tool.textContent ?? '', /all green/)
      assert.deepEqual(finalRunTool.tool.rawOutput, {
        output: 'Duration: 5s\nCommand exited with code 0.\n\nCommand output:\nall green',
        exitCode: 0,
      })

      // Cancelled background tasks settle as cancelled rather than staying in_progress.
      await writeFile(
        join(cancelLogsDir, 'transcript_full.jsonl'),
        [
          {
            step_index: 0,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            created_at: '2026-12-19T01:01:00.000Z',
            content: 'Run a long command.',
          },
          {
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-19T01:01:01.000Z',
            tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 99' } }],
          },
          {
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'RUNNING',
            created_at: '2026-12-19T01:01:02.000Z',
            content: `Tool is running as a background task with task id: ${okChildId}/task-2\nTask Description: sleep 99`,
          },
          {
            step_index: 3,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            created_at: '2026-12-19T01:01:04.000Z',
            content: `[Message] timestamp=2026-12-19T01:01:04.000Z sender=${okChildId}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "${okChildId}/task-2" was canceled with result:\nTool execution was canceled`,
          },
        ]
          .map((l) => JSON.stringify(l))
          .join('\n') + '\n',
        'utf8',
      )
      const cancelEvents = await readAgySubagentTranscript(okChildId, {
        brainDir,
        parentDriverSessionId: parentId,
        sessionId: `acp-agy-sub-${okChildId}`,
      })
      const cancelTool = cancelEvents
        .filter(
          (e) => e.kind === 'tool_call' && e.tool.toolCallId === 'agy-step-1-tc-0',
        )
        .at(-1)
      assert.ok(cancelTool && cancelTool.kind === 'tool_call')
      assert.equal(cancelTool.tool.status, 'cancelled')
    } finally {
      await safeRemoveTree(brainDir)
    }
  })

  it('falls back to transcript.jsonl and parent inbox reply when transcript_full.jsonl is missing', async () => {
    const brainDir = await mkdtemp(join(tmpdir(), 'metis-agy-fallback-'))
    const parentId = 'parent-uuid-1'
    const childId = 'child-uuid-1'

    try {
      const logsDir = join(brainDir, childId, '.system_generated', 'logs')
      const msgDir = join(brainDir, parentId, '.system_generated', 'messages')
      await mkdir(logsDir, { recursive: true })
      await mkdir(msgDir, { recursive: true })

      await writeFile(
        join(logsDir, 'transcript.jsonl'),
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-16T11:00:00.000Z',
          content: 'Check git status',
        }) + '\n',
        'utf8',
      )
      await writeFile(
        join(msgDir, 'reply.json'),
        JSON.stringify({
          id: 'inbox-reply-1',
          sender: childId,
          recipient: parentId,
          timestamp: '2026-12-16T11:01:00.000Z',
          content: 'Working tree is clean.',
        }),
        'utf8',
      )

      const events = await readAgySubagentTranscript(childId, {
        brainDir,
        parentDriverSessionId: parentId,
      })

      assert.equal(events.length, 3)
      assert.equal(events[0]?.kind === 'session_message' && events[0].role, 'delegated_task')
      assert.equal(events[1]?.kind === 'session_message' && events[1].role, 'child_reply')
      assert.equal(events[1]?.kind === 'session_message' && events[1].text, 'Working tree is clean.')
      assert.equal(
        events[2]?.kind === 'state_update' && events[2].state === 'idle' && events[2].stopReason === 'end_turn',
        true,
      )
    } finally {
      await safeRemoveTree(brainDir)
    }
  })
})
