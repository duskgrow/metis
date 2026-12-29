import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createWorkKernel } from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisFileArtifactStore } from '../src/metis-file-artifact-store.ts'
import {
  HostLifecycleCoordinator,
  parseHostDrainTimeoutMs,
} from '../src/host-lifecycle-coordinator.ts'
import { createHostRuntimeFetchHandler, MetisHostRuntime } from '../src/host-runtime.ts'
import { MetisDelegationService } from '../src/metis-delegation-service.ts'
import { MetisRoleRegistry } from '../src/roles.ts'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { MetisSessionPolicyRegistry } from '../src/session-policy-registry.ts'
import {
  attachDelegationWorkLifecycleSync,
  createDelegationWorkBinder,
  createWorkFetchHandler,
  MetisWorkService,
  WorkHttpError,
} from '../src/work-http.ts'
import { WorkIntegrationQueue } from '../src/work-integration-queue.ts'
import { WorkLeaseCoordinator } from '../src/work-leases.ts'

describe('HostLifecycleCoordinator & graceful drain invariants', () => {
  it('drains naturally when short turns finish within drainTimeoutMs and awaits full dispose', async () => {
    let activeSessions = 1
    let activeIntegrations = 0
    let activityListener: (() => void) | null = null
    let parkCalled = 0
    let disposeCompleted = false
    let autopilotPausedForDrain = false
    let integrationPaused = false
    const drainEvents: Array<{ draining: boolean; startedAt?: string }> = []

    const coordinator = new HostLifecycleCoordinator({
      defaultDrainTimeoutMs: 500,
      disposeGraceMs: 500,
      onDrainStateChanged: (ev) => drainEvents.push(ev),
      pauseAutopilotForDrain: () => {
        autopilotPausedForDrain = true
      },
      pauseIntegrationQueueNewEnqueues: () => {
        integrationPaused = true
      },
      countActiveExecutionUnits: async () => ({ activeSessions, activeIntegrations }),
      waitForIntegrationIdle: async () => true,
      subscribeActivityChange: (listener) => {
        activityListener = listener
        return () => {
          activityListener = null
        }
      },
      parkActiveRunsForDrain: async () => {
        parkCalled += 1
        return 1
      },
      disposeAllServicesAsync: async () => {
        await new Promise((r) => setTimeout(r, 20))
        disposeCompleted = true
      },
    })

    const drainPromise = coordinator.drainAndPark({ reason: 'SIGTERM' })
    assert.equal(coordinator.isDraining(), true)
    assert.equal(autopilotPausedForDrain, true)
    assert.equal(integrationPaused, true)
    assert.equal(drainEvents.length, 1)
    assert.equal(drainEvents[0]?.draining, true)

    // Short turn finishes before deadline
    setTimeout(() => {
      activeSessions = 0
      activityListener?.()
    }, 25)

    const result = await drainPromise
    assert.equal(result.state, 'drained')
    assert.equal(result.parkedRuns, 0)
    assert.equal(parkCalled, 0)
    assert.equal(disposeCompleted, true)

    // Single-flight idempotency
    const second = await coordinator.drainAndPark({ reason: 'SIGTERM' })
    assert.equal(second.state, 'drained')
  })

  it('rejects new intake with 503 SERVER_DRAINING, lets in-flight WorkIntegrationQueue finish, parks long runs cleanly without dispose overwrite (I5), and preserves runtime-state.json', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-drain-integration-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    const worktreeDir = join(tempDir, 'wt')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(worktreeDir, { recursive: true })
    const cancelledForDrain: string[] = []

    let releaseIntegration!: () => void
    let integrationStarted!: () => void
    const integrationStartedPromise = new Promise<void>((r) => {
      integrationStarted = r
    })
    let integrationFinished = false
    let squashCalls = 0
    let secondIntegrationAttempted = false

    const workService = new MetisWorkService({
      metisHome,
      hostRuntime: {
        createSession: async () => ({ sessionId: 'sess-new', provider: 'dsh' }),
        sendPrompt: async () => ({}),
        cancelSession: async () => ({}),
        cancelSessionForDrain: async (sessionId: string) => {
          cancelledForDrain.push(sessionId)
          return { ok: true, sessionId, cancelled: true }
        },
        getSessionSummary: async () => ({
          sessionId: 'sess-long-1',
          engineId: 'acp:agy',
          protocol: 'acp',
          cwd: repoDir,
          state: 'running',
          archived: false,
          capabilities: {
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
          },
        }),
      },
    })

    const leaseCoordinator = new WorkLeaseCoordinator()
    const integrationQueue = new WorkIntegrationQueue({
      leaseCoordinator,
      squashAndRebase: async () => {
        squashCalls += 1
        if (squashCalls > 1) {
          secondIntegrationAttempted = true
        }
        integrationStarted()
        await new Promise<void>((r) => {
          releaseIntegration = r
        })
        integrationFinished = true
        return { ok: true, headSha: 'abc1234', summary: 'rebased' }
      },
      fastForwardTarget: async () => ({ ok: true, headSha: 'abc1234' }),
    })

    const hostRuntime = new MetisHostRuntime([])
    try {
      // Seed an active running Work run + an in-flight isolated landing
      const kernel = workService.getKernel()
      const mount = kernel.repo.upsertMount({ driver: 'git', rootPath: repoDir })
      const { work: longWork } = await kernel.createWork({
        title: 'Long running task',
        status: 'active',
        workspaceMountId: mount.id,
      })
      const longRun = kernel.startRun({
        workId: longWork.id,
        kind: 'execute',
        executorId: 'session:sess-long-1',
        status: 'running',
        stage: 'active',
      })

      // Also verify runtime-state.json: user explicitly sets autopilot paused = false (resumed)
      workService.updateAutopilot({ paused: false, actor: 'human' })
      const stateFile = join(metisHome, 'work', 'runtime-state.json')
      assert.equal(existsSync(stateFile), true)
      assert.equal(
        (JSON.parse(readFileSync(stateFile, 'utf8')) as { autopilotPaused: boolean })
          .autopilotPaused,
        false,
      )

      // Seed a second work in review with an active worktree lease to exercise in-flight WorkIntegrationQueue
      const { work: landingWork } = await kernel.createWork({
        title: 'In-flight landing work',
        status: 'review',
        workspaceMountId: mount.id,
      })
      kernel.createLease({
        workId: landingWork.id,
        mountId: mount.id,
        isolationKind: 'git_worktree',
        access: 'read_write',
        checkoutPath: worktreeDir,
        refName: 'metis/wt-test',
        baseRef: 'main',
      })
      const { work: queuedLandingWork } = await kernel.createWork({
        title: 'Queued landing work during drain',
        status: 'review',
        workspaceMountId: mount.id,
      })
      kernel.createLease({
        workId: queuedLandingWork.id,
        mountId: mount.id,
        isolationKind: 'git_worktree',
        access: 'read_write',
        checkoutPath: worktreeDir,
        refName: 'metis/wt-test-2',
        baseRef: 'main',
      })

      // Start the in-flight integration BEFORE drain begins
      const inFlightLandingPromise = integrationQueue.enqueueLanding(kernel, landingWork.id)
      await integrationStartedPromise
      assert.equal(integrationQueue.getActiveCount(), 1)

      let disposeOrder: string[] = []
      const coordinator = new HostLifecycleCoordinator({
        defaultDrainTimeoutMs: 120,
        disposeGraceMs: 500,
        pauseAutopilotForDrain: () => workService.pauseAutopilotForDrain(),
        pauseIntegrationQueueNewEnqueues: () => integrationQueue.pauseNewDequeues(),
        countActiveExecutionUnits: async () => ({
          activeSessions: 1, // longRun stays running until parked
          activeIntegrations: integrationQueue.getActiveCount(),
        }),
        waitForIntegrationIdle: (ms) => integrationQueue.waitForIdle(ms),
        subscribeActivityChange: () => () => {},
        parkActiveRunsForDrain: async (reason) => {
          disposeOrder.push('park')
          return workService.parkActiveRunsForDrain(reason as 'host_draining_parked')
        },
        disposeAllServicesAsync: async () => {
          disposeOrder.push('dispose')
          await workService.dispose()
        },
      })

      const runtimeFetch = createHostRuntimeFetchHandler(hostRuntime, {
        lifecycleCoordinator: coordinator,
      })
      const workFetch = createWorkFetchHandler(workService, {
        lifecycleCoordinator: coordinator,
      })

      const drainPromise = coordinator.drainAndPark({ reason: 'SIGTERM' })

      // 1. Intake routes return 503 SERVER_DRAINING with Retry-After: 5
      const promptRes = await runtimeFetch(
        new Request('http://127.0.0.1/api/metis/sessions/prompt', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 'sess-1', text: 'hello' }),
        }),
      )
      assert.equal(promptRes.status, 503)
      assert.equal(promptRes.headers.get('retry-after'), '5')
      const promptJson = (await promptRes.json()) as { ok: boolean; code: string }
      assert.equal(promptJson.ok, false)
      assert.equal(promptJson.code, 'SERVER_DRAINING')

      const dispatchRes = await workFetch(
        new Request('http://127.0.0.1/api/metis/work/dispatch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'New work', cwd: repoDir }),
        }),
      )
      assert.equal(dispatchRes.status, 503)
      assert.equal(((await dispatchRes.json()) as { code: string }).code, 'SERVER_DRAINING')

      const sidecarRes = await workFetch(
        new Request('http://127.0.0.1/api/metis/work/sidecar/ask', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ question: 'quick?' }),
        }),
      )
      assert.equal(sidecarRes.status, 503)

      // 2. New integration enqueue during drain is explicitly marked deferredForDrain (F1)
      const secondLanding = await integrationQueue.enqueueLanding(kernel, queuedLandingWork.id)
      assert.equal(secondLanding.deferredForDrain, true)
      assert.equal(secondIntegrationAttempted, false)

      // 2b. HTTP approve & land_integration during drain reject with 503 SERVER_DRAINING (F1)
      const approveRes = await workFetch(
        new Request('http://127.0.0.1/api/metis/work/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workId: queuedLandingWork.id, action: 'approve' }),
        }),
      )
      assert.equal(approveRes.status, 503)
      assert.equal(((await approveRes.json()) as { code: string }).code, 'SERVER_DRAINING')

      const landRes = await workFetch(
        new Request('http://127.0.0.1/api/metis/work/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workId: queuedLandingWork.id, action: 'land_integration' }),
        }),
      )
      assert.equal(landRes.status, 503)

      // 3. In-flight integration finishes atomically within drain window
      releaseIntegration()
      await inFlightLandingPromise
      assert.equal(integrationFinished, true)
      assert.equal(integrationQueue.getActiveCount(), 0)

      // 4. Drain timeout expires -> parks longRun BEFORE dispose() runs (Invariant I5)
      const drainStatus = await drainPromise
      assert.equal(drainStatus.state, 'parked')
      assert.equal(drainStatus.parkedRuns, 1)
      assert.deepEqual(disposeOrder, ['park', 'dispose'])
      assert.deepEqual(cancelledForDrain, ['sess-long-1'])

      // 5. Reopen SQLite from disk and verify longRun persisted as 'parked' / 'host_draining_parked'
      //    (NOT overwritten to 'cancelled' by workService.dispose())
      const reopenedKernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
      try {
        const persistedRun = reopenedKernel.getRun(longRun.id)
        assert.equal(persistedRun?.status, 'parked')
        assert.equal(persistedRun?.stopReason, 'host_draining_parked')
      } finally {
        reopenedKernel.close()
      }

      // 6. Persisted runtime-state.json MUST remain untouched (autopilotPaused === false)
      assert.equal(
        (JSON.parse(readFileSync(stateFile, 'utf8')) as { autopilotPaused: boolean })
          .autopilotPaused,
        false,
      )
    } finally {
      await workService.dispose().catch(() => {})
      safeRemoveTree(tempDir)
    }
  })

  it('clamps METIS_DRAIN_TIMEOUT_MS into [1_000, 300_000]', () => {
    assert.equal(parseHostDrainTimeoutMs(undefined), 25_000)
    assert.equal(parseHostDrainTimeoutMs('invalid'), 25_000)
    assert.equal(parseHostDrainTimeoutMs('100'), 1_000)
    assert.equal(parseHostDrainTimeoutMs('9999999'), 300_000)
    assert.equal(parseHostDrainTimeoutMs('15000'), 15_000)
  })

  it('F1 + F4: keeps unmerged Git works in review during drain (never false done) and protects parked runs from cancel-induced session error overwrite', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-drain-f1-f4-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    const wtDir = join(tempDir, 'wt')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(wtDir, { recursive: true })

    const sessionEventBus = new SessionEventBus()
    let sessionState: 'running' | 'error' = 'running'

    const workService = new MetisWorkService({
      metisHome,
      sessionEventBus,
      hostRuntime: {
        getEventBus: () => sessionEventBus,
        listSessions: async () => ({
          sessions: [
            {
              sessionId: 'sess-err-on-drain',
              engineId: 'acp:agy',
              protocol: 'acp',
              cwd: repoDir,
              state: sessionState,
              archived: false,
              capabilities: {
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
              },
            },
          ],
        }),
        getSessionSummary: async () => ({
          sessionId: 'sess-err-on-drain',
          engineId: 'acp:agy',
          protocol: 'acp',
          cwd: repoDir,
          state: sessionState,
          archived: false,
          capabilities: {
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
          },
        }),
        createSession: async () => ({ sessionId: 'sess-new', provider: 'acp:agy' }),
        sendPrompt: async () => ({ ok: true }),
        cancelSession: async () => ({ ok: true }),
        cancelSessionForDrain: async (sid: string) => {
          // Simulate an engine emitting an `error` state transition instead of clean cancel!
          sessionState = 'error'
          sessionEventBus.notify(sid)
          return { ok: true, sessionId: sid, cancelled: true }
        },
      },
    })

    try {
      const kernel = workService.getKernel()
      const mount = kernel.repo.upsertMount({ driver: 'git', rootPath: repoDir })

      // F1 fixture: approved Git worktree Work ready to land
      const { work: gitReviewWork } = await kernel.createWork({
        title: 'Approved Git worktree work',
        status: 'review',
        autonomy: 'auto',
        workspaceMountId: mount.id,
      })
      const lease = kernel.createLease({
        workId: gitReviewWork.id,
        mountId: mount.id,
        isolationKind: 'git_worktree',
        access: 'read_write',
        checkoutPath: wtDir,
        refName: 'metis/wt-f1',
        baseRef: 'main',
      })
      const execRun = kernel.startRun({
        workId: gitReviewWork.id,
        kind: 'execute',
        executorId: 'session:sess-exec-f1',
        status: 'completed',
        leaseId: lease.id,
        stage: 'active',
      })
      const auditRun = kernel.startRun({
        workId: gitReviewWork.id,
        kind: 'audit',
        executorId: 'audit:reviewer:sess-rev-f1',
        status: 'completed',
        stage: 'review',
      })
      kernel.recordArtifact({
        workId: gitReviewWork.id,
        runId: auditRun.id,
        kind: 'review',
        title: 'Approved review',
        l1Summary: 'Approved',
        originRoleId: 'reviewer',
        stage: 'review',
        l2Detail: {
          verdict: 'approved',
          reviewerSessionId: 'sess-rev-f1',
          snapshotKey: `${execRun.id}:nodiff:metis/wt-f1`,
        },
      })

      // F4 fixture: active running Work whose session errors on drain cancellation
      const { work: activeWork } = await kernel.createWork({
        title: 'Active run with error on cancel',
        status: 'active',
        workspaceMountId: mount.id,
      })
      const activeRun = kernel.startRun({
        workId: activeWork.id,
        kind: 'execute',
        executorId: 'session:sess-err-on-drain',
        status: 'running',
        stage: 'active',
      })
      kernel.bindSessionToWork('sess-err-on-drain', activeWork.id, {
        runId: activeRun.id,
        mode: 'direct',
      })

      // Enter drain pause
      workService.pauseAutopilotForDrain()
      workService.pauseIntegrationQueueNewEnqueues()

      // F1a: tryFastTrackAndParentRollup MUST return false and leave Work in review with active lease
      const fastTracked = await workService
        .getReactor()
        .tryFastTrackAndParentRollup(kernel, gitReviewWork.id)
      assert.equal(fastTracked, false)
      assert.equal(kernel.getWork(gitReviewWork.id)?.status, 'review')
      assert.equal(kernel.getLease(lease.id)?.status, 'active')

      // F1b: direct performAction('approve') during drain MUST throw 503 SERVER_DRAINING (never mark done)
      await assert.rejects(
        () => workService.performAction({ workId: gitReviewWork.id, action: 'approve', actor: 'human' }),
        (err: unknown) => err instanceof WorkHttpError && err.status === 503 && err.code === 'SERVER_DRAINING',
      )
      assert.equal(kernel.getWork(gitReviewWork.id)?.status, 'review')
      assert.equal(kernel.getLease(lease.id)?.status, 'active')

      // F4: parkActiveRunsForDrain parks run -> cancel triggers session 'error' event ->
      //     handleSessionError MUST NOT overwrite parked run to failed or increment consecutiveErrorCount!
      const parkedCount = await workService.parkActiveRunsForDrain('host_draining_parked')
      assert.equal(parkedCount, 1)
      await new Promise((r) => setTimeout(r, 60))

      const persistedRun = kernel.getRun(activeRun.id)
      assert.equal(persistedRun?.status, 'parked')
      assert.equal(persistedRun?.stopReason, 'host_draining_parked')
      assert.equal(kernel.getWork(activeWork.id)?.traits.consecutiveErrorCount ?? 0, 0)
    } finally {
      await workService.dispose()
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('F7 + F8: drain waits for async WorkLifecycleReactor settlement before dispose, skips spawning reviewer during drain, and blocks ghost running runs after park', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-drain-f7-f8-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    const sessionEventBus = new SessionEventBus()
    let shortState: 'running' | 'idle' = 'running'
    let parkedState: 'running' | 'idle' = 'running'
    const createdSessions: Array<{ readonly roleId?: string }> = []

    const caps = {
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

    // 1. F7: Short Work turn finishes during drain; reactor takes ~60ms to settle (read events,
    //    complete run, transition active -> review). Drain MUST wait for settlement BEFORE dispose,
    //    and F8 MUST prevent launching a brand-new reviewer audit during drain!
    const workService = new MetisWorkService({
      metisHome,
      sessionEventBus,
      hostRuntime: {
        getEventBus: () => sessionEventBus,
        listSessions: async () => ({
          sessions: [
            {
              sessionId: 'sess-short-1',
              engineId: 'acp:agy',
              protocol: 'acp',
              cwd: repoDir,
              state: shortState,
              archived: false,
              capabilities: caps,
            },
          ],
        }),
        getSessionSummary: async (sid: string) =>
          sid === 'sess-short-1'
            ? {
                sessionId: 'sess-short-1',
                engineId: 'acp:agy',
                protocol: 'acp',
                cwd: repoDir,
                state: shortState,
                archived: false,
                capabilities: caps,
              }
            : null,
        getSessionEvents: async (query) => {
          // Simulate realistic async settlement latency (60ms)
          await new Promise((r) => setTimeout(r, 60))
          return {
            ok: true,
            sessionId: query.sessionId,
            events: [
              {
                seq: 1,
                kind: 'assistant_message',
                text: 'Implemented feature cleanly.',
              },
              {
                seq: 2,
                kind: 'turn_complete',
                stopReason: 'end_turn',
              },
            ] as never,
            nextSeq: 2,
            hasMore: false,
          }
        },
        createSession: async (req) => {
          createdSessions.push({ roleId: req.roleId })
          return { sessionId: `sess-new-${createdSessions.length}`, provider: 'acp:agy' }
        },
        sendPrompt: async () => ({ ok: true }),
        cancelSession: async () => ({ ok: true }),
      },
    })

    let shortWorkId = ''
    let shortRunId = ''
    try {
      const kernel = workService.getKernel()
      const { work } = await kernel.createWork({
        title: 'Short turn finishing during drain',
        status: 'active',
        autonomy: 'auto',
      })
      shortWorkId = work.id
      const run = kernel.startRun({
        workId: work.id,
        kind: 'execute',
        executorId: 'session:sess-short-1',
        status: 'running',
        stage: 'active',
      })
      shortRunId = run.id
      kernel.bindSessionToWork('sess-short-1', work.id, {
        runId: run.id,
        mode: 'direct',
      })
      // Emit explicit stage_ready + proof artifact so short turn transitions active -> review
      kernel.recordArtifact({
        workId: work.id,
        runId: run.id,
        kind: 'proof',
        title: 'Unit test proof',
        l1Summary: 'All tests passed',
        l2Detail: {
          envelopeKind: 'delivery_brief_v1',
          cohorts: [{ title: 'Core', intent: 'Impl', paths: ['src/a.ts'] }],
          verifications: [{ command: 'pnpm test', passed: true, summary: '10/10' }],
        },
      })
      kernel.appendEvent({
        workId: work.id,
        runId: run.id,
        actor: 'mcp:session:sess-short-1',
        type: 'signal.stage_ready',
        payload: { targetStage: 'review', summary: 'Ready for review' },
      })

      const coordinator = new HostLifecycleCoordinator({
        defaultDrainTimeoutMs: 1_500,
        disposeGraceMs: 500,
        pauseAutopilotForDrain: () => workService.pauseAutopilotForDrain(),
        pauseIntegrationQueueNewEnqueues: () => workService.pauseIntegrationQueueNewEnqueues(),
        countActiveExecutionUnits: async () => ({
          activeSessions: Math.max(
            shortState === 'running' ? 1 : 0,
            workService.getPendingWorkSettlementCount(),
          ),
          activeIntegrations: workService.getActiveIntegrationCount(),
        }),
        waitForIntegrationIdle: (ms) => workService.waitForIntegrationIdle(ms),
        subscribeActivityChange: (listener) => {
          const u1 = sessionEventBus.subscribe(() => listener())
          const u2 = workService.subscribeSettlementChange(() => listener())
          return () => {
            u1()
            u2()
          }
        },
        hasUnsettledWorkRuns: () => workService.hasUnsettledRunningRuns(),
        parkActiveRunsForDrain: (reason) =>
          workService.parkActiveRunsForDrain(reason as 'host_draining_parked'),
        disposeAllServicesAsync: async () => {
          await workService.dispose()
        },
      })

      const drainPromise = coordinator.drainAndPark({ reason: 'SIGTERM' })

      // Short turn transitions to idle 15ms into drain -> triggers async 60ms reactor settlement
      setTimeout(() => {
        shortState = 'idle'
        sessionEventBus.notify('sess-short-1')
      }, 15)

      const status = await drainPromise
      assert.equal(status.state, 'drained')
      assert.equal(status.parkedRuns, 0)
      assert.equal(
        createdSessions.length,
        0,
        'F8: settling a short turn during drain must NOT spawn a new reviewer session',
      )

      // Reopen SQLite from disk and verify short turn settled completely BEFORE dispose()!
      const reopened = createWorkKernel({ dataDir: join(metisHome, 'work') })
      try {
        assert.equal(reopened.getRun(shortRunId as never)?.status, 'completed')
        assert.equal(reopened.getWork(shortWorkId as never)?.status, 'review')
      } finally {
        reopened.close()
      }
    } finally {
      await workService.dispose().catch(() => {})
    }

    // 2. F8: Emitting a 'running' SessionEventBus event right after parkActiveRunsForDrain()
    //    must NEVER fabricate a ghost 'running' Run or reset crash counters!
    const workService2 = new MetisWorkService({
      metisHome: join(tempDir, 'metis-home-f8'),
      sessionEventBus,
      hostRuntime: {
        getEventBus: () => sessionEventBus,
        listSessions: async () => ({
          sessions: [
            {
              sessionId: 'sess-parked-ghost',
              engineId: 'acp:agy',
              protocol: 'acp',
              cwd: repoDir,
              state: parkedState,
              archived: false,
              capabilities: caps,
            },
          ],
        }),
        getSessionSummary: async (sid: string) =>
          sid === 'sess-parked-ghost'
            ? {
                sessionId: 'sess-parked-ghost',
                engineId: 'acp:agy',
                protocol: 'acp',
                cwd: repoDir,
                state: parkedState,
                archived: false,
                capabilities: caps,
              }
            : null,
        createSession: async () => ({ sessionId: 'unused', provider: 'acp:agy' }),
        sendPrompt: async () => ({ ok: true }),
        cancelSession: async () => ({ ok: true }),
        cancelSessionForDrain: async (sid: string) => {
          // Simulate a stale in-flight 'running' notification firing while cancel is pending
          sessionEventBus.notify(sid)
          return { ok: true, sessionId: sid, cancelled: true }
        },
      },
    })
    try {
      const k2 = workService2.getKernel()
      const { work: w2 } = await k2.createWork({
        title: 'Parked run immune to ghost running event',
        status: 'active',
        traits: {
          hostRestartRecovery: {
            consecutiveRestarts: 1,
            lastCrashAtMs: Date.now() - 1_000,
            lastRecoveryAtMs: Date.now() - 1_000,
            lastCause: 'crash',
            circuitTripped: false,
          },
        },
      })
      const r2 = k2.startRun({
        workId: w2.id,
        kind: 'execute',
        executorId: 'session:sess-parked-ghost',
        status: 'running',
        stage: 'active',
      })
      k2.bindSessionToWork('sess-parked-ghost', w2.id, { runId: r2.id, mode: 'direct' })

      workService2.pauseAutopilotForDrain()
      const parked = await workService2.parkActiveRunsForDrain('host_draining_parked')
      assert.equal(parked, 1)
      // Emit another explicit running notification while drainPaused=true
      sessionEventBus.notify('sess-parked-ghost')
      await new Promise((r) => setTimeout(r, 60))

      const allRuns = k2.listRuns({ workId: w2.id, limit: 10 })
      assert.equal(allRuns.length, 1, 'F8: must NEVER create a ghost running Run during drain')
      assert.equal(allRuns[0]?.status, 'parked')
      assert.equal(allRuns[0]?.stopReason, 'host_draining_parked')
      const recoveryTrait = k2.getWork(w2.id)?.traits.hostRestartRecovery as
        | { consecutiveRestarts?: number }
        | undefined
      assert.equal(
        recoveryTrait?.consecutiveRestarts,
        1,
        'F8: parked running event during drain must NOT reset prior crash counter',
      )
    } finally {
      await workService2.dispose().catch(() => {})
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('F12 + F13: blocks /sessions/queue resume_queue & steer during drain, skips L0 pre-gate bounce & explorer nudge during drain, and prevents post-await handleSessionError overwrite after park', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-drain-f12-f13-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    // 1. F12: HTTP POST /api/metis/sessions/queue (resume_queue & steer) -> 503 SERVER_DRAINING while draining
    let drainHoldActive = 1
    let notifyDrainHold: (() => void) | null = null
    const drainingCoordinator = new HostLifecycleCoordinator({
      defaultDrainTimeoutMs: 5_000,
      countActiveExecutionUnits: async () => ({
        activeSessions: drainHoldActive,
        activeIntegrations: 0,
      }),
      subscribeActivityChange: (listener) => {
        notifyDrainHold = listener
        return () => {
          notifyDrainHold = null
        }
      },
      disposeAllServicesAsync: async () => {},
    })
    const drainHold = drainingCoordinator.drainAndPark({ reason: 'SIGTERM' })
    await new Promise((r) => setTimeout(r, 10))
    const runtimeStub = {
      updateSessionQueue: async () => ({
        ok: true,
        sessionId: 'sess-q',
        queuedCount: 0,
        queuedMessages: [],
      }),
    } as unknown as MetisHostRuntime
    const runtimeFetch = createHostRuntimeFetchHandler(runtimeStub, {
      lifecycleCoordinator: drainingCoordinator,
    })
    for (const actionKind of ['resume_queue', 'steer'] as const) {
      const res = await runtimeFetch(
        new Request('http://127.0.0.1/api/metis/sessions/queue', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: 'sess-q',
            itemId: 'item-1',
            action: { kind: actionKind },
          }),
        }),
      )
      assert.equal(res.status, 503, `POST /sessions/queue (${actionKind}) must return 503 during drain`)
      const body = (await res.json()) as { code?: string }
      assert.equal(body.code, 'SERVER_DRAINING')
    }
    drainHoldActive = 0
    notifyDrainHold?.()
    await drainHold

    // 2. F13a (L0 pre-gate bounce), F13b (explorer nudge), F13c (post-await error race), F12 (recovery queue resume)
    const sessionEventBus = new SessionEventBus()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const systemTurns: Array<{ readonly sessionId: string; readonly kind: string }> = []
    const plainPrompts: Array<{ readonly sessionId: string; readonly text: string }> = []
    const queueResumes: Array<{ readonly sessionId: string; readonly recoveredOk: boolean }> = []

    const caps = {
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

    let expState: 'running' | 'idle' = 'running'
    let raceState: 'running' | 'error' = 'running'
    let recState: 'running' | 'idle' = 'running'
    let releaseRaceEvents: (() => void) | null = null
    let raceEventsEntered: (() => void) | null = null
    const raceEventsEnteredPromise = new Promise<void>((resolve) => {
      raceEventsEntered = resolve
    })

    const sessionStateById = (sid: string): 'running' | 'idle' | 'error' => {
      if (sid === 'sess-exp-f13') return expState
      if (sid === 'sess-race-f13') return raceState
      if (sid === 'sess-rec-f12') return recState
      return 'idle'
    }

    const workService = new MetisWorkService({
      metisHome,
      sessionEventBus,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      hostRuntime: {
        getEventBus: () => sessionEventBus,
        listSessions: async () => ({
          sessions: ['sess-l0-f13', 'sess-exp-f13', 'sess-race-f13', 'sess-rec-f12'].map(
            (sid) => ({
              sessionId: sid,
              engineId: 'acp:agy',
              protocol: 'acp' as const,
              cwd: repoDir,
              state: sessionStateById(sid),
              archived: false,
              capabilities: caps,
            }),
          ),
        }),
        getSessionSummary: async (sid: string) => ({
          sessionId: sid,
          engineId: 'acp:agy',
          protocol: 'acp' as const,
          cwd: repoDir,
          state: sessionStateById(sid),
          archived: false,
          capabilities: caps,
        }),
        getSessionEvents: async (query) => {
          if (query.sessionId === 'sess-race-f13') {
            raceEventsEntered?.()
            await new Promise<void>((resolve) => {
              releaseRaceEvents = resolve
            })
            return {
              ok: true,
              sessionId: query.sessionId,
              events: [{ seq: 1, kind: 'error', text: 'Simulated cancel error' }] as never,
              lastSeq: 1,
              hasMore: false,
            }
          }
          return {
            ok: true,
            sessionId: query.sessionId,
            events: [
              { seq: 1, kind: 'assistant_message', text: 'Done turn.' },
              { seq: 2, kind: 'turn_complete', stopReason: 'end_turn' },
            ] as never,
            lastSeq: 2,
            hasMore: false,
          }
        },
        createSession: async () => ({ sessionId: 'unused', provider: 'acp:agy' }),
        sendPrompt: async (req) => {
          plainPrompts.push({ sessionId: req.sessionId, text: req.text })
          return { ok: true }
        },
        sendSystemExecutionTurn: async (sid, input) => {
          systemTurns.push({ sessionId: sid, kind: input.kind })
          return { ok: true }
        },
        resumeSessionQueueAfterRecovery: async (sid, recoveredOk) => {
          queueResumes.push({ sessionId: sid, recoveredOk })
        },
        cancelSession: async () => ({ ok: true }),
        cancelSessionForDrain: async (sid) => ({ ok: true, sessionId: sid, cancelled: true }),
      },
    })

    try {
      const kernel = workService.getKernel()

      // Fixture F13c: Race between in-flight handleSessionError awaiting getSessionEvents and parkActiveRunsForDrain
      const { work: raceWork } = await kernel.createWork({
        title: 'Post-await handleSessionError race',
        status: 'active',
        autonomy: 'auto',
      })
      const raceRun = kernel.startRun({
        workId: raceWork.id,
        kind: 'execute',
        executorId: 'session:sess-race-f13',
        status: 'running',
        stage: 'active',
      })
      kernel.bindSessionToWork('sess-race-f13', raceWork.id, { runId: raceRun.id, mode: 'direct' })
      policyRegistry.bindSessionRole('sess-race-f13', {
        roleId: 'orchestrator',
        cwd: repoDir,
        workId: raceWork.id,
      })

      // Fire error BEFORE drainPaused is set -> handleSessionError enters and pauses inside await getSessionEvents!
      raceState = 'error'
      sessionEventBus.notify('sess-race-f13')
      await raceEventsEnteredPromise

      // Now host enters drain and parks active runs WHILE handleSessionError is mid-await!
      workService.pauseAutopilotForDrain()
      const parkedCount = await workService.parkActiveRunsForDrain('host_draining_parked')
      assert.equal(parkedCount, 1)

      // Release getSessionEvents so handleSessionError resumes post-await
      releaseRaceEvents?.()
      await new Promise((r) => setTimeout(r, 50))

      const raceRunAfter = kernel.getRun(raceRun.id)
      assert.equal(
        raceRunAfter?.status,
        'parked',
        'F13c: post-await handleSessionError must NEVER overwrite parked(host_draining_parked) to failed',
      )
      assert.equal(raceRunAfter?.stopReason, 'host_draining_parked')

      // Fixture F13a: L0 pre-gate failure during drain leaves Work cleanly in review (no bounce to active)
      const { work: l0Work } = await kernel.createWork({
        title: 'L0 pre-gate review work during drain',
        status: 'review',
        autonomy: 'auto',
        expectedOutputs: [{ kind: 'spec', title: 'Missing required report', path: 'docs/missing.md' }],
      })
      const l0Run = kernel.startRun({
        workId: l0Work.id,
        kind: 'execute',
        executorId: 'session:sess-l0-f13',
        status: 'completed',
        stopReason: 'ready_for_review',
        stage: 'review',
      })
      kernel.bindSessionToWork('sess-l0-f13', l0Work.id, { runId: l0Run.id, mode: 'direct' })
      policyRegistry.bindSessionRole('sess-l0-f13', {
        roleId: 'orchestrator',
        cwd: repoDir,
        workId: l0Work.id,
      })

      await workService.getReactor().evaluateWorkInReview(kernel, l0Work.id, l0Run.id)
      assert.equal(
        kernel.getWork(l0Work.id)?.status,
        'review',
        'F13a: L0 pre-gate failure during drain must leave Work in review without bouncing to active',
      )
      assert.equal(systemTurns.length, 0)

      // Fixture F13b: Explorer missing_outputs_nudge during drain must NOT send a new nudge turn
      const { work: expWork } = await kernel.createWork({
        title: 'Explorer work missing output during drain',
        status: 'active',
        autonomy: 'auto',
        traits: { researchOnly: true },
        expectedOutputs: [{ kind: 'note', title: 'Research memo', path: 'docs/memo.md' }],
      })
      const expRun = kernel.startRun({
        workId: expWork.id,
        kind: 'ask',
        executorId: 'session:sess-exp-f13',
        status: 'running',
        stage: 'active',
      })
      kernel.bindSessionToWork('sess-exp-f13', expWork.id, { runId: expRun.id, mode: 'ask_only' })
      policyRegistry.bindSessionRole('sess-exp-f13', {
        roleId: 'explorer',
        cwd: repoDir,
        workId: expWork.id,
      })
      kernel.appendEvent({
        workId: expWork.id,
        runId: expRun.id,
        actor: 'mcp:session:sess-exp-f13',
        type: 'signal.stage_ready',
        payload: { targetStage: 'review', summary: 'Ready' },
      })

      expState = 'idle'
      sessionEventBus.notify('sess-exp-f13')
      await new Promise((r) => setTimeout(r, 60))

      assert.equal(
        systemTurns.length + plainPrompts.length,
        0,
        'F13b: explorer missing-outputs nudge must NOT launch a new turn during drain',
      )
      assert.equal(kernel.getRun(expRun.id)?.status, 'paused')
      assert.equal(kernel.getRun(expRun.id)?.stopReason, 'stalled')

      // Fixture F12: Recovery run settling while drainPaused=true must NOT auto-resume promptQueue
      const { work: recWork } = await kernel.createWork({
        title: 'Recovery run completing during drain',
        status: 'active',
        autonomy: 'observe',
      })
      const recRun = kernel.startRun({
        workId: recWork.id,
        kind: 'execute',
        executorId: 'session:sess-rec-f12',
        status: 'running',
        stage: 'active',
        summary: 'host_restart_recovery:planned_drain',
      })
      kernel.bindSessionToWork('sess-rec-f12', recWork.id, { runId: recRun.id, mode: 'direct' })
      policyRegistry.bindSessionRole('sess-rec-f12', {
        roleId: 'orchestrator',
        cwd: repoDir,
        workId: recWork.id,
      })

      recState = 'idle'
      sessionEventBus.notify('sess-rec-f12')
      await new Promise((r) => setTimeout(r, 60))

      assert.equal(kernel.getRun(recRun.id)?.status, 'completed')
      assert.equal(
        queueResumes.length,
        0,
        'F12: settling a recovery run during drain must NOT unpause/resume promptQueue',
      )
    } finally {
      await workService.dispose().catch(() => {})
      sessionEventBus.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('F15 + F18: pauses MetisDelegationService & attachDelegationWorkLifecycleSync during drain (preserving parked delegation runs for R2 reboot wakeup) and rejects /work/ask & /work/action(redirect) with 503', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-drain-f15-f18-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    const sessionEventBus = new SessionEventBus()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })

    const caps = {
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

    let childCounter = 0
    const childStates = new Map<string, 'running' | 'idle' | 'error'>()
    const childEvents = new Map<string, unknown[]>()
    const parentWakeupsDuringDrain: string[] = []
    let workServiceRef: MetisWorkService | undefined

    const delegationRuntime = {
      createSession: async (req: {
        readonly cwd: string
        readonly roleId?: string
        readonly title?: string
        readonly origin?: 'subagent'
        readonly parentSessionId?: string
        readonly subagentMode?: 'one-shot' | 'continuable'
      }) => {
        const sid = `sess-f15-child-${++childCounter}`
        childStates.set(sid, 'running')
        childEvents.set(sid, [{ seq: 1, kind: 'user_message', text: 'Delegated work' }])
        policyRegistry.bindSessionRole(sid, {
          roleId: req.roleId ?? 'worker',
          cwd: req.cwd,
          origin: 'subagent',
          parentSessionId: req.parentSessionId,
          subagentMode: req.subagentMode ?? 'one-shot',
        })
        return { sessionId: sid, engineId: 'acp:agy', provider: 'acp:agy', state: 'idle' }
      },
      sendPrompt: async (sessionId: string) => {
        if (childStates.has(sessionId)) {
          childStates.set(sessionId, 'running')
        }
        return { accepted: true, queued: false }
      },
      deleteSession: async () => {},
      sendWakeupNotification: async (parentSessionId: string) => {
        parentWakeupsDuringDrain.push(parentSessionId)
      },
      cancelSession: async (sessionId: string) => {
        if (childStates.get(sessionId) === 'running') {
          childStates.set(sessionId, 'idle')
          childEvents.get(sessionId)?.push({ seq: 2, kind: 'turn_complete', stopReason: 'cancelled' })
          sessionEventBus.notify(sessionId)
        }
      },
      getSessionSummary: async (sessionId: string) => {
        if (sessionId === 'sess-f15-parent') {
          return {
            sessionId,
            engineId: 'acp:agy',
            protocol: 'acp' as const,
            cwd: repoDir,
            roleId: 'orchestrator',
            state: 'idle' as const,
            archived: false,
            capabilities: caps,
          }
        }
        const st = childStates.get(sessionId)
        if (!st) return null
        const evs = childEvents.get(sessionId) ?? []
        return {
          sessionId,
          engineId: 'acp:agy',
          protocol: 'acp' as const,
          cwd: repoDir,
          roleId: 'worker',
          origin: 'subagent' as const,
          parentSessionId: 'sess-f15-parent',
          state: st,
          lastSeq: evs.length,
          lastActivityMs: Date.now(),
          archived: false,
          capabilities: caps,
        }
      },
      getSessionEvents: async (sessionId: string) => ({
        events: (childEvents.get(sessionId) ?? []) as never,
      }),
    }

    const workBinder = createDelegationWorkBinder({
      getWorkService: () => workServiceRef,
      roleRegistry,
    })

    const delegationService = new MetisDelegationService({
      hostRuntime: delegationRuntime as never,
      roleRegistry,
      sessionMetaStore: policyRegistry,
      fileArtifactStore,
      eventBus: sessionEventBus,
      metisHome,
      wakeupCoalesceMs: 10,
      workBinder,
    })

    const workService = new MetisWorkService({
      metisHome,
      sessionEventBus,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      bootFrontierDelayMs: 60_000,
      hostRuntime: {
        getEventBus: () => sessionEventBus,
        listSessions: async () => ({
          sessions: [
            (await delegationRuntime.getSessionSummary('sess-f15-parent'))!,
            ...(await Promise.all(
              [...childStates.keys()].map((sid) => delegationRuntime.getSessionSummary(sid)),
            )).filter((s): s is NonNullable<typeof s> => s !== null),
          ],
        }),
        getSessionSummary: (sid) => delegationRuntime.getSessionSummary(sid),
        getSessionEvents: async (q) => ({
          ok: true,
          sessionId: q.sessionId,
          events: (childEvents.get(q.sessionId) ?? []) as never,
          lastSeq: (childEvents.get(q.sessionId) ?? []).length,
          hasMore: false,
        }),
        createSession: async () => ({ sessionId: 'unused', provider: 'acp:agy' }),
        sendPrompt: async () => ({ ok: true }),
        cancelSession: async (req) => {
          await delegationRuntime.cancelSession(req.sessionId)
          return { ok: true }
        },
        cancelSessionForDrain: async (sid) => {
          await delegationRuntime.cancelSession(sid)
          return { ok: true, sessionId: sid, cancelled: true }
        },
      },
    })
    workServiceRef = workService
    const detachSync = attachDelegationWorkLifecycleSync({
      delegationService,
      getWorkService: () => workService,
    })

    let workId = ''
    let fastChildSid = ''
    let slowChildSid = ''
    let fastRunId = ''
    let slowRunId = ''

    try {
      const kernel = workService.getKernel()
      const { work } = await kernel.createWork({
        title: 'F15 async parent-child drain work',
        status: 'active',
        autonomy: 'auto',
      })
      workId = work.id
      kernel.bindSessionToWork('sess-f15-parent', work.id, { mode: 'direct' })
      policyRegistry.bindSessionRole('sess-f15-parent', {
        roleId: 'orchestrator',
        cwd: repoDir,
        workId: work.id,
      })

      const spawnFast = await delegationService.callTool(
        { sessionId: 'sess-f15-parent', cwd: repoDir },
        'agent_spawn',
        {
          role: 'worker',
          title: 'Fast worker completing during drain',
          prompt:
            'Goal: Fast slice\nExpected Deliverables: ok\nScope Boundaries: a\nMust Follow: b\nMust Not Do: c\nContext: d',
          notify_on_complete: true,
        },
      )
      assert.notEqual(
        spawnFast.isError,
        true,
        `spawnFast failed: ${JSON.stringify(spawnFast.result)}`,
      )
      fastChildSid = String((spawnFast.result as { child_session_id?: string }).child_session_id)

      const spawnSlow = await delegationService.callTool(
        { sessionId: 'sess-f15-parent', cwd: repoDir },
        'agent_spawn',
        {
          role: 'worker',
          title: 'Slow worker parked at timeout',
          prompt:
            'Goal: Slow slice\nExpected Deliverables: ok\nScope Boundaries: a\nMust Follow: b\nMust Not Do: c\nContext: d',
          notify_on_complete: true,
        },
      )
      assert.notEqual(
        spawnSlow.isError,
        true,
        `spawnSlow failed: ${JSON.stringify(spawnSlow.result)}`,
      )
      slowChildSid = String((spawnSlow.result as { child_session_id?: string }).child_session_id)

      // Mark both children as observed running before drain begins
      sessionEventBus.notify(fastChildSid)
      sessionEventBus.notify(slowChildSid)
      await new Promise((r) => setTimeout(r, 30))

      const runsBeforeDrain = kernel.listRuns({ workId: work.id, statuses: ['running'], limit: 10 })
      fastRunId = runsBeforeDrain.find((r) => r.executorId.endsWith(`:${fastChildSid}`))?.id ?? ''
      slowRunId = runsBeforeDrain.find((r) => r.executorId.endsWith(`:${slowChildSid}`))?.id ?? ''
      assert.ok(fastRunId && slowRunId, 'expected both delegation:* runs to be running in SQLite')

      // Enter graceful drain (F15 + F18)
      let drainHoldActive = 1
      let notifyDrainHold: (() => void) | null = null
      const coordinator = new HostLifecycleCoordinator({
        defaultDrainTimeoutMs: 5_000,
        pauseAutopilotForDrain: () => {
          delegationService.pauseForDrain()
          workService.pauseAutopilotForDrain()
        },
        pauseIntegrationQueueNewEnqueues: () => {
          workService.pauseIntegrationQueueNewEnqueues()
        },
        countActiveExecutionUnits: async () => ({
          activeSessions: drainHoldActive,
          activeIntegrations: 0,
        }),
        subscribeActivityChange: (listener) => {
          notifyDrainHold = listener
          return () => {
            notifyDrainHold = null
          }
        },
        disposeAllServicesAsync: async () => {},
      })
      const drainTask = coordinator.drainAndPark({ reason: 'SIGTERM' })
      await new Promise((r) => setTimeout(r, 15))

      // F15a: agent_spawn / agent_send rejected during drain
      const spawnWhileDraining = await delegationService.callTool(
        { sessionId: 'sess-f15-parent' },
        'agent_spawn',
        { role: 'worker', prompt: 'Should reject' },
      )
      assert.equal(spawnWhileDraining.isError, true)
      assert.equal((spawnWhileDraining.result as { code?: string }).code, 'SERVER_DRAINING')

      // F18: HTTP /work/ask & /work/action(redirect) and direct service methods reject with 503 SERVER_DRAINING
      const workFetch = createWorkFetchHandler(workService, { lifecycleCoordinator: coordinator })
      const askHttpRes = await workFetch(
        new Request('http://127.0.0.1/api/metis/work/ask', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workId: work.id, question: 'Status?' }),
        }),
      )
      assert.equal(askHttpRes.status, 503)
      assert.equal(((await askHttpRes.json()) as { code?: string }).code, 'SERVER_DRAINING')

      const redirectHttpRes = await workFetch(
        new Request('http://127.0.0.1/api/metis/work/action', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workId: work.id, action: 'redirect', note: 'Try another way' }),
        }),
      )
      assert.equal(redirectHttpRes.status, 503)
      assert.equal(((await redirectHttpRes.json()) as { code?: string }).code, 'SERVER_DRAINING')

      await assert.rejects(
        () => workService.askWork({ workId: work.id, question: 'Direct ask while draining' }),
        (err: unknown) => err instanceof WorkHttpError && err.status === 503 && err.code === 'SERVER_DRAINING',
      )
      await assert.rejects(
        () => workService.performAction({ workId: work.id, action: 'redirect', note: 'Direct redirect' }),
        (err: unknown) => err instanceof WorkHttpError && err.status === 503 && err.code === 'SERVER_DRAINING',
      )

      // F15b: Fast child completes cleanly during drain -> MUST NOT launch untracked parent wakeup
      //       AND MUST NOT prematurely close its SQLite delegation Run!
      childStates.set(fastChildSid, 'idle')
      childEvents.get(fastChildSid)!.push(
        { seq: 2, kind: 'assistant_message', text: 'Fast slice complete.' },
        { seq: 3, kind: 'turn_complete', stopReason: 'end_turn' },
      )
      sessionEventBus.notify(fastChildSid)
      await new Promise((r) => setTimeout(r, 60))

      assert.equal(
        parentWakeupsDuringDrain.length,
        0,
        'F15: child completing during drain must NOT launch untracked parent wakeup turn',
      )
      assert.equal(
        kernel.getRun(fastRunId as never)?.status,
        'running',
        'F15: delegation Run whose parent wakeup was suppressed by drain must stay unsettled for parking',
      )
      assert.equal(
        workService.getPendingWorkSettlementCount(),
        0,
        'F15: unsettled delegation:* runs must not stall Phase 1 once child sessions are idle',
      )

      // F15c: parkActiveRunsForDrain parks BOTH runs and cancels slowChildSid (which emits idle on bus) ->
      //       MetisDelegationService + attachDelegationWorkLifecycleSync MUST NOT overwrite parked runs!
      const parkedCount = await workService.parkActiveRunsForDrain('host_draining_parked')
      assert.equal(parkedCount, 2)
      await new Promise((r) => setTimeout(r, 60))

      assert.equal(kernel.getRun(fastRunId as never)?.status, 'parked')
      assert.equal(kernel.getRun(fastRunId as never)?.stopReason, 'host_draining_parked')
      assert.equal(kernel.getRun(slowRunId as never)?.status, 'parked')
      assert.equal(kernel.getRun(slowRunId as never)?.stopReason, 'host_draining_parked')
      assert.equal(parentWakeupsDuringDrain.length, 0)

      drainHoldActive = 0
      notifyDrainHold?.()
      await drainTask
    } finally {
      detachSync()
      delegationService.dispose()
      await workService.dispose().catch(() => {})
      sessionEventBus.dispose()
    }

    // F15d: Boot fresh MetisWorkService after restart -> runBootRecovery() MUST reconcile
    //       fastChild as 'completed', slowChild as 'cancelled(host_draining_parked)', and wake parent via R2!
    const recoveryTurns: Array<{
      readonly sessionId: string
      readonly cause?: string
      readonly outcomes?: readonly { readonly childSessionId: string; readonly status: string }[]
    }> = []
    const rebootWorkService = new MetisWorkService({
      metisHome,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      bootFrontierDelayMs: 60_000,
      hostRuntime: {
        listSessions: async () => ({
          sessions: [
            (await delegationRuntime.getSessionSummary('sess-f15-parent'))!,
            (await delegationRuntime.getSessionSummary(fastChildSid))!,
            (await delegationRuntime.getSessionSummary(slowChildSid))!,
          ],
        }),
        getSessionSummary: (sid) => delegationRuntime.getSessionSummary(sid),
        getSessionEvents: async (q) => ({
          ok: true,
          sessionId: q.sessionId,
          events: (childEvents.get(q.sessionId) ?? []) as never,
          lastSeq: (childEvents.get(q.sessionId) ?? []).length,
          hasMore: false,
        }),
        createSession: async () => ({ sessionId: 'unused', provider: 'acp:agy' }),
        sendPrompt: async () => ({ ok: true }),
        sendSystemExecutionTurn: async (sid, input) => {
          recoveryTurns.push({
            sessionId: sid,
            cause: input.restartRecovery?.cause,
            outcomes: input.restartRecovery?.subagentOutcomes,
          })
          return { ok: true }
        },
        cancelSession: async () => ({ ok: true }),
      },
    })
    try {
      const bootRes = await rebootWorkService.runBootRecovery()
      assert.equal(bootRes.r2Resumed, 1)
      const k2 = rebootWorkService.getKernel()
      assert.equal(k2.getRun(fastRunId as never)?.status, 'completed')
      assert.equal(k2.getRun(fastRunId as never)?.stopReason, 'completed')
      assert.equal(k2.getRun(slowRunId as never)?.status, 'cancelled')
      assert.equal(k2.getRun(slowRunId as never)?.stopReason, 'host_draining_parked')
      assert.equal(recoveryTurns.length, 1)
      assert.equal(recoveryTurns[0]?.sessionId, 'sess-f15-parent')
      assert.equal(recoveryTurns[0]?.cause, 'planned_drain')
      assert.equal(
        recoveryTurns[0]?.outcomes?.find((o) => o.childSessionId === fastChildSid)?.status,
        'completed',
      )
      assert.equal(
        recoveryTurns[0]?.outcomes?.find((o) => o.childSessionId === slowChildSid)?.status,
        'cancelled',
      )
      assert.equal(k2.getWork(workId as never)?.status, 'active')
    } finally {
      await rebootWorkService.dispose().catch(() => {})
      safeRemoveTree(tempDir)
    }
  })

  it('F19: WorkLifecycleReactor never closes single-child active or shaping delegation:* Runs during drain, preserving them for parkActiveRunsForDrain + reboot R2 parent wakeup', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-drain-f19-single-shaping-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    const sessionEventBus = new SessionEventBus()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const fileArtifactStore = new MetisFileArtifactStore({ metisHome })

    const caps = {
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

    let childCounter = 0
    const childStates = new Map<string, 'running' | 'idle'>()
    const childParents = new Map<string, string>()
    const childRoles = new Map<string, string>()
    const childEvents = new Map<string, unknown[]>()
    const parentWakeupsDuringDrain: string[] = []
    let workServiceRef: MetisWorkService | undefined

    const delegationRuntime = {
      createSession: async (req: {
        readonly cwd: string
        readonly roleId?: string
        readonly parentSessionId?: string
        readonly subagentMode?: 'one-shot' | 'continuable'
      }) => {
        const sid = `sess-f19-child-${++childCounter}`
        childStates.set(sid, 'running')
        if (req.parentSessionId) childParents.set(sid, req.parentSessionId)
        childRoles.set(sid, req.roleId ?? 'worker')
        childEvents.set(sid, [{ seq: 1, kind: 'user_message', text: 'Run slice' }])
        policyRegistry.bindSessionRole(sid, {
          roleId: req.roleId ?? 'worker',
          cwd: req.cwd,
          origin: 'subagent',
          parentSessionId: req.parentSessionId,
          subagentMode: req.subagentMode ?? 'one-shot',
        })
        return { sessionId: sid, engineId: 'acp:agy', provider: 'acp:agy', state: 'idle' }
      },
      sendPrompt: async (sessionId: string) => {
        if (childStates.has(sessionId)) childStates.set(sessionId, 'running')
        return { accepted: true, queued: false }
      },
      sendWakeupNotification: async (parentSessionId: string) => {
        parentWakeupsDuringDrain.push(parentSessionId)
      },
      cancelSession: async () => {},
      deleteSession: async () => {},
      getSessionSummary: async (sessionId: string) => {
        if (sessionId === 'sess-f19-active-parent' || sessionId === 'sess-f19-shaping-parent') {
          return {
            sessionId,
            engineId: 'acp:agy',
            protocol: 'acp' as const,
            cwd: repoDir,
            roleId: sessionId === 'sess-f19-shaping-parent' ? 'planner' : 'orchestrator',
            state: 'idle' as const,
            archived: false,
            capabilities: caps,
          }
        }
        const st = childStates.get(sessionId)
        if (!st) return null
        const evs = childEvents.get(sessionId) ?? []
        return {
          sessionId,
          engineId: 'acp:agy',
          protocol: 'acp' as const,
          cwd: repoDir,
          roleId: childRoles.get(sessionId) ?? 'worker',
          origin: 'subagent' as const,
          parentSessionId: childParents.get(sessionId),
          state: st,
          lastSeq: evs.length,
          lastActivityMs: Date.now(),
          archived: false,
          capabilities: caps,
        }
      },
      getSessionEvents: async (sessionId: string) => ({
        events: (childEvents.get(sessionId) ?? []) as never,
      }),
    }

    const workBinder = createDelegationWorkBinder({
      getWorkService: () => workServiceRef,
      roleRegistry,
    })
    const delegationService = new MetisDelegationService({
      hostRuntime: delegationRuntime as never,
      roleRegistry,
      sessionMetaStore: policyRegistry,
      fileArtifactStore,
      eventBus: sessionEventBus,
      metisHome,
      wakeupCoalesceMs: 10,
      workBinder,
    })
    const workService = new MetisWorkService({
      metisHome,
      sessionEventBus,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      bootFrontierDelayMs: 60_000,
      hostRuntime: {
        getEventBus: () => sessionEventBus,
        listSessions: async () => ({
          sessions: [
            (await delegationRuntime.getSessionSummary('sess-f19-active-parent'))!,
            (await delegationRuntime.getSessionSummary('sess-f19-shaping-parent'))!,
            ...(
              await Promise.all(
                [...childStates.keys()].map((sid) => delegationRuntime.getSessionSummary(sid)),
              )
            ).filter((s): s is NonNullable<typeof s> => s !== null),
          ],
        }),
        getSessionSummary: (sid) => delegationRuntime.getSessionSummary(sid),
        getSessionEvents: async (q) => ({
          ok: true,
          sessionId: q.sessionId,
          events: (childEvents.get(q.sessionId) ?? []) as never,
          lastSeq: (childEvents.get(q.sessionId) ?? []).length,
          hasMore: false,
        }),
        createSession: async () => ({ sessionId: 'unused', provider: 'acp:agy' }),
        sendPrompt: async () => ({ ok: true }),
        cancelSession: async () => ({ ok: true }),
        cancelSessionForDrain: async (sid) => ({ ok: true, sessionId: sid, cancelled: true }),
      },
    })
    workServiceRef = workService
    const detachSync = attachDelegationWorkLifecycleSync({
      delegationService,
      getWorkService: () => workService,
    })

    let activeWorkId = ''
    let shapingWorkId = ''
    let activeChildSid = ''
    let shapingChildSid = ''
    let activeChildRunId = ''
    let shapingChildRunId = ''

    try {
      const kernel = workService.getKernel()
      const { work: activeWork } = await kernel.createWork({
        title: 'F19 single-child active work',
        status: 'active',
        autonomy: 'auto',
      })
      activeWorkId = activeWork.id
      kernel.bindSessionToWork('sess-f19-active-parent', activeWork.id, { mode: 'direct' })
      policyRegistry.bindSessionRole('sess-f19-active-parent', {
        roleId: 'orchestrator',
        cwd: repoDir,
        workId: activeWork.id,
      })

      const { work: shapingWork } = await kernel.createWork({
        title: 'F19 shaping planner work with explorer child',
        status: 'shaping',
        autonomy: 'observe',
      })
      shapingWorkId = shapingWork.id
      kernel.bindSessionToWork('sess-f19-shaping-parent', shapingWork.id, { mode: 'direct' })
      policyRegistry.bindSessionRole('sess-f19-shaping-parent', {
        roleId: 'planner',
        cwd: repoDir,
        workId: shapingWork.id,
      })

      // Spawn ONLY ONE child per Work (so otherActiveChildRuns is empty!)
      const spawnActiveChild = await delegationService.callTool(
        { sessionId: 'sess-f19-active-parent', cwd: repoDir },
        'agent_spawn',
        {
          role: 'worker',
          title: 'Single active worker child',
          prompt: 'Goal: A\nExpected Deliverables: B\nScope Boundaries: C\nMust Follow: D\nMust Not Do: E\nContext: F',
          notify_on_complete: true,
        },
      )
      assert.notEqual(spawnActiveChild.isError, true)
      activeChildSid = String((spawnActiveChild.result as { child_session_id?: string }).child_session_id)

      const spawnShapingChild = await delegationService.callTool(
        { sessionId: 'sess-f19-shaping-parent', cwd: repoDir },
        'agent_spawn',
        {
          role: 'explorer',
          title: 'Shaping explorer child',
          prompt: 'Goal: Inspect\nExpected Deliverables: Notes\nScope Boundaries: src\nMust Follow: RO\nMust Not Do: Edit\nContext: Plan',
          notify_on_complete: true,
        },
      )
      assert.notEqual(spawnShapingChild.isError, true)
      shapingChildSid = String(
        (spawnShapingChild.result as { child_session_id?: string }).child_session_id,
      )

      activeChildRunId =
        kernel.listRuns({ workId: activeWork.id, statuses: ['running'], limit: 5 })[0]?.id ?? ''
      shapingChildRunId =
        kernel.listRuns({ workId: shapingWork.id, statuses: ['running'], limit: 5 })[0]?.id ?? ''
      assert.ok(activeChildRunId && shapingChildRunId)

      // Enter drain pause on BOTH MetisDelegationService and WorkLifecycleReactor
      delegationService.pauseForDrain()
      workService.pauseAutopilotForDrain()

      // Complete BOTH single children during drain (include a QUESTION_CUE_RE reply + mutating tool!)
      childStates.set(activeChildSid, 'idle')
      childEvents.get(activeChildSid)!.push(
        { seq: 2, kind: 'tool_call', toolName: 'write_file', status: 'completed' },
        { seq: 3, kind: 'assistant_message', text: '改动已完成，请问是否需要继续补充？' },
        { seq: 4, kind: 'turn_complete', stopReason: 'end_turn' },
      )
      childStates.set(shapingChildSid, 'idle')
      childEvents.get(shapingChildSid)!.push(
        { seq: 2, kind: 'assistant_message', text: '架构调研已完成。' },
        { seq: 3, kind: 'turn_complete', stopReason: 'end_turn' },
      )
      sessionEventBus.notify(activeChildSid)
      sessionEventBus.notify(shapingChildSid)
      await new Promise((r) => setTimeout(r, 80))

      // F19: WorkLifecycleReactor MUST NOT close either delegation:* Run or promote active->review!
      assert.equal(
        kernel.getRun(activeChildRunId as never)?.status,
        'running',
        'F19: single active delegation:* Run must stay unsettled during drain (not closed by WorkLifecycleReactor)',
      )
      assert.equal(
        kernel.getRun(shapingChildRunId as never)?.status,
        'running',
        'F19: shaping delegation:* Run must stay unsettled during drain (not closed by WorkLifecycleReactor)',
      )
      assert.equal(kernel.getWork(activeWork.id)?.status, 'active')
      assert.equal(kernel.getWork(shapingWork.id)?.status, 'shaping')
      assert.equal(parentWakeupsDuringDrain.length, 0)

      // parkActiveRunsForDrain cleanly parks both runs for reboot R2 recovery
      const parkedCount = await workService.parkActiveRunsForDrain('host_draining_parked')
      assert.equal(parkedCount, 2)
      assert.equal(kernel.getRun(activeChildRunId as never)?.status, 'parked')
      assert.equal(kernel.getRun(shapingChildRunId as never)?.status, 'parked')
    } finally {
      detachSync()
      delegationService.dispose()
      await workService.dispose().catch(() => {})
      sessionEventBus.dispose()
    }

    // Reboot: runBootRecovery() MUST reconcile both children as 'completed' and wake BOTH idle parents!
    const recoveryTurns: Array<{
      readonly sessionId: string
      readonly workId: string
      readonly cause?: string
      readonly outcomes?: readonly { readonly childSessionId: string; readonly status: string }[]
    }> = []
    const rebootSvc = new MetisWorkService({
      metisHome,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      bootFrontierDelayMs: 60_000,
      hostRuntime: {
        listSessions: async () => ({
          sessions: [
            (await delegationRuntime.getSessionSummary('sess-f19-active-parent'))!,
            (await delegationRuntime.getSessionSummary('sess-f19-shaping-parent'))!,
            (await delegationRuntime.getSessionSummary(activeChildSid))!,
            (await delegationRuntime.getSessionSummary(shapingChildSid))!,
          ],
        }),
        getSessionSummary: (sid) => delegationRuntime.getSessionSummary(sid),
        getSessionEvents: async (q) => ({
          ok: true,
          sessionId: q.sessionId,
          events: (childEvents.get(q.sessionId) ?? []) as never,
          lastSeq: (childEvents.get(q.sessionId) ?? []).length,
          hasMore: false,
        }),
        createSession: async () => ({ sessionId: 'unused', provider: 'acp:agy' }),
        sendPrompt: async () => ({ ok: true }),
        sendSystemExecutionTurn: async (sid, input) => {
          recoveryTurns.push({
            sessionId: sid,
            workId: input.workId,
            cause: input.restartRecovery?.cause,
            outcomes: input.restartRecovery?.subagentOutcomes,
          })
          return { ok: true }
        },
        cancelSession: async () => ({ ok: true }),
      },
    })
    try {
      const bootRes = await rebootSvc.runBootRecovery()
      assert.equal(bootRes.r2Resumed, 2)
      const k2 = rebootSvc.getKernel()
      assert.equal(k2.getRun(activeChildRunId as never)?.status, 'completed')
      assert.equal(k2.getRun(shapingChildRunId as never)?.status, 'completed')
      assert.equal(recoveryTurns.length, 2)
      const activeTurn = recoveryTurns.find((t) => t.workId === activeWorkId)
      const shapingTurn = recoveryTurns.find((t) => t.workId === shapingWorkId)
      assert.equal(activeTurn?.sessionId, 'sess-f19-active-parent')
      assert.equal(activeTurn?.cause, 'planned_drain')
      assert.equal(activeTurn?.outcomes?.[0]?.status, 'completed')
      assert.equal(shapingTurn?.sessionId, 'sess-f19-shaping-parent')
      assert.equal(shapingTurn?.cause, 'planned_drain')
      assert.equal(shapingTurn?.outcomes?.[0]?.status, 'completed')
    } finally {
      await rebootSvc.dispose().catch(() => {})
      safeRemoveTree(tempDir)
    }
  })

  it('F20: persists deferredReviewEvalForDrain for short active->review, reviewer(changes_requested), and L0 pre-gate completions during drain and resumes them automatically on boot recovery', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-drain-f20-deferred-review-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })

    const sessionEventBus = new SessionEventBus()
    const roleRegistry = new MetisRoleRegistry({
      rolesDir: join(metisHome, 'roles'),
      hostConfigDir: join(metisHome, 'host'),
    })
    const policyRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
    const caps = {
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

    let execAState: 'running' | 'idle' = 'running'
    let auditBState: 'running' | 'idle' = 'running'
    const drainCreatedSessions: Array<{ readonly roleId?: string }> = []
    const drainSystemTurns: Array<{ readonly sessionId: string; readonly kind: string }> = []

    const stateOf = (sid: string): 'running' | 'idle' => {
      if (sid === 'sess-f20-exec-a') return execAState
      if (sid === 'sess-f20-audit-b') return auditBState
      return 'idle'
    }

    const workService1 = new MetisWorkService({
      metisHome,
      sessionEventBus,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      bootFrontierDelayMs: 60_000,
      hostRuntime: {
        getEventBus: () => sessionEventBus,
        listSessions: async () => ({
          sessions: [
            'sess-f20-exec-a',
            'sess-f20-exec-b',
            'sess-f20-audit-b',
            'sess-f20-exec-c',
          ].map((sid) => ({
            sessionId: sid,
            engineId: 'acp:agy',
            protocol: 'acp' as const,
            cwd: repoDir,
            state: stateOf(sid),
            archived: false,
            capabilities: caps,
          })),
        }),
        getSessionSummary: async (sid) => ({
          sessionId: sid,
          engineId: 'acp:agy',
          protocol: 'acp' as const,
          cwd: repoDir,
          state: stateOf(sid),
          archived: false,
          capabilities: caps,
        }),
        getSessionEvents: async (q) => ({
          ok: true,
          sessionId: q.sessionId,
          events: [
            {
              seq: 1,
              kind: 'assistant_message',
              text:
                q.sessionId === 'sess-f20-audit-b'
                  ? 'CHANGES_REQUESTED: fix edge case'
                  : 'Delivered cleanly.',
            },
            { seq: 2, kind: 'turn_complete', stopReason: 'end_turn' },
          ] as never,
          lastSeq: 2,
          hasMore: false,
        }),
        createSession: async (req) => {
          drainCreatedSessions.push({ roleId: req.roleId })
          return { sessionId: `sess-drain-new-${drainCreatedSessions.length}`, provider: 'acp:agy' }
        },
        sendPrompt: async () => ({ ok: true }),
        sendSystemExecutionTurn: async (sid, input) => {
          drainSystemTurns.push({ sessionId: sid, kind: input.kind })
          return { ok: true }
        },
        cancelSession: async () => ({ ok: true }),
      },
    })

    let workAId = ''
    let workBId = ''
    let workCId = ''

    try {
      const k1 = workService1.getKernel()

      // Case A: Short active -> review turn completing during drain
      const { work: workA } = await k1.createWork({
        title: 'F20A short active->review during drain',
        status: 'active',
        autonomy: 'auto',
      })
      workAId = workA.id
      const runA = k1.startRun({
        workId: workA.id,
        kind: 'execute',
        executorId: 'session:sess-f20-exec-a',
        status: 'running',
        stage: 'active',
      })
      k1.bindSessionToWork('sess-f20-exec-a', workA.id, { runId: runA.id, mode: 'direct' })
      policyRegistry.bindSessionRole('sess-f20-exec-a', {
        roleId: 'orchestrator',
        cwd: repoDir,
        workId: workA.id,
      })
      k1.recordArtifact({
        workId: workA.id,
        runId: runA.id,
        kind: 'proof',
        title: 'Delivery Brief',
        l1Summary: 'Tests passed',
        l2Detail: {
          envelopeKind: 'delivery_brief_v1',
          cohorts: [{ title: 'Core', intent: 'Impl', paths: ['src/a.ts'] }],
          verifications: [{ command: 'pnpm test', passed: true, summary: '10/10' }],
        },
      })
      k1.appendEvent({
        workId: workA.id,
        runId: runA.id,
        actor: 'mcp:session:sess-f20-exec-a',
        type: 'signal.stage_ready',
        payload: { targetStage: 'review', summary: 'Ready for review' },
      })

      // Case B: Short reviewer audit finishing with changes_requested during drain
      const { work: workB } = await k1.createWork({
        title: 'F20B short reviewer changes_requested during drain',
        status: 'review',
        autonomy: 'observe',
      })
      workBId = workB.id
      const execB = k1.startRun({
        workId: workB.id,
        kind: 'execute',
        executorId: 'session:sess-f20-exec-b',
        status: 'completed',
        stopReason: 'ready_for_review',
        stage: 'review',
      })
      k1.bindSessionToWork('sess-f20-exec-b', workB.id, { runId: execB.id, mode: 'direct' })
      policyRegistry.bindSessionRole('sess-f20-exec-b', {
        roleId: 'orchestrator',
        cwd: repoDir,
        workId: workB.id,
      })
      const auditB = k1.startRun({
        workId: workB.id,
        kind: 'audit',
        executorId: 'audit:reviewer:sess-f20-audit-b',
        status: 'running',
        stage: 'review',
      })
      k1.bindSessionToWork('sess-f20-audit-b', workB.id, { runId: auditB.id, mode: 'ask_only' })
      policyRegistry.bindSessionRole('sess-f20-audit-b', {
        roleId: 'reviewer',
        cwd: repoDir,
        workId: workB.id,
      })
      const revArtB = k1.recordArtifact({
        workId: workB.id,
        runId: auditB.id,
        kind: 'review',
        title: 'Independent review: changes requested',
        l1Summary: 'Fix edge case',
        originRoleId: 'reviewer',
        stage: 'review',
        l2Detail: {
          envelopeKind: 'review_brief_v1',
          verdict: 'changes_requested',
          findings: [
            {
              id: 'R1',
              severity: 'major',
              title: 'Edge case',
              scenario: 'Fails on empty input',
              fix: 'Guard empty input',
            },
          ],
          counts: { critical: 0, major: 1, minor: 0 },
          criteriaMatrix: [],
          blindspots: [],
        },
      })
      k1.appendEvent({
        workId: workB.id,
        runId: auditB.id,
        actor: 'mcp:session:sess-f20-audit-b',
        type: 'signal.report_artifact',
        payload: {
          artifactId: revArtB.id,
          verdict: 'changes_requested',
          summary: 'Fix edge case',
        },
      })

      // Case C: L0 pre-gate failure during drain
      const { work: workC } = await k1.createWork({
        title: 'F20C L0 pre-gate failure during drain',
        status: 'review',
        autonomy: 'auto',
        expectedOutputs: [{ kind: 'spec', title: 'Missing spec', path: 'docs/missing-f20.md' }],
      })
      workCId = workC.id
      const execC = k1.startRun({
        workId: workC.id,
        kind: 'execute',
        executorId: 'session:sess-f20-exec-c',
        status: 'completed',
        stopReason: 'ready_for_review',
        stage: 'review',
      })
      k1.bindSessionToWork('sess-f20-exec-c', workC.id, { runId: execC.id, mode: 'direct' })
      policyRegistry.bindSessionRole('sess-f20-exec-c', {
        roleId: 'orchestrator',
        cwd: repoDir,
        workId: workC.id,
      })

      // Enter drain pause, then complete short turns A, B, and evaluate C
      workService1.pauseAutopilotForDrain()
      execAState = 'idle'
      auditBState = 'idle'
      sessionEventBus.notify('sess-f20-exec-a')
      sessionEventBus.notify('sess-f20-audit-b')
      await new Promise((r) => setTimeout(r, 80))
      await workService1.getReactor().evaluateWorkInReview(k1, workC.id, execC.id)

      // Verify ZERO reviewer sessions or rework turns launched during drain, and all 3 persisted deferredReviewEvalForDrain=true
      assert.equal(drainCreatedSessions.length, 0)
      assert.equal(drainSystemTurns.length, 0)
      assert.equal(k1.getWork(workA.id)?.status, 'review')
      assert.equal(k1.getWork(workA.id)?.traits.deferredReviewEvalForDrain, true)
      assert.equal(k1.getWork(workB.id)?.status, 'review')
      assert.equal(k1.getWork(workB.id)?.traits.deferredReviewEvalForDrain, true)
      assert.equal(k1.getWork(workC.id)?.status, 'review')
      assert.equal(k1.getWork(workC.id)?.traits.deferredReviewEvalForDrain, true)
    } finally {
      await workService1.dispose().catch(() => {})
      sessionEventBus.dispose()
    }

    // Reboot: runBootRecovery() MUST resume all 3 deferred review/rework handoffs and clear deferredReviewEvalForDrain!
    const rebootCreatedReviewers: Array<{ readonly roleId?: string; readonly workId?: string }> = []
    const rebootReworkTurns: Array<{
      readonly sessionId: string
      readonly workId: string
      readonly kind: string
    }> = []
    const workService2 = new MetisWorkService({
      metisHome,
      roleRegistry,
      sessionPolicyRegistry: policyRegistry,
      bootFrontierDelayMs: 60_000,
      hostRuntime: {
        listSessions: async () => ({
          sessions: ['sess-f20-exec-a', 'sess-f20-exec-b', 'sess-f20-exec-c'].map((sid) => ({
            sessionId: sid,
            engineId: 'acp:agy',
            protocol: 'acp' as const,
            cwd: repoDir,
            state: 'idle' as const,
            archived: false,
            capabilities: caps,
          })),
        }),
        getSessionSummary: async (sid) => ({
          sessionId: sid,
          engineId: 'acp:agy',
          protocol: 'acp' as const,
          cwd: repoDir,
          state: 'idle' as const,
          archived: false,
          capabilities: caps,
        }),
        createSession: async (req) => {
          rebootCreatedReviewers.push({ roleId: req.roleId, workId: req.workId })
          return {
            sessionId: `sess-reboot-reviewer-${rebootCreatedReviewers.length}`,
            provider: 'acp:agy',
          }
        },
        sendPrompt: async () => ({ ok: true }),
        sendSystemExecutionTurn: async (sid, input) => {
          rebootReworkTurns.push({ sessionId: sid, workId: input.workId, kind: input.kind })
          return { ok: true }
        },
        cancelSession: async () => ({ ok: true }),
      },
    })
    try {
      const bootRes = await workService2.runBootRecovery()
      assert.equal(bootRes.r1Relaunched, 3)
      assert.equal(bootRes.recoveredWorks, 3)

      const k2 = workService2.getKernel()
      // Case A: independent reviewer audit launched
      assert.equal(rebootCreatedReviewers.length, 1)
      assert.equal(rebootCreatedReviewers[0]?.roleId, 'reviewer')
      assert.equal(k2.getWork(workAId as never)?.status, 'review')
      assert.notEqual(k2.getWork(workAId as never)?.traits.deferredReviewEvalForDrain, true)
      assert.equal(
        k2.listRuns({ workId: workAId as never, kind: 'audit', statuses: ['running'] }).length,
        1,
      )

      // Case B: reviewer(changes_requested) auto-rework resumed
      assert.equal(k2.getWork(workBId as never)?.status, 'active')
      assert.equal(k2.getWork(workBId as never)?.traits.autoReworkCount, 1)
      assert.notEqual(k2.getWork(workBId as never)?.traits.deferredReviewEvalForDrain, true)
      assert.ok(
        rebootReworkTurns.some(
          (t) =>
            t.workId === workBId &&
            t.sessionId === 'sess-f20-exec-b' &&
            t.kind === 'review_feedback',
        ),
      )

      // Case C: L0 pre-gate auto-rework resumed
      assert.equal(k2.getWork(workCId as never)?.status, 'active')
      assert.equal(k2.getWork(workCId as never)?.traits.autoReworkCount, 1)
      assert.notEqual(k2.getWork(workCId as never)?.traits.deferredReviewEvalForDrain, true)
      assert.ok(
        rebootReworkTurns.some(
          (t) =>
            t.workId === workCId &&
            t.sessionId === 'sess-f20-exec-c' &&
            t.kind === 'review_feedback',
        ),
      )
    } finally {
      await workService2.dispose().catch(() => {})
      safeRemoveTree(tempDir)
    }
  })
})
