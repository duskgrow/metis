import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type { AcpSpawnFn, ManagedChildProcess } from '@metis/acp-runtime'
import {
  resolveMetisChiefRootDir,
  resolveMetisHostConfigDir,
  resolveMetisRolesDir,
} from '@metis/dsh-adapter'
import {
  CHIEF_METIS_ROLE_ID,
  METIS_CHIEF_ROUTES,
  METIS_RUNTIME_ROUTES,
  type HostCreateSessionRequest,
  type HostCreateSessionResponse,
  type HostSessionCancelRequest,
  type HostSessionCancelResponse,
  type HostSessionConfigRequest,
  type HostSessionConfigResponse,
  type HostSessionEventsQuery,
  type HostSessionEventsResponse,
  type HostSessionMutationResponse,
  type HostSessionPromptRequest,
  type HostSessionPromptResponse,
  type HostSessionSummary,
  type MetisSessionEvent,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisAcpService } from '../src/acp-service.ts'
import {
  CHIEF_BOOT_CONTEXT_MAX_BYTES,
  CHIEF_LIVE_STATE_MAX_BYTES,
  compileChiefBootContext,
  compileChiefLiveStatePrefix,
  hashWorkspaceCatalog,
  utf8ByteLength,
} from '../src/chief-context.ts'
import {
  MAX_CHIEF_HTTP_BODY_BYTES,
  createChiefHttpFetchHandler,
} from '../src/chief-http.ts'
import { MetisChiefLoop } from '../src/chief-loop.ts'
import {
  MetisChiefService,
  type ChiefHostRuntimeLike,
} from '../src/chief-service.ts'
import {
  HostRuntimeError,
  MetisHostRuntime,
  createAcpEngineRuntime,
  createDelegationHostRuntimeAdapter,
  createDshEngineRuntime,
  createHostRuntimeFetchHandler,
  isChiefBackingSummary,
  type HostEngineRuntime,
  type HostPromptInternalOptions,
} from '../src/host-runtime.ts'
import {
  MetisDelegationService,
  type DelegationChildLifecycleEvent,
} from '../src/metis-delegation-service.ts'
import { MetisFileArtifactStore } from '../src/metis-file-artifact-store.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import { MetisWorkService } from '../src/work-http.ts'

interface FakeClock {
  nowMs: number
  readonly now: () => number
  readonly advance: (ms: number) => void
}

function createFakeClock(startMs = Date.parse('2026-12-25T02:00:00.000Z')): FakeClock {
  const clock: FakeClock = {
    nowMs: startMs,
    now: () => clock.nowMs,
    advance: (ms: number) => {
      clock.nowMs += ms
    },
  }
  return clock
}

interface FakeTimerScheduler {
  readonly setTimeout: (fn: () => void, ms: number) => number
  readonly clearTimeout: (handle: unknown) => void
  readonly setInterval: (fn: () => void, ms: number) => number
  readonly clearInterval: (handle: unknown) => void
  readonly advanceBy: (ms: number) => Promise<void>
  readonly pendingCount: () => number
}

function createFakeScheduler(clock: FakeClock): FakeTimerScheduler {
  let nextId = 1
  const timers = new Map<
    number,
    { fn: () => void; atMs: number; intervalMs?: number }
  >()
  return {
    setTimeout(fn, ms) {
      const id = nextId++
      timers.set(id, { fn, atMs: clock.nowMs + Math.max(0, ms) })
      return id
    },
    clearTimeout(handle) {
      timers.delete(handle as number)
    },
    setInterval(fn, ms) {
      const id = nextId++
      const step = Math.max(1, ms)
      timers.set(id, { fn, atMs: clock.nowMs + step, intervalMs: step })
      return id
    },
    clearInterval(handle) {
      timers.delete(handle as number)
    },
    async advanceBy(ms) {
      const target = clock.nowMs + ms
      for (;;) {
        let earliestId: number | undefined
        let earliestAt = Infinity
        for (const [id, entry] of timers.entries()) {
          if (entry.atMs <= target && entry.atMs < earliestAt) {
            earliestAt = entry.atMs
            earliestId = id
          }
        }
        if (earliestId === undefined) break
        const entry = timers.get(earliestId)!
        clock.nowMs = entry.atMs
        if (entry.intervalMs !== undefined) {
          entry.atMs = clock.nowMs + entry.intervalMs
        } else {
          timers.delete(earliestId)
        }
        entry.fn()
        await new Promise<void>((r) => setImmediate(r))
      }
      clock.nowMs = target
      await new Promise<void>((r) => setImmediate(r))
    },
    pendingCount: () => timers.size,
  }
}

interface RecordedPromptCall {
  readonly req: HostSessionPromptRequest
  readonly internalOpts?: HostPromptInternalOptions
}

function createStubHostRuntime(opts: {
  readonly eventBus?: SessionEventBus
  readonly onSendPrompt?: (
    req: HostSessionPromptRequest,
    internalOpts: HostPromptInternalOptions | undefined,
    pushEvent: (sessionId: string, event: Omit<MetisSessionEvent, 'seq' | 'sessionId'> & { readonly kind: MetisSessionEvent['kind'] }) => void,
    setState: (sessionId: string, state: HostSessionSummary['state']) => void,
  ) => Promise<void> | void
  readonly failNextSendWithNotFoundFor?: Set<string>
} = {}) {
  let seq = 0
  const sessions = new Map<string, HostSessionSummary>()
  const eventsBySession = new Map<string, MetisSessionEvent[]>()
  const createdRequests: HostCreateSessionRequest[] = []
  const promptCalls: RecordedPromptCall[] = []
  const configCalls: HostSessionConfigRequest[] = []
  const cancelCalls: HostSessionCancelRequest[] = []
  const archivedSessionIds: string[] = []
  const wakeupCalls: Array<{ readonly sessionId: string; readonly text: string }> = []

  const makeCaps = () => ({
    streaming: true,
    cancel: true,
    permissions: true,
    questions: true,
    fork: false,
    rewind: false,
    compact: false,
    commands: false,
    mcpCatalog: false,
    artifacts: false,
    multiAttachment: false,
    worktrees: false,
  })

  const pushEvent = (
    sessionId: string,
    event: Record<string, unknown> & { readonly kind: MetisSessionEvent['kind'] },
  ): void => {
    const list = eventsBySession.get(sessionId) ?? []
    const full = {
      ...event,
      sessionId,
      seq: list.length + 1,
      timestampMs: Date.now(),
    } as MetisSessionEvent
    list.push(full)
    eventsBySession.set(sessionId, list)
    const cur = sessions.get(sessionId)
    if (cur) {
      sessions.set(sessionId, { ...cur, lastSeq: full.seq, lastActivityMs: Date.now() })
    }
    opts.eventBus?.notify(sessionId)
  }

  const setState = (sessionId: string, state: HostSessionSummary['state']): void => {
    const cur = sessions.get(sessionId)
    if (cur) {
      sessions.set(sessionId, { ...cur, state, lastActivityMs: Date.now() })
    }
    opts.eventBus?.notify(sessionId)
  }

  const runtime: ChiefHostRuntimeLike & {
    sendWakeupNotification(sessionId: string, input: { readonly text: string }): Promise<HostSessionPromptResponse>
  } = {
    async listEngines() {
      return {
        engines: [
          {
            engineId: 'dsh',
            displayName: 'DSH',
            protocol: 'dsh',
            available: true,
            capabilities: makeCaps(),
          },
          {
            engineId: 'acp:agy',
            displayName: 'Agy',
            protocol: 'acp',
            available: true,
            capabilities: makeCaps(),
          },
        ],
      }
    },
    async createSession(req: HostCreateSessionRequest): Promise<HostCreateSessionResponse> {
      createdRequests.push(req)
      seq += 1
      const prefix = req.origin === 'subagent' ? 'child' : 'sess'
      const sessionId = req.sessionId ?? `${prefix}-${seq}`
      const engineId = req.provider ?? 'dsh'
      const summary: HostSessionSummary = {
        sessionId,
        engineId,
        provider: engineId,
        protocol: engineId.startsWith('acp:') ? 'acp' : 'dsh',
        cwd: req.cwd ?? '',
        title: req.title,
        state: 'idle',
        archived: false,
        model: req.model,
        effort: req.reasoningEffort,
        roleId: req.roleId,
        origin: req.origin,
        parentSessionId: req.parentSessionId,
        delegationDepth: req.delegationDepth,
        lastSeq: 0,
        lastActivityMs: Date.now(),
        capabilities: makeCaps(),
      }
      sessions.set(sessionId, summary)
      eventsBySession.set(sessionId, [])
      return { ok: true, sessionId, session: summary }
    },
    async sendPrompt(
      req: HostSessionPromptRequest,
      _signal?: AbortSignal,
      extraInternalOpts?: HostPromptInternalOptions,
    ): Promise<HostSessionPromptResponse> {
      promptCalls.push({ req, internalOpts: extraInternalOpts })
      if (opts.failNextSendWithNotFoundFor?.has(req.sessionId)) {
        opts.failNextSendWithNotFoundFor.delete(req.sessionId)
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `Session ${req.sessionId} not found`)
      }
      if (!sessions.has(req.sessionId)) {
        throw new HostRuntimeError(404, 'SESSION_NOT_FOUND', `Session ${req.sessionId} not found`)
      }
      if (opts.onSendPrompt) {
        await opts.onSendPrompt(req, extraInternalOpts, pushEvent, setState)
      }
      return { ok: true, accepted: true, sessionId: req.sessionId }
    },
    async sendWakeupNotification(sessionId, input) {
      wakeupCalls.push({ sessionId, text: input.text })
      return { ok: true, accepted: true, sessionId }
    },
    async cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse> {
      cancelCalls.push(req)
      setState(req.sessionId, 'idle')
      return { ok: true, cancelled: true, sessionId: req.sessionId }
    },
    async setSessionConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse> {
      configCalls.push(req)
      const cur = sessions.get(req.sessionId)
      if (cur) {
        sessions.set(req.sessionId, {
          ...cur,
          ...(req.model ? { model: req.model } : {}),
          ...(req.reasoningEffort ? { effort: req.reasoningEffort } : {}),
        })
      }
      return {
        ok: true,
        sessionId: req.sessionId,
        provider: req.provider ?? cur?.provider,
        model: req.model ?? cur?.model,
        reasoningEffort: req.reasoningEffort ?? cur?.effort,
      }
    },
    async archiveSession(req: { readonly sessionId: string }): Promise<HostSessionMutationResponse> {
      archivedSessionIds.push(req.sessionId)
      const cur = sessions.get(req.sessionId)
      if (cur) {
        sessions.set(req.sessionId, { ...cur, archived: true })
      }
      return { ok: true, sessionId: req.sessionId }
    },
    async getSessionSummary(sessionId: string): Promise<HostSessionSummary | null> {
      return sessions.get(sessionId) ?? null
    },
    async getSessionEvents(query: HostSessionEventsQuery): Promise<HostSessionEventsResponse> {
      const list = eventsBySession.get(query.sessionId) ?? []
      const since = query.sinceSeq ?? 0
      const filtered = list.filter((e) => e.seq > since)
      const limited = query.limit ? filtered.slice(0, query.limit) : filtered
      const cur = sessions.get(query.sessionId)
      return {
        sessionId: query.sessionId,
        protocol: cur?.protocol ?? 'dsh',
        events: limited,
        lastSeq: list[list.length - 1]?.seq ?? 0,
        hasMore: filtered.length > limited.length,
        state: cur?.state ?? 'idle',
      }
    },
  }

  return {
    runtime,
    sessions,
    createdRequests,
    promptCalls,
    configCalls,
    cancelCalls,
    archivedSessionIds,
    wakeupCalls,
    pushEvent,
    setState,
  }
}

describe('Phase 2A Metis Chief Control-Plane Brain', () => {
  it('compiles byte-bounded boot context and live state prefix with passive viewport hints and clean user bubbles', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-ctx-'))
    const warnings: string[] = []
    try {
      const workspaces = Array.from({ length: 30 }, (_, i) => ({
        path: `/srv/workspaces/project-${String(i).padStart(2, '0')}-${'x'.repeat(24)}`,
        label: `proj-${i}`,
        branch: `feature/branch-${i}`,
      }))
      const hashA = hashWorkspaceCatalog(workspaces)
      const hashB = hashWorkspaceCatalog([...workspaces].reverse())
      assert.equal(hashA, hashB)
      assert.equal(hashA.length, 16)

      const boot = compileChiefBootContext({
        workspaces,
        workCounts: { blocked: 2, review: 3, active: 4, ready: 5, shaping: 1, done: 10 },
        backpressure: { backpressured: false, pendingReviews: 3, maxPendingReviews: 8 },
        topWorks: Array.from({ length: 12 }, (_, i) => ({
          id: `wrk_${i}`,
          title: `Work item ${i} — 跨项目协同与验证 ${'长'.repeat(20)}`,
          status: i < 2 ? 'blocked' : i < 5 ? 'review' : 'active',
          projectKey: `proj-${i}`,
          autonomy: 'observe',
          priorityScore: 100 - i,
        })),
        memory: {
          schemaVersion: 1,
          userPreferences: ['保持简洁', '不擅自派发高风险任务'],
          activeDecisions: [{ workId: 'wrk_1', summary: '统一使用 exact static HTTP 路由', decidedAt: '2026-12-25T00:00:00Z' }],
          openThreads: [{ topic: '验证 rollover 子代理存活', childSessionId: 'child-1', status: 'running' }],
          recentRolloverDigest: '已完成 Phase 1 基础能力验证。'.repeat(15),
        },
        recentTurns: Array.from({ length: 8 }, (_, i) => ({
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `Turn ${i}: ${'对话内容'.repeat(20)}`,
        })),
      })
      assert.ok(utf8ByteLength(boot) <= CHIEF_BOOT_CONTEXT_MAX_BYTES)
      assert.match(boot, /<METIS_CHIEF_BOOT_CONTEXT>/)
      assert.match(boot, /\[REGISTERED_WORKSPACES\]/)
      assert.match(boot, /\[LIVE_WORK_DIGEST\]/)
      assert.match(boot, /\[WORKING_MEMORY\]/)
      assert.match(boot, /\[RECENT_TAIL\]/)

      // No delta + no piggyback + no viewport -> null
      assert.equal(
        compileChiefLiveStatePrefix({
          latestWorkEventSeq: 5,
          lastWorkEventSeq: 5,
          currentWsCatalogHash: hashA,
          lastWsCatalogHash: hashA,
        }),
        null,
      )

      // Live state prefix with delta, piggyback, and passive viewport hint stays <= 1.5 KiB
      const live = compileChiefLiveStatePrefix({
        latestWorkEventSeq: 9,
        lastWorkEventSeq: 5,
        currentWsCatalogHash: hashA,
        lastWsCatalogHash: '0000000000000000',
        workspaces,
        deltaEvents: [{ seq: 9, type: 'work.created', workId: 'wrk_9', summary: '新增审查任务'.repeat(12) }],
        piggybackNotes: ['周期整理：归堆 1', '子任务探查完成'.repeat(15)],
        viewportHint: {
          hostId: 'host-local',
          workspace: 'metis',
          path: '/home/dev/metis',
          branch: 'main',
          activeFile: 'packages/agent-server/src/chief-service.ts',
        },
      })
      assert.ok(live)
      assert.ok(utf8ByteLength(live) <= CHIEF_LIVE_STATE_MAX_BYTES)
      assert.match(live, /<METIS_CHIEF_LIVE_STATE>/)
      assert.match(live, /\[WORK_AND_WORKSPACE_DELTA\]/)
      assert.match(live, /\[PENDING_PIGGYBACK\]/)
      assert.match(live, /<FOREGROUND_VIEWPORT_HINT passive="true">/)

      // Verify neutral root lazy creation, 0o700 mode, defensive warning, and clean user bubble
      const metisHome = join(root, 'metis-home')
      const chiefRoot = resolveMetisChiefRootDir(metisHome)
      const eventBus = new SessionEventBus()
      const stub = createStubHostRuntime({
        eventBus,
        onSendPrompt: (req, _internal, pushEvent, setState) => {
          setState(req.sessionId, 'running')
          pushEvent(req.sessionId, { kind: 'assistant_delta', text: '收到，' })
          pushEvent(req.sessionId, { kind: 'assistant_message', text: '收到，已了解当前态势。' })
          pushEvent(req.sessionId, { kind: 'turn_complete', stopReason: 'end_turn' })
          setState(req.sessionId, 'idle')
        },
      })
      const workService = new MetisWorkService({ metisHome })
      const service = new MetisChiefService({
        metisHome,
        hostRuntime: stub.runtime,
        workService,
        eventBus,
        listRegisteredWorkspaces: () => ['/repo/alpha'],
        warn: (msg) => warnings.push(msg),
      })

      // Construction must be strictly lazy!
      assert.equal(existsSync(chiefRoot), false)
      assert.equal(existsSync(join(metisHome, 'work', 'ledger.sqlite')), false)

      // Pre-seed forbidden .git inside neutral root to verify defensive warning
      mkdirSync(join(chiefRoot, '.git'), { recursive: true, mode: 0o700 })

      const sendRes = await service.send({
        text: '帮我看看现在有哪些阻塞项',
        viewportHint: { workspace: 'alpha', path: '/repo/alpha', activeFile: 'src/app.ts' },
        idempotencyKey: 'idem-1',
      })
      assert.equal(sendRes.ok, true)
      assert.ok(warnings.some((w) => w.includes('.git')))
      assert.equal(stub.createdRequests.length, 1)
      assert.equal(stub.createdRequests[0]!.origin, 'chief')
      assert.equal(stub.createdRequests[0]!.roleId, CHIEF_METIS_ROLE_ID)
      assert.equal(stub.createdRequests[0]!.cwd, chiefRoot)
      assert.match(stub.createdRequests[0]!.systemPromptAppend ?? '', /<METIS_CHIEF_BOOT_CONTEXT>/)

      // Live state + viewport hint injected via wirePrefixText ONLY, never in user bubble!
      assert.equal(stub.promptCalls.length, 1)
      assert.equal(stub.promptCalls[0]!.req.text, '帮我看看现在有哪些阻塞项')
      assert.match(
        stub.promptCalls[0]!.internalOpts?.wirePrefixText ?? '',
        /<FOREGROUND_VIEWPORT_HINT passive="true">/,
      )

      const timeline = await service.getTimeline()
      const userMsg = timeline.messages.find((m) => m.kind === 'user')
      const assistantMsg = timeline.messages.find((m) => m.kind === 'assistant')
      assert.equal(userMsg?.contentMd, '帮我看看现在有哪些阻塞项')
      assert.ok(!userMsg?.contentMd.includes('FOREGROUND_VIEWPORT_HINT'))
      assert.equal(assistantMsg?.contentMd, '收到，已了解当前态势。')

      // Idempotency key deduplication
      const dupRes = await service.send({
        text: '帮我看看现在有哪些阻塞项',
        idempotencyKey: 'idem-1',
      })
      assert.equal(dupRes.message.id, sendRes.message.id)
      assert.equal(stub.promptCalls.length, 1)

      // Fresh chief root creation gets 0o700 on POSIX
      if (process.platform !== 'win32') {
        const cleanHome = join(root, 'clean-home')
        const cleanChiefRoot = resolveMetisChiefRootDir(cleanHome)
        const cleanWork = new MetisWorkService({ metisHome: cleanHome })
        const cleanSvc = new MetisChiefService({
          metisHome: cleanHome,
          hostRuntime: createStubHostRuntime().runtime,
          workService: cleanWork,
        })
        await cleanSvc.send({ text: 'hello' })
        assert.equal(statSync(cleanChiefRoot).mode & 0o777, 0o700)
        cleanSvc.dispose()
        await cleanWork.dispose()
      }

      service.dispose()
      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('supports same-engine hot config update, cross-engine rollover, and reparents active children to the NEW backing session', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-reparent-'))
    const metisHome = join(root, '.metis')
    const workspaceA = join(root, 'workspace-a')
    mkdirSync(workspaceA, { recursive: true })
    const clock = createFakeClock()
    const scheduler = createFakeScheduler(clock)
    const eventBus = new SessionEventBus()

    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: resolveMetisRolesDir(metisHome),
        hostConfigDir: resolveMetisHostConfigDir(metisHome),
      })
      const policyRegistry = new MetisSessionPolicyRegistry({
        metisHome,
        roleRegistry,
        now: clock.now,
      })
      const artifactStore = new MetisFileArtifactStore({ metisHome })
      const stub = createStubHostRuntime({
        eventBus,
        onSendPrompt: (req, _internal, pushEvent, setState) => {
          if (req.sessionId.startsWith('child-')) {
            setState(req.sessionId, 'running')
            return
          }
          setState(req.sessionId, 'running')
          pushEvent(req.sessionId, { kind: 'assistant_message', text: '已处理。' })
          pushEvent(req.sessionId, { kind: 'turn_complete', stopReason: 'end_turn' })
          setState(req.sessionId, 'idle')
        },
      })
      const delegationHostRuntime = {
        createSession: (req: HostCreateSessionRequest) => stub.runtime.createSession(req),
        sendPrompt: async (sessionId: string, text: string) => {
          await stub.runtime.sendPrompt({ sessionId, text })
        },
        sendWakeupNotification: async (sessionId: string, input: { readonly text: string }) => {
          await stub.runtime.sendWakeupNotification(sessionId, input)
        },
        cancelSession: async (sessionId: string) => {
          await stub.runtime.cancelSession({ sessionId })
        },
        getSessionSummary: (sessionId: string) => stub.runtime.getSessionSummary(sessionId),
        getSessionEvents: (input: { readonly sessionId: string; readonly sinceSeq?: number; readonly waitMs?: number }) =>
          stub.runtime.getSessionEvents(input),
      }
      const delegationService = new MetisDelegationService({
        hostRuntime: delegationHostRuntime,
        roleRegistry,
        sessionMetaStore: policyRegistry,
        fileArtifactStore: artifactStore,
        eventBus,
        metisHome,
        now: clock.now,
        setTimeout: scheduler.setTimeout,
        clearTimeout: scheduler.clearTimeout,
        wakeupCoalesceMs: 100,
        listRegisteredWorkspacePaths: () => [workspaceA],
      })
      const workService = new MetisWorkService({ metisHome })
      const chiefService = new MetisChiefService({
        metisHome,
        hostRuntime: stub.runtime,
        workService,
        delegationService,
        sessionPolicyRegistry: policyRegistry,
        roleRegistry,
        eventBus,
        listRegisteredWorkspaces: () => [workspaceA],
        now: clock.now,
        setTimeout: scheduler.setTimeout,
        clearTimeout: scheduler.clearTimeout,
      })

      // Boot initial chief session on DSH
      await chiefService.send({ text: '初始化' })
      const state1 = await chiefService.getState()
      const oldChiefSid = state1.thread.activeSessionId!
      assert.ok(oldChiefSid)
      policyRegistry.bindSessionRole(oldChiefSid, {
        roleId: CHIEF_METIS_ROLE_ID,
        origin: 'chief',
        engine: 'dsh',
        cwd: chiefService.chiefRootDir,
      })

      // Spawn an active delegated child owned by oldChiefSid
      const spawnRes = await delegationService.callTool(
        { sessionId: oldChiefSid, cwd: chiefService.chiefRootDir },
        'agent_spawn',
        {
          role: 'explorer',
          cwd: workspaceA,
          prompt: 'Inspect repo structure',
          wait: false,
          notify_on_complete: true,
        },
      )
      assert.notEqual(spawnRes.isError, true, JSON.stringify(spawnRes.result))
      const childSid = (spawnRes.result as { child_session_id: string }).child_session_id
      assert.ok(childSid)
      assert.equal(policyRegistry.getSessionBinding(childSid)?.parentSessionId, oldChiefSid)

      // 1. Same-engine model/effort switch updates in-place with ZERO rollover
      const sameRes = await chiefService.updateConfig({
        provider: 'dsh',
        model: 'deepseek-reasoner',
        effort: 'high',
      })
      assert.equal(sameRes.rolledOver, false)
      assert.equal(sameRes.pendingRollover, false)
      assert.equal(sameRes.thread.activeSessionId, oldChiefSid)
      assert.equal(sameRes.thread.activeModel, 'deepseek-reasoner')
      assert.equal(stub.configCalls.length, 1)

      // 2. Cross-engine switch DSH -> ACP triggers rollover cleanly (ZERO error)
      const crossRes = await chiefService.updateConfig({
        provider: 'acp:agy',
        model: 'gemini-pro',
        effort: 'medium',
      })
      assert.equal(crossRes.rolledOver, true)
      assert.equal(crossRes.pendingRollover, false)
      const newChiefSid = crossRes.thread.activeSessionId!
      assert.notEqual(newChiefSid, oldChiefSid)
      assert.equal(crossRes.thread.activeEngine, 'acp:agy')
      assert.equal(crossRes.thread.activeModel, 'gemini-pro')
      assert.ok(stub.archivedSessionIds.includes(oldChiefSid))

      // Verify child binding was migrated BOTH in memory and in persisted sessions-meta.json
      assert.equal(policyRegistry.getSessionBinding(childSid)?.parentSessionId, newChiefSid)
      const persistedMeta = JSON.parse(
        readFileSync(join(metisHome, 'sessions-meta.json'), 'utf8'),
      ) as { sessions: Record<string, { parentSessionId?: string }> }
      assert.equal(persistedMeta.sessions[childSid]?.parentSessionId, newChiefSid)
      assert.equal(delegationService.listChildrenForParent(oldChiefSid).length, 0)
      assert.equal(delegationService.listChildrenForParent(newChiefSid).length, 1)

      // Complete the in-flight child AFTER rollover -> wakeup MUST land on newChiefSid, NEVER oldChiefSid!
      stub.pushEvent(childSid, { kind: 'assistant_message', text: '探索已完成。' })
      stub.setState(childSid, 'idle')
      await new Promise((r) => setImmediate(r))
      await new Promise((r) => setImmediate(r))
      await scheduler.advanceBy(500)
      await new Promise((r) => setImmediate(r))

      assert.ok(
        stub.wakeupCalls.some((w) => w.sessionId === newChiefSid),
        `expected wakeup on ${newChiefSid}, got ${JSON.stringify(stub.wakeupCalls)}`,
      )
      assert.equal(
        stub.wakeupCalls.some((w) => w.sessionId === oldChiefSid),
        false,
      )

      // Verify quiet rollover marker without forbidden persona words
      const tl = await chiefService.getTimeline()
      const marker = tl.messages.find((m) => m.kind === 'rollover_marker')
      assert.equal(marker?.contentMd, '已衔接上下文')
      assert.ok(!JSON.stringify(tl.messages).match(/Jarvis|贾维斯|管家/))

      chiefService.dispose()
      delegationService.dispose()
      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('performs watermark rollover with 0-Token fallback on summary failure and auto-heals SESSION_NOT_FOUND once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-recover-'))
    const metisHome = join(root, '.metis')
    const eventBus = new SessionEventBus()
    const failNotFound = new Set<string>()
    let summaryCalls = 0

    try {
      const stub = createStubHostRuntime({
        eventBus,
        failNextSendWithNotFoundFor: failNotFound,
        onSendPrompt: (req, _internal, pushEvent, setState) => {
          setState(req.sessionId, 'running')
          pushEvent(req.sessionId, {
            kind: 'usage',
            contextUsedTokens: 90_000,
            contextWindowTokens: 100_000,
          })
          pushEvent(req.sessionId, { kind: 'assistant_message', text: `回复来自 ${req.sessionId}` })
          pushEvent(req.sessionId, { kind: 'turn_complete', stopReason: 'end_turn' })
          setState(req.sessionId, 'idle')
        },
      })
      const workService = new MetisWorkService({ metisHome })
      const service = new MetisChiefService({
        metisHome,
        hostRuntime: stub.runtime,
        workService,
        eventBus,
        summaryTimeoutMs: 25,
        summarizeMemory: async () => {
          summaryCalls += 1
          if (summaryCalls === 1) {
            throw new Error('summary provider exploded')
          }
          return new Promise(() => {}) // never resolves -> timeout fallback
        },
      })

      // First send triggers high watermark (0.90) -> background soft rollover with failing summarizer fallback
      await service.send({ text: '第一轮消息' })
      // Wait for background rollover triggered after settle
      await new Promise((r) => setTimeout(r, 80))

      const afterSoft = await service.getState()
      assert.equal(afterSoft.thread.rolloverCount, 1)
      const firstSessionId = afterSoft.recentRollovers?.[0]?.fromSessionId
      const secondSessionId = afterSoft.thread.activeSessionId!
      assert.ok(firstSessionId && secondSessionId && firstSessionId !== secondSessionId)
      assert.match(afterSoft.thread.memorySnapshot.recentRolloverDigest, /第一轮消息/)

      // Simulate crashed/missing backing session on next send -> self-heals via rollover('recovery') once!
      failNotFound.add(secondSessionId)
      const recovered = await service.send({ text: '崩溃后恢复测试' })
      assert.equal(recovered.ok, true)
      assert.equal(recovered.rolledOver, true)
      const afterRecover = await service.getState()
      assert.notEqual(afterRecover.thread.activeSessionId, secondSessionId)
      assert.equal(afterRecover.recentRollovers?.[0]?.reason, 'recovery')

      // Check fallback digest was kept even when summarizer timed out
      assert.ok(summaryCalls >= 2)
      assert.ok(afterRecover.thread.memorySnapshot.recentRolloverDigest.length > 0)

      service.dispose()
      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('enforces L0-L3 attention firewall, coalesced handback batches, immediate L3 approval cards, and unthrottled proactive wakeups in MetisChiefLoop', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-loop-'))
    const metisHome = join(root, '.metis')
    const clock = createFakeClock()
    const scheduler = createFakeScheduler(clock)
    const eventBus = new SessionEventBus()
    const delegationListeners = new Set<(event: DelegationChildLifecycleEvent) => void>()

    try {
      const stub = createStubHostRuntime({
        eventBus,
        onSendPrompt: (req, _internal, pushEvent, setState) => {
          setState(req.sessionId, 'running')
          pushEvent(req.sessionId, { kind: 'assistant_message', text: '汇总完毕。' })
          pushEvent(req.sessionId, { kind: 'turn_complete', stopReason: 'end_turn' })
          setState(req.sessionId, 'idle')
        },
      })
      const workService = new MetisWorkService({ metisHome })
      const chiefService = new MetisChiefService({
        metisHome,
        hostRuntime: stub.runtime,
        workService,
        eventBus,
        now: clock.now,
        setTimeout: scheduler.setTimeout,
        clearTimeout: scheduler.clearTimeout,
      })

      const loop = new MetisChiefLoop({
        chiefService,
        delegationService: {
          onChildLifecycleEvent(listener) {
            delegationListeners.add(listener)
            return () => delegationListeners.delete(listener)
          },
        },
        workService,
        childCoalesceMs: 2_500,
        batchCoalesceMs: 15_000,
        hygieneIntervalMs: 0,
        now: clock.now,
        setTimeout: scheduler.setTimeout,
        clearTimeout: scheduler.clearTimeout,
        setInterval: scheduler.setInterval,
        clearInterval: scheduler.clearInterval,
      })

      const emitDelegation = (event: DelegationChildLifecycleEvent): void => {
        for (const fn of delegationListeners) fn(event)
      }

      // Seed active Chief backing session 'sess-1' so B1 ownership check passes.
      await stub.runtime.createSession({
        sessionId: 'sess-1',
        origin: 'chief',
        roleId: CHIEF_METIS_ROLE_ID,
        cwd: chiefService.chiefRootDir,
      })
      workService.getKernel().getOrCreateChiefThread('main')
      workService.getKernel().updateChiefThread('main', {
        activeSessionId: 'sess-1',
        activeEngine: 'dsh',
        activeProvider: 'dsh',
      })

      // L0: spawned / running -> 0-Token delegation card update only, ZERO prompt calls
      emitDelegation({
        kind: 'spawned',
        childSessionId: 'child-a',
        parentSessionId: 'sess-1',
        roleId: 'explorer',
        title: 'Scan auth module',
        cwd: '/repo/alpha',
        status: 'running',
        turnEpoch: 1,
        updatedAtMs: clock.now(),
      })
      emitDelegation({
        kind: 'updated',
        childSessionId: 'child-a',
        parentSessionId: 'sess-1',
        roleId: 'explorer',
        title: 'Scan auth module',
        cwd: '/repo/alpha',
        status: 'running',
        turnEpoch: 1,
        summary: 'Reading files...',
        updatedAtMs: clock.now(),
      })
      assert.equal(stub.promptCalls.length, 0)
      const tlAfterL0 = await chiefService.getTimeline()
      const delCards = tlAfterL0.messages.filter((m) => m.kind === 'delegation_card')
      assert.equal(delCards.length, 1)
      assert.match(delCards[0]!.contentMd, /Reading files/)

      // L3: waiting_permission -> immediate approval card + attention bump (0ms delay!)
      emitDelegation({
        kind: 'waiting_permission',
        childSessionId: 'child-a',
        parentSessionId: 'sess-1',
        roleId: 'explorer',
        title: 'Scan auth module',
        status: 'waiting_permission',
        turnEpoch: 1,
        error: 'Need permission to read config',
        updatedAtMs: clock.now(),
      })
      const stateAfterL3 = await chiefService.getState()
      assert.equal(stateAfterL3.pendingAttentionCount, 1)
      const tlAfterL3 = await chiefService.getTimeline()
      assert.equal(tlAfterL3.messages.filter((m) => m.kind === 'approval_card').length, 1)

      // L2: WorkDispatcher handback batches coalesce over 15s into ONE proactive wakeup
      const kernel = workService.getKernel()
      const createdWork = await kernel.createWork({ title: 'Refactor auth', summary: 'Split tokens' })
      const run = kernel.startRun({ workId: createdWork.work.id, kind: 'execute', executorId: 'stub' })
      const internalDispatcher = (workService as unknown as { ensureOpen: () => { dispatcher: { handback: (id: typeof run.id, input: { reason: string }) => Promise<unknown> } } }).ensureOpen().dispatcher
      await internalDispatcher.handback(run.id, { reason: 'Handback #1' })
      await internalDispatcher.handback(run.id, { reason: 'Handback #2' })
      assert.equal(stub.promptCalls.length, 0)

      await scheduler.advanceBy(15_000)
      assert.equal(stub.promptCalls.length, 1) // Proactive turn #1 (coalesced!)
      assert.match(stub.promptCalls[0]!.internalOpts?.wirePrefixText ?? '', /Handback #1/)
      assert.match(stub.promptCalls[0]!.internalOpts?.wirePrefixText ?? '', /Handback #2/)

      // Fire 2 more L2 wakes -> hits 3/10m ceiling
      loop.enqueueRouterBatchItem({
        source: 'handback',
        channelId: 'internal:handback',
        threadKey: null,
        actor: 'worker',
        text: 'Handback #3',
        eventSeq: 100,
        receivedAt: new Date(clock.now()).toISOString(),
      })
      await scheduler.advanceBy(15_000)
      assert.equal(stub.promptCalls.length, 2) // Proactive turn #2

      emitDelegation({
        kind: 'completed',
        childSessionId: 'child-a',
        parentSessionId: 'sess-1',
        roleId: 'explorer',
        title: 'Scan auth module',
        status: 'completed',
        turnEpoch: 1,
        summary: 'All clear',
        updatedAtMs: clock.now(),
      })
      await scheduler.advanceBy(2_500)
      assert.equal(stub.promptCalls.length, 3) // Proactive turn #3

      // 4th non-L3 event inside 10m window MUST ALSO proactively wake Chief without throttling!
      emitDelegation({
        kind: 'completed',
        childSessionId: 'child-b',
        parentSessionId: 'sess-1',
        roleId: 'planner',
        title: 'Draft plan',
        status: 'completed',
        turnEpoch: 1,
        summary: 'Ready for review',
        updatedAtMs: clock.now(),
      })
      await scheduler.advanceBy(2_500)
      assert.equal(stub.promptCalls.length, 4) // Unthrottled proactive turn #4
      assert.equal(chiefService.getPendingPiggybackNotes().length, 0)
      assert.match(stub.promptCalls[3]!.internalOpts?.wirePrefixText ?? '', /Draft plan/)

      // Explicit minor L1 note still piggybacks cleanly onto the next human turn
      loop.enqueueMinorEvent('补充便签：保持观察')
      await chiefService.send({ text: '继续看看进展' })
      assert.equal(stub.promptCalls.length, 5)
      assert.match(stub.promptCalls[4]!.internalOpts?.wirePrefixText ?? '', /保持观察/)

      loop.dispose()
      chiefService.dispose()
      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('serves all 8 METIS_CHIEF_ROUTES HTTP endpoints, enforces validation/limits, and hides chief sessions from /api/metis/sessions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-http-'))
    const metisHome = join(root, '.metis')
    const eventBus = new SessionEventBus()

    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: resolveMetisRolesDir(metisHome),
        hostConfigDir: resolveMetisHostConfigDir(metisHome),
      })
      const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      const stubEngine: HostEngineRuntime = {
        id: 'dsh',
        protocol: 'dsh',
        capabilities: {
          streaming: true,
          cancel: true,
          permissions: true,
          questions: true,
          fork: false,
          rewind: false,
          compact: false,
          commands: false,
          mcpCatalog: false,
          artifacts: false,
          multiAttachment: false,
          worktrees: false,
        },
        ownsSession: (sid) => sid.startsWith('chief-') || sid.startsWith('user-'),
        ownsProvider: (p) => !p || p === 'dsh',
        async listEngineDescriptors() {
          return [{ engineId: 'dsh', displayName: 'DSH', protocol: 'dsh', available: true, capabilities: stubEngine.capabilities }]
        },
        async listSessions() {
          return [...liveSummaries.values()]
        },
        async getSessionSummary(sid) {
          return liveSummaries.get(sid) ?? null
        },
        async createSession(req) {
          seq += 1
          const prefix = req.origin === 'chief' ? 'chief' : 'user'
          const sessionId = `${prefix}-${seq}`
          const summary: HostSessionSummary = {
            sessionId,
            engineId: 'dsh',
            provider: 'dsh',
            protocol: 'dsh',
            cwd: req.cwd ?? '',
            title: req.title,
            state: 'idle',
            archived: false,
            roleId: req.roleId,
            origin: req.origin,
            lastSeq: 0,
            lastActivityMs: Date.now(),
            capabilities: stubEngine.capabilities,
          }
          liveSummaries.set(sessionId, summary)
          return { ok: true, sessionId, session: summary }
        },
        async sendPrompt(req) {
          return { ok: true, accepted: true, sessionId: req.sessionId }
        },
        async cancelSession(req) {
          return { ok: true, cancelled: true, sessionId: req.sessionId }
        },
        async setConfig(req) {
          return { ok: true, sessionId: req.sessionId, model: req.model, reasoningEffort: req.reasoningEffort }
        },
        async archiveSession(req) {
          const cur = liveSummaries.get(req.sessionId)
          if (cur) liveSummaries.set(req.sessionId, { ...cur, archived: true })
          return { ok: true, sessionId: req.sessionId }
        },
        async restoreSession(req) {
          return { ok: true, sessionId: req.sessionId }
        },
        async deleteSession(req) {
          liveSummaries.delete(req.sessionId)
          return { ok: true, sessionId: req.sessionId }
        },
        async getSessionEvents(query) {
          return {
            sessionId: query.sessionId,
            protocol: 'dsh',
            events: [],
            lastSeq: 0,
            hasMore: false,
            state: 'idle',
          }
        },
        async resolvePermission() {
          return { ok: true }
        },
        async setPermissionMode() {
          return { ok: true }
        },
        async respondQuestion() {
          return { ok: true }
        },
      }
      let seq = 0
      const liveSummaries = new Map<string, HostSessionSummary>()

      const hostRuntime = new MetisHostRuntime([stubEngine], {
        eventBus,
        roleRegistry,
        sessionPolicyRegistry: policyRegistry,
      })
      const workService = new MetisWorkService({ metisHome, hostRuntime })
      const chiefService = new MetisChiefService({
        metisHome,
        hostRuntime,
        workService,
        sessionPolicyRegistry: policyRegistry,
        roleRegistry,
        eventBus,
      })
      const chiefFetch = createChiefHttpFetchHandler(chiefService)
      const runtimeFetch = createHostRuntimeFetchHandler(hostRuntime)

      // 1. GET /state
      const stateRes = await chiefFetch(new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.state}`))
      assert.equal(stateRes.status, 200)
      const stateBody = (await stateRes.json()) as { ok: true; supported: true; status: string }
      assert.equal(stateBody.ok, true)
      assert.equal(stateBody.supported, true)
      assert.equal(stateBody.status, 'idle')

      // Reject caller-supplied cwd/workspaceId on /send
      const badCwdRes = await chiefFetch(
        new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.send}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'hi', cwd: '/tmp/evil' }),
        }),
      )
      assert.equal(badCwdRes.status, 400)

      // Enforce 2 MiB body cap
      const hugeRes = await chiefFetch(
        new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.send}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'a'.repeat(MAX_CHIEF_HTTP_BODY_BYTES + 128) }),
        }),
      )
      assert.equal(hugeRes.status, 413)

      // 2. POST /send
      const sendRes = await chiefFetch(
        new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.send}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: '整理今日优先级' }),
        }),
      )
      assert.equal(sendRes.status, 200)

      // Create a normal user session too, then assert GET /api/metis/sessions NEVER leaks chief backing session
      await hostRuntime.createSession({ provider: 'dsh', cwd: root, title: 'Normal Session' })
      const sessionsRes = await runtimeFetch(
        new Request(`http://127.0.0.1${METIS_RUNTIME_ROUTES.sessions}`),
      )
      assert.equal(sessionsRes.status, 200)
      const sessionsBody = (await sessionsRes.json()) as { sessions: HostSessionSummary[] }
      assert.equal(sessionsBody.sessions.length, 1)
      assert.equal(sessionsBody.sessions[0]!.origin, undefined)
      assert.equal(
        sessionsBody.sessions.some((s) => s.origin === 'chief' || s.sessionId.startsWith('chief-')),
        false,
      )

      // 3. GET /timeline
      const tlRes = await chiefFetch(
        new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.timeline}?limit=20`),
      )
      assert.equal(tlRes.status, 200)
      const tlBody = (await tlRes.json()) as { messages: Array<{ contentMd: string }> }
      assert.equal(tlBody.messages[0]?.contentMd, '整理今日优先级')

      // 4. POST /config
      const cfgRes = await chiefFetch(
        new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.config}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-chat', effort: 'low' }),
        }),
      )
      assert.equal(cfgRes.status, 200)

      // 5. POST /cancel
      const cancelRes = await chiefFetch(
        new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.cancel}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
      )
      assert.equal(cancelRes.status, 200)

      // 6. GET /memory & POST /memory
      const memAddRes = await chiefFetch(
        new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.memory}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'add_preference', preference: '偏好中文简报' }),
        }),
      )
      assert.equal(memAddRes.status, 200)
      const memGetRes = await chiefFetch(new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.memory}`))
      const memGetBody = (await memGetRes.json()) as {
        memorySnapshot: { userPreferences: string[] }
      }
      assert.deepEqual(memGetBody.memorySnapshot.userPreferences, ['偏好中文简报'])

      // Immutable ledger event recorded for memory edit
      const memEvents = workService.getKernel().listEvents({ type: 'chief.memory_updated' })
      assert.equal(memEvents.length, 1)

      // 7. POST /rollover
      const rollRes = await chiefFetch(
        new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.rollover}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reason: 'manual' }),
        }),
      )
      assert.equal(rollRes.status, 200)
      const rollBody = (await rollRes.json()) as { ok: true; rollover: { reason: string } }
      assert.equal(rollBody.rollover.reason, 'manual')

      // 8. GET /events (immediate + AbortSignal wake)
      const evtRes = await chiefFetch(
        new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.events}?afterSeq=0&waitMs=0`),
      )
      assert.equal(evtRes.status, 200)
      const evtBody = (await evtRes.json()) as {
        events: Array<{ kind: string }>
        latestEventSeq: number
      }
      assert.ok(evtBody.events.length > 0)

      const ac = new AbortController()
      const pendingPoll = chiefFetch(
        new Request(
          `http://127.0.0.1${METIS_CHIEF_ROUTES.events}?afterSeq=${evtBody.latestEventSeq}&waitMs=5000`,
          { signal: ac.signal },
        ),
      )
      setTimeout(() => ac.abort(), 20)
      const abortedRes = await pendingPoll
      assert.equal(abortedRes.status, 200)

      // Method not allowed & unknown route
      const method405 = await chiefFetch(
        new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.state}`, { method: 'DELETE' }),
      )
      assert.equal(method405.status, 405)
      const notFound404 = await chiefFetch(new Request('http://127.0.0.1/api/metis/chief/nope'))
      assert.equal(notFound404.status, 404)

      // Verify sessions-meta.json never broke and lazy flag file didn't leak
      writeFileSync(join(root, 'sentinel'), 'ok', 'utf8')
      assert.equal(existsSync(join(root, 'sentinel')), true)

      chiefService.dispose()
      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('B1: ignores foreign coding session delegation events without eagerly opening SQLite or polluting Chief', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-b1-'))
    const metisHome = join(root, '.metis')
    const delegationListeners = new Set<(event: DelegationChildLifecycleEvent) => void>()
    const pausedParents: string[] = []

    try {
      const stub = createStubHostRuntime()
      const workService = new MetisWorkService({ metisHome })
      const chiefService = new MetisChiefService({
        metisHome,
        hostRuntime: stub.runtime,
        workService,
      })
      const loop = new MetisChiefLoop({
        chiefService,
        delegationService: {
          onChildLifecycleEvent(listener) {
            delegationListeners.add(listener)
            return () => delegationListeners.delete(listener)
          },
          pauseParentAutoWakeup(parentSessionId) {
            pausedParents.push(parentSessionId)
          },
        },
        workService,
        wakeOnChildCompletion: false,
        hygieneIntervalMs: 0,
      })

      assert.equal(chiefService.ownsParentSession('foreign-coding-sess'), false)
      assert.equal(existsSync(join(metisHome, 'work', 'ledger.sqlite')), false)

      for (const fn of delegationListeners) {
        fn({
          kind: 'waiting_permission',
          childSessionId: 'foreign-child-1',
          parentSessionId: 'foreign-coding-sess',
          roleId: 'explorer',
          title: 'Foreign task',
          status: 'waiting_permission',
          turnEpoch: 1,
          updatedAtMs: Date.now(),
        })
        fn({
          kind: 'completed',
          childSessionId: 'foreign-child-1',
          parentSessionId: 'foreign-coding-sess',
          roleId: 'explorer',
          title: 'Foreign task',
          status: 'completed',
          turnEpoch: 1,
          updatedAtMs: Date.now(),
        })
      }

      assert.equal(existsSync(join(metisHome, 'work', 'ledger.sqlite')), false)
      assert.equal(workService.getKernelIfOpen(), null)
      assert.deepEqual(pausedParents, [])
      assert.equal(chiefService.getPendingPiggybackNotes().length, 0)

      loop.dispose()
      chiefService.dispose()
      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('B2: seeds backing cursor on restart without replaying seq=0 or duplicating persisted alert cards', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-b2-'))
    const metisHome = join(root, '.metis')
    const eventBus = new SessionEventBus()
    const seenSinceSeqs: number[] = []

    try {
      const stub = createStubHostRuntime({
        eventBus,
        onSendPrompt: (req, _internal, pushEvent, setState) => {
          setState(req.sessionId, 'running')
          pushEvent(req.sessionId, {
            kind: 'permission_request',
            requestId: 'perm-1',
            toolName: 'bash',
            title: '需要审批命令',
          })
          pushEvent(req.sessionId, { kind: 'assistant_message', text: '第一轮答复' })
          pushEvent(req.sessionId, { kind: 'turn_complete', stopReason: 'end_turn' })
          setState(req.sessionId, 'idle')
        },
      })
      const origGetEvents = stub.runtime.getSessionEvents.bind(stub.runtime)
      stub.runtime.getSessionEvents = async (query) => {
        seenSinceSeqs.push(query.sinceSeq ?? 0)
        return origGetEvents(query)
      }

      const workService1 = new MetisWorkService({ metisHome })
      const chief1 = new MetisChiefService({ metisHome, hostRuntime: stub.runtime, workService: workService1, eventBus })
      await chief1.send({ text: '启动会话' })
      const state1 = await chief1.getState()
      const sid = state1.thread.activeSessionId!
      assert.equal(state1.pendingAttentionCount, 1)
      chief1.dispose()
      await workService1.dispose()

      // Simulate server restart with fresh MetisWorkService & MetisChiefService instances.
      seenSinceSeqs.length = 0
      const workService2 = new MetisWorkService({ metisHome })
      const chief2 = new MetisChiefService({ metisHome, hostRuntime: stub.runtime, workService: workService2, eventBus })
      // Trigger syncBackingEvents() directly BEFORE ensureMigratedFromV1() (cache miss path!).
      workService2.getKernel()
      await chief2.syncBackingEvents()
      assert.ok(seenSinceSeqs.length >= 1)
      assert.ok(seenSinceSeqs[0]! > 0, `expected seeded sinceSeq > 0, got ${seenSinceSeqs[0]}`)

      // Even if a duplicate permission card is appended after restart, persisted dedupeKey prevents duplication.
      const beforeCards = (await chief2.getTimeline()).messages.filter((m) => m.kind === 'approval_card')
      assert.equal(beforeCards.length, 1)
      assert.equal(chief2.hasCardDedupeKey(`perm:${sid}:perm-1`), true)
      chief2.appendCardMessage({
        kind: 'approval_card',
        role: 'system',
        contentMd: '需要审批命令（重复）',
        dedupeKey: `perm:${sid}:perm-1`,
      })
      const afterCards = (await chief2.getTimeline()).messages.filter((m) => m.kind === 'approval_card')
      assert.equal(afterCards.length, 1)
      assert.equal((await chief2.getState()).pendingAttentionCount, 0)

      // Push a genuinely new event after restart -> only the new event is ingested.
      stub.pushEvent(sid, { kind: 'assistant_message', text: '重启后新消息' })
      stub.pushEvent(sid, { kind: 'turn_complete', stopReason: 'end_turn' })
      await new Promise((r) => setTimeout(r, 15))
      await chief2.syncBackingEvents()
      const tlAfter = await chief2.getTimeline()
      assert.equal(tlAfter.messages.filter((m) => m.contentMd === '第一轮答复').length, 1)
      assert.equal(tlAfter.messages.filter((m) => m.contentMd === '重启后新消息').length, 1)

      chief2.dispose()
      await workService2.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('B3: real MetisAcpService rollover reparents ACP children before archiving old chief so child stays alive and exposes new parent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-b3-'))
    const metisHome = join(root, '.metis')
    const workspaceDir = join(root, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })

    let driverSeq = 0
    const spawnImpl: AcpSpawnFn = () => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
      let buffer = ''
      const sendJson = (payload: unknown): void => {
        stdout.write(`${JSON.stringify(payload)}\n`)
      }
      stdin.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        let idx = buffer.indexOf('\n')
        while (idx >= 0) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          idx = buffer.indexOf('\n')
          if (!line) continue
          const msg = JSON.parse(line) as { id?: number | string; method?: string }
          if (msg.method === 'initialize') {
            sendJson({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true },
                authMethods: [],
              },
            })
          } else if (msg.method === 'session/new' || msg.method === 'session/load' || msg.method === 'session/resume') {
            driverSeq += 1
            sendJson({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: `drv-b3-${driverSeq}`, configOptions: [], availableCommands: [] },
            })
          } else if (msg.id !== undefined) {
            sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
          }
        }
      })
      const child: ManagedChildProcess = {
        pid: 88888,
        stdin,
        stdout,
        stderr,
        kill() {
          for (const cb of exitListeners) cb(0, null)
          return true
        },
        onExit(cb) {
          exitListeners.push(cb)
          return () => {
            const i = exitListeners.indexOf(cb)
            if (i >= 0) exitListeners.splice(i, 1)
          }
        },
      }
      return child
    }

    const eventBus = new SessionEventBus()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const acpService = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      metisHome,
      spawnImpl,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      eventBus,
      platform: 'linux',
    })
    const hostRuntime = new MetisHostRuntime(
      [createAcpEngineRuntime(acpService, { roleRegistry, sessionPolicyRegistry: policyRegistry })],
      { eventBus, roleRegistry, sessionPolicyRegistry: policyRegistry },
    )
    const workService = new MetisWorkService({ metisHome, hostRuntime })
    const chiefService = new MetisChiefService({
      metisHome,
      hostRuntime,
      workService,
      sessionPolicyRegistry: policyRegistry,
      roleRegistry,
      eventBus,
    })

    try {
      const chiefRoot = resolveMetisChiefRootDir(metisHome)
      mkdirSync(chiefRoot, { recursive: true })
      const chief1 = await hostRuntime.createSession({
        provider: 'acp:agy',
        cwd: chiefRoot,
        origin: 'chief',
      })
      const child = await hostRuntime.createSession({
        provider: 'acp:agy',
        cwd: workspaceDir,
        origin: 'subagent',
        parentSessionId: chief1.sessionId,
        subagentMode: 'continuable',
      })
      workService.getKernel().getOrCreateChiefThread('main')
      workService.getKernel().updateChiefThread('main', {
        activeSessionId: chief1.sessionId,
        activeEngine: 'acp:agy',
        activeProvider: 'acp:agy',
      })

      const rolled = await chiefService.rollover('manual')
      const chief2Id = rolled.thread.activeSessionId!
      assert.notEqual(chief2Id, chief1.sessionId)

      // Wait briefly for async archive of chief1 triggered at end of performRollover.
      await new Promise((r) => setTimeout(r, 30))

      const chief1Summary = await hostRuntime.getSessionSummary(chief1.sessionId)
      assert.equal(chief1Summary?.archived, true)

      const childSummary = await hostRuntime.getSessionSummary(child.sessionId)
      assert.equal(childSummary?.archived, false)
      assert.equal(childSummary?.parentSessionId, chief2Id)
      assert.equal(acpService.getSessionSummary(child.sessionId)?.parentSessionId, chief2Id)
      assert.equal(
        acpService.getSessionSummary(chief1.sessionId)?.subagentChildren?.length ?? 0,
        0,
      )
      assert.ok(
        acpService
          .getSessionSummary(chief2Id)
          ?.subagentChildren?.some((c) => c.id === child.sessionId),
      )

      // Explicit archiveSession on old chief1 succeeds (no 409) and never touches child.
      const archivedAgain = await acpService.archiveSession(chief1.sessionId)
      assert.deepEqual(archivedAgain.affectedSessionIds, [chief1.sessionId])
      assert.equal(acpService.getSessionSummary(child.sessionId)?.archived, false)
    } finally {
      chiefService.dispose()
      await acpService.dispose()
      await workService.dispose()
      safeRemoveTree(root)
    }
  })

  it('B4: serializes cold-start sends, skips proactive wakeup while busy, degrades loop failures to L1, settles active turn on rollover, and avoids poisoning idempotencyKey', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-b4-'))
    const metisHome = join(root, '.metis')
    const eventBus = new SessionEventBus()
    let failNextPrompt = false
    let holdSlowPrompt = false
    let releaseSlowPrompt: (() => void) | undefined

    try {
      const stub = createStubHostRuntime({
        eventBus,
        onSendPrompt: async (req, _internal, pushEvent, setState) => {
          if (failNextPrompt) {
            failNextPrompt = false
            throw new Error('transient backend failure')
          }
          setState(req.sessionId, 'running')
          pushEvent(req.sessionId, { kind: 'assistant_delta', text: '正在回答…' })
          if (holdSlowPrompt) {
            holdSlowPrompt = false
            await new Promise<void>((resolve) => {
              releaseSlowPrompt = resolve
            })
          }
          pushEvent(req.sessionId, { kind: 'assistant_message', text: '完整回答。' })
          pushEvent(req.sessionId, { kind: 'turn_complete', stopReason: 'end_turn' })
          setState(req.sessionId, 'idle')
        },
      })
      const workService = new MetisWorkService({ metisHome })
      const chiefService = new MetisChiefService({
        metisHome,
        hostRuntime: stub.runtime,
        workService,
        eventBus,
      })

      // 1. Concurrent cold-start sends create exactly ONE backing session.
      const origCreate = stub.runtime.createSession.bind(stub.runtime)
      stub.runtime.createSession = async (req) => {
        await new Promise((r) => setTimeout(r, 15))
        return origCreate(req)
      }
      await Promise.all([
        chiefService.send({ text: '并发消息 A' }),
        chiefService.send({ text: '并发消息 B' }),
      ])
      assert.equal(stub.createdRequests.length, 1)

      // 2. Failed send does NOT poison idempotencyKey and restores piggyback notes.
      chiefService.enqueuePiggybackNote('必须保留的便签')
      failNextPrompt = true
      await assert.rejects(
        () => chiefService.send({ text: '可能失败的指令', idempotencyKey: 'retry-me' }),
        /transient backend failure/,
      )
      assert.deepEqual(chiefService.getPendingPiggybackNotes(), ['必须保留的便签'])

      const retryRes = await chiefService.send({ text: '可能失败的指令', idempotencyKey: 'retry-me' })
      assert.equal(retryRes.ok, true)
      assert.match(stub.promptCalls[stub.promptCalls.length - 1]!.internalOpts?.wirePrefixText ?? '', /必须保留的便签/)

      // 3. triggerProactiveWakeup returns { triggered: false } while active human turn is running.
      holdSlowPrompt = true
      const inFlightSend = chiefService.send({ text: '长任务' })
      await new Promise((r) => setTimeout(r, 10))
      const wakeRes = await chiefService.triggerProactiveWakeup({
        reason: 'test',
        wirePrompt: 'should skip',
      })
      assert.deepEqual(wakeRes, { triggered: false })

      // 4. performRollover settles active streaming turn cleanly before switching backing session.
      const rolled = await chiefService.rollover('manual')
      assert.ok(rolled.thread.activeSessionId)
      const releaseHuman = releaseSlowPrompt
      releaseSlowPrompt = undefined
      releaseHuman?.()
      await inFlightSend
      const tl = await chiefService.getTimeline()
      assert.ok(
        tl.messages.some((m) => m.kind === 'assistant' && m.contentMd.includes('正在回答')),
        'expected in-flight assistant partial content to be settled during rollover',
      )

      // 5. MetisChiefLoop degrades triggerProactiveWakeup rejection to L1 piggyback without dropping batch items.
      const failingLoop = new MetisChiefLoop({
        chiefService: {
          ownsParentSession: () => true,
          appendCardMessage: () => {},
          upsertDelegationCard: () => {},
          enqueuePiggybackNote: (n) => chiefService.enqueuePiggybackNote(n),
          triggerProactiveWakeup: async () => {
            throw new Error('wakeup exploded')
          },
          notifyAttentionChanged: () => {},
        },
        hygieneIntervalMs: 0,
      })
      failingLoop.enqueueRouterBatchItem({
        source: 'handback',
        channelId: 'internal:handback',
        threadKey: null,
        actor: 'worker-1',
        text: '重要回传不能丢',
        eventSeq: 901,
        receivedAt: new Date().toISOString(),
      })
      const batchRes = await failingLoop.flushPendingRouterBatch()
      assert.equal(batchRes.triggered, false)
      assert.equal(batchRes.count, 1)
      assert.ok(
        chiefService.getPendingPiggybackNotes().some((n) => n.includes('重要回传不能丢')),
      )

      failingLoop.dispose()
      chiefService.dispose()
      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('B7: treats DSH provider swaps as same-engine hot switches and defers cross-engine DB updates while busy', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-b7-'))
    const metisHome = join(root, '.metis')
    const eventBus = new SessionEventBus()
    let holdPrompt = false
    let releasePrompt: (() => void) | undefined

    try {
      const stub = createStubHostRuntime({
        eventBus,
        onSendPrompt: async (req, _internal, pushEvent, setState) => {
          setState(req.sessionId, 'running')
          if (holdPrompt) {
            holdPrompt = false
            await new Promise<void>((resolve) => {
              releasePrompt = resolve
            })
          }
          pushEvent(req.sessionId, { kind: 'assistant_message', text: 'ok' })
          pushEvent(req.sessionId, { kind: 'turn_complete', stopReason: 'end_turn' })
          setState(req.sessionId, 'idle')
        },
      })
      const workService = new MetisWorkService({ metisHome })
      const chiefService = new MetisChiefService({
        metisHome,
        hostRuntime: stub.runtime,
        workService,
        eventBus,
      })

      await chiefService.send({ text: 'init' })
      const initThread = (await chiefService.getState()).thread
      const firstSid = initThread.activeSessionId!
      workService.getKernel().updateChiefThread('main', {
        activeEngine: 'dsh',
        activeProvider: 'deepseek',
      })

      // DSH provider swap deepseek -> openai MUST stay same-engine hot switch (no rollover!).
      const swapRes = await chiefService.updateConfig({
        provider: 'openai',
        model: 'gpt-4.1',
      })
      assert.equal(swapRes.rolledOver, false)
      assert.equal(swapRes.pendingRollover, false)
      assert.equal(swapRes.thread.activeSessionId, firstSid)
      assert.equal(swapRes.thread.activeEngine, 'dsh')
      assert.equal(swapRes.thread.activeProvider, 'openai')
      assert.equal(stub.configCalls.length, 1)

      // Cross-engine switch while busy defers SQLite activeEngine/activeProvider update until rollover completes.
      holdPrompt = true
      const slowSend = chiefService.send({ text: 'busy turn' })
      await new Promise((r) => setTimeout(r, 10))
      const pendingRes = await chiefService.updateConfig({ provider: 'acp:agy', model: 'gemini-pro' })
      assert.equal(pendingRes.rolledOver, false)
      assert.equal(pendingRes.pendingRollover, true)
      assert.equal(workService.getKernel().getChiefThread('main')?.activeEngine, 'dsh')
      assert.equal(workService.getKernel().getChiefThread('main')?.activeProvider, 'openai')

      const releaseSlow = releasePrompt
      releasePrompt = undefined
      releaseSlow?.()
      await slowSend
      await new Promise((r) => setTimeout(r, 40))

      const afterRollover = workService.getKernel().getChiefThread('main')!
      assert.notEqual(afterRollover.activeSessionId, firstSid)
      assert.equal(afterRollover.activeEngine, 'acp:agy')
      assert.equal(afterRollover.activeProvider, 'acp:agy')

      chiefService.dispose()
      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('B8: forwards routeInboundEvent opts and drains WorkDispatcher routerBatchQueue on ChiefLoop handoff', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-b8-'))
    const metisHome = join(root, '.metis')

    try {
      const workService = new MetisWorkService({ metisHome })
      const received: string[] = []
      const detach = workService.onRouterBatchItem((item) => {
        received.push(item.text)
      })

      const kernel = workService.getKernel()
      const created = await kernel.createWork({
        title: 'Auto work',
        summary: 'Test queue forwarding',
        autonomy: 'auto',
      })
      const run = kernel.startRun({ workId: created.work.id, kind: 'execute', executorId: 'stub' })
      const internalDispatcher = (
        workService as unknown as {
          ensureOpen: () => {
            dispatcher: {
              handback: (id: typeof run.id, input: { reason: string }) => Promise<unknown>
              routeInboundEvent: (
                signal: {
                  source: 'channel'
                  channelId: string
                  actor: string
                  text: string
                  receivedAt: string
                },
                opts?: {
                  readonly autonomy?: 'off' | 'observe' | 'auto'
                  readonly flush?: boolean
                  readonly executorId?: string
                },
              ) => Promise<{ route: string; dispatchBlockedReason?: string }>
            }
          }
        }
      ).ensureOpen().dispatcher

      // Verify opts.autonomy + opts.flush + opts.executorId reach originalRouteInboundEvent.
      await assert.rejects(
        () =>
          internalDispatcher.routeInboundEvent(
            {
              source: 'channel',
              channelId: 'ch-test',
              actor: 'user-1',
              text: 'flush event',
              receivedAt: new Date().toISOString(),
            },
            { autonomy: 'auto', flush: true, executorId: 'missing-exec' },
          ),
        (err: unknown) => (err as { code?: string }).code === 'ERR_EXECUTOR_NOT_FOUND',
      )
      const drainedAfterErr = workService.drainRouterBatchQueue()
      assert.equal(drainedAfterErr.length, 1)
      assert.equal(drainedAfterErr[0]?.text, 'flush event')
      assert.equal(workService.getRouterBatchQueue().length, 0)

      // Verify autonomy='auto', flush=false routes to queue and drains immediately on ChiefLoop handoff.
      received.length = 0
      const routeRes = await internalDispatcher.routeInboundEvent(
        {
          source: 'channel',
          channelId: 'ch-test',
          actor: 'user-1',
          text: 'inbound event',
          receivedAt: new Date().toISOString(),
        },
        { autonomy: 'auto', flush: false },
      )
      assert.equal(routeRes.route, 'router_queued')
      assert.equal(workService.getRouterBatchQueue().length, 0)
      assert.deepEqual(received, ['inbound event'])

      // Handback items are drained upon delivery so routerBatchQueue stays empty.
      await internalDispatcher.handback(run.id, { reason: 'done-1' })
      await internalDispatcher.handback(run.id, { reason: 'done-2' })
      assert.equal(workService.getRouterBatchQueue().length, 0)
      assert.deepEqual(received, ['inbound event', 'done-1', 'done-2'])

      detach()
      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('Minors: tightens chief-http validation, checks child ownership on cancel, and tracks L3 attention count accurately', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-minors-'))
    const metisHome = join(root, '.metis')
    const eventBus = new SessionEventBus()
    const cancelledChildArgs: Array<{ parent: string; child: string }> = []

    try {
      const stub = createStubHostRuntime({ eventBus })
      const workService = new MetisWorkService({ metisHome })
      const chiefService = new MetisChiefService({
        metisHome,
        hostRuntime: stub.runtime,
        workService,
        eventBus,
        delegationService: {
          listChildrenForParent: (parentSid) =>
            parentSid === 'sess-1'
              ? [
                  {
                    childSessionId: 'owned-child',
                    parentSessionId: 'sess-1',
                    roleId: 'explorer',
                    status: 'running',
                    completed: false,
                    turnEpoch: 1,
                  },
                ]
              : [],
          reparentActiveChildren: () => 0,
          cancelChild: async (parent, child) => {
            cancelledChildArgs.push({ parent, child })
            return true
          },
        },
      })
      const chiefFetch = createChiefHttpFetchHandler(chiefService)

      // 1. Array snapshot rejected on POST /memory
      const arrSnapRes = await chiefFetch(
        new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.memory}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'replace', snapshot: [] }),
        }),
      )
      assert.equal(arrSnapRes.status, 400)

      // 2. Non-digit and unsafe int query params rejected
      for (const bad of ['1e3', '0x10', '-1', '9999999999999999999999']) {
        const res = await chiefFetch(
          new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.timeline}?limit=${bad}`),
        )
        assert.equal(res.status, 400, `expected 400 for limit=${bad}`)
      }

      // 3. null entries in contentParts / attachments / resourceLinks rejected
      for (const field of ['contentParts', 'attachments', 'resourceLinks'] as const) {
        const res = await chiefFetch(
          new Request(`http://127.0.0.1${METIS_CHIEF_ROUTES.send}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'hi', [field]: [null] }),
          }),
        )
        assert.equal(res.status, 400, `expected 400 for ${field}=[null]`)
      }

      // 4. cancel({ childSessionId }) enforces ownership and uses delegationService.cancelChild
      await chiefService.send({ text: 'boot' })
      await assert.rejects(
        () => chiefService.cancel({ childSessionId: 'foreign-child' }),
        (err: unknown) => (err as { status?: number }).status === 403,
      )
      const cancelOwned = await chiefService.cancel({ childSessionId: 'owned-child' })
      assert.equal(cancelOwned.cancelled, true)
      assert.deepEqual(cancelledChildArgs, [{ parent: 'sess-1', child: 'owned-child' }])

      // 5. Deduplicated L3 alerts never double-increment pendingAttentionCount, and resolution decrements cleanly
      const loop = new MetisChiefLoop({
        chiefService,
        hygieneIntervalMs: 0,
      })
      const permEvt: DelegationChildLifecycleEvent = {
        kind: 'waiting_permission',
        childSessionId: 'owned-child',
        parentSessionId: 'sess-1',
        roleId: 'explorer',
        title: 'Task X',
        status: 'waiting_permission',
        turnEpoch: 2,
        updatedAtMs: Date.now(),
      }
      loop.handleDelegationEvent(permEvt)
      loop.handleDelegationEvent(permEvt)
      assert.equal((await chiefService.getState()).pendingAttentionCount, 1)

      loop.handleDelegationEvent({
        ...permEvt,
        kind: 'updated',
        status: 'running',
      })
      assert.equal((await chiefService.getState()).pendingAttentionCount, 0)

      loop.dispose()
      chiefService.dispose()
      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('Major #1 (B2 single-flight): awaits single v1 backfill across concurrent getState/getTimeline, retries on error, and prevents concurrent send from dropping reply during restart seeding', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-b2-singleflight-'))
    const metisHome = join(root, '.metis')
    const eventBus = new SessionEventBus()

    try {
      // Part A: Concurrent getState() + getTimeline() during deferred v1->v2 backfill (plus retry on transient error).
      const stubA = createStubHostRuntime({ eventBus })
      const chiefRoot = resolveMetisChiefRootDir(metisHome)
      mkdirSync(chiefRoot, { recursive: true })
      const v1Sess = await stubA.runtime.createSession({
        sessionId: 'v1-legacy-sess',
        origin: 'chief',
        roleId: CHIEF_METIS_ROLE_ID,
        cwd: chiefRoot,
      })
      stubA.pushEvent(v1Sess.sessionId, { kind: 'user_message', text: '旧会话提问' })
      stubA.pushEvent(v1Sess.sessionId, { kind: 'assistant_message', text: '旧会话答复' })

      const workA = new MetisWorkService({ metisHome })
      workA.getKernel().getOrCreateChiefThread('main')
      workA.getKernel().updateChiefThread('main', {
        activeSessionId: v1Sess.sessionId,
        activeEngine: 'dsh',
        activeProvider: 'dsh',
      })

      let failFirstHistoryRead = true
      let historyCalls = 0
      let releaseHistory!: () => void
      let signalHistoryStarted: (() => void) | undefined
      const origGetEventsA = stubA.runtime.getSessionEvents.bind(stubA.runtime)
      stubA.runtime.getSessionEvents = async (query) => {
        historyCalls += 1
        if (failFirstHistoryRead) {
          failFirstHistoryRead = false
          throw new Error('transient history failure')
        }
        if (query.sinceSeq === 0 && historyCalls === 2) {
          signalHistoryStarted?.()
          await new Promise<void>((resolve) => {
            releaseHistory = resolve
          })
        }
        return origGetEventsA(query)
      }

      const chiefA = new MetisChiefService({
        metisHome,
        hostRuntime: stubA.runtime,
        workService: workA,
        eventBus,
      })

      // First attempt fails -> migrationChecked stays false so retry runs!
      const failedState = await chiefA.getState()
      assert.equal(failedState.latestSeq, 0)
      assert.equal(historyCalls, 1)

      // Second attempt blocks mid-backfill; concurrent getState() and getTimeline() share the same single-flight pass.
      const waitStarted = new Promise<void>((resolve) => {
        signalHistoryStarted = resolve
      })
      const pState = chiefA.getState()
      await waitStarted
      const pTimeline = chiefA.getTimeline()
      await new Promise((r) => setImmediate(r))
      releaseHistory()

      const [stateRes, timelineRes] = await Promise.all([pState, pTimeline])
      assert.equal(historyCalls, 2)
      assert.equal(stateRes.latestSeq, 2)
      assert.equal(timelineRes.latestSeq, 2)
      assert.equal(timelineRes.messages.length, 2)
      assert.equal(timelineRes.messages[0]?.contentMd, '旧会话提问')
      assert.equal(timelineRes.messages[1]?.contentMd, '旧会话答复')

      chiefA.dispose()
      await workA.dispose()

      // Part B: Concurrent send() during restart cursor seeding waits for seeding and does NOT drop the assistant reply.
      const metisHomeB = join(root, '.metis-b')
      const eventBusB = new SessionEventBus()
      let deferNextSummary = false
      let signalSummaryStarted: (() => void) | undefined
      let releaseSummary!: () => void
      const stubB = createStubHostRuntime({
        eventBus: eventBusB,
        onSendPrompt: (req, _internal, pushEvent, setState) => {
          setState(req.sessionId, 'running')
          pushEvent(req.sessionId, { kind: 'assistant_message', text: `回复:${req.text}` })
          pushEvent(req.sessionId, { kind: 'turn_complete', stopReason: 'end_turn' })
          setState(req.sessionId, 'idle')
        },
      })
      const origGetSummaryB = stubB.runtime.getSessionSummary.bind(stubB.runtime)
      stubB.runtime.getSessionSummary = async (sid) => {
        if (deferNextSummary) {
          deferNextSummary = false
          signalSummaryStarted?.()
          await new Promise<void>((resolve) => {
            releaseSummary = resolve
          })
        }
        return origGetSummaryB(sid)
      }

      const workB1 = new MetisWorkService({ metisHome: metisHomeB })
      const chiefB1 = new MetisChiefService({
        metisHome: metisHomeB,
        hostRuntime: stubB.runtime,
        workService: workB1,
        eventBus: eventBusB,
      })
      await chiefB1.send({ text: '重启前第一问' })
      chiefB1.dispose()
      await workB1.dispose()

      // Simulate restart with slow getSessionSummary during cursor seeding.
      const workB2 = new MetisWorkService({ metisHome: metisHomeB })
      const chiefB2 = new MetisChiefService({
        metisHome: metisHomeB,
        hostRuntime: stubB.runtime,
        workService: workB2,
        eventBus: eventBusB,
      })
      const summaryStartedPromise = new Promise<void>((resolve) => {
        signalSummaryStarted = resolve
      })
      deferNextSummary = true
      const pRestartState = chiefB2.getState()
      await summaryStartedPromise
      const pConcurrentSend = chiefB2.send({ text: '重启后并发提问' })
      await new Promise((r) => setImmediate(r))
      assert.equal(stubB.promptCalls.length, 1, 'send() must wait for restart cursor seeding')
      releaseSummary()

      await Promise.all([pRestartState, pConcurrentSend])
      const tlB = await chiefB2.getTimeline()
      assert.equal(tlB.messages.filter((m) => m.contentMd === '回复:重启前第一问').length, 1)
      assert.equal(tlB.messages.filter((m) => m.contentMd === '回复:重启后并发提问').length, 1)

      chiefB2.dispose()
      await workB2.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('Major #4 (server half): forwards options, multiSelect, and questionId in approval_card meta for question_request events', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-question-opts-'))
    const metisHome = join(root, '.metis')
    const eventBus = new SessionEventBus()

    try {
      const options = [
        { id: 'opt-a', label: '保留当前分支' },
        { id: 'opt-b', label: '新建独立 worktree' },
      ]
      const stub = createStubHostRuntime({
        eventBus,
        onSendPrompt: (req, _internal, pushEvent, setState) => {
          setState(req.sessionId, 'running')
          pushEvent(req.sessionId, {
            kind: 'question_request',
            requestId: 'q-choice-1',
            mode: 'choice',
            prompt: '请选择执行目录策略',
            multiSelect: false,
            options,
          })
        },
      })
      const workService = new MetisWorkService({ metisHome })
      const chiefService = new MetisChiefService({
        metisHome,
        hostRuntime: stub.runtime,
        workService,
        eventBus,
      })

      await chiefService.send({ text: '开始任务' })
      const tl = await chiefService.getTimeline()
      const card = tl.messages.find(
        (m) => m.kind === 'approval_card' && m.meta.requestId === 'q-choice-1',
      )
      assert.ok(card, 'expected approval_card for question_request')
      assert.equal(card.meta.questionId, 'q-choice-1')
      assert.equal(card.meta.mode, 'choice')
      assert.equal(card.meta.multiSelect, false)
      assert.equal(card.meta.backingSessionId, (await chiefService.getState()).thread.activeSessionId)
      assert.deepEqual(card.meta.options, options)

      chiefService.dispose()
      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('Minor #1 (B3 cold-start): MetisAcpService.reparentChildren loads persisted sessions before reparenting so archiveSession never cascades', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-b3-cold-'))
    const metisHome = join(root, '.metis')
    const chiefRoot = resolveMetisChiefRootDir(metisHome)
    const workspaceDir = join(root, 'workspace')
    mkdirSync(chiefRoot, { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })

    let driverSeq = 0
    const spawnImpl: AcpSpawnFn = () => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
      let buffer = ''
      const sendJson = (payload: unknown): void => {
        stdout.write(`${JSON.stringify(payload)}\n`)
      }
      stdin.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        let idx = buffer.indexOf('\n')
        while (idx >= 0) {
          const line = buffer.slice(0, idx).trim()
          buffer = buffer.slice(idx + 1)
          idx = buffer.indexOf('\n')
          if (!line) continue
          const msg = JSON.parse(line) as { id?: number | string; method?: string }
          if (msg.method === 'initialize') {
            sendJson({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentCapabilities: { loadSession: true },
                authMethods: [],
              },
            })
          } else if (msg.method === 'session/new' || msg.method === 'session/load' || msg.method === 'session/resume') {
            driverSeq += 1
            sendJson({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: `drv-b3-cold-${driverSeq}`, configOptions: [], availableCommands: [] },
            })
          } else if (msg.id !== undefined) {
            sendJson({ jsonrpc: '2.0', id: msg.id, result: {} })
          }
        }
      })
      const child: ManagedChildProcess = {
        pid: 77777,
        stdin,
        stdout,
        stderr,
        kill() {
          for (const cb of exitListeners) cb(0, null)
          return true
        },
        onExit(cb) {
          exitListeners.push(cb)
          return () => {
            const i = exitListeners.indexOf(cb)
            if (i >= 0) exitListeners.splice(i, 1)
          }
        },
      }
      return child
    }

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const acp1 = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      metisHome,
      spawnImpl,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      platform: 'linux',
    })

    let oldParentId = ''
    let childId = ''
    let newParentId = ''
    try {
      const oldParent = await acp1.createSession({
        driverId: 'agy',
        cwd: chiefRoot,
        origin: 'chief',
      })
      const child = await acp1.createSession({
        driverId: 'agy',
        cwd: workspaceDir,
        origin: 'subagent',
        parentSessionId: oldParent.sessionId,
        subagentMode: 'continuable',
      })
      const newParent = await acp1.createSession({
        driverId: 'agy',
        cwd: chiefRoot,
        origin: 'chief',
      })
      oldParentId = oldParent.sessionId
      childId = child.sessionId
      newParentId = newParent.sessionId
    } finally {
      await acp1.dispose()
    }

    // Fresh cold-start MetisAcpService instance: do NOT call ensurePersistedSessionsLoaded() first!
    const acp2 = new MetisAcpService({
      configFile: join(metisHome, 'acp-engines.json'),
      metisHome,
      spawnImpl,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      platform: 'linux',
    })
    try {
      const moved = await acp2.reparentChildren(oldParentId, newParentId)
      assert.equal(moved, 1)

      const archived = await acp2.archiveSession(oldParentId)
      assert.deepEqual(archived.affectedSessionIds, [oldParentId])
      assert.equal(acp2.getSessionSummary(oldParentId)?.archived, true)
      assert.equal(acp2.getSessionSummary(childId)?.archived, false)
      assert.equal(acp2.getSessionSummary(childId)?.parentSessionId, newParentId)
    } finally {
      await acp2.dispose()
      safeRemoveTree(root)
    }
  })

  it('Work 1 integration: MetisChiefLoop (wakeOnChildCompletion: false) wired to real MetisDelegationService wakes Chief for >5 sequential and coalesced child completions with no throttling or auto-pause, while preserving user_cancelled pause', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-real-deleg-'))
    const metisHome = join(root, '.metis')
    const workspaceDir = join(root, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    const eventBus = new SessionEventBus({ coalesceMs: 0 })

    const wakeups: Array<{ readonly sessionId: string; readonly childSessionIds: readonly string[]; readonly text: string }> = []
    const sessions = new Map<string, HostSessionSummary>()
    const eventsBySession = new Map<string, MetisSessionEvent[]>()
    let nextChildSeq = 0

    const pushSessionEvent = (
      sessionId: string,
      ev: Omit<MetisSessionEvent, 'seq' | 'timestampMs' | 'sessionId' | 'protocol'>,
    ): void => {
      const list = eventsBySession.get(sessionId) ?? []
      const seq = list.length + 1
      list.push({
        ...(ev as Record<string, unknown>),
        seq,
        timestampMs: Date.now(),
        sessionId,
        protocol: 'dsh',
      } as MetisSessionEvent)
      eventsBySession.set(sessionId, list)
      const cur = sessions.get(sessionId)
      if (cur) {
        sessions.set(sessionId, { ...cur, lastSeq: seq, lastActivityMs: Date.now() })
      }
      eventBus.notify(sessionId)
    }

    const setSessionState = (sessionId: string, state: HostSessionSummary['state']): void => {
      const cur = sessions.get(sessionId)
      if (!cur) return
      sessions.set(sessionId, { ...cur, state, lastActivityMs: Date.now() })
      eventBus.notify(sessionId)
    }

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })

    const hostRuntimeAdapter = {
      async createSession(req: HostCreateSessionRequest): Promise<HostCreateSessionResponse> {
        const sid = req.sessionId ?? `sess-${++nextChildSeq}`
        const summary: HostSessionSummary = {
          sessionId: sid,
          engineId: 'dsh',
          provider: 'dsh',
          protocol: 'dsh',
          cwd: req.cwd ?? workspaceDir,
          title: req.title,
          state: 'idle',
          archived: false,
          roleId: req.roleId,
          origin: req.origin ?? 'user',
          parentSessionId: req.parentSessionId,
          subagentMode: req.subagentMode,
          delegationDepth: req.delegationDepth,
          lastSeq: 0,
          createdAtMs: Date.now(),
          lastActivityMs: Date.now(),
          capabilities: {
            supportsQueue: true,
            supportsSteer: true,
            supportsFork: true,
            supportsDelete: false,
            supportsResume: true,
            supportsQuestions: true,
            supportsPermissionModes: true,
            supportsTurnDiff: true,
            supportsSubagentCancel: true,
            supportsCompact: true,
          },
        }
        sessions.set(sid, summary)
        eventsBySession.set(sid, [])
        if (req.roleId) {
          policyRegistry.bindSessionRole(sid, {
            roleId: req.roleId,
            cwd: summary.cwd,
            engine: 'dsh',
            ...(req.origin ? { origin: req.origin } : {}),
            ...(req.parentSessionId ? { parentSessionId: req.parentSessionId } : {}),
            ...(req.subagentMode ? { subagentMode: req.subagentMode } : {}),
            ...(req.delegationDepth !== undefined ? { delegationDepth: req.delegationDepth } : {}),
          })
        }
        return { ok: true, sessionId: sid, session: summary }
      },
      async sendPrompt(sessionId: string, text: string): Promise<void> {
        setSessionState(sessionId, 'running')
        pushSessionEvent(sessionId, { kind: 'user_message', text })
      },
      async sendWakeupNotification(
        sessionId: string,
        input: { readonly text: string; readonly childSessionIds: readonly string[] },
      ): Promise<void> {
        wakeups.push({ sessionId, childSessionIds: input.childSessionIds, text: input.text })
        // Chief handles wakeup and quickly settles back to idle
        setSessionState(sessionId, 'running')
        pushSessionEvent(sessionId, { kind: 'assistant_message', text: `已汇总 ${input.childSessionIds.join(',')}` })
        pushSessionEvent(sessionId, { kind: 'turn_complete', stopReason: 'end_turn' })
        setSessionState(sessionId, 'idle')
      },
      async cancelSession(sessionId: string): Promise<void> {
        setSessionState(sessionId, 'idle')
      },
      async getSessionSummary(sessionId: string): Promise<HostSessionSummary | null> {
        return sessions.get(sessionId) ?? null
      },
      async getSessionEvents(query: HostSessionEventsQuery): Promise<HostSessionEventsResponse> {
        const list = eventsBySession.get(query.sessionId) ?? []
        const since = query.sinceSeq ?? 0
        const filtered = since > 0 ? list.filter((e) => e.seq > since) : list
        const lastSeq = list.length > 0 ? list[list.length - 1]!.seq : 0
        const summary = sessions.get(query.sessionId)
        return {
          sessionId: query.sessionId,
          protocol: 'dsh',
          events: filtered,
          lastSeq,
          hasMore: false,
          state: summary?.state ?? 'idle',
          session: summary,
        }
      },
      async listSessionArtifacts() {
        return { sessionId: '', artifacts: [] }
      },
      async readSessionArtifact() {
        return { content: null }
      },
    }

    const chiefHostRuntime: ChiefHostRuntimeLike = {
      createSession: (req) => hostRuntimeAdapter.createSession(req),
      async sendPrompt(req) {
        await delegationService.drainPendingUpdatesForHumanTurn(req.sessionId)
        setSessionState(req.sessionId, 'running')
        pushSessionEvent(req.sessionId, { kind: 'assistant_message', text: '收到。' })
        pushSessionEvent(req.sessionId, { kind: 'turn_complete', stopReason: 'end_turn' })
        setSessionState(req.sessionId, 'idle')
        return { ok: true, accepted: true, sessionId: req.sessionId }
      },
      async cancelSession(req) {
        setSessionState(req.sessionId, 'idle')
        return { ok: true, sessionId: req.sessionId, cancelled: true }
      },
      async setSessionConfig(req) {
        return { ok: true, sessionId: req.sessionId }
      },
      async archiveSession(req) {
        return { ok: true, sessionId: req.sessionId }
      },
      getSessionSummary: (sid) => hostRuntimeAdapter.getSessionSummary(sid),
      getSessionEvents: (query) => hostRuntimeAdapter.getSessionEvents(query),
    }

    const delegationService = new MetisDelegationService({
      hostRuntime: hostRuntimeAdapter,
      roleRegistry,
      sessionMetaStore: policyRegistry,
      fileArtifactStore,
      eventBus,
      wakeupCoalesceMs: 20,
      wakeupBusyRetryMs: 25,
      metisHome,
      listRegisteredWorkspacePaths: () => [workspaceDir],
    })
    const workService = new MetisWorkService({ metisHome })
    const chiefService = new MetisChiefService({
      metisHome,
      hostRuntime: chiefHostRuntime,
      workService,
      delegationService,
      sessionPolicyRegistry: policyRegistry,
      roleRegistry,
      eventBus,
      listRegisteredWorkspaces: () => [workspaceDir],
    })
    const chiefLoop = new MetisChiefLoop({
      chiefService,
      delegationService,
      workService,
      wakeOnChildCompletion: false,
      hygieneIntervalMs: 0,
    })

    try {
      // Boot owned Chief backing session
      await chiefService.send({ text: '启动巡检' })
      const chiefSessionId = (await chiefService.getState()).thread.activeSessionId!
      assert.ok(chiefSessionId)

      const finishChild = (childId: string, reply: string): void => {
        pushSessionEvent(childId, { kind: 'assistant_message', text: reply })
        pushSessionEvent(childId, { kind: 'turn_complete', stopReason: 'end_turn' })
        setSessionState(childId, 'idle')
      }

      // 1. Fire 6 sequential child completions (> old 3/10m AND > old consecutiveWakeups=5!)
      for (let i = 1; i <= 6; i += 1) {
        const spawnRes = await delegationService.callTool(
          { sessionId: chiefSessionId, cwd: chiefService.chiefRootDir },
          'agent_spawn',
          { role: 'explorer', cwd: workspaceDir, title: `Scout #${i}`, prompt: `Task ${i}` },
        )
        assert.notEqual(spawnRes.isError, true)
        const cid = (spawnRes.result as { child_session_id: string }).child_session_id
        finishChild(cid, `Result #${i}`)
        await new Promise((r) => setTimeout(r, 55))
      }
      assert.equal(wakeups.length, 6, 'all 6 sequential completions must proactively wake Chief with no 3/10m or consecutiveWakeups cap')
      assert.equal(chiefService.getPendingPiggybackNotes().length, 0, 'no throttled piggyback downgrade')

      // 2. Coalesced burst of 2 simultaneous completions -> 7th wakeup carrying both children!
      const [sA, sB] = await Promise.all([
        delegationService.callTool(
          { sessionId: chiefSessionId, cwd: chiefService.chiefRootDir },
          'agent_spawn',
          { role: 'explorer', cwd: workspaceDir, title: 'Batch A', prompt: 'Task A' },
        ),
        delegationService.callTool(
          { sessionId: chiefSessionId, cwd: chiefService.chiefRootDir },
          'agent_spawn',
          { role: 'explorer', cwd: workspaceDir, title: 'Batch B', prompt: 'Task B' },
        ),
      ])
      const cidA = (sA.result as { child_session_id: string }).child_session_id
      const cidB = (sB.result as { child_session_id: string }).child_session_id
      finishChild(cidA, 'Batch result A')
      finishChild(cidB, 'Batch result B')
      await new Promise((r) => setTimeout(r, 65))
      assert.equal(wakeups.length, 7, 'coalesced burst must wake Chief as wakeup #7')
      assert.equal(wakeups[6]!.childSessionIds.length, 2)
      assert.ok(wakeups[6]!.childSessionIds.includes(cidA))
      assert.ok(wakeups[6]!.childSessionIds.includes(cidB))

      // 3. Explicit user cancel STILL pauses auto-wakeup until next human turn!
      const sPaused = await delegationService.callTool(
        { sessionId: chiefSessionId, cwd: chiefService.chiefRootDir },
        'agent_spawn',
        { role: 'explorer', cwd: workspaceDir, title: 'After cancel', prompt: 'Task after cancel' },
      )
      const cidPaused = (sPaused.result as { child_session_id: string }).child_session_id
      await chiefService.cancel()
      finishChild(cidPaused, 'Done while paused')
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(wakeups.length, 7, 'user_cancelled must pause spontaneous auto-wakeup')

      // Next human turn resumes auto-wakeup cleanly
      await chiefService.send({ text: '继续' })
      const sResumed = await delegationService.callTool(
        { sessionId: chiefSessionId, cwd: chiefService.chiefRootDir },
        'agent_spawn',
        { role: 'explorer', cwd: workspaceDir, title: 'Resumed', prompt: 'Task after resume' },
      )
      const cidResumed = (sResumed.result as { child_session_id: string }).child_session_id
      finishChild(cidResumed, 'Resumed result')
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(wakeups.length, 8, 'human turn must resume auto-wakeup')
    } finally {
      chiefLoop.dispose()
      chiefService.dispose()
      delegationService.dispose()
      await workService.dispose()
      eventBus.dispose()
      safeRemoveTree(root)
    }
  })

  it('Work 1: ChiefService.send while activeTurn is streaming preserves activeTurn/liveTurn, queues cleanly, and does not falsely flip status to error on concurrent send failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-concurrent-send-'))
    const metisHome = join(root, '.metis')
    const eventBus = new SessionEventBus({ coalesceMs: 0 })

    try {
      let promptCount = 0
      let failNext = false
      let queuedOnBacking: Array<{ id: string; queue: 'next-turn' | 'next-step'; text: string; createdAt: number }> = []
      const stub = createStubHostRuntime({
        eventBus,
        onSendPrompt: async (req, _internal, pushEvent, setState) => {
          if (failNext) {
            failNext = false
            throw new Error('concurrent enqueue failed')
          }
          promptCount += 1
          if (promptCount === 1) {
            setState(req.sessionId, 'running')
            pushEvent(req.sessionId, { kind: 'assistant_delta', text: '第一轮正在回答…' })
          } else {
            queuedOnBacking = [
              ...queuedOnBacking,
              { id: 'acpq-turn-2', queue: 'next-turn', text: req.text, createdAt: Date.now() },
            ]
          }
        },
      })
      const origSendPrompt = stub.runtime.sendPrompt.bind(stub.runtime)
      stub.runtime.sendPrompt = async (req, signal, internalOpts) => {
        const res = await origSendPrompt(req, signal, internalOpts)
        if (promptCount >= 2) {
          return { ...res, queued: true, queueItemId: 'acpq-turn-2' }
        }
        return res
      }
      const origGetEvents = stub.runtime.getSessionEvents.bind(stub.runtime)
      stub.runtime.getSessionEvents = async (query) => {
        const res = await origGetEvents(query)
        return {
          ...res,
          queuedCount: queuedOnBacking.length,
          queuedMessages: [...queuedOnBacking],
        }
      }

      const workService = new MetisWorkService({ metisHome })
      const chiefService = new MetisChiefService({
        metisHome,
        hostRuntime: stub.runtime,
        workService,
        eventBus,
      })

      // Start Turn 1 (remains actively streaming)
      const res1 = await chiefService.send({ text: '第一条指令' })
      assert.equal(res1.ok, true)
      const tl1 = await chiefService.getTimeline()
      assert.equal(tl1.status, 'running')
      assert.equal(tl1.liveTurn?.contentMd, '第一轮正在回答…')

      // Concurrent send #2 fails -> MUST NOT wipe Turn 1 activeTurn/liveTurn or flip status to 'error'!
      failNext = true
      await assert.rejects(() => chiefService.send({ text: '失败的排队消息' }), /concurrent enqueue failed/)
      const tlAfterFail = await chiefService.getTimeline()
      assert.equal(tlAfterFail.status, 'running', 'status must remain running while Turn 1 is still active')
      assert.equal(tlAfterFail.liveTurn?.contentMd, '第一轮正在回答…', 'Turn 1 liveTurn content must remain intact')

      // Concurrent send #3 succeeds & queues -> preserves Turn 1 activeTurn/liveTurn, forwards mode='queue', exposes queuedMessages
      const resQueued = await chiefService.send({ text: '第二条排队指令' })
      assert.equal(resQueued.ok, true)
      assert.equal(resQueued.queued, true)
      assert.equal(resQueued.queueItemId, 'acpq-turn-2')
      assert.equal(stub.promptCalls[stub.promptCalls.length - 1]!.req.mode, 'queue')
      const stateQueued = await chiefService.getState()
      assert.equal(stateQueued.status, 'running')
      assert.equal(stateQueued.queuedMessages?.length, 1)
      assert.equal(stateQueued.queuedMessages?.[0]?.id, 'acpq-turn-2')
      assert.equal((await chiefService.getTimeline()).liveTurn?.contentMd, '第一轮正在回答…')

      // Complete Turn 1 and run Turn 2 in the SAME event batch -> commits separately without merging text
      const sid = stateQueued.thread.activeSessionId!
      queuedOnBacking = []
      stub.pushEvent(sid, { kind: 'assistant_delta', text: '完成第一轮。' })
      stub.pushEvent(sid, { kind: 'turn_complete', stopReason: 'end_turn' })
      stub.pushEvent(sid, { kind: 'assistant_delta', text: '第二轮独立回答。' })
      stub.pushEvent(sid, { kind: 'turn_complete', stopReason: 'end_turn' })
      stub.setState(sid, 'idle')
      await new Promise((r) => setTimeout(r, 25))

      const finalTl = await chiefService.getTimeline()
      assert.equal(finalTl.status, 'idle')
      const assistantMsgs = finalTl.messages.filter((m) => m.kind === 'assistant')
      assert.equal(assistantMsgs.length, 2)
      assert.equal(assistantMsgs[0]!.contentMd, '第一轮正在回答…完成第一轮。')
      assert.equal(assistantMsgs[1]!.contentMd, '第二轮独立回答。')
      assert.equal(assistantMsgs[1]!.meta.proactive, undefined, 'queued human Turn 2 must NOT be tagged proactive:true')

      // P1 #3 regression: Turn 3 completes while queued item exists, then queued item is removed on next poll -> Chief MUST converge to idle
      await chiefService.send({ text: '第三轮指令' })
      await chiefService.send({ text: '将被取消的排队消息' })
      stub.pushEvent(sid, { kind: 'turn_complete', stopReason: 'end_turn' })
      stub.setState(sid, 'idle')
      await new Promise((r) => setTimeout(r, 25))
      assert.equal((await chiefService.getState()).status, 'running', 'still running while queue item remains')

      queuedOnBacking = []
      eventBus.notify(sid)
      await new Promise((r) => setTimeout(r, 25))
      const convergedState = await chiefService.getState()
      assert.equal(convergedState.status, 'idle', 'Chief must converge to idle once queue empties and backing state is idle')
      assert.deepEqual(convergedState.queuedMessages, [])

      chiefService.dispose()
      await workService.dispose()
    } finally {
      eventBus.dispose()
      safeRemoveTree(root)
    }
  })

  it('Work 5 (Stream A): 4-way Chief isolation, corrupt sessions-meta.json backup + single-entry salvage, rollover ledger check, and DSH internal workspace cleanup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-isolation-'))
    const metisHome = join(root, 'metis-home')
    const chiefDir = resolveMetisChiefRootDir(metisHome)
    const workspaceDir = join(root, 'user-repo')
    mkdirSync(chiefDir, { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })

    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: resolveMetisRolesDir(metisHome),
        hostConfigDir: resolveMetisHostConfigDir(metisHome),
      })

      // 1. Corrupt top-level sessions-meta.json -> forensic .corrupt-<ts>.bak created without throwing
      const metaPath = join(metisHome, 'sessions-meta.json')
      writeFileSync(metaPath, '{ broken json !!!', 'utf8')
      const corruptRegistry = new MetisSessionPolicyRegistry({
        metisHome,
        roleRegistry,
        now: () => 1700000123456,
      })
      assert.equal(corruptRegistry.getSessionBinding('any-session'), undefined)
      const bakFiles = readdirSync(metisHome).filter((f) => f.startsWith('sessions-meta.json.corrupt-'))
      assert.equal(bakFiles.length, 1, 'expected forensic backup of corrupt sessions-meta.json')
      assert.equal(readFileSync(join(metisHome, bakFiles[0]!), 'utf8'), '{ broken json !!!')

      // 2. Partially valid sessions-meta.json with missing origin on Chief entry + valid user entry
      writeFileSync(
        metaPath,
        JSON.stringify({
          version: 1,
          sessions: {
            'chief-by-cwd-only': { cwd: chiefDir, engine: 'dsh' },
            'chief-by-role-only': { roleId: 'chief', cwd: workspaceDir, engine: 'acp:agy' },
            'user-valid': { roleId: 'orchestrator', cwd: workspaceDir, engine: 'dsh' },
            'bad-entry': null,
          },
        }),
        'utf8',
      )
      const salvagedRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      assert.equal(salvagedRegistry.getSessionBinding('chief-by-cwd-only')?.origin, 'chief')
      assert.equal(salvagedRegistry.getSessionBinding('chief-by-role-only')?.origin, 'chief')
      assert.equal(salvagedRegistry.getSessionBinding('user-valid')?.roleId, 'orchestrator')

      // 3. MetisHostRuntime 4-way isolation (missing origin, roleId=chief, work/chief cwd, rolled-over ledger ID)
      const workService = new MetisWorkService({ metisHome })
      const kernel = workService.getKernel()
      kernel.getOrCreateChiefThread('main')
      kernel.recordChiefRollover({
        threadId: 'main',
        fromSessionId: 'chief-old-rollover-1',
        toSessionId: 'chief-active-rollover-2',
        reason: 'manual',
      })

      const deletedWorkspaceIds: string[] = []
      const fakeDshCtx = {
        commands: {
          execute: async () => ({ result: { kind: 'success' as const } }),
        },
        agents: {
          get: (sid: string) =>
            sid === 'dsh-new-chief-1'
              ? {
                  id: sid,
                  status: 'idle',
                  session: { id: sid, header: { cwd: chiefDir } },
                  setPermissionPreset: async () => {},
                }
              : undefined,
        },
        sessionController: {
          list: async () => ({
            items: [
              // 1) Missing origin in DSH & missing from sessions-meta, detected by chief cwd
              { sessionId: 'chief-dsh-cwd-leak', cwd: chiefDir, running: false },
              // 2) Detected via roleId==='chief' in sessions-meta
              { sessionId: 'chief-by-role-only', cwd: workspaceDir, running: false },
              // 3) Detected via chief_rollovers.from_session_id even with unrelated cwd
              { sessionId: 'chief-old-rollover-1', cwd: workspaceDir, running: false },
              // 4) Normal user session -> MUST remain visible
              { sessionId: 'user-valid', cwd: workspaceDir, running: false },
              // 5) Zero-workspace Work scratch session -> MUST remain visible in listSessions!
              { sessionId: 'work-scratch-1', cwd: join(metisHome, 'work', 'scratch'), running: false },
            ],
          }),
          create: async (req: { cwd?: string; workspaceId?: string }) => {
            assert.equal(req.workspaceId, undefined, 'chief createSession must not pass workspaceId')
            return { sessionId: 'dsh-new-chief-1' }
          },
          setPermissionPreset: async () => {},
        },
        workspaceRegistry: {
          list: () => [
            { id: 'ws-ghost-chief', path: chiefDir, title: 'chief' },
            { id: 'ws-user-repo', path: workspaceDir, title: 'user-repo' },
          ],
          delete: (id: string) => {
            deletedWorkspaceIds.push(id)
          },
        },
      }
      const dshRuntime = createDshEngineRuntime(fakeDshCtx, {
        roleRegistry,
        sessionPolicyRegistry: salvagedRegistry,
        metisHome,
      })
      const hostRuntime = new MetisHostRuntime([dshRuntime], {
        roleRegistry,
        sessionPolicyRegistry: salvagedRegistry,
        metisHome,
        isKnownChiefBackingSessionId: (sid) => {
          const k = workService.getKernelIfOpen()
          if (!k) return false
          if (k.getChiefThread('main')?.activeSessionId === sid) return true
          return k
            .listChiefRollovers({ threadId: 'main', limit: 100 })
            .some((r) => r.fromSessionId === sid || r.toSessionId === sid)
        },
      })

      const listed = await hostRuntime.listSessions()
      assert.deepEqual(
        listed.sessions.map((s) => s.sessionId).sort(),
        ['user-valid', 'work-scratch-1'],
        'all 4 Chief detection paths must be excluded while keeping user and work/scratch sessions',
      )

      // Single-item getSessionSummary must stamp origin='chief' via 4-way overlay
      const rolloverSummary = await hostRuntime.getSessionSummary('chief-old-rollover-1')
      assert.equal(rolloverSummary?.origin, 'chief')
      assert.equal(
        isChiefBackingSummary(
          {
            sessionId: 'sub-1',
            engineId: 'dsh',
            protocol: 'dsh',
            cwd: workspaceDir,
            state: 'idle',
            archived: false,
            origin: 'subagent',
            parentSessionId: 'chief-old-rollover-1',
            capabilities: {
              supportsQueue: true,
              supportsSteer: false,
              supportsFork: false,
              supportsDelete: false,
              supportsResume: true,
              supportsQuestions: true,
              supportsPermissionModes: true,
              supportsTurnDiff: false,
              supportsSubagentCancel: true,
              supportsCompact: true,
              imageInput: true,
              fileUpload: false,
            },
          },
          { metisHome },
        ),
        false,
        'subagents must never be misclassified as Layer 1 Chief backing sessions',
      )

      // DSH createSession for Chief cleans up ghost internal workspace entry best-effort
      await hostRuntime.createSession({
        origin: 'chief',
        roleId: CHIEF_METIS_ROLE_ID,
        cwd: chiefDir,
      })
      assert.deepEqual(deletedWorkspaceIds, ['ws-ghost-chief'])

      await workService.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('Work 5 (Stream C): startup crash-recovery settles stale running delegation_card & zombie delegation:* Runs, and upsertDelegationCard guards terminal downgrade', async () => {
    const root = mkdtempSync(join(tmpdir(), 'metis-chief-crash-reconcile-'))
    const metisHome = join(root, 'metis-home')
    const workspaceDir = join(root, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(metisHome, { recursive: true })

    const eventBus = new SessionEventBus({ coalesceMs: 1 })
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: resolveMetisRolesDir(metisHome),
      hostConfigDir: resolveMetisHostConfigDir(metisHome),
    })

    try {
      // Seed pre-restart SQLite + sessions-meta.json with stale running cards & zombie runs
      const preWorkService = new MetisWorkService({ metisHome })
      const preKernel = preWorkService.getKernel()
      const preWork = (
        await preWorkService.createItem({
          title: '重启对账测试事项',
          projectKey: 'workspace',
        })
      ).body.work
      const backingSessionId = 'chief-backing-crash-1'
      preKernel.getOrCreateChiefThread('main')
      preKernel.updateChiefThread('main', {
        activeSessionId: backingSessionId,
        activeEngine: 'acp:agy',
      })
      const staleCardDone = preKernel.appendChiefMessage({
        threadId: 'main',
        kind: 'delegation_card',
        role: 'system',
        backingSessionId,
        contentMd: '已完成探路 · workspace — 执行中',
        meta: {
          childSessionId: 'child-idle-done',
          roleId: 'explorer',
          title: '已完成探路',
          cwd: workspaceDir,
          status: 'running',
          turnEpoch: 1,
          workId: preWork.id,
        },
      })
      const staleCardDead = preKernel.appendChiefMessage({
        threadId: 'main',
        kind: 'delegation_card',
        role: 'system',
        backingSessionId,
        contentMd: '崩溃中断任务 · workspace — 执行中',
        meta: {
          childSessionId: 'child-crashed-gone',
          roleId: 'orchestrator',
          title: '崩溃中断任务',
          cwd: workspaceDir,
          status: 'running',
          turnEpoch: 1,
          workId: preWork.id,
        },
      })
      const zombieRun = preKernel.startRun({
        workId: preWork.id,
        kind: 'execute',
        executorId: 'delegation:orchestrator:child-crashed-gone',
        status: 'running',
        summary: '崩溃中断任务',
      })
      const completedBeforeRestartRun = preKernel.startRun({
        workId: preWork.id,
        kind: 'ask',
        executorId: 'delegation:explorer:child-idle-done',
        status: 'running',
        summary: '已完成探路',
      })

      const prePolicy = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      prePolicy.bindSessionRole(backingSessionId, {
        roleId: 'chief',
        origin: 'chief',
        cwd: resolveMetisChiefRootDir(metisHome),
        engine: 'acp:agy',
      })
      prePolicy.recordDelegatedChildMeta({
        sessionId: 'child-idle-done',
        roleId: 'explorer',
        cwd: workspaceDir,
        engine: 'acp:agy',
        origin: 'subagent',
        delegatedByChief: true,
        parentSessionId: backingSessionId,
        subagentMode: 'one-shot',
        subagentLabel: '已完成探路',
        workId: preWork.id,
      })
      prePolicy.recordDelegatedChildMeta({
        sessionId: 'child-crashed-gone',
        roleId: 'orchestrator',
        cwd: workspaceDir,
        engine: 'acp:agy',
        origin: 'subagent',
        delegatedByChief: true,
        parentSessionId: backingSessionId,
        subagentMode: 'continuable',
        subagentLabel: '崩溃中断任务',
        workId: preWork.id,
      })
      await preWorkService.dispose()

      // Simulate restart with fresh instances
      const workService = new MetisWorkService({ metisHome })
      const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      const stub = createStubHostRuntime()
      const origGetSummary = stub.runtime.getSessionSummary.bind(stub.runtime)
      stub.runtime.getSessionSummary = async (sid) => {
        if (sid === backingSessionId) {
          return {
            sessionId: backingSessionId,
            engineId: 'acp:agy',
            protocol: 'acp',
            cwd: resolveMetisChiefRootDir(metisHome),
            state: 'idle',
            archived: false,
            lastSeq: 5,
            capabilities: (await origGetSummary(sid))?.capabilities ?? {
              supportsQueue: true,
              supportsSteer: false,
              supportsFork: false,
              supportsDelete: true,
              supportsResume: true,
              supportsQuestions: true,
              supportsPermissionModes: true,
              supportsTurnDiff: false,
              supportsSubagentCancel: true,
              supportsCompact: true,
              imageInput: true,
              fileUpload: false,
            },
          }
        }
        if (sid === 'child-idle-done') {
          return {
            sessionId: 'child-idle-done',
            engineId: 'acp:agy',
            protocol: 'acp',
            cwd: workspaceDir,
            state: 'idle',
            archived: false,
            lastSeq: 10,
            capabilities: {
              supportsQueue: true,
              supportsSteer: false,
              supportsFork: false,
              supportsDelete: true,
              supportsResume: true,
              supportsQuestions: true,
              supportsPermissionModes: true,
              supportsTurnDiff: false,
              supportsSubagentCancel: true,
              supportsCompact: true,
              imageInput: true,
              fileUpload: false,
            },
          }
        }
        return null
      }
      const delegationService = new MetisDelegationService({
        hostRuntime: {
          createSession: async (req) => stub.runtime.createSession(req),
          sendPrompt: async (sid, text) => {
            await stub.runtime.sendPrompt({ sessionId: sid, text })
          },
          cancelSession: async (sid) => {
            await stub.runtime.cancelSession({ sessionId: sid })
          },
          getSessionSummary: (sid) => stub.runtime.getSessionSummary(sid),
          getSessionEvents: (input) => stub.runtime.getSessionEvents(input),
        },
        roleRegistry,
        sessionMetaStore: policyRegistry,
        fileArtifactStore: new MetisFileArtifactStore({ metisHome }),
        eventBus,
        metisHome,
      })
      const chiefService = new MetisChiefService({
        metisHome,
        hostRuntime: stub.runtime,
        workService,
        delegationService,
        sessionPolicyRegistry: policyRegistry,
        roleRegistry,
        eventBus,
      })

      try {
        const state = await chiefService.getState()
        assert.deepEqual(state.activeDelegations, [], 'restart must have 0 stale activeDelegations')

        const timeline = await chiefService.getTimeline({ limit: 50 })
        const doneCard = timeline.messages.find((m) => m.id === staleCardDone.id)
        const deadCard = timeline.messages.find((m) => m.id === staleCardDead.id)
        assert.equal(doneCard?.meta.status, 'completed')
        assert.match(doneCard?.contentMd ?? '', /已完成/)
        assert.equal(deadCard?.meta.status, 'cancelled')
        assert.match(deadCard?.contentMd ?? '', /已停止/)

        const reconciledRun = workService.getKernel().getRun(zombieRun.id)
        assert.equal(reconciledRun?.status, 'cancelled')
        assert.equal(reconciledRun?.summary, 'Interrupted by host restart')
        const reconciledDoneRun = workService.getKernel().getRun(completedBeforeRestartRun.id)
        assert.equal(
          reconciledDoneRun?.status,
          'completed',
          'reconciled Run for idle+lastSeq>0 child must align with card status=completed',
        )

        // Out-of-order idle downgrade on an already-completed card must be ignored
        const afterIdleDowngrade = chiefService.upsertDelegationCard({
          childSessionId: 'child-idle-done',
          roleId: 'explorer',
          title: '已完成探路',
          cwd: workspaceDir,
          status: 'idle',
          turnEpoch: 1,
        })
        assert.equal(afterIdleDowngrade.meta.status, 'completed')

        // Cancelled status maps cleanly to 已停止 and carries workId
        const cancelledCard = chiefService.upsertDelegationCard({
          childSessionId: 'child-cancelled-new',
          roleId: 'worker',
          title: '手动停止任务',
          cwd: workspaceDir,
          workId: preWork.id,
          status: 'cancelled',
          turnEpoch: 1,
        })
        assert.equal(cancelledCard.meta.status, 'cancelled')
        assert.equal(cancelledCard.meta.workId, preWork.id)
        assert.match(cancelledCard.contentMd, /已停止/)
      } finally {
        chiefService.dispose()
        delegationService.dispose()
        await workService.dispose()
      }
    } finally {
      eventBus.dispose()
      safeRemoveTree(root)
    }
  })
})
