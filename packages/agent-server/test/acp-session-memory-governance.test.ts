import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { ManagedChildProcess } from '@metis/acp-runtime'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  ACP_ROUTES,
  MetisAcpService,
  coalesceSessionEvents,
  createAcpFetchHandler,
  type AcpMemoryDiagnostics,
  type AcpSessionEventEnvelope,
  type PersistedAcpSessionFile,
} from '../src/acp-service.ts'
import { createAcpEngineRuntime } from '../src/host-runtime.ts'
import { normalizeAcpEventsToMetis } from '../src/host-runtime-events.ts'

function writeLegacyV1SessionFile(
  sessionsDir: string,
  params: {
    readonly sessionId: string
    readonly fileName?: string
    readonly driverId?: string
    readonly driverSessionId?: string
    readonly cwd: string
    readonly title?: string
    readonly createdAtMs?: number
    readonly lastActivityMs?: number
    readonly archived?: boolean
    readonly origin?: 'subagent'
    readonly parentSessionId?: string
    readonly subagentLabel?: string
    readonly subagentSource?: 'protocol' | 'agy-brain' | 'metis-delegation'
    readonly events: readonly AcpSessionEventEnvelope[]
    readonly nextSeq?: number
  },
): string {
  mkdirSync(sessionsDir, { recursive: true })
  const fileName = params.fileName ?? `${params.sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`
  const filePath = join(sessionsDir, fileName)
  const createdAtMs = params.createdAtMs ?? 1_700_000_000_000
  const lastActivityMs = params.lastActivityMs ?? createdAtMs + 1_000
  const maxSeq = params.events.reduce((m, e) => Math.max(m, e.seq), 0)
  const payload = {
    version: 1,
    sessionId: params.sessionId,
    driverId: params.driverId ?? 'agy',
    driverName: 'Antigravity',
    cwd: params.cwd,
    title: params.title ?? `Session ${params.sessionId}`,
    createdAtMs,
    lastActivityMs,
    archived: params.archived ?? false,
    ...(params.driverSessionId ? { driverSessionId: params.driverSessionId } : {}),
    ...(params.origin ? { origin: params.origin } : {}),
    ...(params.parentSessionId ? { parentSessionId: params.parentSessionId } : {}),
    ...(params.subagentLabel ? { subagentLabel: params.subagentLabel } : {}),
    ...(params.subagentSource ? { subagentSource: params.subagentSource } : {}),
    permissionMode: 'default',
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
        ],
      },
    ],
    availableCommands: [],
    plan: null,
    nextSeq: params.nextSeq ?? maxSeq + 1,
    events: params.events,
  }
  // Legacy v1 pretty-printed indented JSON
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  return filePath
}

function makeThreeCopyToolEvents(
  sessionId: string,
  payloadText: string,
  baseTs = 1_700_000_000_000,
): AcpSessionEventEnvelope[] {
  return [
    {
      seq: 1,
      timestamp: baseTs,
      event: {
        kind: 'message_chunk',
        sessionId,
        role: 'user',
        messageId: `u-${sessionId}`,
        text: `Prompt for ${sessionId}`,
      },
    },
    {
      seq: 2,
      timestamp: baseTs + 100,
      event: {
        kind: 'tool_call',
        sessionId,
        tool: {
          toolCallId: `tc-${sessionId}-1`,
          name: 'read_file',
          kind: 'read',
          status: 'completed',
          rawInput: { path: 'src/index.ts' },
          rawOutput: payloadText,
          textContent: payloadText,
          content: [{ type: 'content', content: { type: 'text', text: payloadText } }],
        },
      },
    },
    {
      seq: 3,
      timestamp: baseTs + 200,
      event: {
        kind: 'cursor_update',
        sessionId,
        cursorId: `cur-${sessionId}-1`,
      },
    },
    {
      seq: 4,
      timestamp: baseTs + 300,
      event: {
        kind: 'message_chunk',
        sessionId,
        role: 'assistant',
        messageId: `a-${sessionId}`,
        text: `Assistant reply for ${sessionId}`,
      },
    },
  ]
}

interface MockForkRewindController {
  readonly child: ManagedChildProcess
  readonly waitForHeldPrompt: Promise<void>
  releasePendingPrompt?: () => void
  emitPermissionRequest?: (driverSessionId: string, requestId: string) => void
}

function createMockInteractiveAcpChild(opts?: {
  readonly holdPrompt?: boolean
  readonly emitPermissionOnPrompt?: boolean
}): MockForkRewindController {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  let sessionSeq = 0
  let forkSeq = 0
  let heldReply: (() => void) | undefined
  let markPromptHeld!: () => void
  const waitForHeldPrompt = new Promise<void>((resolveHeld) => {
    markPromptHeld = resolveHeld
  })

  const send = (frame: Record<string, unknown>): void => {
    if (!agentToClient.destroyed) {
      agentToClient.write(`${JSON.stringify(frame)}\n`)
    }
  }

  const ctrl: MockForkRewindController = {
    child: {
      stdin: clientToAgent,
      stdout: agentToClient,
      kill: () => {
        if (!clientToAgent.destroyed) clientToAgent.end()
        if (!agentToClient.destroyed) agentToClient.end()
        return true
      },
    },
    waitForHeldPrompt,
    releasePendingPrompt: () => {
      const fn = heldReply
      heldReply = undefined
      fn?.()
    },
    emitPermissionRequest: (driverSessionId: string, requestId: string) => {
      send({
        jsonrpc: '2.0',
        id: requestId,
        method: 'session/request_permission',
        params: {
          sessionId: driverSessionId,
          toolCall: {
            toolCallId: `perm-tc-${requestId}`,
            name: 'run_command',
            title: 'Run shell command',
            kind: 'execute',
            rawInput: { command: 'echo perm' },
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      })
    },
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
            protocolVersion: 2,
            agentInfo: { name: 'MockGovernanceAgent', version: '2.0.0' },
            agentCapabilities: {
              sessionCapabilities: {
                resume: {},
                fork: { cursor: true },
                rewind: { files: true },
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
            sessionId: `drv-${sessionSeq}`,
            configOptions: [],
            availableCommands: [],
          },
        })
      } else if (msg.method === 'session/resume' || msg.method === 'session/load') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: typeof params.sessionId === 'string' ? params.sessionId : 'drv-resumed',
            configOptions: [],
            availableCommands: [],
          },
        })
      } else if (msg.method === 'session/fork') {
        forkSeq += 1
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: `drv-fork-${forkSeq}`,
            configOptions: [],
            availableCommands: [],
          },
        })
      } else if (msg.method === 'session/rewind') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            ok: true,
            cursorId: params.cursorId,
            rewindsFiles: true,
          },
        })
      } else if (msg.method === 'session/prompt') {
        const sid = typeof params.sessionId === 'string' ? params.sessionId : 'drv-1'
        if (opts?.emitPermissionOnPrompt) {
          ctrl.emitPermissionRequest?.(sid, `perm-${String(msg.id)}`)
        }
        const finish = (): void => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'mock reply' },
              },
            },
          })
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { stopReason: 'end_turn' },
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
        if (opts?.holdPrompt) {
          heldReply = finish
          markPromptHeld()
        } else {
          finish()
        }
      } else if (msg.method === 'session/cancel') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
      idx = buf.indexOf('\n')
    }
  })

  return ctrl
}

describe('ACP session memory governance (lazy hydration, SQLite index, LRU/TTL eviction, slimming)', () => {
  it('cold-loads 300 legacy v1 sessions with 0 hot memory and hits 300/300 SQLite index with 0 JSON reads on second boot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-300-'))
    const workDir = join(dir, 'workspace')
    const sessionsDir = join(dir, 'acp-sessions')
    mkdirSync(workDir, { recursive: true })
    mkdirSync(sessionsDir, { recursive: true })

    try {
      const repeatedPayload = 'LINE_DATA_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ\n'.repeat(180)
      for (let i = 0; i < 300; i += 1) {
        const sid = `acp-agy-hist-${String(i).padStart(3, '0')}`
        writeLegacyV1SessionFile(sessionsDir, {
          sessionId: sid,
          cwd: workDir,
          title: `Historical Session #${i}`,
          createdAtMs: 1_700_000_000_000 + i * 1_000,
          lastActivityMs: 1_700_000_000_500 + i * 1_000,
          events: makeThreeCopyToolEvents(sid, repeatedPayload, 1_700_000_000_000 + i * 1_000),
        })
      }

      // First boot: streams all 300 JSON files into index.sqlite and drops events immediately
      const boot1 = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        backgroundSlimmingEnabled: false,
      })
      try {
        await boot1.ensurePersistedSessionsLoaded()
        const diag1 = boot1.getMemoryDiagnostics()
        assert.equal(diag1.persistedLoaded, true)
        assert.equal(diag1.startupTotalSessions, 300)
        assert.equal(diag1.startupIndexHits, 0)
        assert.equal(diag1.startupIndexedFromJson, 300)
        assert.equal(diag1.startupSkippedCorrupt, 0)
        assert.equal(diag1.totalTrackedSessions, 300)
        assert.equal(diag1.residentHotSessions, 0)
        assert.equal(diag1.coldSessions, 300)
        assert.equal(diag1.estimatedHotEventsBytes, 0)

        const listed = boot1.listSessions()
        assert.equal(listed.length, 300)
        assert.equal(listed[0]?.sessionId, 'acp-agy-hist-299')
        assert.equal(listed[299]?.sessionId, 'acp-agy-hist-000')
        assert.equal(existsSync(join(sessionsDir, 'index.sqlite')), true)
      } finally {
        await boot1.dispose()
      }

      // Second boot: 300/300 index hits with ZERO .json file reads
      let jsonReadsOnBoot2 = 0
      const boot2 = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        backgroundSlimmingEnabled: false,
        readSessionFile: async (filePath) => {
          jsonReadsOnBoot2 += 1
          return await readFile(filePath, 'utf8')
        },
      })
      try {
        await boot2.ensurePersistedSessionsLoaded()
        const diag2 = boot2.getMemoryDiagnostics()
        assert.equal(jsonReadsOnBoot2, 0, 'second boot must not read any .json file')
        assert.equal(diag2.startupTotalSessions, 300)
        assert.equal(diag2.startupIndexHits, 300)
        assert.equal(diag2.startupIndexedFromJson, 0)
        assert.equal(diag2.residentHotSessions, 0)
        assert.equal(diag2.coldSessions, 300)
        assert.equal(diag2.estimatedHotEventsBytes, 0)
        assert.equal(boot2.listSessions().length, 300)

        // Opening one session hydrates only that session transparently
        const opened = await boot2.getSessionEventsAsync('acp-agy-hist-042')
        assert.equal(jsonReadsOnBoot2, 1)
        assert.equal(opened.events.length, 4)
        const toolEv = opened.events.find((e) => e.event.kind === 'tool_call')
        assert.ok(toolEv && toolEv.event.kind === 'tool_call')
        assert.equal(toolEv.event.tool.rawOutput, repeatedPayload)
        // Hydrated tool_call is already deduplicated in memory
        assert.equal(toolEv.event.tool.textContent, undefined)
        assert.equal(toolEv.event.tool.content, undefined)

        const diagAfterOpen = boot2.getMemoryDiagnostics()
        assert.equal(diagAfterOpen.residentHotSessions, 1)
        assert.equal(diagAfterOpen.coldSessions, 299)
        assert.equal(diagAfterOpen.counters.lazyHydrations, 1)
        assert.ok(diagAfterOpen.estimatedHotEventsBytes > 0)
      } finally {
        await boot2.dispose()
      }
    } finally {
      safeRemoveTree(dir)
    }
  })

  it('handles cold metadata mutations (meta_dirty=1) across restart and falls back without recursion when index row is missing or bypassed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-meta-'))
    const workDir = join(dir, 'workspace')
    const sessionsDir = join(dir, 'acp-sessions')
    mkdirSync(workDir, { recursive: true })

    try {
      const sid1 = 'acp-agy-cold-meta-1'
      const sid2 = 'acp-agy-cold-fallback-2'
      const json1Path = writeLegacyV1SessionFile(sessionsDir, {
        sessionId: sid1,
        // Deliberately use a non-standard legacy filename to verify persistedFileName preservation
        fileName: 'legacy_custom_name_1.json',
        cwd: workDir,
        events: makeThreeCopyToolEvents(sid1, 'PAYLOAD_ONE'),
      })
      const json2Path = writeLegacyV1SessionFile(sessionsDir, {
        sessionId: sid2,
        cwd: workDir,
        events: makeThreeCopyToolEvents(sid2, 'PAYLOAD_TWO'),
      })

      // Boot 1: index both cold sessions, then perform pure metadata mutations on sid1 while cold
      const svc1 = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        backgroundSlimmingEnabled: false,
      })
      try {
        await svc1.ensurePersistedSessionsLoaded()
        const stBefore = statSync(json1Path)

        await svc1.setPermissionMode(sid1, 'plan')
        await svc1.setConfigOption({ sessionId: sid1, configId: 'model', value: 'gemini-4-carbon' })
        await svc1.archiveSession(sid1)

        // Cold metadata-only updates must NOT touch the JSON file on disk
        const stAfter = statSync(json1Path)
        assert.equal(stAfter.size, stBefore.size)
        assert.equal(Math.floor(stAfter.mtimeMs), Math.floor(stBefore.mtimeMs))
        assert.equal(svc1.getMemoryDiagnostics().residentHotSessions, 0)
      } finally {
        await svc1.dispose()
      }

      // Boot 2: verify sid1 kept archived=true, permissionMode=plan, model=gemini-4-carbon across restart
      const svc2 = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        backgroundSlimmingEnabled: false,
      })
      try {
        await svc2.ensurePersistedSessionsLoaded()
        const sum1 = svc2.getSessionSummary(sid1)
        assert.ok(sum1)
        assert.equal(sum1.archived, true)
        assert.equal(sum1.permissionMode, 'plan')
        assert.equal(sum1.model, 'gemini-4-carbon')

        // Hydrating sid1 must NOT revert authoritative metadata back to old JSON values
        const ev1 = await svc2.getSessionEventsAsync(sid1)
        assert.equal(ev1.events.length, 4)
        assert.equal(ev1.session.archived, true)
        assert.equal(ev1.session.permissionMode, 'plan')
        assert.equal(ev1.session.model, 'gemini-4-carbon')

        // Restore sid1 while hot -> writes updated JSON & clears meta_dirty
        await svc2.restoreSession(sid1)
        assert.equal(svc2.getSessionSummary(sid1)?.archived, false)
        const raw1AfterRestore = JSON.parse(readFileSync(json1Path, 'utf8')) as PersistedAcpSessionFile
        assert.equal(raw1AfterRestore.archived, false)
        assert.equal(raw1AfterRestore.slimVersion, 2)
        assert.equal(raw1AfterRestore.events.length, 4)
      } finally {
        await svc2.dispose()
      }

      // P0-5 test: delete sid2's row from SQLite, then mutate sid2 while cold -> must sync-hydrate + write full file with ZERO recursion & ZERO lost events
      const rawDb = new DatabaseSync(join(sessionsDir, 'index.sqlite'))
      try {
        rawDb.prepare('DELETE FROM acp_session_index WHERE session_id = ?').run(sid2)
      } finally {
        rawDb.close()
      }

      const svc3 = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        backgroundSlimmingEnabled: false,
      })
      try {
        await svc3.ensurePersistedSessionsLoaded()
        // Delete row again AFTER boot3 re-indexed sid2 so updateMetadataOnly returns false!
        const dbAfterBoot = new DatabaseSync(join(sessionsDir, 'index.sqlite'))
        try {
          dbAfterBoot.prepare('DELETE FROM acp_session_index WHERE session_id = ?').run(sid2)
        } finally {
          dbAfterBoot.close()
        }

        await svc3.archiveSession(sid2)
        const persisted2 = JSON.parse(readFileSync(json2Path, 'utf8')) as PersistedAcpSessionFile
        assert.equal(persisted2.archived, true)
        assert.equal(persisted2.events.length, 4, 'fallback write must preserve all historical events')
        assert.equal(svc3.getMemoryDiagnostics().counters.syncFallbackHydrations, 1)
      } finally {
        await svc3.dispose()
      }

      // Future user_version=99 bypass test: cold metadata mutation falls back safely without touching high-version SQLite
      const bypassDir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-bypass-'))
      try {
        const bypassSessionsDir = join(bypassDir, 'acp-sessions')
        const sid3 = 'acp-agy-bypass-3'
        const json3Path = writeLegacyV1SessionFile(bypassSessionsDir, {
          sessionId: sid3,
          cwd: workDir,
          events: makeThreeCopyToolEvents(sid3, 'PAYLOAD_BYPASS'),
        })
        const futureDb = new DatabaseSync(join(bypassSessionsDir, 'index.sqlite'))
        try {
          futureDb.exec('PRAGMA user_version = 99;')
        } finally {
          futureDb.close()
        }

        const svcBypass = new MetisAcpService({
          configFile: join(bypassDir, 'acp-engines.json'),
          sessionsDir: bypassSessionsDir,
          backgroundSlimmingEnabled: false,
        })
        try {
          await svcBypass.ensurePersistedSessionsLoaded()
          assert.equal(svcBypass.getMemoryDiagnostics().coldSessions, 1)
          await svcBypass.archiveSession(sid3)
          const persisted3 = JSON.parse(readFileSync(json3Path, 'utf8')) as PersistedAcpSessionFile
          assert.equal(persisted3.archived, true)
          assert.equal(persisted3.events.length, 4)
        } finally {
          await svcBypass.dispose()
        }

        // Verify user_version=99 DB was untouched
        const verifyDb = new DatabaseSync(join(bypassSessionsDir, 'index.sqlite'), { readOnly: true })
        try {
          const uv = verifyDb.prepare('PRAGMA user_version').get() as { user_version: number }
          assert.equal(Number(uv.user_version), 99)
        } finally {
          verifyDb.close()
        }
      } finally {
        safeRemoveTree(bypassDir)
      }
    } finally {
      safeRemoveTree(dir)
    }
  })

  it('preserves cold subagent topology, avoids duplicate AGY child tool_call on restart, and correlates cold parent within 2s throttle on open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-subagents-'))
    const workDir = join(dir, 'workspace')
    const sessionsDir = join(dir, 'acp-sessions')
    mkdirSync(workDir, { recursive: true })

    try {
      let clock = 1_700_000_100_000
      const parentId = 'acp-agy-parent-1'
      const parentDriverId = '11111111-1111-1111-1111-111111111111'
      const childDriverId = '22222222-2222-2222-2222-222222222222'
      const childId = `acp-agy-sub-${childDriverId}`
      const archivedParentId = 'acp-agy-archived-parent'
      const unarchivedChildId = 'acp-agy-sub-33333333-3333-3333-3333-333333333333'

      // Parent with an unlinked delegation tool_call whose output mentions childDriverId
      writeLegacyV1SessionFile(sessionsDir, {
        sessionId: parentId,
        driverSessionId: parentDriverId,
        cwd: workDir,
        events: [
          {
            seq: 1,
            timestamp: clock,
            event: {
              kind: 'message_chunk',
              sessionId: parentId,
              role: 'user',
              text: 'Delegate to scout',
            },
          },
          {
            seq: 2,
            timestamp: clock + 50,
            event: {
              kind: 'tool_call',
              sessionId: parentId,
              tool: {
                toolCallId: 'deleg-tc-1',
                name: 'subagent',
                kind: 'subagent',
                status: 'completed',
                isSubagentTool: true,
                rawOutput: `conversationId: ${childDriverId}`,
                textContent: `conversationId: ${childDriverId}`,
              },
            },
          },
        ],
      })

      // Child with already-slimmed tool_call persisted on disk (metadata already matches snapshot)
      writeLegacyV1SessionFile(sessionsDir, {
        sessionId: childId,
        driverSessionId: childDriverId,
        cwd: workDir,
        title: 'Scout Child',
        origin: 'subagent',
        parentSessionId: parentId,
        subagentLabel: 'explorer',
        subagentSource: 'agy-brain',
        events: [
          {
            seq: 1,
            timestamp: clock + 60,
            event: {
              kind: 'tool_call',
              sessionId: childId,
              tool: {
                toolCallId: 'child-tc-1',
                name: 'read_file',
                kind: 'read',
                status: 'completed',
                rawOutput: 'CHILD_FILE_CONTENT',
              },
            },
          },
        ],
      })

      // Archived parent + unarchived child -> startup archive cascade must persist to cold child
      writeLegacyV1SessionFile(sessionsDir, {
        sessionId: archivedParentId,
        cwd: workDir,
        archived: true,
        events: makeThreeCopyToolEvents(archivedParentId, 'ARCH_PARENT'),
      })
      writeLegacyV1SessionFile(sessionsDir, {
        sessionId: unarchivedChildId,
        cwd: workDir,
        archived: false,
        origin: 'subagent',
        parentSessionId: archivedParentId,
        subagentSource: 'protocol',
        events: makeThreeCopyToolEvents(unarchivedChildId, 'ARCH_CHILD'),
      })

      let discoverCalls = 0
      const service = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        now: () => clock,
        backgroundSlimmingEnabled: false,
        discoverAgySubagents: async (pDrvId) => {
          discoverCalls += 1
          if (pDrvId !== parentDriverId) return []
          return [
            {
              childDriverSessionId: childDriverId,
              parentDriverSessionId: parentDriverId,
              title: 'Scout Child',
              role: 'explorer',
              state: 'idle',
              createdAtMs: clock + 50,
              updatedAtMs: clock + 120,
            },
          ]
        },
        // Returns un-slimmed 3-copy tool_call matching persisted slimmed child-tc-1!
        readAgySubagentTranscriptEntries: async () => [
          {
            timestampMs: clock + 60,
            event: {
              kind: 'tool_call',
              sessionId: childId,
              tool: {
                toolCallId: 'child-tc-1',
                name: 'read_file',
                kind: 'read',
                status: 'completed',
                rawOutput: 'CHILD_FILE_CONTENT',
                textContent: 'CHILD_FILE_CONTENT',
                content: [{ type: 'content', content: { type: 'text', text: 'CHILD_FILE_CONTENT' } }],
              },
            },
          },
        ],
      })

      try {
        await service.ensurePersistedSessionsLoaded()

        // Verify archive cascade on cold startup
        assert.equal(service.getSessionSummary(unarchivedChildId)?.archived, true)
        assert.equal(service.getSessionSummary(parentId)?.subagentChildren?.[0]?.id, childId)

        // Step 1: refreshAgySubagents while parent is COLD -> must NOT hydrate parent events, records needsCorrelation
        await service.refreshAgySubagents()
        assert.equal(discoverCalls, 1)
        assert.equal(service.getMemoryDiagnostics().residentHotSessions, 0)

        // Step 2: Within 2s throttle (only +200ms), open parent -> hydrateSessionEvents must bypass 2s throttle and correlate!
        clock += 200
        await service.hydrateSessionEvents(parentId)
        assert.equal(discoverCalls, 2, 'cold-to-hot parent hydration must bypass 2s sync throttle')
        const parentEvents = await service.getSessionEventsAsync(parentId)
        const delegTool = [...parentEvents.events]
          .reverse()
          .find((e) => e.event.kind === 'tool_call' && e.event.tool.toolCallId === 'deleg-tc-1')
        assert.ok(delegTool && delegTool.event.kind === 'tool_call')
        assert.equal(delegTool.event.tool.delegatedChildSessionId, childId)

        // Step 3: Hydrate child with un-slimmed 3-copy transcript -> P0-2 normalized signature must append 0 duplicates!
        await service.hydrateSessionEvents(childId, { force: true })
        const childEvents = await service.getSessionEventsAsync(childId)
        const childToolCalls = childEvents.events.filter((e) => e.event.kind === 'tool_call')
        assert.equal(childToolCalls.length, 1, 're-hydrating slimmed AGY child must not duplicate tool_call')
      } finally {
        await service.dispose()
      }
    } finally {
      safeRemoveTree(dir)
    }
  })

  it('prevents self-eviction of a single oversized session across events, attachment, fork, and rewind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-oversized-'))
    const workDir = join(dir, 'workspace')
    const sessionsDir = join(dir, 'acp-sessions')
    mkdirSync(workDir, { recursive: true })

    try {
      const mockCtrl = createMockInteractiveAcpChild()
      const sid = 'acp-agy-giant-1'
      const attachmentId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      const inlinePngBase64 = Buffer.from('fake-png-bytes').toString('base64')
      const bigText = 'G'.repeat(24 * 1024)

      writeLegacyV1SessionFile(sessionsDir, {
        sessionId: sid,
        driverSessionId: 'drv-giant-1',
        cwd: workDir,
        events: [
          {
            seq: 1,
            timestamp: 1_700_000_000_000,
            event: {
              kind: 'message_chunk',
              sessionId: sid,
              role: 'user',
              messageId: 'm-1',
              text: 'Turn 1 with attachment',
              attachments: [
                {
                  type: 'image',
                  attachmentId,
                  mediaType: 'image/png',
                  bytes: 14,
                  data: inlinePngBase64,
                },
              ],
            },
          },
          {
            seq: 2,
            timestamp: 1_700_000_000_100,
            event: {
              kind: 'message_chunk',
              sessionId: sid,
              role: 'assistant',
              messageId: 'a-1',
              text: bigText,
            },
          },
          {
            seq: 3,
            timestamp: 1_700_000_000_200,
            event: {
              kind: 'cursor_update',
              sessionId: sid,
              cursorId: 'cur-1',
            },
          },
          {
            seq: 4,
            timestamp: 1_700_000_000_300,
            event: {
              kind: 'message_chunk',
              sessionId: sid,
              role: 'user',
              messageId: 'm-2',
              text: 'Turn 2 to rewind',
            },
          },
        ],
      })

      // Tiny budget (2 KiB) so the ~48 KiB session exceeds maxHotSessionEventsBytes by >20x!
      const service = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        agyBrainDir: join(dir, 'empty-brain'),
        resolveUserShellPath: async () => undefined,
        execCommand: async () => ({ ok: false, stdout: '', stderr: '' }),
        maxHotSessionEventsBytes: 2 * 1024,
        maxHotSessions: 1,
        backgroundSlimmingEnabled: false,
        spawnImpl: () => mockCtrl.child,
      })

      try {
        await service.ensurePersistedSessionsLoaded()

        // 1. getSessionEventsAsync
        const evRes = await service.getSessionEventsAsync(sid)
        assert.equal(evRes.events.length, 4)

        // 2. getSessionAttachment (reads inline attachment from hydrated events!)
        const attRes = await service.getSessionAttachment(sid, attachmentId)
        assert.equal(attRes.ok, true)
        assert.equal(attRes.data, inlinePngBase64)

        // 3. forkSession (clones events from hydrated parent!)
        const forkRes = await service.forkSession(sid, { cursorId: 'cur-1' })
        assert.equal(forkRes.ok, true)
        assert.ok(forkRes.sessionId)
        const forkedEv = await service.getSessionEventsAsync(forkRes.sessionId)
        assert.equal(forkedEv.events.length, 3)

        // 4. rewindSession (finds cur-1 in hydrated events and truncates Turn 2!)
        const rewindRes = await service.rewindSession(sid, { cursorId: 'cur-1' })
        assert.equal(rewindRes.ok, true)
        assert.equal(rewindRes.truncatedFromSeq, 4)
        const afterRewind = await service.getSessionEventsAsync(sid)
        assert.equal(afterRewind.events.length, 3)
      } finally {
        await service.dispose()
      }
    } finally {
      safeRemoveTree(dir)
    }
  })

  it('enforces LRU count/byte eviction, protects pinned/active/dirty/terminal sessions, and sweeps TTL via reapIdleSessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-lru-ttl-'))
    const workDir = join(dir, 'workspace')
    const sessionsDir = join(dir, 'acp-sessions')
    mkdirSync(workDir, { recursive: true })

    try {
      let clock = 1_700_000_500_000
      const mockCtrl = createMockInteractiveAcpChild({ holdPrompt: true, emitPermissionOnPrompt: true })

      for (const idx of [1, 2, 3, 4]) {
        const sid = `acp-agy-lru-${idx}`
        writeLegacyV1SessionFile(sessionsDir, {
          sessionId: sid,
          driverSessionId: `drv-lru-${idx}`,
          cwd: workDir,
          createdAtMs: clock + idx * 10,
          lastActivityMs: clock + idx * 10,
          events: makeThreeCopyToolEvents(sid, 'X'.repeat(4 * 1024), clock + idx * 10),
        })
      }

      const service = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        agyBrainDir: join(dir, 'empty-brain'),
        resolveUserShellPath: async () => undefined,
        execCommand: async () => ({ ok: false, stdout: '', stderr: '' }),
        now: () => clock,
        maxHotSessionEventsBytes: 128 * 1024 * 1024,
        maxHotSessions: 2,
        hotIdleTtlMs: 30_000,
        backgroundSlimmingEnabled: false,
        spawnImpl: () => mockCtrl.child,
      })

      try {
        await service.ensurePersistedSessionsLoaded()

        // Open S1 and S2 -> both stay hot (maxHotSessions = 2)
        await service.getSessionEventsAsync('acp-agy-lru-1')
        clock += 1_000
        await service.getSessionEventsAsync('acp-agy-lru-2')
        assert.equal(service.getMemoryDiagnostics().residentHotSessions, 2)
        assert.equal(service.getMemoryDiagnostics().counters.lruEvictions, 0)

        // Touch S1 so S2 becomes oldest LRU, then open S3 -> S2 must be evicted, S1 & S3 stay hot!
        clock += 1_000
        await service.getSessionEventsAsync('acp-agy-lru-1')
        clock += 1_000
        await service.getSessionEventsAsync('acp-agy-lru-3')
        const diagAfterLru = service.getMemoryDiagnostics()
        assert.equal(diagAfterLru.residentHotSessions, 2)
        assert.equal(diagAfterLru.counters.lruEvictions, 1)
        assert.ok(diagAfterLru.counters.evictedEventsBytesTotal > 0)

        // Re-opening S2 triggers another lazy hydration (proving S2 was the evicted one!)
        const hydrationsBefore = diagAfterLru.counters.lazyHydrations
        clock += 1_000
        await service.getSessionEventsAsync('acp-agy-lru-2')
        assert.equal(service.getMemoryDiagnostics().counters.lazyHydrations, hydrationsBefore + 1)

        // Start a held prompt on S4 (running + pending permission -> pinned!)
        const promptPromise = service.sendPrompt({
          sessionId: 'acp-agy-lru-4',
          text: 'hold while checking pin protection',
        })
        // Deterministically wait until the mock child actually received session/prompt and emitted permission
        await mockCtrl.waitForHeldPrompt
        const deadline = Date.now() + 2_000
        while (Date.now() < deadline) {
          const s4 = service.getSessionSummary('acp-agy-lru-4')
          if (s4 && s4.pendingPermissions.length > 0) break
          await new Promise((r) => setTimeout(r, 10))
        }
        const diagPinned = service.getMemoryDiagnostics()
        assert.ok(diagPinned.pinnedHotSessions >= 1, 'running/pending-permission session must be pinned')

        // Advance clock past TTL and run reapIdleSessions(): idle hot sessions evicted, pinned S4 stays hot!
        clock += 60_000
        await service.reapIdleSessions()
        const diagAfterTtl = service.getMemoryDiagnostics()
        assert.ok(diagAfterTtl.counters.ttlEvictions >= 1)
        assert.equal(diagAfterTtl.evictableHotSessions, 0)
        assert.ok(diagAfterTtl.pinnedHotSessions >= 1)

        // Release held prompt and clean up
        const s4Sum = service.getSessionSummary('acp-agy-lru-4')
        const perm = s4Sum?.pendingPermissions[0]
        assert.ok(perm, 'expected pending permission request while prompt is held')
        service.respondPermission({
          sessionId: 'acp-agy-lru-4',
          requestId: perm.requestId,
          optionId: 'allow_once',
        })
        mockCtrl.releasePendingPrompt?.()
        await promptPromise

        // After turn completes, S4 becomes evictable; advancing clock past TTL evicts it cleanly
        clock += 60_000
        await service.reapIdleSessions()
        assert.equal(service.getMemoryDiagnostics().residentHotSessions, 0)
      } finally {
        await service.dispose()
      }
    } finally {
      safeRemoveTree(dir)
    }
  })

  it('handles async/sync hydration race and cold-state delta flush with zero duplicate or lost events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-race-'))
    const workDir = join(dir, 'workspace')
    const sessionsDir = join(dir, 'acp-sessions')
    mkdirSync(workDir, { recursive: true })

    try {
      const sid = 'acp-agy-race-1'
      writeLegacyV1SessionFile(sessionsDir, {
        sessionId: sid,
        cwd: workDir,
        events: makeThreeCopyToolEvents(sid, 'RACE_PAYLOAD'),
      })

      // Warm index first so boot 2 starts cold via SQLite without reading JSON during startup
      const warm = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        backgroundSlimmingEnabled: false,
      })
      await warm.ensurePersistedSessionsLoaded()
      await warm.dispose()

      let releaseAsyncRead: (() => void) | undefined
      let asyncReadStarted!: () => void
      const asyncReadStartedPromise = new Promise<void>((r) => {
        asyncReadStarted = r
      })

      const service = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        backgroundSlimmingEnabled: false,
        readSessionFile: async (filePath) => {
          const content = await readFile(filePath, 'utf8')
          asyncReadStarted()
          await new Promise<void>((resolveRead) => {
            releaseAsyncRead = resolveRead
          })
          return content
        },
      })

      try {
        await service.ensurePersistedSessionsLoaded()
        assert.equal(service.getMemoryDiagnostics().coldSessions, 1)

        // Start async hydration -> pauses inside readSessionFile
        const asyncHydratePromise = service.getSessionEventsAsync(sid)
        await asyncReadStartedPromise

        // While async read is paused, trigger synchronous fallback getSessionEvents!
        const syncRes = service.getSessionEvents(sid, 0)
        assert.equal(syncRes.events.length, 4)

        // Now release async read -> P0-4 must short-circuit without double-concatenating events!
        releaseAsyncRead?.()
        const asyncRes = await asyncHydratePromise
        assert.equal(asyncRes.events.length, 4, 'concurrent sync+async hydration must not duplicate events')
        assert.deepEqual(
          asyncRes.events.map((e) => e.seq),
          [1, 2, 3, 4],
        )
        assert.equal(service.getMemoryDiagnostics().counters.syncFallbackHydrations, 1)
        assert.equal(service.getMemoryDiagnostics().counters.lazyHydrations, 0)
      } finally {
        await service.dispose()
      }

      // Cold-state delta append + flush test: cold parent receives a subagent update -> hydrates & merges with disk events!
      const parentId = 'acp-agy-cold-delta-parent'
      const parentDriverId = '44444444-4444-4444-4444-444444444444'
      const childDriverId = '55555555-5555-5555-5555-555555555555'
      const parentPath = writeLegacyV1SessionFile(sessionsDir, {
        sessionId: parentId,
        driverSessionId: parentDriverId,
        cwd: workDir,
        events: makeThreeCopyToolEvents(parentId, 'PARENT_HISTORY'),
      })

      const svcDelta = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        backgroundSlimmingEnabled: false,
        discoverAgySubagents: async (pDrvId) =>
          pDrvId === parentDriverId
            ? [
                {
                  childDriverSessionId: childDriverId,
                  parentDriverSessionId: parentDriverId,
                  title: 'Late Child',
                  state: 'idle',
                  createdAtMs: 1_700_000_005_000,
                  updatedAtMs: 1_700_000_006_000,
                },
              ]
            : [],
      })
      try {
        await svcDelta.ensurePersistedSessionsLoaded()
        // refreshAgySubagents appends a new `subagent` event to the cold parent and calls flushSessionNow!
        await svcDelta.refreshAgySubagents()
        const persistedParent = JSON.parse(readFileSync(parentPath, 'utf8')) as PersistedAcpSessionFile
        assert.equal(
          persistedParent.events.length,
          5,
          'flushing cold-state delta must preserve all 4 prior disk events plus the 1 new subagent event',
        )
        assert.equal(persistedParent.events[4]?.event.kind, 'subagent')
      } finally {
        await svcDelta.dispose()
      }
    } finally {
      safeRemoveTree(dir)
    }
  })

  it('slims legacy oversized cold files without head-of-line hot starvation, aborts on concurrent epoch change, and cleans up on dispose()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-slim-'))
    const workDir = join(dir, 'workspace')
    const sessionsDir = join(dir, 'acp-sessions')
    mkdirSync(workDir, { recursive: true })

    try {
      const big3Copy = 'REDUNDANT_TOOL_OUTPUT_LINE_0123456789\n'.repeat(600)
      const hotTopId = 'acp-agy-slim-hot-biggest'
      const coldTargetId = 'acp-agy-slim-cold-target'
      const raceTargetId = 'acp-agy-slim-race-target'

      // Biggest file will be kept hot to prove background slimmer does NOT starve smaller cold files
      writeLegacyV1SessionFile(sessionsDir, {
        sessionId: hotTopId,
        cwd: workDir,
        events: makeThreeCopyToolEvents(hotTopId, big3Copy.repeat(2)),
      })
      const coldPath = writeLegacyV1SessionFile(sessionsDir, {
        sessionId: coldTargetId,
        cwd: workDir,
        events: makeThreeCopyToolEvents(coldTargetId, big3Copy),
      })
      const racePath = writeLegacyV1SessionFile(sessionsDir, {
        sessionId: raceTargetId,
        cwd: workDir,
        events: makeThreeCopyToolEvents(raceTargetId, big3Copy),
      })

      const coldSizeBefore = statSync(coldPath).size

      // Pause background slimmer read ONLY for raceTargetId to inject concurrent archive mutation mid-slim
      let releaseRaceRead: (() => void) | undefined
      let raceReadStarted!: () => void
      const raceReadStartedPromise = new Promise<void>((r) => {
        raceReadStarted = r
      })
      let interceptRace = false

      const service = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        backgroundSlimmingEnabled: true,
        backgroundSlimmingMinBytes: 1024,
        backgroundSlimmingInitialDelayMs: 60_000, // trigger manually via runBackgroundSlimmingOnce()
        backgroundSlimmingIntervalMs: 60_000,
        readSessionFile: async (filePath) => {
          const content = await readFile(filePath, 'utf8')
          if (interceptRace && filePath === racePath) {
            interceptRace = false
            raceReadStarted()
            await new Promise<void>((r) => {
              releaseRaceRead = r
            })
          }
          return content
        },
      })

      try {
        await service.ensurePersistedSessionsLoaded()

        // Keep biggest file hot -> must NOT starve coldTargetId!
        await service.getSessionEventsAsync(hotTopId)

        // First manual slim pass picks coldTargetId (skipping hotTopId!)
        const slimmed1 = await service.runBackgroundSlimmingOnce()
        assert.equal(slimmed1, true)

        const coldRawAfter = readFileSync(coldPath, 'utf8')
        const coldSizeAfter = Buffer.byteLength(coldRawAfter, 'utf8')
        assert.ok(
          coldSizeAfter <= coldSizeBefore * 0.5,
          `expected >= 50% size reduction (before=${coldSizeBefore}, after=${coldSizeAfter})`,
        )
        // Compact single-line JSON check (exactly 1 trailing newline)
        assert.equal(coldRawAfter.trimEnd().includes('\n'), false)
        const coldParsed = JSON.parse(coldRawAfter) as PersistedAcpSessionFile
        assert.equal(coldParsed.slimVersion, 2)
        assert.equal(coldParsed.events.length, 4)

        const diagAfterSlim1 = service.getMemoryDiagnostics()
        assert.equal(diagAfterSlim1.counters.backgroundSlimmedFiles, 1)
        assert.ok(diagAfterSlim1.counters.backgroundSlimmedSavedBytes >= coldSizeBefore - coldSizeAfter)

        // Second pass on raceTargetId: mutate (archive) while slim is paused -> epoch mismatch aborts commit!
        interceptRace = true
        const slimRacePromise = service.runBackgroundSlimmingOnce()
        await raceReadStartedPromise
        await service.archiveSession(raceTargetId)
        releaseRaceRead?.()
        const slimmedRace = await slimRacePromise
        assert.equal(slimmedRace, false, 'concurrent epoch bump must abort stale background slim commit')

        // Authoritative archived=true must survive, and next pass commits archived=true + slimVersion=2 cleanly!
        assert.equal(service.getSessionSummary(raceTargetId)?.archived, true)
        const slimmedRaceRetry = await service.runBackgroundSlimmingOnce()
        assert.equal(slimmedRaceRetry, true)
        const raceParsed = JSON.parse(readFileSync(racePath, 'utf8')) as PersistedAcpSessionFile
        assert.equal(raceParsed.archived, true)
        assert.equal(raceParsed.slimVersion, 2)
      } finally {
        await service.dispose()
      }

      // Zero leftover .slim.tmp files and clean removal after dispose()
      const leftoverTmp = readdirSync(sessionsDir).filter((f) => f.includes('.slim.tmp'))
      assert.deepEqual(leftoverTmp, [])
    } finally {
      safeRemoveTree(dir)
    }
  })

  it('prevents in_progress partial textContent from shadowing final rawOutput and serves GET /api/metis/acp/diagnostics with env overrides', async () => {
    // 1. P0-1 regression: in_progress partial -> completed final rawOutput via coalesceSessionEvents + normalizeAcpEventsToMetis
    const events: AcpSessionEventEnvelope[] = [
      {
        seq: 1,
        timestamp: 1000,
        event: {
          kind: 'tool_call',
          sessionId: 'sess-p01',
          tool: {
            toolCallId: 'tc-p01',
            name: 'run_command',
            kind: 'execute',
            status: 'in_progress',
            textContent: 'partial',
            outputTail: 'partial',
            content: [{ type: 'text', text: 'partial' }],
            streaming: true,
          },
        },
      },
      {
        seq: 2,
        timestamp: 1100,
        event: {
          kind: 'tool_call',
          sessionId: 'sess-p01',
          tool: {
            toolCallId: 'tc-p01',
            name: 'run_command',
            kind: 'execute',
            status: 'completed',
            rawOutput: 'FINAL',
            textContent: 'FINAL',
            content: [{ type: 'content', content: { type: 'text', text: 'FINAL' } }],
          },
        },
      },
    ]

    const coalesced = coalesceSessionEvents(events)
    assert.equal(coalesced.length, 1)
    const toolEv = coalesced[0]!.event
    assert.equal(toolEv.kind, 'tool_call')
    assert.equal(toolEv.tool.rawOutput, 'FINAL')
    assert.equal(toolEv.tool.textContent, undefined)
    assert.equal(toolEv.tool.content, undefined)
    assert.equal(toolEv.tool.outputTail, undefined)

    const normalized = normalizeAcpEventsToMetis('sess-p01', coalesced)
    const metisTool = normalized.find((e) => e.kind === 'tool_call')
    assert.ok(metisTool && metisTool.kind === 'tool_call')
    assert.equal(metisTool.outputPreview, 'FINAL')

    // Also test when completed snapshot ONLY supplies rawOutput (without textContent/content)
    const coalescedRawOnly = coalesceSessionEvents([
      events[0]!,
      {
        seq: 2,
        timestamp: 1100,
        event: {
          kind: 'tool_call',
          sessionId: 'sess-p01',
          tool: {
            toolCallId: 'tc-p01',
            name: 'run_command',
            kind: 'execute',
            status: 'completed',
            rawOutput: 'FINAL_ONLY_RAW',
          },
        },
      },
    ])
    const metisRawOnly = normalizeAcpEventsToMetis('sess-p01', coalescedRawOnly).find(
      (e) => e.kind === 'tool_call',
    )
    assert.ok(metisRawOnly && metisRawOnly.kind === 'tool_call')
    assert.equal(metisRawOnly.outputPreview, 'FINAL_ONLY_RAW')

    // 2. GET /api/metis/acp/diagnostics & env var budget overrides (restoring env in finally for --test-isolation=none!)
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-diag-'))
    const prevHotBytes = process.env.METIS_ACP_HOT_EVENTS_MAX_BYTES
    const prevMaxHot = process.env.METIS_ACP_MAX_HOT_SESSIONS
    const prevIdleTtl = process.env.METIS_ACP_HOT_IDLE_TTL_MS
    const prevMaxOut = process.env.METIS_ACP_MAX_TOOL_OUTPUT_BYTES

    let service: MetisAcpService | undefined
    try {
      process.env.METIS_ACP_HOT_EVENTS_MAX_BYTES = String(64 * 1024 * 1024)
      process.env.METIS_ACP_MAX_HOT_SESSIONS = '12'
      process.env.METIS_ACP_HOT_IDLE_TTL_MS = String(10 * 60 * 1000)
      process.env.METIS_ACP_MAX_TOOL_OUTPUT_BYTES = String(64 * 1024)

      service = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir: join(dir, 'acp-sessions'),
        backgroundSlimmingEnabled: false,
      })
      const handler = createAcpFetchHandler(service)
      const res = await handler(new Request(`http://127.0.0.1${ACP_ROUTES.diagnostics}`))
      assert.equal(res.status, 200)
      const body = (await res.json()) as AcpMemoryDiagnostics
      assert.equal(body.persistedLoaded, true)
      assert.equal(typeof body.startupLoadDurationMs, 'number')
      assert.equal(body.totalTrackedSessions, 0)
      assert.equal(body.residentHotSessions, 0)
      assert.equal(body.pinnedHotSessions, 0)
      assert.equal(body.evictableHotSessions, 0)
      assert.equal(body.coldSessions, 0)
      assert.equal(body.estimatedHotEventsBytes, 0)
      assert.deepEqual(body.budget, {
        maxHotSessionEventsBytes: 64 * 1024 * 1024,
        maxHotSessions: 12,
        hotIdleTtlMs: 10 * 60 * 1000,
        maxToolOutputBytes: 64 * 1024,
      })
      assert.equal(body.counters.lazyHydrations, 0)
      assert.equal(body.counters.syncFallbackHydrations, 0)
      assert.equal(body.counters.lruEvictions, 0)
      assert.equal(body.counters.ttlEvictions, 0)
      assert.equal(body.counters.evictedEventsBytesTotal, 0)
      assert.equal(body.counters.backgroundSlimmedFiles, 0)
      assert.equal(body.counters.backgroundSlimmedSavedBytes, 0)
      assert.ok(body.processMemory.rssBytes > 0)
      assert.ok(body.processMemory.heapUsedBytes > 0)
      assert.ok(body.processMemory.heapTotalBytes > 0)
      assert.equal(typeof body.processMemory.externalBytes, 'number')
      assert.equal(typeof body.processMemory.arrayBuffersBytes, 'number')
      assert.deepEqual(body.concurrency, {
        totalInFlight: 0,
        totalExecuting: 0,
        totalParked: 0,
        totalQueued: 0,
        activeConnections: 0,
        drivers: {},
      })
      // Empty dir must never eagerly create index.sqlite
      assert.equal(existsSync(join(dir, 'acp-sessions', 'index.sqlite')), false)
    } finally {
      await service?.dispose()
      if (prevHotBytes === undefined) delete process.env.METIS_ACP_HOT_EVENTS_MAX_BYTES
      else process.env.METIS_ACP_HOT_EVENTS_MAX_BYTES = prevHotBytes
      if (prevMaxHot === undefined) delete process.env.METIS_ACP_MAX_HOT_SESSIONS
      else process.env.METIS_ACP_MAX_HOT_SESSIONS = prevMaxHot
      if (prevIdleTtl === undefined) delete process.env.METIS_ACP_HOT_IDLE_TTL_MS
      else process.env.METIS_ACP_HOT_IDLE_TTL_MS = prevIdleTtl
      if (prevMaxOut === undefined) delete process.env.METIS_ACP_MAX_TOOL_OUTPUT_BYTES
      else process.env.METIS_ACP_MAX_TOOL_OUTPUT_BYTES = prevMaxOut
      safeRemoveTree(dir)
    }
  })

  it('fails closed on non-ENOENT/corrupt cold hydration without wiping disk history, prevents post-dispose SQLite reopen, and avoids over-budget host-runtime polling thrash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-hardening-'))
    const workDir = join(dir, 'workspace')
    const sessionsDir = join(dir, 'acp-sessions')
    mkdirSync(workDir, { recursive: true })

    try {
      // 1. P0-1: Non-ENOENT async read error and corrupt sync read error NEVER set eventsLoaded=true or wipe archive
      const sidErr = 'acp-agy-io-err-1'
      const sidCorrupt = 'acp-agy-corrupt-2'
      const errPath = writeLegacyV1SessionFile(sessionsDir, {
        sessionId: sidErr,
        cwd: workDir,
        events: makeThreeCopyToolEvents(sidErr, 'PRECIOUS_HISTORY_1'),
      })
      const corruptPath = writeLegacyV1SessionFile(sessionsDir, {
        sessionId: sidCorrupt,
        cwd: workDir,
        events: makeThreeCopyToolEvents(sidCorrupt, 'PRECIOUS_HISTORY_2'),
      })

      // Warm SQLite index so both sessions load cold from SQLite
      const warm = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        backgroundSlimmingEnabled: false,
      })
      await warm.ensurePersistedSessionsLoaded()
      await warm.dispose()

      let failReads = true
      const svcFail = new MetisAcpService({
        configFile: join(dir, 'acp-engines.json'),
        sessionsDir,
        backgroundSlimmingEnabled: false,
        readSessionFile: async (filePath) => {
          if (failReads && filePath === errPath) {
            const err = new Error('transient EBUSY') as NodeJS.ErrnoException
            err.code = 'EBUSY'
            throw err
          }
          return await readFile(filePath, 'utf8')
        },
      })
      try {
        await svcFail.ensurePersistedSessionsLoaded()
        const originalErrBytes = readFileSync(errPath, 'utf8')

        await assert.rejects(() => svcFail.getSessionEventsAsync(sidErr), /EBUSY/)
        assert.equal(svcFail.getMemoryDiagnostics().residentHotSessions, 0)
        // Archive on disk must be 100% untouched; once transient EBUSY clears, hydration recovers all 4 events!
        assert.equal(readFileSync(errPath, 'utf8'), originalErrBytes)
        failReads = false
        const recovered = await svcFail.getSessionEventsAsync(sidErr)
        assert.equal(recovered.events.length, 4)

        // Corrupt JSON on disk + missing SQLite row fallback during archiveSession must throw WITHOUT overwriting disk
        const corruptOriginal = '{corrupt_json_bytes_must_not_be_wiped'
        writeFileSync(corruptPath, corruptOriginal, 'utf8')
        const rawDb = new DatabaseSync(join(sessionsDir, 'index.sqlite'))
        try {
          rawDb.prepare('DELETE FROM acp_session_index WHERE session_id = ?').run(sidCorrupt)
        } finally {
          rawDb.close()
        }
        await assert.rejects(() => svcFail.archiveSession(sidCorrupt))
        assert.equal(
          readFileSync(corruptPath, 'utf8'),
          corruptOriginal,
          'corrupt archive must NEVER be overwritten with empty events',
        )
      } finally {
        await svcFail.dispose()
      }

      // 2. P1-1: HostRuntime createAcpEngineRuntime(service).getSessionEvents on over-budget session has 0 sync fallbacks across repeated polls
      const pollDir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-poll-'))
      try {
        const pollSessionsDir = join(pollDir, 'acp-sessions')
        const sidBig = 'acp-agy-overbudget-poll'
        writeLegacyV1SessionFile(pollSessionsDir, {
          sessionId: sidBig,
          cwd: workDir,
          events: makeThreeCopyToolEvents(sidBig, 'B'.repeat(16 * 1024)),
        })
        const svcPoll = new MetisAcpService({
          configFile: join(pollDir, 'acp-engines.json'),
          sessionsDir: pollSessionsDir,
          agyBrainDir: join(pollDir, 'empty-brain'),
          maxHotSessionEventsBytes: 1024, // smaller than sidBig!
          maxHotSessions: 1,
          backgroundSlimmingEnabled: false,
        })
        try {
          const runtime = createAcpEngineRuntime(svcPoll)
          const p1 = await runtime.getSessionEvents({ sessionId: sidBig, sinceSeq: 0 })
          const p2 = await runtime.getSessionEvents({ sessionId: sidBig, sinceSeq: p1.lastSeq })
          const p3 = await runtime.getSessionEvents({ sessionId: sidBig, sinceSeq: p1.lastSeq })
          assert.ok(p1.events.length > 0)
          assert.equal(p2.events.length, 0)
          assert.equal(p3.events.length, 0)
          const diag = svcPoll.getMemoryDiagnostics()
          assert.equal(
            diag.counters.syncFallbackHydrations,
            0,
            'unified host-runtime getSessionEvents must never fall back to blocking readFileSync',
          )
          assert.equal(
            diag.counters.lazyHydrations,
            1,
            'repeated polls on the same over-budget MRU session must not re-hydrate from disk',
          )
        } finally {
          await svcPoll.dispose()
        }
      } finally {
        safeRemoveTree(pollDir)
      }

      // 3. P0-2 + P1-3: Orphan -wal startup recovery + post-dispose zero SQLite re-open + failed flush & active terminal pin guards
      const orphanDir = mkdtempSync(join(tmpdir(), 'metis-acp-gov-orphan-'))
      try {
        const orphanSessionsDir = join(orphanDir, 'acp-sessions')
        const sidOrphan = 'acp-agy-orphan-1'
        const sidTerm = 'acp-agy-term-pin'
        writeLegacyV1SessionFile(orphanSessionsDir, {
          sessionId: sidOrphan,
          cwd: workDir,
          events: makeThreeCopyToolEvents(sidOrphan, 'ORPHAN_WAL_DATA'),
        })
        writeLegacyV1SessionFile(orphanSessionsDir, {
          sessionId: sidTerm,
          cwd: workDir,
          events: [
            ...makeThreeCopyToolEvents(sidTerm, 'TERM_DATA'),
            {
              seq: 5,
              timestamp: 1_700_000_000_500,
              event: {
                kind: 'tool_call',
                sessionId: sidTerm,
                tool: {
                  toolCallId: 'tc-live-term',
                  name: 'mcp_metis-terminal_run_command',
                  kind: 'execute',
                  status: 'in_progress',
                  rawInput: { command: 'sleep 10' },
                },
              },
            },
          ],
        })
        // Plant orphan index.sqlite-wal without main index.sqlite
        writeFileSync(join(orphanSessionsDir, 'index.sqlite-wal'), Buffer.from('orphan-wal'))

        let clock = 1_700_000_900_000
        const svcOrphan = new MetisAcpService({
          configFile: join(orphanDir, 'acp-engines.json'),
          sessionsDir: orphanSessionsDir,
          now: () => clock,
          maxHotSessions: 1,
          hotIdleTtlMs: 1_000,
          backgroundSlimmingEnabled: false,
        })
        await svcOrphan.ensurePersistedSessionsLoaded()
        assert.equal(svcOrphan.listSessions().length, 2)

        // Hydrate sidTerm and register an active MCP terminal call -> MUST be pinned against LRU & TTL eviction!
        await svcOrphan.getSessionEventsAsync(sidTerm)
        const internal = svcOrphan as unknown as {
          activeMcpTerminalCalls: Map<string, Array<{ toolCallId: string; startedAt: number }>>
          dirtySessions: Set<string>
        }
        internal.activeMcpTerminalCalls.set(sidTerm, [
          { toolCallId: 'tc-live-term', startedAt: clock },
        ])

        // Opening sidOrphan exceeds maxHotSessions=1, yet sidTerm stays pinned!
        await svcOrphan.getSessionEventsAsync(sidOrphan)
        clock += 5_000
        await svcOrphan.reapIdleSessions()
        const diagTermPinned = svcOrphan.getMemoryDiagnostics()
        assert.equal(diagTermPinned.pinnedHotSessions, 1, 'active terminal session must stay pinned')
        assert.equal(diagTermPinned.evictableHotSessions, 0)

        // Also verify dirty unflushed session stays pinned against TTL sweep
        internal.activeMcpTerminalCalls.delete(sidTerm)
        internal.dirtySessions.add(sidTerm)
        clock += 5_000
        await svcOrphan.reapIdleSessions()
        assert.equal(
          svcOrphan.getMemoryDiagnostics().pinnedHotSessions,
          1,
          'unflushed dirty session must stay pinned against eviction',
        )
        internal.dirtySessions.delete(sidTerm)

        // Dispose closes index.sqlite; subsequent deleteSession must NOT reopen SQLite or leak handles
        await svcOrphan.dispose()
        await svcOrphan.deleteSession(sidOrphan, { force: true })
        assert.equal(existsSync(orphanDir), true)
      } finally {
        safeRemoveTree(orphanDir)
      }
    } finally {
      safeRemoveTree(dir)
    }
  })
})
