import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { HostSessionSummary, HostRuntimeCapabilities } from '@metis/protocol'
import { createWorkKernel, METIS_SESSION_CHANNEL_ID, type Clock, type RunId } from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import type { HostSystemExecutionTurnInput } from '../src/host-runtime.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import { WorkHostEventBus } from '../src/work-event-bus.ts'
import { MetisWorkService, type MetisWorkHostRuntimeLike } from '../src/work-http.ts'

const TEST_CAPS: HostRuntimeCapabilities = {
  supportsQueue: true,
  supportsSteer: false,
  supportsFork: false,
  supportsDelete: true,
  supportsResume: true,
  supportsQuestions: false,
  supportsPermissionModes: true,
  supportsTurnDiff: false,
  supportsSubagentCancel: true,
  supportsCompact: false,
}

function makeFixedClock(startMs = 1_700_000_000_000): {
  readonly clock: Clock
  advance(ms: number): void
} {
  let current = startMs
  return {
    clock: {
      nowMs: () => current,
      nowIso: () => new Date(current).toISOString(),
    },
    advance(ms: number) {
      current += ms
    },
  }
}

interface RecordedSystemTurn {
  readonly sessionId: string
  readonly input: HostSystemExecutionTurnInput
}

function createRecoveryMockRuntime(options: {
  readonly sessions?: Map<string, HostSessionSummary>
  readonly sessionEvents?: Map<string, readonly unknown[]>
  readonly sessionEventBus?: SessionEventBus
  readonly failCreateSession?: (req: { readonly roleId?: string; readonly workId?: string }) => Error | null
} = {}) {
  const sessions = options.sessions ?? new Map<string, HostSessionSummary>()
  const sessionEvents = options.sessionEvents ?? new Map<string, readonly unknown[]>()
  const createdSessions: Array<{ readonly sessionId: string; readonly roleId?: string; readonly workId?: string }> = []
  const systemTurns: RecordedSystemTurn[] = []
  const queueResumes: Array<{ readonly sessionId: string; readonly recoveredOk: boolean }> = []
  let createdSeq = 0

  const runtime: MetisWorkHostRuntimeLike = {
    async listSessions() {
      return { sessions: [...sessions.values()] }
    },
    async getSessionSummary(sessionId: string) {
      return sessions.get(sessionId) ?? null
    },
    async getSessionEvents(query) {
      const all = sessionEvents.get(query.sessionId) ?? []
      const sinceSeq = typeof query.sinceSeq === 'number' && query.sinceSeq > 0 ? query.sinceSeq : 0
      const filtered = all.filter((item) => {
        const seq =
          item && typeof item === 'object' && typeof (item as { seq?: unknown }).seq === 'number'
            ? (item as { seq: number }).seq
            : 0
        return seq > sinceSeq
      })
      const limit = typeof query.limit === 'number' && query.limit > 0 ? query.limit : undefined
      const sliced = limit !== undefined && filtered.length > limit ? filtered.slice(0, limit) : filtered
      const hasMore = limit !== undefined && filtered.length > limit
      const lastItem = sliced[sliced.length - 1] as { seq?: number } | undefined
      const lastSeq = typeof lastItem?.seq === 'number' ? lastItem.seq : sinceSeq
      return {
        ok: true,
        sessionId: query.sessionId,
        events: sliced as never,
        lastSeq,
        nextSeq: lastSeq,
        hasMore,
      }
    },
    async createSession(req) {
      const err = options.failCreateSession?.({ roleId: req.roleId, workId: req.workId })
      if (err) throw err
      const sessionId = `sess-created-${++createdSeq}`
      createdSessions.push({ sessionId, roleId: req.roleId, workId: req.workId })
      sessions.set(sessionId, {
        sessionId,
        engineId: 'acp:agy',
        protocol: 'acp',
        cwd: req.cwd ?? process.cwd(),
        roleId: req.roleId,
        workId: req.workId,
        state: 'running',
        archived: false,
        capabilities: TEST_CAPS,
      })
      return { sessionId, provider: 'acp:agy' }
    },
    async sendPrompt() {
      return { ok: true, accepted: true }
    },
    async cancelSession() {
      return { ok: true, cancelled: true }
    },
    async sendSystemExecutionTurn(sessionId: string, input: HostSystemExecutionTurnInput) {
      systemTurns.push({ sessionId, input })
      const existing = sessions.get(sessionId)
      if (existing) {
        sessions.set(sessionId, { ...existing, state: 'running' })
      }
      return { ok: true, accepted: true, sessionId }
    },
    async resumeSessionQueueAfterRecovery(sessionId: string, recoveredOk: boolean) {
      queueResumes.push({ sessionId, recoveredOk })
      return true
    },
    getEventBus: () => options.sessionEventBus,
  }

  return { runtime, sessions, createdSessions, systemTurns, queueResumes }
}

describe('Work OS boot recovery (R0–R3, zombie idle fix, shaping planner, delegation wakeup & crash breaker)', () => {
  it('stays strictly lazy on clean METIS_HOME with zero ledger.sqlite creation', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-boot-rec-clean-'))
    const metisHome = join(tempDir, 'metis-home')
    const service = new MetisWorkService({ metisHome })
    try {
      const result = await service.runBootRecovery()
      assert.equal(result.reconciledRuns, 0)
      assert.equal(result.recoveredWorks, 0)
      assert.equal(existsSync(join(metisHome, 'work', 'ledger.sqlite')), false)
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('fixes zombie idle Run detection (I4), resumes original session via R2 with dirty summary, and auto-resumes promptQueue on settle', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-boot-rec-r2-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const sessionEventBus = new SessionEventBus()

    // Seed persisted ledger with an active Work + running Run bound to `sess-main-1`
    const seedKernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    const { work } = await seedKernel.createWork({
      title: 'Implement feature X',
      status: 'active',
    })
    const { mount } = await seedKernel.mountWorkspace(work.id, {
      driver: 'folder',
      rootPath: repoDir,
    })
    const lease = seedKernel.createLease({
      workId: work.id,
      mountId: mount.id,
      isolationKind: 'git_worktree',
      access: 'read_write',
      checkoutPath: repoDir,
      refName: 'metis/wt-x',
      baseRef: 'main',
    })
    const prevRun = seedKernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:sess-main-1',
      status: 'running',
      leaseId: lease.id,
      stage: 'active',
    })
    seedKernel.bindSessionToWork('sess-main-1', work.id, {
      runId: prevRun.id,
      mode: 'direct',
    })
    seedKernel.close()

    policyRegistry.bindSessionRole('sess-main-1', {
      roleId: 'orchestrator',
      cwd: repoDir,
      workId: work.id,
    })

    // After restart, ACP/DSH cold-loaded session returns `state: 'idle'`!
    const mock = createRecoveryMockRuntime({ sessionEventBus })
    mock.sessions.set('sess-main-1', {
      sessionId: 'sess-main-1',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: repoDir,
      roleId: 'orchestrator',
      workId: work.id,
      state: 'idle',
      archived: false,
      queuedCount: 1,
      queuePaused: true,
      queuePausedReason: 'host_restart',
      capabilities: TEST_CAPS,
    })

    const service = new MetisWorkService({
      metisHome,
      hostRuntime: mock.runtime,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      sessionEventBus,
      bootFrontierDelayMs: 60_000,
      captureWorkspaceDirtySummary: async () => 'M packages/agent-server/src/foo.ts\n?? scratch.tmp',
    })

    try {
      const res = await service.runBootRecovery()
      assert.equal(res.r2Resumed, 1)
      assert.equal(res.recoveredWorks, 1)
      assert.equal(mock.createdSessions.length, 0, 'R2 MUST reuse original session, not create a blank one')
      assert.equal(mock.systemTurns.length, 1)

      const turn = mock.systemTurns[0]!
      assert.equal(turn.sessionId, 'sess-main-1')
      assert.equal(turn.input.kind, 'host_restart_recovery')
      assert.equal(turn.input.restartRecovery?.cause, 'crash')
      assert.equal(turn.input.restartRecovery?.interruptedStage, 'active')
      assert.equal(turn.input.restartRecovery?.previousRunId, prevRun.id)
      assert.ok(
        turn.input.restartRecovery?.workspaceDirtySummary?.includes(
          'packages/agent-server/src/foo.ts',
        ),
      )

      const kernel = service.getKernel()
      assert.equal(kernel.getRun(prevRun.id)?.status, 'failed')
      assert.equal(kernel.getRun(prevRun.id)?.stopReason, 'host_restart_interrupted')
      const runs = kernel.listRuns({ workId: work.id, statuses: ['running'] })
      assert.equal(runs.length, 1)
      assert.equal(runs[0]?.leaseId, lease.id, 'R2 recovery run must preserve original ExecutionLease')

      // Simulate recovery turn finishing normally -> crash counter resets & promptQueue unpauses!
      mock.sessions.set('sess-main-1', {
        ...mock.sessions.get('sess-main-1')!,
        state: 'idle',
      })
      sessionEventBus.notify('sess-main-1')
      await new Promise((r) => setTimeout(r, 80))

      assert.ok(
        mock.queueResumes.some((entry) => entry.sessionId === 'sess-main-1' && entry.recoveredOk === true),
        'completing recovery turn must automatically resume paused promptQueue',
      )
      const trait = kernel.getWork(work.id)?.traits.hostRestartRecovery as
        | { consecutiveRestarts?: number }
        | undefined
      assert.equal(trait?.consecutiveRestarts, 0)
    } finally {
      await service.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('recovers shaping running planner with preserveShapingBeat1Guard=true while leaving discussing shaping untouched', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-boot-rec-shaping-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })

    const seedKernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    const { work: shapingActive } = await seedKernel.createWork({
      title: 'Running planner work',
      status: 'shaping',
    })
    const plannerRun = seedKernel.startRun({
      workId: shapingActive.id,
      kind: 'execute',
      executorId: 'session:sess-planner-1',
      status: 'running',
      stage: 'shaping',
    })
    seedKernel.bindSessionToWork('sess-planner-1', shapingActive.id, {
      runId: plannerRun.id,
      mode: 'ask_only',
    })

    // Second shaping work in discussing state (completed run, NO active running run)
    const { work: shapingDiscussing } = await seedKernel.createWork({
      title: 'Waiting human shaping discussion',
      status: 'shaping',
    })
    const doneRun = seedKernel.startRun({
      workId: shapingDiscussing.id,
      kind: 'execute',
      executorId: 'session:sess-planner-idle',
      status: 'completed',
      stage: 'shaping',
    })
    seedKernel.bindSessionToWork('sess-planner-idle', shapingDiscussing.id, {
      runId: doneRun.id,
      mode: 'ask_only',
    })
    seedKernel.close()

    policyRegistry.bindSessionRole('sess-planner-1', {
      roleId: 'planner',
      cwd: repoDir,
      workId: shapingActive.id,
    })
    policyRegistry.bindSessionRole('sess-planner-idle', {
      roleId: 'planner',
      cwd: repoDir,
      workId: shapingDiscussing.id,
    })

    const mock = createRecoveryMockRuntime()
    mock.sessions.set('sess-planner-1', {
      sessionId: 'sess-planner-1',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: repoDir,
      roleId: 'planner',
      workId: shapingActive.id,
      state: 'idle',
      archived: false,
      capabilities: TEST_CAPS,
    })
    mock.sessions.set('sess-planner-idle', {
      sessionId: 'sess-planner-idle',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: repoDir,
      roleId: 'planner',
      workId: shapingDiscussing.id,
      state: 'idle',
      archived: false,
      capabilities: TEST_CAPS,
    })

    const service = new MetisWorkService({
      metisHome,
      hostRuntime: mock.runtime,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      bootFrontierDelayMs: 60_000,
    })
    try {
      const res = await service.runBootRecovery()
      assert.equal(res.r2Resumed, 1)
      assert.equal(mock.systemTurns.length, 1)
      assert.equal(mock.systemTurns[0]?.sessionId, 'sess-planner-1')
      assert.equal(mock.systemTurns[0]?.input.restartRecovery?.interruptedStage, 'shaping')
      assert.equal(mock.systemTurns[0]?.input.restartRecovery?.preserveShapingBeat1Guard, true)
      // F6: shaping planner stays bound in 'direct' mode (not read-only 'ask_only')
      assert.equal(
        service.getKernel().getSubscription(METIS_SESSION_CHANNEL_ID, 'sess-planner-1')?.mode,
        'direct',
      )
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('recovers R0 approved review work (0-Token landing) and R1 interrupted independent reviewer audit', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-boot-rec-r0-r1-'))
    const metisHome = join(tempDir, 'metis-home')

    const seedKernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    // R0: review work with fresh approved independent reviewer artifact & no awaitingLanding
    const { work: r0Work } = await seedKernel.createWork({
      title: 'Approved review work ready to land',
      status: 'review',
      autonomy: 'auto',
    })
    const execRun0 = seedKernel.startRun({
      workId: r0Work.id,
      kind: 'execute',
      executorId: 'session:sess-exec-0',
      status: 'completed',
      stage: 'active',
    })
    const auditRun0 = seedKernel.startRun({
      workId: r0Work.id,
      kind: 'audit',
      executorId: 'audit:reviewer:sess-rev-0',
      status: 'completed',
      stage: 'review',
    })
    const snapshotKey0 = `${execRun0.id}:nodiff:inplace`
    seedKernel.recordArtifact({
      workId: r0Work.id,
      runId: auditRun0.id,
      kind: 'review',
      title: 'Independent Review',
      l1Summary: 'Approved',
      originRoleId: 'reviewer',
      stage: 'review',
      l2Detail: {
        verdict: 'approved',
        reviewerSessionId: 'sess-rev-0',
        snapshotKey: snapshotKey0,
      },
    })

    // R1: review work whose independent reviewer audit run was interrupted mid-flight
    const { work: r1Work } = await seedKernel.createWork({
      title: 'Interrupted audit work',
      status: 'review',
      autonomy: 'auto',
    })
    seedKernel.startRun({
      workId: r1Work.id,
      kind: 'execute',
      executorId: 'session:sess-exec-1',
      status: 'completed',
      stage: 'active',
    })
    const interruptedAuditRun = seedKernel.startRun({
      workId: r1Work.id,
      kind: 'audit',
      executorId: 'audit:reviewer:sess-rev-dead',
      status: 'running',
      stage: 'review',
    })
    // R1-fail (F6): review work whose reviewer relaunch fails must NOT increment r1Relaunched
    const { work: r1FailWork } = await seedKernel.createWork({
      title: 'Interrupted audit whose relaunch fails',
      status: 'review',
      autonomy: 'auto',
    })
    seedKernel.startRun({
      workId: r1FailWork.id,
      kind: 'execute',
      executorId: 'session:sess-exec-2',
      status: 'completed',
      stage: 'active',
    })
    seedKernel.startRun({
      workId: r1FailWork.id,
      kind: 'audit',
      executorId: 'audit:reviewer:sess-rev-dead-2',
      status: 'running',
      stage: 'review',
    })
    seedKernel.close()

    const mock = createRecoveryMockRuntime({
      failCreateSession: (req) =>
        req.workId === r1FailWork.id ? new Error('reviewer engine unavailable') : null,
    })
    const service = new MetisWorkService({
      metisHome,
      hostRuntime: mock.runtime,
      bootFrontierDelayMs: 60_000,
    })
    try {
      const res = await service.runBootRecovery()
      assert.equal(res.r0Enqueued, 1)
      assert.equal(res.r1Relaunched, 1)

      const kernel = service.getKernel()
      assert.equal(kernel.getWork(r0Work.id)?.status, 'done', 'R0 must land approved work with 0 LLM tokens')
      assert.equal(kernel.getRun(interruptedAuditRun.id)?.status, 'failed')
      assert.equal(
        mock.createdSessions.some((s) => s.roleId === 'reviewer' && s.workId === r1Work.id),
        true,
        'R1 must relaunch independent read-only reviewer',
      )
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('breaks async parent-child delegation deadlock by reconciling child Run and waking idle parent with subagentOutcomes', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-boot-rec-deleg-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })

    const seedKernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    const { work } = await seedKernel.createWork({
      title: 'Parent waiting on async worker',
      status: 'active',
    })
    // Parent run already completed its turn (waiting for async child notification)
    const parentRun = seedKernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:sess-parent-1',
      status: 'completed',
      stage: 'active',
    })
    seedKernel.bindSessionToWork('sess-parent-1', work.id, {
      runId: parentRun.id,
      mode: 'direct',
    })
    // Child 1: long-running (>250 events) continuable child that finished Turn 1 then crashed mid-Turn 2
    const childRun = seedKernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'delegation:worker:sess-child-1',
      status: 'running',
      stage: 'active',
    })
    // Child 2: drain-parked delegation run with realistic lastSeq > 0 (must stay 'cancelled', NEVER 'completed')
    const parkedChildRun = seedKernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'delegation:worker:sess-child-2',
      status: 'parked',
      stopReason: 'host_draining_parked',
      stage: 'active',
    })
    // Child 3: long-running (>250 events) crashed delegation whose TRUE tail ends cleanly with turn_complete(end_turn)
    const completedChildRun = seedKernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'delegation:explorer:sess-child-3',
      status: 'running',
      stage: 'active',
    })
    // Child 4: crashed delegation whose trailing turn_complete carries an `error` string (must fail closed to 'cancelled')
    const erroredTurnCompleteRun = seedKernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'delegation:worker:sess-child-4',
      status: 'running',
      stage: 'active',
    })
    const parkedCompletedChildRun = seedKernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'delegation:worker:sess-child-5',
      status: 'parked',
      stopReason: 'host_draining_parked',
      stage: 'active',
    })
    seedKernel.close()

    policyRegistry.bindSessionRole('sess-parent-1', {
      roleId: 'orchestrator',
      cwd: repoDir,
      workId: work.id,
    })
    policyRegistry.bindSessionRole('sess-child-1', {
      roleId: 'worker',
      cwd: repoDir,
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      workId: work.id,
    })
    policyRegistry.bindSessionRole('sess-child-2', {
      roleId: 'worker',
      cwd: repoDir,
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      workId: work.id,
    })
    policyRegistry.bindSessionRole('sess-child-3', {
      roleId: 'explorer',
      cwd: repoDir,
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      workId: work.id,
    })
    policyRegistry.bindSessionRole('sess-child-4', {
      roleId: 'worker',
      cwd: repoDir,
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      workId: work.id,
    })
    policyRegistry.bindSessionRole('sess-child-5', {
      roleId: 'worker',
      cwd: repoDir,
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      workId: work.id,
    })

    // Realistic normalized MetisSessionEvent streams (F9: >520 events to exercise pagination past 500-event page!)
    const longCrashedChildEvents: unknown[] = [
      { seq: 1, kind: 'user_message', text: 'Turn 1' },
      { seq: 2, kind: 'assistant_message', text: 'Turn 1 complete' },
      { seq: 3, kind: 'turn_complete', stopReason: 'end_turn' },
      { seq: 4, kind: 'user_message', text: 'Turn 2 follow-up' },
      ...Array.from({ length: 520 }, (_, i) => ({
        seq: 5 + i,
        kind: 'assistant_delta',
        text: `chunk-${i}`,
      })),
      { seq: 525, kind: 'state_change', state: 'running' },
    ]
    const longCompletedChildEvents: unknown[] = [
      { seq: 1, kind: 'user_message', text: 'Explore codebase' },
      ...Array.from({ length: 520 }, (_, i) => ({
        seq: 2 + i,
        kind: 'assistant_delta',
        text: `finding-${i}`,
      })),
      { seq: 522, kind: 'assistant_message', text: 'Findings ready.' },
      { seq: 523, kind: 'turn_complete', stopReason: 'end_turn' },
      { seq: 524, kind: 'usage', inputTokens: 100, outputTokens: 50 },
      { seq: 525, kind: 'state_change', state: 'idle' },
    ]
    const sessionEvents = new Map<string, readonly unknown[]>([
      ['sess-child-1', longCrashedChildEvents],
      [
        'sess-child-2',
        [
          { seq: 1, kind: 'user_message', text: 'Work on slice B' },
          { seq: 2, kind: 'turn_complete', stopReason: 'cancelled' },
        ],
      ],
      ['sess-child-3', longCompletedChildEvents],
      [
        'sess-child-4',
        [
          { seq: 1, kind: 'user_message', text: 'Run checks' },
          { seq: 2, kind: 'turn_complete', stopReason: 'end_turn', error: 'upstream socket closed' },
        ],
      ],
      [
        'sess-child-5',
        [
          { seq: 1, kind: 'user_message', text: 'Quick slice E' },
          { seq: 2, kind: 'assistant_message', text: 'Slice E finished cleanly during drain.' },
          { seq: 3, kind: 'turn_complete', stopReason: 'end_turn' },
        ],
      ],
    ])
    const mock = createRecoveryMockRuntime({ sessionEvents })
    mock.sessions.set('sess-parent-1', {
      sessionId: 'sess-parent-1',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: repoDir,
      roleId: 'orchestrator',
      workId: work.id,
      state: 'idle',
      archived: false,
      capabilities: TEST_CAPS,
    })
    mock.sessions.set('sess-child-1', {
      sessionId: 'sess-child-1',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: repoDir,
      roleId: 'worker',
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      title: 'Worker slice A (Turn 2 crashed)',
      state: 'idle',
      lastSeq: 525,
      archived: false,
      capabilities: TEST_CAPS,
    })
    mock.sessions.set('sess-child-2', {
      sessionId: 'sess-child-2',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: repoDir,
      roleId: 'worker',
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      title: 'Worker slice B (drain parked)',
      state: 'idle',
      lastSeq: 9,
      archived: false,
      capabilities: TEST_CAPS,
    })
    mock.sessions.set('sess-child-3', {
      sessionId: 'sess-child-3',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: repoDir,
      roleId: 'explorer',
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      title: 'Explorer slice C (>520 events cleanly completed)',
      state: 'idle',
      lastSeq: 525,
      archived: false,
      capabilities: TEST_CAPS,
    })
    mock.sessions.set('sess-child-4', {
      sessionId: 'sess-child-4',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: repoDir,
      roleId: 'worker',
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      title: 'Worker slice D (errored turn_complete)',
      state: 'idle',
      lastSeq: 2,
      archived: false,
      capabilities: TEST_CAPS,
    })
    mock.sessions.set('sess-child-5', {
      sessionId: 'sess-child-5',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: repoDir,
      roleId: 'worker',
      origin: 'subagent',
      parentSessionId: 'sess-parent-1',
      title: 'Worker slice E (finished cleanly during drain)',
      state: 'idle',
      lastSeq: 3,
      archived: false,
      capabilities: TEST_CAPS,
    })

    const service = new MetisWorkService({
      metisHome,
      hostRuntime: mock.runtime,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      bootFrontierDelayMs: 60_000,
    })
    try {
      const res = await service.runBootRecovery()
      assert.equal(res.r2Resumed, 1)
      assert.equal(service.getKernel().getRun(childRun.id)?.status, 'cancelled')
      assert.equal(service.getKernel().getRun(parkedChildRun.id)?.status, 'cancelled')
      assert.equal(service.getKernel().getRun(parkedChildRun.id)?.stopReason, 'host_draining_parked')
      assert.equal(service.getKernel().getRun(completedChildRun.id)?.status, 'completed')
      assert.equal(service.getKernel().getRun(erroredTurnCompleteRun.id)?.status, 'cancelled')
      assert.equal(service.getKernel().getRun(parkedCompletedChildRun.id)?.status, 'completed')
      assert.equal(mock.systemTurns.length, 1)
      const turn = mock.systemTurns[0]!
      assert.equal(turn.sessionId, 'sess-parent-1')
      assert.equal(turn.input.kind, 'host_restart_recovery')
      const outcomes = turn.input.restartRecovery?.subagentOutcomes ?? []
      assert.equal(outcomes.length, 5)
      assert.equal(outcomes.find((o) => o.childSessionId === 'sess-child-1')?.status, 'cancelled')
      assert.equal(outcomes.find((o) => o.childSessionId === 'sess-child-2')?.status, 'cancelled')
      assert.equal(outcomes.find((o) => o.childSessionId === 'sess-child-3')?.status, 'completed')
      assert.equal(outcomes.find((o) => o.childSessionId === 'sess-child-4')?.status, 'cancelled')
      assert.equal(outcomes.find((o) => o.childSessionId === 'sess-child-5')?.status, 'completed')
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('exempts planned_drain from crash circuit breaker (3x consecutive OK) and trips R3 on 2nd crash within 10 min', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-boot-rec-breaker-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const fakeClock = makeFixedClock(1_700_000_000_000)

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })

    const seedKernel = createWorkKernel({ dataDir: join(metisHome, 'work'), clock: fakeClock.clock })
    const { work } = await seedKernel.createWork({
      title: 'Long running server upgrade task',
      status: 'active',
    })
    seedKernel.close()

    policyRegistry.bindSessionRole('sess-breaker-1', {
      roleId: 'orchestrator',
      cwd: repoDir,
      workId: work.id,
    })

    // 1. Three consecutive planned_drain restarts -> ALL recover, crash counter stays 0 (Invariant I3)
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      const k = createWorkKernel({ dataDir: join(metisHome, 'work'), clock: fakeClock.clock })
      const parkedRun = k.startRun({
        workId: work.id,
        kind: 'execute',
        executorId: 'session:sess-breaker-1',
        status: 'parked',
        stopReason: 'host_draining_parked',
        stage: 'active',
      })
      k.bindSessionToWork('sess-breaker-1', work.id, { runId: parkedRun.id, mode: 'direct' })
      k.close()

      const mock = createRecoveryMockRuntime()
      mock.sessions.set('sess-breaker-1', {
        sessionId: 'sess-breaker-1',
        engineId: 'acp:agy',
        protocol: 'acp',
        cwd: repoDir,
        roleId: 'orchestrator',
        workId: work.id,
        state: 'idle',
        archived: false,
        capabilities: TEST_CAPS,
      })

      const svc = new MetisWorkService({
        metisHome,
        hostRuntime: mock.runtime,
        roleRegistry,
        sessionPolicyRegistry: policyRegistry,
        clock: fakeClock.clock,
        bootFrontierDelayMs: 60_000,
      })
      try {
        const res = await svc.runBootRecovery()
        assert.equal(res.r2Resumed, 1, `planned_drain cycle ${cycle} must auto-resume`)
        assert.equal(res.circuitBrokenWorks, 0)
        assert.equal(svc.getKernel().getRun(parkedRun.id)?.status, 'rotated')
        const trait = svc.getKernel().getWork(work.id)?.traits.hostRestartRecovery as
          | { consecutiveRestarts?: number }
          | undefined
        assert.equal(trait?.consecutiveRestarts ?? 0, 0)
        // Mark the newly launched recovery run completed so next cycle starts cleanly from parkedRun
        for (const r of svc.getKernel().listRuns({ workId: work.id, statuses: ['running'] })) {
          svc.getKernel().updateRun(r.id, { status: 'completed', stopReason: 'completed' })
        }
      } finally {
        await svc.dispose()
      }
      fakeClock.advance(30_000)
    }

    // 2. Unexpected crash #1 within 10 min -> auto-recovers (consecutiveRestarts = 1)
    {
      const k = createWorkKernel({ dataDir: join(metisHome, 'work'), clock: fakeClock.clock })
      const crashRun1 = k.startRun({
        workId: work.id,
        kind: 'execute',
        executorId: 'session:sess-breaker-1',
        status: 'running',
        stage: 'active',
      })
      k.bindSessionToWork('sess-breaker-1', work.id, { runId: crashRun1.id, mode: 'direct' })
      k.close()

      const mock = createRecoveryMockRuntime()
      mock.sessions.set('sess-breaker-1', {
        sessionId: 'sess-breaker-1',
        engineId: 'acp:agy',
        protocol: 'acp',
        cwd: repoDir,
        roleId: 'orchestrator',
        workId: work.id,
        state: 'idle',
        archived: false,
        capabilities: TEST_CAPS,
      })
      const svc = new MetisWorkService({
        metisHome,
        hostRuntime: mock.runtime,
        roleRegistry,
        sessionPolicyRegistry: policyRegistry,
        clock: fakeClock.clock,
        bootFrontierDelayMs: 60_000,
      })
      try {
        const res = await svc.runBootRecovery()
        assert.equal(res.r2Resumed, 1)
        assert.equal(res.circuitBrokenWorks, 0)
        // Leave the recovery run in 'running' to simulate crashing AGAIN immediately!
      } finally {
        // Close kernel directly without aborting recovery run (simulate SIGKILL crash!)
        const openK = svc.getKernel()
        const runningRuns = openK.listRuns({ workId: work.id, statuses: ['running'] })
        assert.equal(runningRuns.length, 1)
        const crashedAgainId = runningRuns[0]!.id
        await svc.dispose()
        // Re-seed that run back to 'running' as SIGKILL leaves it on disk
        const k2 = createWorkKernel({ dataDir: join(metisHome, 'work'), clock: fakeClock.clock })
        k2.updateRun(crashedAgainId as RunId, { status: 'running' })
        k2.close()
      }
    }

    // 3. Unexpected crash #2 within 10 min -> TRIPS R3 CIRCUIT BREAKER!
    fakeClock.advance(60_000)
    {
      const mock = createRecoveryMockRuntime()
      mock.sessions.set('sess-breaker-1', {
        sessionId: 'sess-breaker-1',
        engineId: 'acp:agy',
        protocol: 'acp',
        cwd: repoDir,
        roleId: 'orchestrator',
        workId: work.id,
        state: 'idle',
        archived: false,
        capabilities: TEST_CAPS,
      })
      const eventBus = new WorkHostEventBus()
      const svc = new MetisWorkService({
        metisHome,
        hostRuntime: mock.runtime,
        roleRegistry,
        sessionPolicyRegistry: policyRegistry,
        eventBus,
        clock: fakeClock.clock,
        bootFrontierDelayMs: 60_000,
      })
      try {
        const res = await svc.runBootRecovery()
        assert.equal(res.circuitBrokenWorks, 1)
        assert.equal(res.r2Resumed, 0)
        assert.equal(mock.systemTurns.length, 0)
        const streamSnap = await eventBus.waitForEvents({ afterSeq: 0, waitMs: 0 })
        assert.ok(streamSnap.events.some((ev) => ev.kind === 'decision_queue_updated'))
        const detail = svc.getItem(work.id)
        assert.equal(detail.work.liveExecution?.state, 'awaiting_human')
        assert.equal(detail.work.liveExecution?.stopReason, 'host_restart_interrupted')
        assert.ok(
          mock.queueResumes.some((q) => q.sessionId === 'sess-breaker-1' && q.recoveredOk === false),
          'circuit breaker must keep promptQueue paused with recovery_failed',
        )
      } finally {
        await svc.dispose()
        safeRemoveTree(tempDir)
      }
    }
  })

  it('persists Autopilot pause state across restart and wakes frontier scheduler on boot when unpaused', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-boot-rec-autopilot-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    // 1. Seed a ready auto Work and pause Autopilot explicitly
    const svc1 = new MetisWorkService({ metisHome, cwd: repoDir })
    let readyWorkId = ''
    try {
      const k = svc1.getKernel()
      const { work } = await k.createWork({
        title: 'Queued auto work',
        status: 'ready',
        autonomy: 'auto',
      })
      await k.mountWorkspace(work.id, {
        driver: 'folder',
        rootPath: repoDir,
      })
      readyWorkId = work.id
      svc1.updateAutopilot({ paused: true, reason: 'night maintenance', actor: 'human' })
      assert.equal(existsSync(join(metisHome, 'work', 'runtime-state.json')), true)
    } finally {
      await svc1.dispose()
    }

    // 2. Restart -> Autopilot MUST stay paused and NOT dispatch readyWorkId
    const mock2 = createRecoveryMockRuntime()
    const svc2 = new MetisWorkService({
      metisHome,
      cwd: repoDir,
      hostRuntime: mock2.runtime,
      listRegisteredWorkspaces: () => [repoDir],
      bootFrontierDelayMs: 10,
    })
    try {
      await svc2.runBootRecovery()
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(svc2.getAutopilotStatus().paused, true)
      assert.equal(svc2.getAutopilotStatus().pausedReason, 'night maintenance')
      assert.equal(svc2.getKernel().getWork(readyWorkId as never)?.status, 'ready')

      // Now human unpauses Autopilot -> persists paused=false
      svc2.updateAutopilot({ paused: false, actor: 'human' })
    } finally {
      await svc2.dispose()
    }

    // 3. Restart while unpaused -> boot recovery wakes frontier tick and dispatches readyWorkId!
    // Reset work to ready in case svc2 dispatched it during unpause
    const resetK = createWorkKernel({ dataDir: join(metisHome, 'work') })
    if (resetK.getWork(readyWorkId as never)?.status === 'active') {
      resetK.transitionWork(readyWorkId as never, 'ready', { reason: 'reset_for_boot_test' })
    }
    resetK.close()

    const mock3 = createRecoveryMockRuntime()
    const svc3 = new MetisWorkService({
      metisHome,
      cwd: repoDir,
      hostRuntime: mock3.runtime,
      listRegisteredWorkspaces: () => [repoDir],
      bootFrontierDelayMs: 15,
    })
    try {
      await svc3.runBootRecovery()
      const deadline = Date.now() + 2_000
      while (
        svc3.getKernel().getWork(readyWorkId as never)?.status !== 'active' &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(svc3.getAutopilotStatus().paused, false)
      assert.equal(svc3.getKernel().getWork(readyWorkId as never)?.status, 'active')
    } finally {
      await svc3.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('F2: early listItems()/getBridge() before runBootRecovery() routes through single-flight R0-R3 without rolling active back to ready', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-boot-rec-f2-race-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })

    const seedKernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    const { work } = await seedKernel.createWork({
      title: 'Early HTTP read race work',
      status: 'active',
    })
    const crashedRun = seedKernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:sess-early-race',
      status: 'running',
      stage: 'active',
    })
    seedKernel.bindSessionToWork('sess-early-race', work.id, {
      runId: crashedRun.id,
      mode: 'direct',
    })
    seedKernel.close()

    policyRegistry.bindSessionRole('sess-early-race', {
      roleId: 'orchestrator',
      cwd: repoDir,
      workId: work.id,
    })

    const mock = createRecoveryMockRuntime()
    mock.sessions.set('sess-early-race', {
      sessionId: 'sess-early-race',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: repoDir,
      roleId: 'orchestrator',
      workId: work.id,
      state: 'idle',
      archived: false,
      capabilities: TEST_CAPS,
    })

    const service = new MetisWorkService({
      metisHome,
      hostRuntime: mock.runtime,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      bootFrontierDelayMs: 60_000,
    })

    try {
      // Simulate Desktop/CLI hitting listItems() and getBridge() BEFORE post-boot runBootRecovery()!
      service.listItems()
      await service.getBridge()
      // Subsequent runBootRecovery() call must cleanly deduplicate / return without duplicating turns
      await service.runBootRecovery()

      assert.equal(
        service.getKernel().getWork(work.id)?.status,
        'active',
        'early ensureOpen() must NEVER roll crashed active work back to ready before R2 recovery',
      )
      assert.equal(mock.systemTurns.length, 1)
      assert.equal(mock.systemTurns[0]?.sessionId, 'sess-early-race')
      assert.equal(mock.systemTurns[0]?.input.kind, 'host_restart_recovery')
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('F14: reconciles crashed non-session metis-host askWork runs on boot recovery without leaving them stuck running', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-boot-rec-f14-host-ask-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })

    const seedKernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    const { work } = await seedKernel.createWork({
      title: 'Work with crashed metis-host askWork run',
      status: 'active',
    })
    // Seed a bound idle session too, to verify reconciling a non-session `metis-host` ask run
    // does NOT spuriously send a recovery prompt or trip crash counters on the work.
    seedKernel.bindSessionToWork('sess-unrelated-idle', work.id, { mode: 'direct' })
    const crashedHostAskRun = seedKernel.startRun({
      workId: work.id,
      kind: 'ask',
      executorId: 'metis-host',
      status: 'running',
      stage: 'active',
      summary: 'host askWork in-flight before crash',
    })
    seedKernel.close()

    const mock = createRecoveryMockRuntime()
    mock.sessions.set('sess-unrelated-idle', {
      sessionId: 'sess-unrelated-idle',
      engineId: 'acp:agy',
      protocol: 'acp',
      cwd: repoDir,
      roleId: 'orchestrator',
      workId: work.id,
      state: 'idle',
      archived: false,
      capabilities: TEST_CAPS,
    })

    const service = new MetisWorkService({
      metisHome,
      hostRuntime: mock.runtime,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      bootFrontierDelayMs: 60_000,
    })
    try {
      const res = await service.runBootRecovery()
      assert.equal(res.reconciledRuns, 1)
      assert.equal(res.r2Resumed, 0)
      assert.equal(res.circuitBrokenWorks, 0)

      const reconciledRun = service.getKernel().getRun(crashedHostAskRun.id)
      assert.equal(reconciledRun?.status, 'failed')
      assert.equal(reconciledRun?.stopReason, 'host_restart_interrupted')
      assert.equal(service.getKernel().getWork(work.id)?.status, 'active')
      assert.equal(service.getKernel().getWork(work.id)?.traits.hostRestartRecovery, undefined)
      assert.equal(mock.systemTurns.length, 0)
    } finally {
      await service.dispose()
      safeRemoveTree(tempDir)
    }
  })
})
