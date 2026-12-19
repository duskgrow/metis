import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import {
  METIS_RUNTIME_ROUTES,
  type HostSessionEventsResponse,
  type HostSessionForkResponse,
  type HostSessionRewindResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { AcpServiceError, MetisAcpService } from '../src/acp-service.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  type DshHostContextLike,
} from '../src/host-runtime.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'

interface MockAcpController {
  readonly child: ManagedChildProcess
  readonly requests: Array<{ readonly method: string; readonly params: Record<string, unknown> }>
  send(frame: Record<string, unknown>): void
}

interface MockAcpForkRewindOptions {
  readonly capabilities?: Record<string, unknown>
  readonly forkHandler?: (
    params: Record<string, unknown>,
    seq: number,
  ) =>
    | Record<string, unknown>
    | { readonly error: { readonly code: number; readonly message: string } }
  readonly rewindHandler?: (
    params: Record<string, unknown>,
  ) =>
    | Record<string, unknown>
    | { readonly error: { readonly code: number; readonly message: string } }
  readonly promptHandler?: (
    ctrl: MockAcpController,
    id: unknown,
    params: Record<string, unknown>,
    turnCount: number,
  ) => void
  readonly holdPrompt?: boolean
  readonly emitPermissionOnPrompt?: boolean
  readonly emitElicitationOnPrompt?: boolean
}

function createMockAcpChild(options: MockAcpForkRewindOptions = {}): MockAcpController {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  const requests: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = []
  let sessionSeq = 0
  let forkSeq = 0
  let turnSeq = 0

  const send = (frame: Record<string, unknown>): void => {
    if (!agentToClient.destroyed) {
      agentToClient.write(`${JSON.stringify(frame)}\n`)
    }
  }

  const ctrl: MockAcpController = {
    child: {
      stdin: clientToAgent,
      stdout: agentToClient,
      kill: () => {
        if (!clientToAgent.destroyed) clientToAgent.end()
        if (!agentToClient.destroyed) agentToClient.end()
        return true
      },
    },
    requests,
    send,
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
      const msg = JSON.parse(line) as {
        id?: unknown
        method?: string
        params?: Record<string, unknown>
      }
      if (msg.method) {
        const params = msg.params ?? {}
        requests.push({ method: msg.method, params })
        if (msg.method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 2,
              agentInfo: { name: 'MockM5Agent', version: '2.0.0' },
              agentCapabilities: {
                sessionCapabilities: {
                  resume: {},
                  fork: { cursor: true },
                  rewind: { files: true },
                },
                ...(options.capabilities ?? {}),
              },
            },
          })
        } else if (msg.method === 'session/new') {
          sessionSeq += 1
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: `drv-sess-${sessionSeq}`,
              configOptions: [
                {
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'claude-4',
                  options: [
                    { value: 'claude-4', name: 'Claude 4' },
                    { value: 'gemini-3', name: 'Gemini 3' },
                  ],
                },
              ],
              availableCommands: [{ name: 'review', description: 'Review diff' }],
            },
          })
        } else if (msg.method === 'session/resume') {
          const requestedId =
            typeof params.sessionId === 'string' ? params.sessionId : `drv-resumed-${++sessionSeq}`
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: requestedId,
              configOptions: [],
              availableCommands: [],
            },
          })
        } else if (msg.method === 'session/set_config_option') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { configOptions: [] },
          })
        } else if (msg.method === 'session/fork') {
          forkSeq += 1
          const out = options.forkHandler
            ? options.forkHandler(params, forkSeq)
            : {
                sessionId: `drv-fork-${forkSeq}`,
                configOptions: [
                  {
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    type: 'select',
                    currentValue: 'claude-4',
                    options: [{ value: 'claude-4', name: 'Claude 4' }],
                  },
                ],
                availableCommands: [{ name: 'review', description: 'Review diff' }],
              }
          if ('error' in out && out.error) {
            send({ jsonrpc: '2.0', id: msg.id, error: out.error })
          } else {
            send({ jsonrpc: '2.0', id: msg.id, result: out })
          }
        } else if (msg.method === 'session/rewind') {
          const out = options.rewindHandler
            ? options.rewindHandler(params)
            : {
                ok: true,
                cursorId: typeof params.cursorId === 'string' ? params.cursorId : 'cur-1',
                rewindsFiles: true,
              }
          if ('error' in out && out.error) {
            send({ jsonrpc: '2.0', id: msg.id, error: out.error })
          } else {
            send({ jsonrpc: '2.0', id: msg.id, result: out })
          }
        } else if (msg.method === 'session/prompt') {
          turnSeq += 1
          const sid = typeof params.sessionId === 'string' ? params.sessionId : 'drv-sess-1'
          if (options.promptHandler) {
            options.promptHandler(ctrl, msg.id, params, turnSeq)
          } else if (options.emitPermissionOnPrompt) {
            send({
              jsonrpc: '2.0',
              id: `perm-req-${turnSeq}`,
              method: 'session/request_permission',
              params: {
                sessionId: sid,
                toolCall: { toolCallId: `tc-${turnSeq}`, title: 'Run shell', kind: 'execute' },
                options: [
                  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
                ],
              },
            })
          } else if (options.emitElicitationOnPrompt) {
            send({
              jsonrpc: '2.0',
              id: `elic-req-${turnSeq}`,
              method: 'elicitation/create',
              params: {
                sessionId: sid,
                elicitationId: `elic-${turnSeq}`,
                mode: 'form',
                message: 'Provide key',
                requestedSchema: {
                  type: 'object',
                  properties: { apiKey: { type: 'string', title: 'API Key' } },
                },
              },
            })
          } else if (!options.holdPrompt) {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: `asst-${turnSeq}`,
                  content: { type: 'text', text: `Reply ${turnSeq}` },
                },
              },
            })
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'cursor_update',
                  cursorId: `cur-${turnSeq}`,
                  messageId: `asst-${turnSeq}`,
                  turnIndex: turnSeq,
                },
              },
            })
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { messageId: `msg-${turnSeq}` },
            })
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: 'state_update',
                  state: 'idle',
                  stopReason: 'end_turn',
                },
              },
            })
          }
        } else if (msg.id !== undefined) {
          send({ jsonrpc: '2.0', id: msg.id, result: {} })
        }
      }
      idx = buf.indexOf('\n')
    }
  })

  return ctrl
}

const NOOP_EXEC = async (): Promise<{
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}> => ({ ok: false, stdout: '', stderr: '' })

function makeTempDirs(prefix: string): {
  readonly root: string
  readonly workspace: string
  readonly configFile: string
  readonly sessionsDir: string
} {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const workspace = join(root, 'ws')
  mkdirSync(workspace, { recursive: true })
  return {
    root,
    workspace,
    configFile: join(root, 'acp-engines.json'),
    sessionsDir: join(root, 'acp-sessions'),
  }
}

describe('Phase 2 M5 Layer 2 — Cursor Tracking, Fork & Rewind', () => {
  it('tracks cursor_update, normalizes to MetisCursorUpdateEvent, updates metaVersion & persists across reload', async () => {
    const dirs = makeTempDirs('metis-m5-cursor-')
    let clock = 1_700_000_000_000
    const bus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const service = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      now: () => (clock += 100),
      eventBus: bus,
      execCommand: NOOP_EXEC,
      spawnImpl: () => createMockAcpChild().child,
    })

    try {
      const created = await service.createSession({ driverId: 'agy', cwd: dirs.workspace, title: 'Main' })
      const runtime = new MetisHostRuntime([createAcpEngineRuntime(service)], {
        eventBus: bus,
        coalesceMs: 0,
      })

      const beforeEvents = await runtime.getSessionEvents({ sessionId: created.sessionId })
      assert.equal(beforeEvents.session?.latestCursorId, undefined)

      await service.sendPrompt({ sessionId: created.sessionId, text: 'Hello turn 1' })

      const afterEvents = await runtime.getSessionEvents({ sessionId: created.sessionId })
      assert.equal(afterEvents.session?.latestCursorId, 'cur-1')
      assert.notEqual(afterEvents.metaVersion, beforeEvents.metaVersion)

      const cursorEvents = afterEvents.events.filter((e) => e.kind === 'cursor_update')
      assert.equal(cursorEvents.length, 1)
      assert.equal(cursorEvents[0]!.cursorId, 'cur-1')
      assert.equal(cursorEvents[0]!.messageId, 'asst-1')
      assert.equal(cursorEvents[0]!.turnIndex, 1)

      // Reload from disk in a fresh service instance
      const reloaded = new MetisAcpService({
        configFile: dirs.configFile,
        sessionsDir: dirs.sessionsDir,
        now: () => clock,
        execCommand: NOOP_EXEC,
        spawnImpl: () => createMockAcpChild().child,
      })
      try {
        await reloaded.ensurePersistedSessionsLoaded()
        const loadedSummary = reloaded.getSessionSummary(created.sessionId)
        assert.equal(loadedSummary?.latestCursorId, 'cur-1')
      } finally {
        await reloaded.dispose()
      }
    } finally {
      await service.dispose()
      safeRemoveTree(dirs.root)
    }
  })

  it('forks ACP session from head and from historical cursorId with cloned prefix, lineage & persistence (shared driver)', async () => {
    const dirs = makeTempDirs('metis-m5-fork-shared-')
    let clock = 1_700_000_000_000
    let spawnCount = 0
    const mock = createMockAcpChild()
    const service = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      now: () => (clock += 100),
      execCommand: NOOP_EXEC,
      spawnImpl: () => {
        spawnCount += 1
        return mock.child
      },
    })

    try {
      const parent = await service.createSession({ driverId: 'agy', cwd: dirs.workspace, title: 'Parent' })
      await service.sendPrompt({ sessionId: parent.sessionId, text: 'Turn 1' })
      await service.sendPrompt({ sessionId: parent.sessionId, text: 'Turn 2' })

      // 1. Fork from historical cursor cur-1 with custom title, additionalDirectories & mcpServers
      const extraDir = join(dirs.root, 'extra')
      mkdirSync(extraDir, { recursive: true })
      const cursorFork = await service.forkSession(parent.sessionId, {
        cursorId: 'cur-1',
        title: 'Branch at Turn 1',
        additionalDirectories: [extraDir],
        mcpServers: [{ transport: 'http', name: 'docs', url: 'https://example.com/mcp' }],
      })

      assert.equal(cursorFork.ok, true)
      assert.equal(cursorFork.supported, true)
      assert.ok(cursorFork.sessionId?.startsWith('acp-agy-'))
      assert.equal(cursorFork.forkedFromSessionId, parent.sessionId)
      assert.equal(cursorFork.forkedAtCursorId, 'cur-1')
      assert.ok(typeof cursorFork.forkedAtSeq === 'number' && cursorFork.forkedAtSeq > 0)
      assert.equal(cursorFork.session?.title, 'Branch at Turn 1')
      assert.equal(cursorFork.session?.forkedFromSessionId, parent.sessionId)
      assert.equal(cursorFork.session?.forkedAtCursorId, 'cur-1')
      assert.equal(cursorFork.session?.latestCursorId, 'cur-1')

      // Verify RPC params forwarded to session/fork
      const forkReq = mock.requests.find((r) => r.method === 'session/fork')
      assert.ok(forkReq)
      assert.equal(forkReq.params.cursorId, 'cur-1')
      assert.deepEqual(forkReq.params.additionalDirectories, [extraDir])

      // Verify forked history contains Turn 1 only, re-indexed from 1 with new sessionId
      const forkedEvs = service.getSessionEvents(cursorFork.sessionId!)
      assert.ok(forkedEvs.events.length > 0)
      assert.equal(forkedEvs.events[0]!.seq, 1)
      for (let i = 0; i < forkedEvs.events.length; i += 1) {
        assert.equal(forkedEvs.events[i]!.seq, i + 1)
        const ev = forkedEvs.events[i]!.event
        if ('sessionId' in ev && ev.sessionId !== undefined) {
          assert.equal(ev.sessionId, cursorFork.sessionId)
        }
      }
      const userTexts = forkedEvs.events
        .map((e) => (e.event.kind === 'message_chunk' && e.event.role === 'user' ? e.event.text : null))
        .filter(Boolean)
      assert.deepEqual(userTexts, ['Turn 1'])

      // 2. Head fork (omits cursorId) clones both turns and reuses the shared process directly
      const headFork = await service.forkSession(parent.sessionId)
      assert.equal(headFork.ok, true)
      assert.equal(headFork.supported, true)
      assert.equal(headFork.forkedAtCursorId, 'cur-2')
      const headEvs = service.getSessionEvents(headFork.sessionId!)
      const headUserTexts = headEvs.events
        .map((e) => (e.event.kind === 'message_chunk' && e.event.role === 'user' ? e.event.text : null))
        .filter(Boolean)
      assert.deepEqual(headUserTexts, ['Turn 1', 'Turn 2'])

      await service.sendPrompt({ sessionId: cursorFork.sessionId!, text: 'Continue shared fork' })
      assert.equal(spawnCount, 1)
      assert.equal(mock.requests.some((r) => r.method === 'session/resume'), false)

      // 3. Reload from disk preserves lineage fields
      const reloaded = new MetisAcpService({
        configFile: dirs.configFile,
        sessionsDir: dirs.sessionsDir,
        now: () => clock,
        execCommand: NOOP_EXEC,
        spawnImpl: () => createMockAcpChild().child,
      })
      try {
        await reloaded.ensurePersistedSessionsLoaded()
        const loadedFork = reloaded.getSessionSummary(cursorFork.sessionId!)
        assert.equal(loadedFork?.forkedFromSessionId, parent.sessionId)
        assert.equal(loadedFork?.forkedAtCursorId, 'cur-1')
        assert.equal(loadedFork?.forkedAtSeq, cursorFork.forkedAtSeq)
        assert.equal(loadedFork?.latestCursorId, 'cur-3')
      } finally {
        await reloaded.dispose()
      }
    } finally {
      await service.dispose()
      safeRemoveTree(dirs.root)
    }
  })

  it('forks isolated (non-shared) driver without newSessionKey error and resumes lazily on next prompt', async () => {
    const dirs = makeTempDirs('metis-m5-fork-isolated-')
    let clock = 1_700_000_000_000
    const spawned: MockAcpController[] = []
    const service = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      now: () => (clock += 100),
      execCommand: NOOP_EXEC,
      spawnImpl: () => {
        const ctrl = createMockAcpChild()
        spawned.push(ctrl)
        return ctrl.child
      },
    })

    try {
      // opencode is an isolated (supportsSharedProcess !== true) driver
      const parent = await service.createSession({ driverId: 'opencode', cwd: dirs.workspace })
      await service.sendPrompt({ sessionId: parent.sessionId, text: 'Isolated turn 1' })
      assert.equal(spawned.length, 1)

      const forked = await service.forkSession(parent.sessionId)
      assert.equal(forked.ok, true)
      assert.equal(forked.supported, true)
      assert.ok(forked.sessionId?.startsWith('acp-opencode-'))
      assert.equal(forked.forkedFromSessionId, parent.sessionId)

      // Next prompt on forked isolated session spawns a new isolated process and calls session/resume
      await service.sendPrompt({ sessionId: forked.sessionId!, text: 'Continue in fork' })
      assert.equal(spawned.length, 2)
      const resumeReq = spawned[1]!.requests.find((r) => r.method === 'session/resume')
      assert.ok(resumeReq)
      assert.equal(resumeReq.params.sessionId, 'drv-fork-1')
    } finally {
      await service.dispose()
      safeRemoveTree(dirs.root)
    }
  })

  it('returns { ok: false, supported: false } cleanly on -32601 for fork & rewind, and enforces 404/400/409 guards', async () => {
    const dirs = makeTempDirs('metis-m5-guards-')
    let clock = 1_700_000_000_000
    const unsupportedService = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      now: () => (clock += 100),
      execCommand: NOOP_EXEC,
      spawnImpl: () =>
        createMockAcpChild({
          forkHandler: () => ({ error: { code: -32601, message: 'Method not found' } }),
          rewindHandler: () => ({ error: { code: -32601, message: 'Method not found' } }),
        }).child,
    })

    try {
      // 404 on unknown session
      await assert.rejects(
        () => unsupportedService.forkSession('acp-agy-missing'),
        (err: unknown) => err instanceof AcpServiceError && err.status === 404 && err.code === 'SESSION_NOT_FOUND',
      )
      await assert.rejects(
        () => unsupportedService.rewindSession('acp-agy-missing'),
        (err: unknown) => err instanceof AcpServiceError && err.status === 404 && err.code === 'SESSION_NOT_FOUND',
      )

      const sess = await unsupportedService.createSession({ driverId: 'agy', cwd: dirs.workspace })
      const forkRes = await unsupportedService.forkSession(sess.sessionId)
      assert.deepEqual(forkRes, {
        ok: false,
        supported: false,
        message: '当前引擎不支持会话分叉',
      })

      const rewindRes = await unsupportedService.rewindSession(sess.sessionId, { cursorId: 'cur-1' })
      assert.deepEqual(rewindRes, {
        ok: false,
        supported: false,
        sessionId: sess.sessionId,
        message: '当前引擎不支持会话回退',
      })

      // Archived session rejects rewind
      await unsupportedService.archiveSession(sess.sessionId)
      await assert.rejects(
        () => unsupportedService.rewindSession(sess.sessionId),
        (err: unknown) => err instanceof AcpServiceError && err.status === 409 && err.code === 'SESSION_ARCHIVED',
      )
    } finally {
      await unsupportedService.dispose()
    }

    // Busy session guards (running, waiting_permission, waiting_elicitation)
    const dirsBusy = makeTempDirs('metis-m5-busy-')
    const runningService = new MetisAcpService({
      configFile: dirsBusy.configFile,
      sessionsDir: dirsBusy.sessionsDir,
      now: () => (clock += 100),
      execCommand: NOOP_EXEC,
      spawnImpl: () => createMockAcpChild({ holdPrompt: true }).child,
    })
    try {
      const sess = await runningService.createSession({ driverId: 'agy', cwd: dirsBusy.workspace })
      runningService.startPromptAsync({ sessionId: sess.sessionId, text: 'Long turn' })
      await assert.rejects(
        () => runningService.forkSession(sess.sessionId),
        (err: unknown) => err instanceof AcpServiceError && err.status === 409 && err.code === 'SESSION_BUSY',
      )
      await assert.rejects(
        () => runningService.rewindSession(sess.sessionId),
        (err: unknown) => err instanceof AcpServiceError && err.status === 409 && err.code === 'SESSION_BUSY',
      )
    } finally {
      await runningService.dispose()
      safeRemoveTree(dirsBusy.root)
    }

    // Waiting permission guard
    const dirsPerm = makeTempDirs('metis-m5-perm-')
    const permService = new MetisAcpService({
      configFile: dirsPerm.configFile,
      sessionsDir: dirsPerm.sessionsDir,
      now: () => (clock += 100),
      execCommand: NOOP_EXEC,
      spawnImpl: () => createMockAcpChild({ emitPermissionOnPrompt: true }).child,
    })
    try {
      const sess = await permService.createSession({ driverId: 'agy', cwd: dirsPerm.workspace })
      permService.startPromptAsync({ sessionId: sess.sessionId, text: 'Run shell' })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(permService.getSessionSummary(sess.sessionId)?.state, 'requires_action')
      await assert.rejects(
        () => permService.forkSession(sess.sessionId),
        (err: unknown) => err instanceof AcpServiceError && err.status === 409 && err.code === 'SESSION_BUSY',
      )
      await assert.rejects(
        () => permService.rewindSession(sess.sessionId),
        (err: unknown) => err instanceof AcpServiceError && err.status === 409 && err.code === 'SESSION_BUSY',
      )
    } finally {
      await permService.dispose()
      safeRemoveTree(dirsPerm.root)
    }

    // Subagent 400 guard
    const dirsSub = makeTempDirs('metis-m5-subagent-')
    const subMock = createMockAcpChild({
      promptHandler: (ctrl, id, params) => {
        const sid = String(params.sessionId)
        ctrl.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'subagent_update',
              childSessionId: 'drv-sub-1',
              title: 'Researcher',
              state: 'idle',
            },
          },
        })
        ctrl.send({ jsonrpc: '2.0', id, result: { messageId: 'sub-ack' } })
        ctrl.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
          },
        })
      },
    })
    const subService = new MetisAcpService({
      configFile: dirsSub.configFile,
      sessionsDir: dirsSub.sessionsDir,
      now: () => (clock += 100),
      execCommand: NOOP_EXEC,
      spawnImpl: () => subMock.child,
    })
    try {
      const parent = await subService.createSession({ driverId: 'agy', cwd: dirsSub.workspace })
      await subService.sendPrompt({ sessionId: parent.sessionId, text: 'Spawn subagent' })
      const subSummary = subService.listSessions().find((s) => s.origin === 'subagent')
      assert.ok(subSummary)
      await assert.rejects(
        () => subService.forkSession(subSummary.sessionId),
        (err: unknown) => err instanceof AcpServiceError && err.status === 400 && err.code === 'SUBAGENT_READ_ONLY',
      )
      await assert.rejects(
        () => subService.rewindSession(subSummary.sessionId),
        (err: unknown) => err instanceof AcpServiceError && err.status === 400 && err.code === 'SUBAGENT_READ_ONLY',
      )
    } finally {
      await subService.dispose()
      safeRemoveTree(dirsSub.root)
    }

    // Waiting elicitation guard
    const dirsElic = makeTempDirs('metis-m5-elic-')
    const elicService = new MetisAcpService({
      configFile: dirsElic.configFile,
      sessionsDir: dirsElic.sessionsDir,
      now: () => (clock += 100),
      execCommand: NOOP_EXEC,
      spawnImpl: () => createMockAcpChild({ emitElicitationOnPrompt: true }).child,
    })
    try {
      const sess = await elicService.createSession({ driverId: 'agy', cwd: dirsElic.workspace })
      elicService.startPromptAsync({ sessionId: sess.sessionId, text: 'Ask form' })
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(elicService.getSessionSummary(sess.sessionId)?.state, 'waiting_elicitation')
      await assert.rejects(
        () => elicService.forkSession(sess.sessionId),
        (err: unknown) => err instanceof AcpServiceError && err.status === 409 && err.code === 'SESSION_BUSY',
      )
      await assert.rejects(
        () => elicService.rewindSession(sess.sessionId),
        (err: unknown) => err instanceof AcpServiceError && err.status === 409 && err.code === 'SESSION_BUSY',
      )
    } finally {
      await elicService.dispose()
      safeRemoveTree(dirsElic.root)
      safeRemoveTree(dirs.root)
    }
  })

  it('rewinds ACP session, truncates history, clears plan, wakes eventBus, and invalidates stale history cache without looping', async () => {
    const dirs = makeTempDirs('metis-m5-rewind-')
    let clock = 1_700_000_000_000
    const bus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const mock = createMockAcpChild({
      promptHandler: (ctrl, id, params, turn) => {
        const sid = String(params.sessionId)
        if (turn === 2) {
          ctrl.send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'plan',
                entries: [{ content: 'Step 1', status: 'in_progress', priority: 'high' }],
              },
            },
          })
        }
        ctrl.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: `asst-${turn}`,
              content: { type: 'text', text: `Reply ${turn}` },
            },
          },
        })
        ctrl.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'cursor_update',
              cursorId: `cur-${turn}`,
              messageId: `asst-${turn}`,
              turnIndex: turn,
            },
          },
        })
        ctrl.send({ jsonrpc: '2.0', id, result: { messageId: `msg-${turn}` } })
        ctrl.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'state_update',
              state: 'idle',
              stopReason: 'end_turn',
            },
          },
        })
      },
      rewindHandler: (params) => ({
        ok: true,
        cursorId: typeof params.cursorId === 'string' ? params.cursorId : 'cur-1',
        rewindsFiles: true,
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gemini-3',
            options: [
              { value: 'claude-4', name: 'Claude 4' },
              { value: 'gemini-3', name: 'Gemini 3' },
            ],
          },
        ],
      }),
    })

    const service = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      now: () => (clock += 100),
      eventBus: bus,
      execCommand: NOOP_EXEC,
      spawnImpl: () => mock.child,
    })

    try {
      const sess = await service.createSession({ driverId: 'agy', cwd: dirs.workspace })
      const runtime = new MetisHostRuntime([createAcpEngineRuntime(service)], {
        eventBus: bus,
        coalesceMs: 0,
      })

      await service.sendPrompt({ sessionId: sess.sessionId, text: 'Turn 1' })
      await service.sendPrompt({ sessionId: sess.sessionId, text: 'Turn 2' })

      const preRewind = await runtime.getSessionEvents({ sessionId: sess.sessionId })
      assert.ok(preRewind.plan && preRewind.plan.entries.length === 1)
      assert.equal(preRewind.session?.latestCursorId, 'cur-2')
      const preRewindLastSeq = preRewind.lastSeq

      // Attach a waiter to verify rewind wakes eventBus
      const waitPromise = bus.waitForChange(sess.sessionId, { waitMs: 5_000, coalesceMs: 0 })

      const rewindRes = await service.rewindSession(sess.sessionId, { cursorId: 'cur-1' })
      assert.equal(await waitPromise, 'notified')
      assert.equal(rewindRes.ok, true)
      assert.equal(rewindRes.supported, true)
      assert.equal(rewindRes.sessionId, sess.sessionId)
      assert.equal(rewindRes.cursorId, 'cur-1')
      assert.equal(rewindRes.rewindsFiles, true)
      assert.ok(typeof rewindRes.truncatedFromSeq === 'number' && rewindRes.truncatedFromSeq > 1)
      assert.equal(rewindRes.session?.plan, null)
      assert.equal(rewindRes.session?.latestCursorId, 'cur-1')
      assert.equal(rewindRes.session?.model, 'gemini-3')
      assert.equal(rewindRes.configOptions?.[0]?.currentValue, 'gemini-3')

      // Stale client polling with sinceSeq === preRewindLastSeq must fail closed with truncated: true
      const staleHeadPoll = await runtime.getSessionEvents({
        sessionId: sess.sessionId,
        sinceSeq: preRewindLastSeq,
      })
      assert.equal(staleHeadPoll.truncated, true)
      const remainingUserTexts = staleHeadPoll.events
        .filter((e) => e.kind === 'user_message')
        .map((e) => e.text)
      assert.deepEqual(remainingUserTexts, ['Turn 1'])
      assert.ok(staleHeadPoll.lastSeq > preRewindLastSeq)

      // Stale client polling with sinceSeq === truncatedFromSeq also gets truncated: true
      const staleMidPoll = await runtime.getSessionEvents({
        sessionId: sess.sessionId,
        sinceSeq: rewindRes.truncatedFromSeq,
      })
      assert.equal(staleMidPoll.truncated, true)

      // Updated client polling with the new lastSeq gets empty incremental delta (no infinite loop!)
      const caughtUpPoll = await runtime.getSessionEvents({
        sessionId: sess.sessionId,
        sinceSeq: staleHeadPoll.lastSeq,
      })
      assert.equal(caughtUpPoll.truncated, undefined)
      assert.equal(caughtUpPoll.events.length, 0)

      // Sending a new turn 3 appends cleanly after the rewind watermark
      await service.sendPrompt({ sessionId: sess.sessionId, text: 'Turn 3 (new branch)' })
      const incrementalAfterTurn3 = await runtime.getSessionEvents({
        sessionId: sess.sessionId,
        sinceSeq: staleHeadPoll.lastSeq,
      })
      assert.equal(incrementalAfterTurn3.truncated, undefined)
      assert.deepEqual(
        incrementalAfterTurn3.events.filter((e) => e.kind === 'user_message').map((e) => e.text),
        ['Turn 3 (new branch)'],
      )

      // Another still-stale client from pre-rewind STILL gets truncated: true with [Turn 1, Turn 3]
      const lateStaleClient = await runtime.getSessionEvents({
        sessionId: sess.sessionId,
        sinceSeq: preRewindLastSeq,
      })
      assert.equal(lateStaleClient.truncated, true)
      assert.deepEqual(
        lateStaleClient.events.filter((e) => e.kind === 'user_message').map((e) => e.text),
        ['Turn 1', 'Turn 3 (new branch)'],
      )
    } finally {
      await service.dispose()
      safeRemoveTree(dirs.root)
    }
  })

  it('serves unified POST /api/metis/sessions/fork and /api/metis/sessions/rewind for both ACP and DSH', async () => {
    const dirs = makeTempDirs('metis-m5-http-')
    let clock = 1_700_000_000_000
    const bus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const acpService = new MetisAcpService({
      configFile: dirs.configFile,
      sessionsDir: dirs.sessionsDir,
      now: () => (clock += 100),
      eventBus: bus,
      execCommand: NOOP_EXEC,
      spawnImpl: () => createMockAcpChild().child,
    })

    const dshForkCalls: Array<{
      readonly sessionId: string
      readonly atSeq?: number
      readonly allowMigration?: boolean
    }> = []
    const dshCtx: DshHostContextLike = {
      sessionController: {
        async list() {
          return {
            items: [
              {
                sessionId: 'dsh-parent-1',
                cwd: dirs.workspace,
                title: 'DSH Parent',
                updatedAt: clock,
              },
              {
                sessionId: 'dsh-forked-1',
                cwd: dirs.workspace,
                title: 'DSH Forked',
                updatedAt: clock + 50,
              },
            ],
          }
        },
        async fork(req) {
          dshForkCalls.push(req)
          return { sessionId: 'dsh-forked-1' }
        },
      },
    }

    const hostRuntime = new MetisHostRuntime(
      [createAcpEngineRuntime(acpService), createDshEngineRuntime(dshCtx, { eventBus: bus })],
      { eventBus: bus, coalesceMs: 0 },
    )
    const fetchHandler = createHostRuntimeFetchHandler(hostRuntime)

    try {
      // 1. ACP fork & rewind over HTTP
      const acpSess = await acpService.createSession({ driverId: 'agy', cwd: dirs.workspace })
      await acpService.sendPrompt({ sessionId: acpSess.sessionId, text: 'HTTP Turn 1' })
      await acpService.sendPrompt({ sessionId: acpSess.sessionId, text: 'HTTP Turn 2' })

      const acpForkResp = await fetchHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionFork}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: acpSess.sessionId,
            cursorId: 'cur-1',
            title: 'HTTP Fork',
          }),
        }),
      )
      assert.equal(acpForkResp.status, 200)
      assert.equal(acpForkResp.headers.get('cache-control'), 'no-store')
      const acpForkJson = (await acpForkResp.json()) as HostSessionForkResponse
      assert.equal(acpForkJson.ok, true)
      assert.equal(acpForkJson.supported, true)
      assert.equal(acpForkJson.forkedFromSessionId, acpSess.sessionId)
      assert.equal(acpForkJson.forkedAtCursorId, 'cur-1')
      assert.equal(acpForkJson.session?.title, 'HTTP Fork')

      const acpRewindResp = await fetchHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionRewind}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: acpSess.sessionId,
            cursorId: 'cur-1',
          }),
        }),
      )
      assert.equal(acpRewindResp.status, 200)
      assert.equal(acpRewindResp.headers.get('cache-control'), 'no-store')
      const acpRewindJson = (await acpRewindResp.json()) as HostSessionRewindResponse
      assert.equal(acpRewindJson.ok, true)
      assert.equal(acpRewindJson.supported, true)
      assert.equal(acpRewindJson.cursorId, 'cur-1')
      assert.equal(acpRewindJson.rewindsFiles, true)
      assert.ok(typeof acpRewindJson.truncatedFromSeq === 'number')

      // Check GET /api/metis/sessions/events carries cursor_update & lineage on session summary
      const eventsResp = await fetchHandler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionEvents}?sessionId=${encodeURIComponent(acpForkJson.sessionId!)}`,
          { method: 'GET' },
        ),
      )
      assert.equal(eventsResp.status, 200)
      const eventsJson = (await eventsResp.json()) as HostSessionEventsResponse
      assert.equal(eventsJson.session?.forkedFromSessionId, acpSess.sessionId)
      assert.equal(eventsJson.session?.latestCursorId, 'cur-1')
      assert.ok(eventsJson.events.some((e) => e.kind === 'cursor_update' && e.cursorId === 'cur-1'))

      // 2. DSH fork over HTTP
      const dshForkResp = await fetchHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionFork}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'dsh-parent-1',
            atSeq: 12,
            allowMigration: true,
          }),
        }),
      )
      assert.equal(dshForkResp.status, 200)
      assert.equal(dshForkResp.headers.get('cache-control'), 'no-store')
      const dshForkJson = (await dshForkResp.json()) as HostSessionForkResponse
      assert.equal(dshForkJson.ok, true)
      assert.equal(dshForkJson.supported, true)
      assert.equal(dshForkJson.sessionId, 'dsh-forked-1')
      assert.equal(dshForkJson.forkedFromSessionId, 'dsh-parent-1')
      assert.equal(dshForkJson.forkedAtSeq, 12)
      assert.equal(dshForkJson.session?.forkedFromSessionId, 'dsh-parent-1')
      assert.deepEqual(dshForkCalls, [
        { sessionId: 'dsh-parent-1', atSeq: 12, allowMigration: true },
      ])

      // 3. DSH rewind over HTTP returns graceful unsupported response
      const dshRewindResp = await fetchHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionRewind}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 'dsh-parent-1', cursorId: 'cur-1' }),
        }),
      )
      assert.equal(dshRewindResp.status, 200)
      assert.equal(dshRewindResp.headers.get('cache-control'), 'no-store')
      const dshRewindJson = (await dshRewindResp.json()) as HostSessionRewindResponse
      assert.deepEqual(dshRewindJson, {
        ok: false,
        supported: false,
        sessionId: 'dsh-parent-1',
        message: '内置引擎暂不支持原地回退，请使用“编辑并分叉”',
      })

      // 4. Bad request validation
      const badForkResp = await fetchHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionFork}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 'dsh-parent-1', atSeq: -5 }),
        }),
      )
      assert.equal(badForkResp.status, 400)

      const missingRewindResp = await fetchHandler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionRewind}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
      )
      assert.equal(missingRewindResp.status, 400)

      // 5. DSH fork unavailable when controller lacks fork()
      const dshNoForkRuntime = new MetisHostRuntime(
        [
          createDshEngineRuntime(
            {
              sessionController: {
                async list() {
                  return {
                    items: [{ sessionId: 'dsh-old-1', cwd: dirs.workspace, updatedAt: clock }],
                  }
                },
              },
            },
            { eventBus: bus },
          ),
        ],
        { eventBus: bus, coalesceMs: 0 },
      )
      const dshNoForkRes = await dshNoForkRuntime.forkSession({ sessionId: 'dsh-old-1' })
      assert.equal(dshNoForkRes.ok, false)
      assert.equal(dshNoForkRes.supported, false)
    } finally {
      await acpService.dispose()
      safeRemoveTree(dirs.root)
    }
  })
})
