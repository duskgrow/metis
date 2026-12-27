import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  METIS_WORK_ROUTES,
  type HostCreateSessionRequest,
  type HostSessionSummary,
  type WorkActionResponse,
  type WorkDecompositionProposalDto,
  type WorkErrorResponse,
  type WorkId,
  type WorkStreamEventDto,
} from '@metis/protocol'
import { getWorkMcpToolsByteSize } from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  FastDecisionService,
  type FastDecisionPort,
  type FastIntakeClassifyInput,
  type FastIntakeClassifyResult,
  type FetchLike,
} from '../src/fast-decision-service.ts'
import { FastModelStore } from '../src/fast-model-store.ts'
import { getCapabilityMcpToolsByteSize } from '../src/metis-capability-mcp-shim.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import {
  SMART_TITLE_MAX_CHARS,
  detectAndSerializeFileOverlap,
  extractSmartIntakeTitle,
  extractWorkspaceFilePaths,
} from '../src/work-auto-deps.ts'
import {
  MetisWorkService,
  createWorkFetchHandler,
  type MetisWorkHostRuntimeLike,
  type MetisWorkWorkspaceGitServiceLike,
} from '../src/work-http.ts'

interface FakeSessionRecord {
  sessionId: string
  state: HostSessionSummary['state']
  cwd: string
  roleId?: string
  title?: string
  archived: boolean
  events: Array<Record<string, unknown>>
  prompts: string[]
  createReq: HostCreateSessionRequest
}

function createFakeHostRuntime(sessionEventBus: SessionEventBus) {
  let nextId = 1
  const sessions = new Map<string, FakeSessionRecord>()

  const toSummary = (s: FakeSessionRecord): HostSessionSummary => ({
    sessionId: s.sessionId,
    engineId: 'acp:agy',
    provider: 'acp:agy',
    title: s.title ?? s.sessionId,
    cwd: s.cwd,
    state: s.state,
    archived: s.archived,
    lastActivityMs: Date.now(),
  })

  const runtime: MetisWorkHostRuntimeLike = {
    getEventBus: () => sessionEventBus,
    async listSessions() {
      return { ok: true, sessions: [...sessions.values()].map(toSummary) }
    },
    async getSessionSummary(sessionId: string) {
      const rec = sessions.get(sessionId)
      return rec ? toSummary(rec) : null
    },
    async createSession(req) {
      const sessionId = `sess_${nextId++}`
      const rec: FakeSessionRecord = {
        sessionId,
        state: 'idle',
        cwd: req.cwd ?? process.cwd(),
        roleId: req.roleId,
        title: req.title,
        archived: false,
        events: [],
        prompts: [],
        createReq: req,
      }
      sessions.set(sessionId, rec)
      return {
        ok: true,
        sessionId,
        session: toSummary(rec),
      }
    },
    async sendPrompt(req) {
      const rec = sessions.get(req.sessionId)
      if (!rec) throw new Error(`Session not found: ${req.sessionId}`)
      rec.prompts.push(req.text)
      rec.state = 'running'
      return { ok: true, sessionId: req.sessionId, accepted: true, queued: false }
    },
    async getSessionEvents(query) {
      const rec = sessions.get(query.sessionId)
      return { ok: true, events: rec?.events ?? [] }
    },
    async cancelSession(req) {
      const rec = sessions.get(req.sessionId)
      if (rec) rec.state = 'idle'
      return { ok: true, sessionId: req.sessionId, cancelled: true }
    },
    async archiveSession(req) {
      const rec = sessions.get(req.sessionId)
      if (rec) {
        rec.archived = true
        rec.state = 'idle'
      }
      return { ok: true, sessionId: req.sessionId, archived: true }
    },
  }

  return { runtime, sessions }
}

function createMockFastDecisionPort(
  responder: (
    input: FastIntakeClassifyInput,
    signal?: AbortSignal,
  ) => Promise<FastIntakeClassifyResult> | FastIntakeClassifyResult,
): FastDecisionPort {
  return {
    getConfig: () => ({
      version: 1,
      profile: {
        provider: 'local_openai_compatible',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5-3b',
      },
      decision: { tier: 'local', timeoutMs: 800, profileOverride: null },
      ask: { tier: 'off', timeoutMs: 10000, profileOverride: null },
    }),
    saveConfig: () => {
      throw new Error('unused')
    },
    getStatus: () => ({
      decision: { tier: 'local', configured: true, modelLabel: 'qwen2.5-3b' },
      ask: { tier: 'off', configured: false, modelLabel: null },
    }),
    isDecisionEnabled: () => true,
    isAskDisabled: () => true,
    suggestFastSlots: async () => ({
      ok: true,
      enabled: false,
      degraded: false,
      latencyMs: 0,
      suggestion: null,
    }),
    classifyIntake: async (input, signal) => await responder(input, signal),
    toIntakeClassifier: () => async () => ({ decision: 'distinct', reason: 'mock' }),
    streamAsk: async () => {
      throw new Error('unused')
    },
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, stepMs))
  }
  assert.ok(predicate(), 'Timed out waiting for async condition')
}

async function postAction<T = WorkActionResponse>(
  handler: (req: Request) => Promise<Response | null>,
  body: Record<string, unknown>,
): Promise<{ status: number; body: T }> {
  const res = await handler(
    new Request(`http://127.0.0.1${METIS_WORK_ROUTES.action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
  assert.ok(res)
  return {
    status: res.status,
    body: (await res.json()) as T,
  }
}

describe('Work OS v2 M3: Autonomous Dependency Engine & Smart Shaping', () => {
  it('1. extracts deterministic L0 smart titles (<= 48 chars) while preserving full livingSpec and respecting user locks', async () => {
    // Pure unit assertions
    const short = extractSmartIntakeTitle({ title: '修复缓存失效竞态' })
    assert.equal(short.extracted, false)
    assert.equal(short.title, '修复缓存失效竞态')
    assert.equal(short.livingSpec, undefined)

    const multilineRaw =
      '# 重构工作台依赖图谱渲染器\n需要把所有节点状态徽章与边来源标签对齐到 Schema v4，并支持一键忽略误阻塞边。'
    const extractedMulti = extractSmartIntakeTitle({ title: multilineRaw })
    assert.equal(extractedMulti.extracted, true)
    assert.equal(extractedMulti.title, '重构工作台依赖图谱渲染器')
    assert.ok(Array.from(extractedMulti.title).length <= SMART_TITLE_MAX_CHARS)
    assert.equal(extractedMulti.livingSpec, multilineRaw)

    const longSentenceRaw =
      '实现跨仓执行租约回收守护并在清理前严格检查工作树脏状态，避免误删尚未提交的用户改动，同时记录诚实审计事件到账本里。'
    const extractedLong = extractSmartIntakeTitle({ title: longSentenceRaw })
    assert.equal(extractedLong.extracted, true)
    assert.ok(Array.from(extractedLong.title).length <= SMART_TITLE_MAX_CHARS)
    assert.equal(extractedLong.livingSpec, longSentenceRaw)

    // Locked or explicit livingSpec must NEVER be overwritten
    const locked = extractSmartIntakeTitle({
      title: multilineRaw,
      livingSpec: 'User locked specification',
      specLockedByUser: true,
    })
    assert.equal(locked.extracted, true)
    assert.equal(locked.livingSpec, 'User locked specification')

    const explicit = extractSmartIntakeTitle({
      title: multilineRaw,
      livingSpec: 'Separate explicit spec body',
    })
    assert.equal(explicit.extracted, true)
    assert.equal(explicit.livingSpec, 'Separate explicit spec body')

    // Integration via MetisWorkService.createItem & dispatchWork
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m3-l0-title-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })
    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
    })

    try {
      const created = await service.createItem({ title: multilineRaw })
      assert.equal(created.body.work.title, '重构工作台依赖图谱渲染器')
      assert.equal(created.body.work.livingSpec, multilineRaw)

      const createdWithExplicit = await service.createItem({
        title: multilineRaw,
        livingSpec: 'Explicit spec kept intact',
        skipDedup: true,
      })
      assert.equal(createdWithExplicit.body.work.title, '重构工作台依赖图谱渲染器')
      assert.equal(createdWithExplicit.body.work.livingSpec, 'Explicit spec kept intact')

      const dispatched = await service.dispatchWork({
        title: longSentenceRaw,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      assert.ok(Array.from(dispatched.work.title).length <= SMART_TITLE_MAX_CHARS)
      assert.equal(dispatched.work.livingSpec, longSentenceRaw)
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('2. handles S1 propose_split from read-only planner + atomic materialize_split with fast-track children and strict guard rejections', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m3-s1-split-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({
      metisHome,
      roleRegistry,
    })

    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
      cascadeDelayMs: 60_000, // Keep timer inspectable without race
    })
    const handler = createWorkFetchHandler(service)

    try {
      const epic = (
        await service.createItem({
          title: 'Work OS v2 依赖图谱重构',
          status: 'shaping',
          autonomy: 'auto',
          projectKey: 'metis',
        })
      ).body.work

      // Bind a read-only planner session to the epic
      const plannerDispatch = await service.dispatchWork({
        workId: epic.id,
        title: epic.title,
        cwd: workspace,
        planFirst: true,
      })
      assert.equal(plannerDispatch.work.status, 'shaping')
      policyRegistry.bindSessionRole(plannerDispatch.sessionId, {
        roleId: 'planner',
        workId: epic.id,
      })

      const streamBefore = service.getEventBus().getLatestSeq()

      // Read-only planner calls work_signal(propose_split)
      const validProposal: Omit<WorkDecompositionProposalDto, 'parentId'> = {
        summary: '按独立交付物拆分为契约层与执行层',
        children: [
          {
            tempId: 'slice-api',
            title: '实现后端契约与持久化',
            boundaryReason: 'independent_deliverable',
            expectedOutputs: [
              { kind: 'code', title: '依赖引擎模块', path: 'packages/agent-server/src/work-auto-deps.ts' },
            ],
            acceptance: ['单测通过'],
          },
          {
            tempId: 'slice-ui',
            title: '接入前端图谱与抽屉状态',
            boundaryReason: 'independent_deliverable',
            dependsOn: ['slice-api'],
            expectedOutputs: [
              { kind: 'code', title: '前端图谱面板', path: 'apps/desktop/src/work-graph.tsx' },
            ],
            acceptance: ['UI 冒烟通过'],
          },
        ],
      }

      const signalRes = await service.callTool(
        { sessionId: plannerDispatch.sessionId, cwd: workspace },
        'work_signal',
        {
          op: 'propose_split',
          workId: epic.id,
          summary: validProposal.summary,
          payload: validProposal as unknown as Record<string, unknown>,
        },
      )
      assert.equal(signalRes.isError, false)

      // Persisted under work.traits.splitProposal & emitted work_upserted + decision_queue_updated
      const afterProposal = service.getItem(epic.id)
      const storedProposal = afterProposal.work.traits.splitProposal as Record<string, unknown>
      assert.ok(storedProposal)
      assert.equal(storedProposal.valid, true)
      assert.equal(typeof storedProposal.proposedAt, 'string')
      assert.equal(storedProposal.proposedByRunId, plannerDispatch.run.id)
      assert.deepEqual(storedProposal.validationErrors, [])

      const eventsAfterPropose = service.getEventBus().querySince({ afterSeq: streamBefore }).events
      assert.ok(eventsAfterPropose.some((e) => e.kind === 'work_upserted' && e.workId === epic.id))
      assert.ok(
        eventsAfterPropose.some((e) => e.kind === 'decision_queue_updated' && e.workId === epic.id),
      )

      // Guard rejection checks BEFORE materializing:
      // a) Missing boundaryReason
      const missingBoundary = await postAction<WorkErrorResponse>(handler, {
        workId: epic.id,
        action: 'materialize_split',
        proposal: {
          parentId: epic.id,
          children: [
            {
              title: '实现完整后端模块',
              expectedOutputs: [{ title: '后端模块' }],
            },
          ],
        },
      })
      assert.equal(missingBoundary.status, 400)
      assert.equal(missingBoundary.body.ok, false)

      // b) Missing expectedOutputs
      const missingOutputs = await postAction<WorkErrorResponse>(handler, {
        workId: epic.id,
        action: 'materialize_split',
        proposal: {
          parentId: epic.id,
          children: [
            {
              title: '实现完整后端模块',
              boundaryReason: 'independent_deliverable',
            },
          ],
        },
      })
      assert.equal(missingOutputs.status, 400)

      // c) Micro-action title
      const microAction = await postAction<WorkErrorResponse>(handler, {
        workId: epic.id,
        action: 'materialize_split',
        proposal: {
          parentId: epic.id,
          children: [
            {
              title: 'run tests',
              boundaryReason: 'independent_deliverable',
              expectedOutputs: [{ title: '测试日志' }],
            },
          ],
        },
      })
      assert.equal(microAction.status, 400)
      assert.equal(microAction.body.code, 'ERR_FORK_NOT_ATOMIC_WORK')

      // d) Cycle guard (dependsOn cycle)
      const cyclic = await postAction<WorkErrorResponse>(handler, {
        workId: epic.id,
        action: 'materialize_split',
        proposal: {
          parentId: epic.id,
          children: [
            {
              tempId: 'a',
              title: '任务切片 A',
              boundaryReason: 'independent_deliverable',
              dependsOn: ['b'],
              expectedOutputs: [{ title: 'A' }],
            },
            {
              tempId: 'b',
              title: '任务切片 B',
              boundaryReason: 'independent_deliverable',
              dependsOn: ['a'],
              expectedOutputs: [{ title: 'B' }],
            },
          ],
        },
      })
      assert.equal(cyclic.status, 400)
      assert.equal(cyclic.body.code, 'ERR_CYCLE_DETECTED')

      // e) maxAutoChildrenPerParent = 5 guard (6 children rejected)
      const tooMany = await postAction<WorkErrorResponse>(handler, {
        workId: epic.id,
        action: 'materialize_split',
        proposal: {
          parentId: epic.id,
          children: Array.from({ length: 6 }, (_, i) => ({
            title: `独立交付切片 ${i + 1}`,
            boundaryReason: 'independent_deliverable',
            expectedOutputs: [{ title: `交付物 ${i + 1}` }],
          })),
        },
      })
      assert.equal(tooMany.status, 400)
      assert.equal(tooMany.body.code, 'ERR_FORK_MAX_CHILDREN')

      // Now materialize using the persisted traits.splitProposal!
      const seqBeforeMaterialize = service.getEventBus().getLatestSeq()
      const matRes = await postAction<WorkActionResponse>(handler, {
        workId: epic.id,
        action: 'materialize_split',
      })
      assert.equal(matRes.status, 200)
      assert.equal(matRes.body.action, 'materialize_split')
      assert.equal(matRes.body.work.status, 'active')
      assert.equal(matRes.body.work.traits.splitProposal, undefined)
      assert.equal(matRes.body.work.traits.coordinatorMode, true)
      assert.equal(matRes.body.unlockedWorks.length, 1)
      assert.equal(matRes.body.unlockedWorks[0]!.title, '实现后端契约与持久化')

      const epicDetail = service.getItem(epic.id)
      assert.equal(epicDetail.children.length, 2)
      const apiChild = epicDetail.children.find((c) => c.title === '实现后端契约与持久化')!
      const uiChild = epicDetail.children.find((c) => c.title === '接入前端图谱与抽屉状态')!
      assert.equal(apiChild.status, 'ready') // Fast-track skipped shaping!
      assert.equal(uiChild.status, 'blocked') // Blocked by sibling slice-api!
      assert.equal(apiChild.traits.plannedChild, true)
      assert.equal(uiChild.traits.plannedChild, true)

      const uiEdges = service.getItem(uiChild.id).edges
      const blockEdge = uiEdges.find(
        (e) => e.fromId === apiChild.id && e.toId === uiChild.id && e.kind === 'blocks',
      )
      assert.ok(blockEdge)
      assert.equal(blockEdge.source, 'planner')
      assert.ok(blockEdge.reason.includes(apiChild.title))

      const matEvents = service.getEventBus().querySince({ afterSeq: seqBeforeMaterialize }).events
      assert.ok(matEvents.some((e) => e.kind === 'edge_updated' && e.payload?.kind === 'blocks'))
      assert.ok(matEvents.some((e) => e.kind === 'work_upserted' && e.workId === apiChild.id))

      // f) maxAutoDepth = 1 guard: attempting to materialize_split on depth-1 child MUST fail!
      const nestedRes = await postAction<WorkErrorResponse>(handler, {
        workId: apiChild.id,
        action: 'materialize_split',
        proposal: {
          parentId: apiChild.id,
          children: [
            {
              title: '试图二次自动拆解的子任务',
              boundaryReason: 'independent_deliverable',
              expectedOutputs: [{ title: '产物' }],
            },
          ],
        },
      })
      assert.equal(nestedRes.status, 400)
      assert.equal(nestedRes.body.code, 'ERR_FORK_MAX_DEPTH')
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('3. upgrades S2 intake classification for depends_on (high vs medium confidence + shaping hints) and NEVER freezes active Works', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m3-s2-intake-'))
    const metisHome = join(tempDir, 'metis-home')

    // Part A: Verify FastDecisionService JSON parser supports depends_on + shaping hints
    const store = new FastModelStore({ metisHome })
    store.saveConfig({
      sharedProfile: {
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5-3b',
      },
      decision: { tier: 'local', timeoutMs: 800 },
    })
    let rawModelResponse = ''
    const mockFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [{ message: { content: rawModelResponse } }],
        }),
    })
    const realFastService = new FastDecisionService({
      store,
      fetchImpl: mockFetch,
    })

    const prereqId = 'wrk_prereq_schema_01' as WorkId
    rawModelResponse = JSON.stringify({
      decision: 'depends_on',
      candidateWorkId: prereqId,
      confidence: 0.92,
      summary: '需要先完成 Schema v4 迁移再实现新接口',
      suggestedTitle: '新增租约查询接口',
      suggestedProjectKey: 'metis-core',
      suggestedSizingTier: 'atomic',
      suggestedExpectedOutputs: [{ kind: 'code', title: '租约 API', path: 'src/leases.ts' }],
    })
    const parsedDep = await realFastService.classifyIntake({
      candidate: {
        title: '新增租约查询接口并补齐单测',
        summary: '',
        livingSpec: '',
        projectKey: null,
      },
      matches: [
        {
          id: prereqId,
          title: 'Schema v4 迁移',
          summary: '',
          status: 'active',
          projectKey: 'metis-core',
          score: 0.9,
        },
      ],
    })
    assert.equal(parsedDep.decision, 'depends_on')
    assert.equal(parsedDep.candidateWorkId, prereqId)
    assert.equal(parsedDep.confidence, 0.92)
    assert.equal(parsedDep.suggestedTitle, '新增租约查询接口')
    assert.equal(parsedDep.suggestedProjectKey, 'metis-core')
    assert.equal(parsedDep.suggestedSizingTier, 'atomic')
    assert.equal(parsedDep.suggestedExpectedOutputs?.length, 1)

    // Hallucinated candidateWorkId must fail-safe to distinct
    rawModelResponse = JSON.stringify({
      decision: 'depends_on',
      candidateWorkId: 'wrk_hallucinated_999',
      confidence: 0.99,
      summary: 'fake',
    })
    const parsedHallucinated = await realFastService.classifyIntake({
      candidate: { title: 'Test', summary: '', livingSpec: '', projectKey: null },
      matches: [
        {
          id: prereqId,
          title: 'Schema v4 迁移',
          summary: '',
          status: 'active',
          projectKey: null,
          score: 0.8,
        },
      ],
    })
    assert.equal(parsedHallucinated.decision, 'distinct')

    // Part B: End-to-end classifyIntakeAsync high-conf, medium-conf, and active-work CAS safety
    let nextDecision: (input: FastIntakeClassifyInput) => Promise<FastIntakeClassifyResult> | FastIntakeClassifyResult =
      () => ({
        decision: 'distinct',
        candidateWorkId: null,
        confidence: 1,
        summary: 'distinct',
      })
    const service = new MetisWorkService({
      metisHome: join(tempDir, 'metis-home-svc'),
      fastDecisionService: createMockFastDecisionPort((input) => nextDecision(input)),
      hygieneIntervalMs: 0,
    })

    try {
      const prereq = (
        await service.createItem({
          title: 'Payment ledger schema v4 migration',
          status: 'active',
          projectKey: 'billing',
        })
      ).body.work

      // High confidence (>= 0.85) -> blocks edge (source: 'intake') + non-destructive shaping
      nextDecision = () => ({
        decision: 'depends_on',
        candidateWorkId: prereq.id,
        confidence: 0.9,
        summary: '支付账本迁移必须先完成',
        suggestedSizingTier: 'atomic',
        suggestedExpectedOutputs: [{ kind: 'code', title: '账单导出器', path: 'src/export.ts' }],
      })

      const highConf = (
        await service.createItem({
          title: 'Payment ledger schema exporter API',
          projectKey: 'billing',
          intakeMode: 'fast_capture',
        })
      ).body.work

      await waitForCondition(() => {
        const w = service.getItem(highConf.id).work
        const triage = w.traits.intakeTriage as { state?: string } | undefined
        return triage?.state === 'applied'
      })

      const highDetail = service.getItem(highConf.id)
      assert.equal(highDetail.work.status, 'shaping')
      assert.equal(highDetail.work.sizingTier, 'atomic')
      assert.equal(highDetail.work.expectedOutputs?.length, 1)
      const blocksEdge = highDetail.edges.find(
        (e) => e.fromId === prereq.id && e.toId === highConf.id && e.kind === 'blocks',
      )
      assert.ok(blocksEdge, 'high-confidence depends_on must create blocks edge')
      assert.equal(blocksEdge.source, 'intake')
      // Prereq active work was NEVER frozen!
      assert.equal(service.getItem(prereq.id).work.status, 'active')

      // Medium confidence (0.6 <= c < 0.85) -> relates_to edge (source: 'intake'), NO blocks edge
      nextDecision = () => ({
        decision: 'depends_on',
        candidateWorkId: prereq.id,
        confidence: 0.72,
        summary: '可能依赖账本字段',
      })
      const medConf = (
        await service.createItem({
          title: 'Payment ledger schema metrics dashboard',
          projectKey: 'billing',
          intakeMode: 'fast_capture',
        })
      ).body.work

      await waitForCondition(() => {
        const w = service.getItem(medConf.id).work
        const triage = w.traits.intakeTriage as { state?: string } | undefined
        return triage?.state === 'triaged'
      })

      const medDetail = service.getItem(medConf.id)
      assert.equal(
        medDetail.edges.some((e) => e.kind === 'blocks'),
        false,
        'medium-confidence depends_on must NOT add blocking edge',
      )
      const relatesEdge = medDetail.edges.find(
        (e) => e.fromId === medConf.id && e.toId === prereq.id && e.kind === 'relates_to',
      )
      assert.ok(relatesEdge)
      assert.equal(relatesEdge.source, 'intake')

      // CAS / Active-Work safety: if captured work moves to 'active' mid-flight, NEVER freeze it!
      let releaseClassifier!: () => void
      const classifierGate = new Promise<void>((resolve) => {
        releaseClassifier = resolve
      })
      nextDecision = async () => {
        await classifierGate
        return {
          decision: 'depends_on',
          candidateWorkId: prereq.id,
          confidence: 0.97,
          summary: 'late high-confidence verdict',
        }
      }

      const racedWork = (
        await service.createItem({
          title: 'Payment ledger schema live webhook',
          projectKey: 'billing',
          intakeMode: 'fast_capture',
        })
      ).body.work

      // Human immediately activates racedWork before classifier resolves!
      await service.performAction({
        workId: racedWork.id,
        action: 'transition',
        toStatus: 'active',
      })
      releaseClassifier()
      await new Promise((r) => setTimeout(r, 80))

      const racedDetail = service.getItem(racedWork.id)
      assert.equal(racedDetail.work.status, 'active', 'already-active work must NEVER be frozen')
      assert.equal(
        racedDetail.edges.some((e) => e.kind === 'blocks'),
        false,
        'CAS mismatch must discard late blocks edge',
      )
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('4. enforces S3 0-token workspace file-overlap serialization, auto-unlocks on completion, and respects ignoredBlockers', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m3-s3-overlap-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })

    // Verify deterministic file-path extractor directly
    const extracted = extractWorkspaceFilePaths(
      {
        anchors: [{ kind: 'file_exists', target: join(workspace, 'packages/agent-server/src/work-http.ts') }],
        livingSpec:
          '修改 `packages/agent-server/src/work-reactor.ts:120` 以及 src/utils/helper.ts，忽略 https://example.com/a/b.ts',
        summary: '',
        expectedOutputs: [{ title: '单测', path: './packages/agent-server/test/new.test.ts' }],
      },
      { workspaceRoot: workspace, checkoutFiles: ['src/dirty-file.ts'] },
    )
    assert.ok(extracted.has('packages/agent-server/src/work-http.ts'))
    assert.ok(extracted.has('packages/agent-server/src/work-reactor.ts'))
    assert.ok(extracted.has('src/utils/helper.ts'))
    assert.ok(extracted.has('packages/agent-server/test/new.test.ts'))
    assert.ok(extracted.has('src/dirty-file.ts'))

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
      cascadeDelayMs: 60_000,
      maxAutoConcurrency: 4,
      listActiveCheckoutFiles: () => ['packages/shared/src/hot-file.ts'],
    })

    try {
      // Active Work A touching hot-file.ts on logical mount `workspace`
      const workA = (
        await service.dispatchWork({
          title: 'Refactor hot file A',
          livingSpec: 'Update `packages/shared/src/hot-file.ts`',
          cwd: workspace,
          roleId: 'orchestrator',
        })
      ).work
      const mountId = workA.workspaceMountId!
      assert.ok(mountId)

      // Ready Auto Work B touching the SAME file on the SAME mount
      const workB = (
        await service.createItem({
          title: 'Add metrics to hot file B',
          livingSpec: 'Touch `packages/shared/src/hot-file.ts` for metrics',
          status: 'ready',
          autonomy: 'auto',
          workspaceMountId: mountId,
          skipDedup: true,
        })
      ).body.work

      // Autopilot tick must serialize B behind A (0-token hotspot edge) instead of dispatching B!
      const dispatchedTick1 = await service.getReactor().runAutopilotTick()
      assert.deepEqual(dispatchedTick1, [])

      const detailB = service.getItem(workB.id)
      assert.equal(detailB.work.status, 'blocked')
      const hotspotEdge = detailB.edges.find(
        (e) => e.fromId === workA.id && e.toId === workB.id && e.kind === 'blocks',
      )
      assert.ok(hotspotEdge)
      assert.equal(hotspotEdge.source, 'hotspot')
      assert.ok(hotspotEdge.reason.includes('同仓文件重叠'))

      // Parent Epic active coordinator must NEVER serialize its own child even if both mention same file
      const childOfA = (
        await service.createItem({
          title: 'Child slice under active parent',
          livingSpec: 'Touch `packages/shared/src/hot-file.ts`',
          status: 'ready',
          autonomy: 'auto',
          parentId: workA.id,
          workspaceMountId: mountId,
          skipDedup: true,
        })
      ).body.work
      const overlapChildCheck = await detectAndSerializeFileOverlap({
        kernel: service.getKernel(),
        candidateWork: service.getKernel().requireWork(childOfA.id),
        mountId,
        workspaceRoot: workspace,
      })
      assert.equal(overlapChildCheck.serialized, false)

      // Complete workA -> workB unlocks to ready -> next autopilot tick dispatches workB!
      await service.performAction({
        workId: workA.id,
        action: 'transition',
        toStatus: 'done',
      })
      assert.equal(service.getItem(workB.id).work.status, 'ready')

      // Now create workC overlapping with workB (once workB becomes active)
      const dispatchedTick2 = await service.getReactor().runAutopilotTick()
      assert.ok(dispatchedTick2.includes(workB.id))
      assert.equal(service.getItem(workB.id).work.status, 'active')

      const workC = (
        await service.createItem({
          title: 'Parallel edit hot file C',
          livingSpec: 'Touch `packages/shared/src/hot-file.ts`',
          status: 'ready',
          autonomy: 'auto',
          workspaceMountId: mountId,
          skipDedup: true,
        })
      ).body.work

      await service.getReactor().runAutopilotTick()
      assert.equal(service.getItem(workC.id).work.status, 'blocked')

      // Human overrides the hotspot block -> workB.id added to ignoredBlockers -> next tick dispatches workC!
      await service.performAction({
        workId: workC.id,
        action: 'override_block',
        blockerWorkId: workB.id,
        note: 'Different sections of file, safe to run concurrently',
      })
      assert.equal(service.getItem(workC.id).work.status, 'ready')
      const dispatchedTick3 = await service.getReactor().runAutopilotTick()
      assert.ok(dispatchedTick3.includes(workC.id), 'ignoredBlockers must prevent S3 from re-blocking')
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('5. handles S4 report_blocker (creating prereq + blocking active Work, fork guards, and nonBlocking discovered_from)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m3-s4-blocker-'))
    const metisHome = join(tempDir, 'metis-home')
    const workspace = join(tempDir, 'ws')
    mkdirSync(workspace, { recursive: true })

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      sessionEventBus,
      listRegisteredWorkspaces: () => [workspace],
      hygieneIntervalMs: 0,
      cascadeDelayMs: 60_000,
    })

    try {
      const activeWork = (
        await service.createItem({
          title: 'Implement billing webhook retries',
          status: 'ready',
          autonomy: 'auto',
          projectKey: 'billing',
        })
      ).body.work
      const dispatched = await service.dispatchWork({
        workId: activeWork.id,
        title: activeWork.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      assert.equal(dispatched.work.status, 'active')

      // A. nonBlocking: true -> creates shaping Work linked via discovered_from WITHOUT blocking activeWork
      const nonBlockRes = await service.callTool(
        { sessionId: dispatched.sessionId, cwd: workspace },
        'work_signal',
        {
          op: 'report_blocker',
          workId: activeWork.id,
          payload: {
            title: '顺带发现旧日志格式不统一',
            reason: '不影响当前交付，后续统一整理日志字段',
            nonBlocking: true,
          },
        },
      )
      assert.equal(nonBlockRes.isError, false)
      const nbResultObj = nonBlockRes.result as {
        nonBlocking: boolean
        blocked: boolean
        blockerWork?: { id: WorkId; status: string }
        edge?: { kind: string; source: string; fromId: WorkId; toId: WorkId }
      }
      assert.equal(nbResultObj.nonBlocking, true)
      assert.equal(nbResultObj.blocked, false)
      assert.equal(nbResultObj.blockerWork?.status, 'shaping')
      assert.equal(nbResultObj.edge?.kind, 'discovered_from')
      assert.equal(nbResultObj.edge?.source, 'runtime')
      assert.equal(nbResultObj.edge?.fromId, nbResultObj.blockerWork?.id)
      assert.equal(nbResultObj.edge?.toId, activeWork.id)
      assert.equal(service.getItem(activeWork.id).work.status, 'active')

      // Even if session goes idle after nonBlocking signal, reactor must NOT block activeWork!
      const rec = fakeHost.sessions.get(dispatched.sessionId)!
      rec.state = 'idle'
      await service.getReactor().processSessionChange(dispatched.sessionId)
      assert.notEqual(service.getItem(activeWork.id).work.status, 'blocked')

      // Re-activate work to test blocking report_blocker
      await service.performAction({
        workId: activeWork.id,
        action: 'transition',
        toStatus: 'active',
      })
      const seqBefore = service.getEventBus().getLatestSeq()

      // B. Blocking report_blocker -> creates prereq Work (status: 'ready', same autonomy) + blocks activeWork
      const blockRes = await service.callTool(
        { sessionId: dispatched.sessionId, cwd: workspace },
        'work_signal',
        {
          op: 'report_blocker',
          workId: activeWork.id,
          payload: {
            title: '先迁移 webhook 签名密钥表',
            reason: '当前缺少密钥轮换表结构，无法继续写入重试记录',
            expectedOutputs: [{ kind: 'code', title: '迁移脚本', path: 'migrations/004.sql' }],
          },
        },
      )
      assert.equal(blockRes.isError, false)
      const bResultObj = blockRes.result as {
        nonBlocking: boolean
        blocked: boolean
        blockerWork: { id: WorkId; status: string; autonomy: string }
        edge: { kind: string; source: string; fromId: WorkId; toId: WorkId }
      }
      assert.equal(bResultObj.nonBlocking, false)
      assert.equal(bResultObj.blocked, true)
      assert.equal(bResultObj.blockerWork.status, 'ready')
      assert.equal(bResultObj.blockerWork.autonomy, 'auto')
      assert.equal(bResultObj.edge.kind, 'blocks')
      assert.equal(bResultObj.edge.source, 'runtime')
      assert.equal(bResultObj.edge.fromId, bResultObj.blockerWork.id)
      assert.equal(bResultObj.edge.toId, activeWork.id)

      const blockedDetail = service.getItem(activeWork.id)
      assert.equal(blockedDetail.work.status, 'blocked')
      assert.equal(blockedDetail.work.traits.blockedAt, 'active')

      const events = service.getEventBus().querySince({ afterSeq: seqBefore }).events
      assert.ok(events.some((e) => e.kind === 'edge_updated' && e.payload?.kind === 'blocks'))
      assert.ok(
        events.some((e) => e.kind === 'work_upserted' && e.workId === bResultObj.blockerWork.id),
      )

      // C. Cross-Work work_signal is forbidden (ERR_FORBIDDEN_IN_ASK_MODE), and when properly bound
      //    to the spawned prereq Work (blockerSpawnDepth = 1), maxAutoDepth = 1 guard rejects recursive blocker spawn!
      const crossWorkBlockerRes = await service.callTool(
        { sessionId: dispatched.sessionId, cwd: workspace },
        'work_signal',
        {
          op: 'report_blocker',
          workId: bResultObj.blockerWork.id,
          payload: {
            title: '跨事项注入应被拦截',
            reason: 'boundWorkId 不匹配',
          },
        },
      )
      assert.equal(crossWorkBlockerRes.isError, true)
      assert.equal((crossWorkBlockerRes.result as { code?: string }).code, 'ERR_FORBIDDEN_IN_ASK_MODE')

      const prereqDispatch = await service.dispatchWork({
        workId: bResultObj.blockerWork.id,
        title: '先迁移 webhook 签名密钥表',
        cwd: workspace,
        roleId: 'orchestrator',
      })
      const nestedBlockerRes = await service.callTool(
        { sessionId: prereqDispatch.sessionId, cwd: workspace },
        'work_signal',
        {
          op: 'report_blocker',
          workId: bResultObj.blockerWork.id,
          payload: {
            title: '试图二次递归创建的前置任务',
            reason: '应触发 maxAutoDepth 守卫',
          },
        },
      )
      assert.equal(nestedBlockerRes.isError, true)
      assert.equal((nestedBlockerRes.result as { code?: string }).code, 'ERR_FORK_MAX_DEPTH')

      // D. Per-run blocking spawn quota (maxBlockingSpawnsPerRun = 3)
      const quotaWork = (
        await service.createItem({
          title: 'Quota guarded work',
          status: 'ready',
          skipDedup: true,
        })
      ).body.work
      const qDispatch = await service.dispatchWork({
        workId: quotaWork.id,
        title: quotaWork.title,
        cwd: workspace,
        roleId: 'orchestrator',
      })
      for (let i = 1; i <= 3; i += 1) {
        const r = await service.callTool(
          { sessionId: qDispatch.sessionId, cwd: workspace },
          'work_signal',
          {
            op: 'report_blocker',
            workId: quotaWork.id,
            payload: { title: `前置阻塞任务编号 ${i}`, reason: `原因 ${i}` },
          },
        )
        assert.equal(r.isError, false, `spawn ${i} should succeed`)
      }
      const fourth = await service.callTool(
        { sessionId: qDispatch.sessionId, cwd: workspace },
        'work_signal',
        {
          op: 'report_blocker',
          workId: quotaWork.id,
          payload: { title: '超出单次运行配额的前置任务', reason: '第 4 次应被拦截' },
        },
      )
      assert.equal(fourth.isError, true)
      assert.equal((fourth.result as { code?: string }).code, 'ERR_FORK_RUN_QUOTA')
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('6. handles S5 compost downstream notice and 1-click override_block (removing edge, logging friction, unlocking ready)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m3-s5-override-'))
    const metisHome = join(tempDir, 'metis-home')

    const service = new MetisWorkService({
      metisHome,
      hygieneIntervalMs: 0,
    })
    const handler = createWorkFetchHandler(service)

    try {
      const blocker1 = (
        await service.createItem({ title: 'Deprecated upstream blocker', status: 'ready' })
      ).body.work
      const blocker2 = (
        await service.createItem({ title: 'Secondary active blocker', status: 'ready', skipDedup: true })
      ).body.work
      const downstream = (
        await service.createItem({
          title: 'Downstream feature waiting on blockers',
          status: 'ready',
          autonomy: 'auto',
          skipDedup: true,
        })
      ).body.work

      service.mutateEdge({
        op: 'add',
        fromId: blocker1.id,
        toId: downstream.id,
        kind: 'blocks',
        source: 'intake',
        reason: '疑似前置依赖',
      })
      service.mutateEdge({
        op: 'add',
        fromId: blocker2.id,
        toId: downstream.id,
        kind: 'blocks',
        source: 'runtime',
        reason: '运行期前置',
      })
      assert.equal(service.getItem(downstream.id).work.status, 'blocked')

      // Compost blocker1 -> downstream receives traits.compostedBlockerNotice + decision_queue_updated!
      const seqBeforeCompost = service.getEventBus().getLatestSeq()
      const compostRes = await postAction<WorkActionResponse>(handler, {
        workId: blocker1.id,
        action: 'compost',
        reason: '不再需要该前置方案',
        frictionAck: {
          confirmed: true,
          reason: '已确认弃用',
          checkedItems: [
            `我已确认将 ${blocker1.id} 移入休眠/堆肥后，未开始的子任务也将同步清理`,
          ],
        },
      })
      // If friction checklist differed, fallback check: use exact checklist from card if needed
      if (compostRes.status !== 200) {
        const card = service.getItem(blocker1.id).card
        const requiredChecklist =
          card.l1.actions.find((a) => a.id === 'compost')?.requiresChecklist ?? []
        const retryCompost = await postAction<WorkActionResponse>(handler, {
          workId: blocker1.id,
          action: 'compost',
          reason: '不再需要该前置方案',
          frictionAck: {
            confirmed: true,
            reason: '已确认弃用',
            checkedItems: [...requiredChecklist],
          },
        })
        assert.equal(retryCompost.status, 200)
      }

      const afterCompostDownstream = service.getItem(downstream.id)
      const notice = afterCompostDownstream.work.traits.compostedBlockerNotice as {
        blockerWorkId?: string
        blockerTitle?: string
        compostedAt?: string
      }
      assert.ok(notice, 'downstream must record traits.compostedBlockerNotice')
      assert.equal(notice.blockerWorkId, blocker1.id)
      assert.equal(notice.blockerTitle, blocker1.title)
      assert.equal(typeof notice.compostedAt, 'string')

      const compostEvents = service.getEventBus().querySince({ afterSeq: seqBeforeCompost }).events
      assert.ok(
        compostEvents.some(
          (e) =>
            e.kind === 'decision_queue_updated' &&
            e.workId === downstream.id &&
            e.payload?.reason === 'blocker_composted',
        ),
      )

      // 1-click override_block on blocker1: still blocked because blocker2 is unresolved!
      const ov1 = await postAction<WorkActionResponse>(handler, {
        workId: downstream.id,
        action: 'override_block',
        blockerWorkId: blocker1.id,
        note: '上游已弃用，忽略阻塞',
      })
      assert.equal(ov1.status, 200)
      assert.equal(ov1.body.work.status, 'blocked')
      assert.equal(ov1.body.unlockedWorks.length, 0)
      assert.equal(ov1.body.work.traits.compostedBlockerNotice, undefined)
      assert.ok((ov1.body.work.traits.ignoredBlockers as string[]).includes(blocker1.id))

      // 1-click override_block on blocker2 -> no remaining blockers -> unlocks blocked -> ready!
      const seqBeforeOv2 = service.getEventBus().getLatestSeq()
      const ov2 = await postAction<WorkActionResponse>(handler, {
        workId: downstream.id,
        action: 'override_block',
        blockerWorkId: blocker2.id,
        note: '误报依赖，直接放行',
      })
      assert.equal(ov2.status, 200)
      assert.equal(ov2.body.work.status, 'ready')
      assert.equal(ov2.body.unlockedWorks.length, 1)
      assert.equal(ov2.body.unlockedWorks[0]!.id, downstream.id)

      const detailFinal = service.getItem(downstream.id)
      assert.equal(
        detailFinal.edges.some((e) => e.kind === 'blocks' && e.toId === downstream.id),
        false,
      )
      assert.deepEqual(
        (detailFinal.work.traits.ignoredBlockers as string[]).sort(),
        [blocker1.id, blocker2.id].sort(),
      )
      // Verify friction.recorded event was logged for double-loop evolution learning
      const frictionEvents = detailFinal.events.filter((e) => e.type === 'friction.recorded')
      assert.equal(frictionEvents.length, 2)
      assert.equal(frictionEvents[0]!.payload.category, 'false_blocker_override')

      const ovEvents = service.getEventBus().querySince({ afterSeq: seqBeforeOv2 }).events
      assert.ok(
        ovEvents.some(
          (e: WorkStreamEventDto) =>
            e.kind === 'edge_updated' && e.payload?.op === 'remove' && e.payload?.fromId === blocker2.id,
        ),
      )
      assert.ok(
        ovEvents.some(
          (e: WorkStreamEventDto) => e.kind === 'work_upserted' && e.workId === downstream.id,
        ),
      )
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('7. supports dispatchWork({ planFirst: true }) launching read-only planner in shaping status and preserves exact MCP byte sizes', async () => {
    // Hard invariant: unified zero-drift MCP schema byte sizes within 2,560 B budget
    assert.equal(getCapabilityMcpToolsByteSize('metis-work', 'orchestrator'), getWorkMcpToolsByteSize('orchestrator'))
    assert.equal(getCapabilityMcpToolsByteSize('metis-work', 'planner'), getWorkMcpToolsByteSize('planner'))
    assert.equal(getCapabilityMcpToolsByteSize('metis-work', 'explorer'), getWorkMcpToolsByteSize('explorer'))
    assert.ok(getWorkMcpToolsByteSize('orchestrator') <= 2_560)

    const tempDir = mkdtempSync(join(tmpdir(), 'metis-m3-planfirst-'))
    const metisHome = join(tempDir, 'metis-home')
    const gitWorkspace = join(tempDir, 'repo')
    mkdirSync(join(gitWorkspace, '.git'), { recursive: true })

    let createWorktreeCalls = 0
    const mockGitService: MetisWorkWorkspaceGitServiceLike = {
      async getWorkspaceGit(cwd) {
        return { isGitRepo: true, repoRoot: cwd, mainRepoRoot: cwd, branch: 'main', dirty: false }
      },
      async createWorktree() {
        createWorktreeCalls += 1
        throw new Error('planFirst read-only planner must NEVER spawn a worktree')
      },
    }

    const sessionEventBus = new SessionEventBus({ defaultCoalesceMs: 0 })
    const fakeHost = createFakeHostRuntime(sessionEventBus)
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: fakeHost.runtime,
      workspaceGitService: mockGitService,
      sessionEventBus,
      listRegisteredWorkspaces: () => [gitWorkspace],
      hygieneIntervalMs: 0,
    })

    try {
      const res = await service.dispatchWork({
        title: '先规划后执行的多模块架构改造\n需要评估 3 个子包的接口边界并给出拆解方案',
        cwd: gitWorkspace,
        planFirst: true,
        isolation: 'auto',
      })

      assert.equal(res.work.status, 'shaping')
      assert.equal(res.work.title, '先规划后执行的多模块架构改造')
      assert.ok(res.work.livingSpec.includes('评估 3 个子包的接口边界'))
      assert.equal(res.lease?.access, 'read_only')
      assert.equal(res.lease?.isolationKind, 'none')
      assert.equal(res.lease?.checkoutPath, gitWorkspace)
      assert.equal(createWorktreeCalls, 0)

      const createdSession = fakeHost.sessions.get(res.sessionId)!
      assert.equal(createdSession.roleId, 'planner')
      assert.equal(createdSession.cwd, gitWorkspace)
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })
})
