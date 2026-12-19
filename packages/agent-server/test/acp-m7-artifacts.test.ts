import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import {
  METIS_RUNTIME_ROUTES,
  type HostSessionArtifactReadResponse,
  type HostSessionArtifactsResponse,
  type HostSessionEventsResponse,
  type HostSessionsListResponse,
  type MetisArtifactUpdateEvent,
  type MetisSessionArtifact,
  type SlashCommandExecuteResult,
  type SlashCommandListResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'
import {
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  type DshHostContextLike,
} from '../src/host-runtime.ts'
import {
  createAgyBrainArtifactReader,
  diffSessionArtifacts,
  toMetisSessionArtifact,
  toMetisSessionArtifactContent,
} from '../src/session-artifacts.ts'
import {
  SessionEventBus,
  computeSessionMetaVersion,
} from '../src/session-event-bus.ts'

const NOOP_EXEC = async (): Promise<{
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
}> => ({ ok: false, stdout: '', stderr: '' })

const NOOP_SHELL_PATH = async (): Promise<string | undefined> => undefined

// 1x1 transparent PNG bytes
const SAMPLE_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

interface MockPromptHookContext {
  readonly driverSessionId: string
  readonly turnIndex: number
  readonly promptText: string
}

interface MockAcpController {
  readonly child: ManagedChildProcess
  emitStateUpdate(driverSessionId: string, state: 'running' | 'idle', stopReason?: string): void
}

function createMockAcpChild(options: {
  readonly driverSessionIdPrefix?: string
  readonly protocolVersion?: 1 | 2
  readonly onPrompt?: (ctx: MockPromptHookContext) => void
} = {}): MockAcpController {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  let sessionSeq = 0
  let turnIndex = 0
  const prefix = options.driverSessionIdPrefix ?? 'secret-agy-brain-sid'
  const protocolVersion = options.protocolVersion ?? 2

  const send = (frame: Record<string, unknown>): void => {
    if (!agentToClient.destroyed) {
      agentToClient.write(`${JSON.stringify(frame)}\n`)
    }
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
      if (!msg.method) {
        idx = buf.indexOf('\n')
        continue
      }
      const params = msg.params ?? {}

      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion,
            agentInfo: { name: 'MockM7Agent', version: '2.0.0' },
            agentCapabilities: {
              sessionCapabilities: {
                resume: {},
              },
            },
          },
        })
      } else if (msg.method === 'session/new') {
        sessionSeq += 1
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: `${prefix}-${sessionSeq}`,
            configOptions: [],
            availableCommands: [],
          },
        })
      } else if (msg.method === 'session/prompt') {
        turnIndex += 1
        const sid =
          typeof params.sessionId === 'string' ? params.sessionId : `${prefix}-${sessionSeq}`
        const promptBlocks = Array.isArray(params.prompt) ? params.prompt : []
        const firstText =
          typeof (promptBlocks[0] as { text?: unknown } | undefined)?.text === 'string'
            ? ((promptBlocks[0] as { text: string }).text)
            : ''
        options.onPrompt?.({
          driverSessionId: sid,
          turnIndex,
          promptText: firstText,
        })
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `turn ${turnIndex} done` },
            },
          },
        })
        if (protocolVersion === 2) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { messageId: `msg-${turnIndex}` },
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
        } else {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn' },
          })
        }
      } else {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {},
        })
      }

      idx = buf.indexOf('\n')
    }
  })

  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const child = {
    pid: 70001,
    stdin: clientToAgent,
    stdout: agentToClient,
    stderr: new PassThrough(),
    killed: false,
    exitCode: null as number | null,
    kill() {
      this.killed = true
      this.exitCode = 0
      clientToAgent.end()
      agentToClient.end()
      for (const fn of listeners.get('exit') ?? []) fn(0, null)
      return true
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      set.add(listener)
      return this
    },
    once(event: string, listener: (...args: unknown[]) => void) {
      const wrapped = (...args: unknown[]) => {
        this.off(event, wrapped)
        listener(...args)
      }
      return this.on(event, wrapped)
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(listener)
      return this
    },
  } as unknown as ManagedChildProcess

  return {
    child,
    emitStateUpdate(driverSessionId: string, state: 'running' | 'idle', stopReason?: string) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: driverSessionId,
          update: {
            sessionUpdate: 'state_update',
            state,
            ...(stopReason ? { stopReason } : {}),
          },
        },
      })
    },
  }
}

function createFakeDshContext(existingSessionIds: readonly string[]): DshHostContextLike {
  const summaries = existingSessionIds.map((sessionId) => ({
    sessionId,
    cwd: '/tmp/dsh-workspace',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    archived: false,
    running: false,
  }))
  return {
    sessionController: {
      list: async () => ({ items: summaries }),
    },
    commands: {
      list: () => [],
    },
  }
}

describe('M7 Layer 2 — session-artifacts helpers', () => {
  it('converts entries/content and diffs added, updated, unchanged, and removed artifacts', () => {
    const entry1 = {
      id: 'implementation_plan.md',
      name: 'implementation_plan.md',
      title: 'Implementation Plan',
      summary: 'M7 plan',
      artifactType: 'implementation_plan',
      kind: 'markdown' as const,
      relativePath: 'implementation_plan.md',
      mimeType: 'text/markdown',
      bytes: 120,
      updatedAtMs: 1_700_000_000_000,
      revision: '1700000000000:120',
      source: 'agy-brain' as const,
    }
    const art1 = toMetisSessionArtifact('acp-agy-1', entry1)
    assert.equal(art1.sessionId, 'acp-agy-1')
    assert.equal(art1.id, 'implementation_plan.md')
    assert.equal(art1.title, 'Implementation Plan')

    const content = toMetisSessionArtifactContent('acp-agy-1', {
      entry: entry1,
      encoding: 'utf8',
      content: '# Implementation Plan\n',
    })
    assert.equal(content.artifact.sessionId, 'acp-agy-1')
    assert.equal(content.encoding, 'utf8')
    assert.equal(content.content, '# Implementation Plan\n')

    const art2: MetisSessionArtifact = {
      ...art1,
      id: 'walkthrough.md',
      name: 'walkthrough.md',
      relativePath: 'walkthrough.md',
      revision: '1700000001000:80',
    }
    const art1Updated: MetisSessionArtifact = {
      ...art1,
      revision: '1700000002000:150',
      bytes: 150,
    }

    assert.deepEqual(diffSessionArtifacts([], []), { changed: false, changedIds: [] })
    assert.deepEqual(diffSessionArtifacts([], [art1]), {
      changed: true,
      changedIds: ['implementation_plan.md'],
    })
    assert.deepEqual(diffSessionArtifacts([art1], [art1]), { changed: false, changedIds: [] })
    assert.deepEqual(diffSessionArtifacts([art1], [art1, art2]), {
      changed: true,
      changedIds: ['walkthrough.md'],
    })
    assert.deepEqual(diffSessionArtifacts([art1, art2], [art1Updated, art2]), {
      changed: true,
      changedIds: ['implementation_plan.md'],
    })
    assert.deepEqual(diffSessionArtifacts([art1, art2], [art1]), {
      changed: true,
      changedIds: [],
    })
  })

  it('createAgyBrainArtifactReader reads from an isolated brainDir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-m7-reader-'))
    try {
      const brainDir = join(root, 'brain')
      const sessionDir = join(brainDir, 'drv-unit-1')
      mkdirSync(sessionDir, { recursive: true })
      writeFileSync(join(sessionDir, 'plan.md'), '# Plan Heading\n\nDetails\n', 'utf8')

      const reader = createAgyBrainArtifactReader(brainDir)
      const list = await reader.list('acp-agy-unit', 'drv-unit-1')
      assert.equal(list.length, 1)
      assert.equal(list[0]?.sessionId, 'acp-agy-unit')
      assert.equal(list[0]?.title, 'Plan Heading')

      const read = await reader.read('acp-agy-unit', 'drv-unit-1', 'plan.md')
      assert.ok(read)
      assert.equal(read.encoding, 'utf8')
      assert.equal(read.content, '# Plan Heading\n\nDetails\n')
    } finally {
      safeRemoveTree(root)
    }
  })
})

describe('M7 Layer 2 — unified host runtime routes, events, security, and /artifact command', () => {
  it('lists and reads markdown & image artifacts via GET /api/metis/sessions/artifacts without leaking driverSessionId or host paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-m7-http-'))
    const brainDir = join(root, 'brain-root')
    const cwd = join(root, 'workspace')
    mkdirSync(brainDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })

    const secretDriverSid = 'secret-driver-uuid-9911'
    const controller = createMockAcpChild({ driverSessionIdPrefix: secretDriverSid })
    const bus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const acpService = new MetisAcpService({
      configFile: join(root, 'acp-engines.json'),
      sessionsDir: join(root, 'acp-sessions'),
      agyBrainDir: brainDir,
      eventBus: bus,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      spawnImpl: () => controller.child,
    })

    try {
      const hostRuntime = new MetisHostRuntime(
        [
          createAcpEngineRuntime(acpService),
          createDshEngineRuntime(createFakeDshContext(['dsh-session-1']), { eventBus: bus }),
        ],
        { eventBus: bus, coalesceMs: 0 },
      )
      const handler = createHostRuntimeFetchHandler(hostRuntime)

      const created = await acpService.createSession({ driverId: 'agy', cwd })
      const sessionId = created.sessionId
      const resolvedDriverSid = `${secretDriverSid}-1`
      const sessionBrainDir = join(brainDir, resolvedDriverSid)
      mkdirSync(join(sessionBrainDir, 'images'), { recursive: true })
      mkdirSync(join(sessionBrainDir, '.system_generated'), { recursive: true })
      mkdirSync(join(sessionBrainDir, 'scratch'), { recursive: true })

      writeFileSync(
        join(sessionBrainDir, 'implementation_plan.md'),
        '# Architecture Plan\n\nLayer 2 details.\n',
        'utf8',
      )
      writeFileSync(
        join(sessionBrainDir, 'implementation_plan.md.metadata.json'),
        JSON.stringify({
          title: 'M7 Architecture Plan',
          summary: 'Server-side artifact provider design',
          artifactType: 'implementation_plan',
        }),
        'utf8',
      )
      writeFileSync(join(sessionBrainDir, 'images', 'diagram.png'), SAMPLE_PNG_BYTES)
      writeFileSync(join(sessionBrainDir, '.system_generated', 'hidden.md'), '# Hidden\n', 'utf8')
      writeFileSync(join(sessionBrainDir, 'scratch', 'temp.md'), '# Scratch\n', 'utf8')
      const outsideSecret = join(root, 'outside.md')
      writeFileSync(outsideSecret, '# Top Secret\n', 'utf8')
      symlinkSync(outsideSecret, join(sessionBrainDir, 'escape-link.md'))

      // Missing sessionId -> 400
      const missingSidRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}`),
      )
      assert.equal(missingSidRes.status, 400)
      assert.equal(missingSidRes.headers.get('cache-control'), 'no-store')

      // Unknown ACP session -> 404
      const unknownAcpRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=acp-agy-missing`,
        ),
      )
      assert.equal(unknownAcpRes.status, 404)

      // Unknown DSH session -> 404
      const unknownDshRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=dsh-missing`,
        ),
      )
      assert.equal(unknownDshRes.status, 404)

      // List artifacts for agy session -> 200 with Cache-Control: no-store
      const listRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=${encodeURIComponent(sessionId)}`,
        ),
      )
      assert.equal(listRes.status, 200)
      assert.equal(listRes.headers.get('cache-control'), 'no-store')
      const listRaw = await listRes.text()
      assert.ok(!listRaw.includes(secretDriverSid), 'list response must never expose driverSessionId')
      assert.ok(!listRaw.includes(brainDir), 'list response must never expose brainDir path')

      const listBody = JSON.parse(listRaw) as HostSessionArtifactsResponse
      assert.equal(listBody.sessionId, sessionId)
      assert.equal(listBody.artifacts.length, 2)
      const mdArt = listBody.artifacts.find((a) => a.relativePath === 'implementation_plan.md')
      const imgArt = listBody.artifacts.find((a) => a.relativePath === 'images/diagram.png')
      assert.ok(mdArt)
      assert.equal(mdArt.title, 'M7 Architecture Plan')
      assert.equal(mdArt.summary, 'Server-side artifact provider design')
      assert.equal(mdArt.artifactType, 'implementation_plan')
      assert.equal(mdArt.kind, 'markdown')
      assert.equal(mdArt.source, 'agy-brain')
      assert.ok(imgArt)
      assert.equal(imgArt.kind, 'image')
      assert.equal(imgArt.mimeType, 'image/png')

      // Read UTF-8 markdown via relativePath
      const readMdRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=${encodeURIComponent(sessionId)}&relativePath=${encodeURIComponent('implementation_plan.md')}`,
        ),
      )
      assert.equal(readMdRes.status, 200)
      assert.equal(readMdRes.headers.get('cache-control'), 'no-store')
      const readMdRaw = await readMdRes.text()
      assert.ok(!readMdRaw.includes(secretDriverSid))
      assert.ok(!readMdRaw.includes(brainDir))
      const readMdBody = JSON.parse(readMdRaw) as HostSessionArtifactReadResponse
      assert.ok(readMdBody.content)
      assert.equal(readMdBody.content.encoding, 'utf8')
      assert.equal(readMdBody.content.content, '# Architecture Plan\n\nLayer 2 details.\n')
      assert.equal(readMdBody.content.artifact.id, 'implementation_plan.md')

      // Read base64 image via artifactId
      const readImgRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=${encodeURIComponent(sessionId)}&artifactId=${encodeURIComponent('images/diagram.png')}`,
        ),
      )
      assert.equal(readImgRes.status, 200)
      const readImgBody = (await readImgRes.json()) as HostSessionArtifactReadResponse
      assert.ok(readImgBody.content)
      assert.equal(readImgBody.content.encoding, 'base64')
      assert.equal(readImgBody.content.content, SAMPLE_PNG_BYTES.toString('base64'))
      assert.equal(readImgBody.content.artifact.mimeType, 'image/png')

      // Missing file -> 200 { content: null }
      const missingFileRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=${encodeURIComponent(sessionId)}&relativePath=does-not-exist.md`,
        ),
      )
      assert.equal(missingFileRes.status, 200)
      const missingFileBody = (await missingFileRes.json()) as HostSessionArtifactReadResponse
      assert.deepEqual(missingFileBody, { content: null })

      // Path traversal -> 400 without leaking paths or driverSessionId
      for (const badPath of ['../outside.md', 'images/../../outside.md', '.system_generated/hidden.md', 'escape-link.md', '']) {
        const badRes = await handler(
          new Request(
            `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=${encodeURIComponent(sessionId)}&relativePath=${encodeURIComponent(badPath)}`,
          ),
        )
        assert.equal(badRes.status, 400, `expected 400 for path "${badPath}"`)
        const badRaw = await badRes.text()
        assert.ok(!badRaw.includes(secretDriverSid))
        assert.ok(!badRaw.includes(brainDir))
      }

      // Oversized text artifact (> 2MB default cap) -> 413 ARTIFACT_TOO_LARGE
      writeFileSync(join(sessionBrainDir, 'huge.md'), Buffer.alloc(2 * 1024 * 1024 + 64, 0x61))
      const hugeRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=${encodeURIComponent(sessionId)}&relativePath=huge.md`,
        ),
      )
      assert.equal(hugeRes.status, 413)
      const hugeJson = (await hugeRes.json()) as { ok: boolean; code: string; error: string }
      assert.equal(hugeJson.ok, false)
      assert.equal(hugeJson.code, 'ARTIFACT_TOO_LARGE')
      assert.ok(!hugeJson.error.includes(brainDir))

      // Sessions list forwards artifactCount & artifacts without leaking driverSessionId
      const sessionsRes = await handler(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`),
      )
      assert.equal(sessionsRes.status, 200)
      const sessionsRaw = await sessionsRes.text()
      assert.ok(!sessionsRaw.includes(secretDriverSid))
      const sessionsBody = JSON.parse(sessionsRaw) as HostSessionsListResponse
      const agySummary = sessionsBody.sessions.find((s) => s.sessionId === sessionId)
      assert.ok(agySummary)
      assert.equal(agySummary.artifactCount, 2)
      assert.equal(agySummary.artifacts?.length, 2)

      // Existing DSH session returns empty artifacts & null content cleanly
      const dshListRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=dsh-session-1`,
        ),
      )
      assert.equal(dshListRes.status, 200)
      assert.deepEqual(await dshListRes.json(), { sessionId: 'dsh-session-1', artifacts: [] })

      const dshReadRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=dsh-session-1&relativePath=plan.md`,
        ),
      )
      assert.equal(dshReadRes.status, 200)
      assert.deepEqual(await dshReadRes.json(), { content: null })
    } finally {
      await acpService.dispose()
      bus.dispose()
      safeRemoveTree(root)
    }
  })

  it('emits artifact_update on turn completion with exact changedIds, suppresses duplicates, and updates SessionEventBus metaVersion', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-m7-turns-'))
    const brainDir = join(root, 'brain')
    const cwd = join(root, 'workspace')
    mkdirSync(brainDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })

    const controller = createMockAcpChild({
      driverSessionIdPrefix: 'agy-turn-drv',
      onPrompt: ({ driverSessionId, turnIndex }) => {
        const dir = join(brainDir, driverSessionId)
        mkdirSync(dir, { recursive: true })
        if (turnIndex === 1) {
          const p1 = join(dir, 'plan.md')
          writeFileSync(p1, '# Plan v1\n', 'utf8')
          utimesSync(p1, new Date(1_700_000_001_000), new Date(1_700_000_001_000))
        } else if (turnIndex === 2) {
          // No artifact change during turn 2 -> must NOT emit duplicate artifact_update
        } else if (turnIndex === 3) {
          // Update plan.md AND add walkthrough.md
          const p1 = join(dir, 'plan.md')
          writeFileSync(p1, '# Plan v2 (updated)\n', 'utf8')
          utimesSync(p1, new Date(1_700_000_003_000), new Date(1_700_000_003_000))
          const p2 = join(dir, 'walkthrough.md')
          writeFileSync(p2, '# Walkthrough\n', 'utf8')
          utimesSync(p2, new Date(1_700_000_004_000), new Date(1_700_000_004_000))
        }
      },
    })

    const bus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const acpService = new MetisAcpService({
      configFile: join(root, 'acp-engines.json'),
      sessionsDir: join(root, 'acp-sessions'),
      agyBrainDir: brainDir,
      eventBus: bus,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      spawnImpl: () => controller.child,
    })

    try {
      const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(acpService)], {
        eventBus: bus,
        coalesceMs: 0,
      })

      const created = await acpService.createSession({ driverId: 'agy', cwd })
      const sessionId = created.sessionId

      // Turn 1: creates plan.md
      await acpService.sendPrompt({ sessionId, text: 'write plan' })
      const afterT1: HostSessionEventsResponse = await hostRuntime.getSessionEvents({
        sessionId,
        sinceSeq: 0,
      })
      const artifactEventsT1 = afterT1.events.filter(
        (ev): ev is MetisArtifactUpdateEvent => ev.kind === 'artifact_update',
      )
      assert.equal(artifactEventsT1.length, 1)
      assert.deepEqual(artifactEventsT1[0]?.changedIds, ['plan.md'])
      assert.equal(artifactEventsT1[0]?.artifacts.length, 1)
      assert.equal(afterT1.artifactCount, 1)
      assert.equal(afterT1.artifacts?.length, 1)
      // Both artifact_update and turn_complete are present when the turn settles
      const t1Complete = afterT1.events.find((ev) => ev.kind === 'turn_complete')
      assert.ok(t1Complete)
      assert.ok(artifactEventsT1[0]!.seq > 0)

      const metaVersionT1 = afterT1.metaVersion
      assert.ok(metaVersionT1)

      // Turn 2: no artifact edits -> zero new artifact_update events
      const seqBeforeT2 = afterT1.lastSeq
      await acpService.sendPrompt({ sessionId, text: 'just chat' })
      const afterT2 = await hostRuntime.getSessionEvents({
        sessionId,
        sinceSeq: seqBeforeT2,
      })
      const artifactEventsT2 = afterT2.events.filter((ev) => ev.kind === 'artifact_update')
      assert.equal(artifactEventsT2.length, 0)
      const metaVersionT2 = afterT2.metaVersion
      assert.ok(metaVersionT2)

      // Verify explicit refresh also suppresses duplicate events and keeps metaVersion stable when unchanged
      const explicitUnchanged = await acpService.refreshSessionArtifacts(sessionId)
      assert.deepEqual(explicitUnchanged.changedIds, [])
      assert.equal(explicitUnchanged.artifacts.length, 1)
      const afterUnchangedRefresh = await hostRuntime.getSessionEvents({
        sessionId,
        sinceSeq: afterT2.lastSeq,
        includeMeta: false,
        metaVersion: metaVersionT2,
      })
      assert.equal(afterUnchangedRefresh.events.length, 0)
      assert.equal(afterUnchangedRefresh.metaVersion, metaVersionT2)
      assert.equal(afterUnchangedRefresh.artifacts, undefined)

      // Turn 3: updates plan.md & adds walkthrough.md
      const seqBeforeT3 = afterT2.lastSeq
      await acpService.sendPrompt({ sessionId, text: 'update plan and walkthrough' })
      const afterT3 = await hostRuntime.getSessionEvents({
        sessionId,
        sinceSeq: seqBeforeT3,
      })
      assert.notEqual(afterT3.metaVersion, metaVersionT2)
      assert.equal(afterT3.artifactCount, 2)
      assert.equal(afterT3.artifacts?.length, 2)
      const artifactEventsT3 = afterT3.events.filter(
        (ev): ev is MetisArtifactUpdateEvent => ev.kind === 'artifact_update',
      )
      assert.equal(artifactEventsT3.length, 1)
      assert.deepEqual([...(artifactEventsT3[0]?.changedIds ?? [])].sort(), [
        'plan.md',
        'walkthrough.md',
      ])

      // Verify includeMeta=0 long-poll wakes immediately on artifact revision update
      const metaVersionT3 = afterT3.metaVersion!
      const longPollPromise = hostRuntime.getSessionEvents({
        sessionId,
        sinceSeq: afterT3.lastSeq,
        waitMs: 5_000,
        includeMeta: false,
        metaVersion: metaVersionT3,
      })
      const updatedPlanPath = join(brainDir, 'agy-turn-drv-1', 'plan.md')
      writeFileSync(updatedPlanPath, '# Plan v3 (long-poll wakeup)\n', 'utf8')
      utimesSync(updatedPlanPath, new Date(1_700_000_009_000), new Date(1_700_000_009_000))
      await acpService.refreshSessionArtifacts(sessionId)

      const woke = await longPollPromise
      assert.notEqual(woke.metaVersion, metaVersionT3)
      assert.equal(woke.artifactCount, 2)
      assert.equal(woke.artifacts?.length, 2)
      const wokeArtifactEvents = woke.events.filter(
        (ev): ev is MetisArtifactUpdateEvent => ev.kind === 'artifact_update',
      )
      assert.equal(wokeArtifactEvents.length, 1)
      assert.deepEqual(wokeArtifactEvents[0]?.changedIds, ['plan.md'])

      // Verify computeSessionMetaVersion sensitivity directly
      const mvA = computeSessionMetaVersion({
        state: 'idle',
        artifacts: [{ id: 'plan.md', revision: '1:10' }],
      })
      const mvB = computeSessionMetaVersion({
        state: 'idle',
        artifacts: [{ id: 'plan.md', revision: '2:20' }],
      })
      assert.notEqual(mvA, mvB)
    } finally {
      await acpService.dispose()
      bus.dispose()
      safeRemoveTree(root)
    }
  })

  it('returns empty artifacts for non-agy ACP drivers and exposes /artifact in GET /api/metis/commands', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-m7-non-agy-'))
    const brainDir = join(root, 'brain')
    const cwd = join(root, 'workspace')
    mkdirSync(brainDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })

    const agyController = createMockAcpChild({ driverSessionIdPrefix: 'agy-cmd-drv' })
    const claudeController = createMockAcpChild({ driverSessionIdPrefix: 'claude-drv' })
    const bus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const acpService = new MetisAcpService({
      configFile: join(root, 'acp-engines.json'),
      sessionsDir: join(root, 'acp-sessions'),
      agyBrainDir: brainDir,
      eventBus: bus,
      execCommand: NOOP_EXEC,
      resolveUserShellPath: NOOP_SHELL_PATH,
      spawnImpl: (spec) =>
        spec.command.includes('claude') ? claudeController.child : agyController.child,
    })

    try {
      const hostRuntime = new MetisHostRuntime([createAcpEngineRuntime(acpService)], {
        eventBus: bus,
        coalesceMs: 0,
      })
      const handler = createHostRuntimeFetchHandler(hostRuntime)

      // Non-agy ACP session (claude-agent-acp) returns [] even if a directory with matching driverSessionId existed
      const claudeSession = await acpService.createSession({ driverId: 'claude-agent-acp', cwd })
      mkdirSync(join(brainDir, 'claude-drv-1'), { recursive: true })
      writeFileSync(join(brainDir, 'claude-drv-1', 'plan.md'), '# Ignored\n', 'utf8')

      const claudeListRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=${encodeURIComponent(claudeSession.sessionId)}`,
        ),
      )
      assert.equal(claudeListRes.status, 200)
      assert.deepEqual(await claudeListRes.json(), {
        sessionId: claudeSession.sessionId,
        artifacts: [],
      })

      const claudeReadRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=${encodeURIComponent(claudeSession.sessionId)}&relativePath=plan.md`,
        ),
      )
      assert.equal(claudeReadRes.status, 200)
      assert.deepEqual(await claudeReadRes.json(), { content: null })

      // GET /api/metis/commands includes /artifact platform command
      const cmdRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.commands}?sessionId=${encodeURIComponent(claudeSession.sessionId)}`,
        ),
      )
      assert.equal(cmdRes.status, 200)
      const cmdBody = (await cmdRes.json()) as SlashCommandListResponse
      const artifactCmd = cmdBody.commands.find((c) => c.name === 'artifact')
      assert.ok(artifactCmd, '/artifact command must be present in GET /api/metis/commands')
      assert.equal(artifactCmd.source, 'metis')
      assert.equal(artifactCmd.description, '查看当前会话的产物文档')
      assert.equal(artifactCmd.inputHint, '[文档名]')
      assert.equal(artifactCmd.executionKind, 'action')
      assert.ok(artifactCmd.aliases?.includes('文档'))
      assert.ok(artifactCmd.aliases?.includes('产物'))
      assert.ok(artifactCmd.aliases?.includes('artifacts'))

      // POST /api/metis/commands/execute with /artifact and Chinese aliases /文档, /产物 on agy session
      const agySession = await acpService.createSession({ driverId: 'agy', cwd })
      mkdirSync(join(brainDir, 'agy-cmd-drv-1'), { recursive: true })
      writeFileSync(
        join(brainDir, 'agy-cmd-drv-1', 'walkthrough.md'),
        '# Release Walkthrough\n',
        'utf8',
      )

      for (const line of ['/artifact', '/文档', '/产物 walkthrough']) {
        const execRes = await handler(
          new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.commandExecute}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: agySession.sessionId, line }),
          }),
        )
        assert.equal(execRes.status, 200)
        const execBody = (await execRes.json()) as SlashCommandExecuteResult
        assert.equal(execBody.outcome, 'executed')
        assert.equal(execBody.commandName, 'artifact')
        assert.ok(execBody.message?.includes('Release Walkthrough'))
      }

      // Raw filesystem error (ELOOP symlink loop) is sanitized to 500 ARTIFACT_READ_FAILED without leaking brainDir or driverSessionId
      symlinkSync('loop.md', join(brainDir, 'agy-cmd-drv-1', 'loop.md'))
      const eloopRes = await handler(
        new Request(
          `http://127.0.0.1${METIS_RUNTIME_ROUTES.sessionArtifacts}?sessionId=${encodeURIComponent(agySession.sessionId)}&relativePath=loop.md`,
        ),
      )
      assert.equal(eloopRes.status, 500)
      assert.equal(eloopRes.headers.get('cache-control'), 'no-store')
      const eloopText = await eloopRes.text()
      const eloopBody = JSON.parse(eloopText) as { ok?: boolean; code?: string; error?: string }
      assert.equal(eloopBody.ok, false)
      assert.equal(eloopBody.code, 'ARTIFACT_READ_FAILED')
      assert.ok(!eloopText.includes(brainDir), 'Error response must not leak brainDir')
      assert.ok(!eloopText.includes('agy-cmd-drv-1'), 'Error response must not leak driverSessionId')
    } finally {
      await acpService.dispose()
      bus.dispose()
      safeRemoveTree(root)
    }
  })
})
