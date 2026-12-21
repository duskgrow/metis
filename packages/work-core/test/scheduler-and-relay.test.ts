import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  BOOT_CONTEXT_POLICIES,
  compileBootContext,
  createWorkDispatcher,
  createWorkKernel,
  HumanExecutorDriver,
  MockExecutorDriver,
  rotateRunIfNeeded,
  ShellExecutorDriver,
  WorkKernelError,
} from '../src/index.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
  safeRemoveTree,
} from './helpers.ts'

describe('Phase 2A Scheduler, Boot Context Compiler, Relay, N+1 Pool & Drivers', () => {
  it('enforces strict UTF-8 byte caps, role permissions, failedAttempts, and clean ask isolation', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const workspaceDir = mkdtempSync(join(tmpdir(), 'metis-work-ws-'))
    cleanup.add(() => safeRemoveTree(workspaceDir))
    writeFileSync(join(workspaceDir, 'README.md'), '# Mounted Workspace\n', 'utf8')

    const clock = createTestClock('2026-12-21T08:00:00.000Z')
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    // Populate heavy CJK + ASCII payload to stress UTF-8 byte-cap trimming
    const hugeSpec = '中文长规格描述🚀'.repeat(400) + ' detailed technical spec '.repeat(200)
    const blocker = (
      await kernel.createWork({
        title: 'Upstream schema blocker ' + '阻塞任务'.repeat(10),
        status: 'active',
        projectKey: 'alpha',
      })
    ).work

    const target = (
      await kernel.createWork({
        title: 'Implement work scheduler relay ' + '核心调度器'.repeat(8),
        summary: 'Short summary for scheduler and Q&A isolation ' + '摘要'.repeat(40),
        livingSpec: hugeSpec,
        status: 'ready',
        projectKey: 'alpha',
        acceptance: [
          'Boot context never exceeds role UTF-8 byte budget',
          'Q&A run mechanically strips work_mutate and workspace write',
        ],
      })
    ).work

    const child = (
      await kernel.createWork({
        title: 'Child verification task',
        parentId: target.id,
        status: 'shaping',
        projectKey: 'alpha',
        acceptance: ['Independent child verification'],
      })
    ).work

    kernel.addEdge({ fromId: blocker.id, toId: target.id, kind: 'blocks', reason: 'schema first' })

    // Fresh vs stale decision artifacts
    const freshDecision = kernel.recordArtifact({
      workId: target.id,
      kind: 'decision',
      title: 'Use SQLite WAL + CAS',
      l1Summary: 'Keep ledger thin in SQLite WAL and store large payloads in CAS',
      l2Detail: { rationale: 'Deterministic single-file state root with zero runtime deps' },
      content: 'RAW_DECISION_BODY_SHOULD_NOT_BE_DUMPED_IN_BOOT_CONTEXT '.repeat(120),
    })
    const staleDecision = kernel.recordArtifact({
      workId: target.id,
      kind: 'decision',
      title: 'STALE_GHOST_DECISION_MUST_NOT_APPEAR',
      freshness: 'stale',
      l1Summary: 'STALE_GHOST_DECISION_SUMMARY',
    })
    const diffArt = kernel.recordArtifact({
      workId: target.id,
      kind: 'diff',
      title: 'Turn 1 diff',
      l1Summary: '+120 -15 across scheduler/context.ts',
      content: 'DIFF_RAW_BODY_DO_NOT_INLINE '.repeat(300),
    })

    // Prior failed execution run + dirty execution transcript events
    const failedRun = kernel.startRun({
      workId: target.id,
      kind: 'execute',
      executorId: 'mock',
      status: 'running',
    })
    kernel.updateRun(failedRun.id, {
      status: 'failed',
      summary: 'Do not use shell:true; triggered command injection guard',
      contextWatermark: 0.82,
    })
    kernel.appendEvent({
      workId: target.id,
      runId: failedRun.id,
      actor: 'executor:mock',
      type: 'run.failed',
      payload: {
        errorCode: 'ERR_SHELL_INJECTION',
        message: 'Attempted shell:true spawn',
        failedAttempts: ['Avoid naive string.slice for UTF-8 budgets'],
      },
    })
    kernel.appendEvent({
      workId: target.id,
      runId: failedRun.id,
      actor: 'executor:mock',
      type: 'run.output',
      payload: { text: 'DIRTY_EXECUTION_TRANSCRIPT_SECRET_LINE_999' },
    })

    // 1. Router Boot Context (<= 2867 bytes / 2.8 KiB)
    const routerCtx = compileBootContext(kernel.repo, {
      role: 'router',
      focusProjectKey: 'alpha',
      recentDialogue: ['User: check status of alpha', 'System: 1 blocked work'],
    })
    assert.equal(routerCtx.runKind, 'router')
    assert.equal(routerCtx.maxBytes, 2867)
    assert.equal(routerCtx.rotateAtWatermark, 0.35)
    assert.equal(routerCtx.allowWorkspaceWrite, false)
    assert.deepEqual(routerCtx.allowedMcpVerbs, [
      'work_query',
      'work_mutate',
      'work_recall',
      'work_signal',
    ])
    assert.equal(routerCtx.byteLength, Buffer.byteLength(routerCtx.systemBrief, 'utf8'))
    assert.ok(routerCtx.byteLength <= 2867, `router boot context exceeded 2.8 KiB: ${routerCtx.byteLength}`)
    assert.ok(routerCtx.systemBrief.includes(freshDecision.id))
    assert.ok(!routerCtx.systemBrief.includes(staleDecision.id))
    assert.ok(!routerCtx.systemBrief.includes('STALE_GHOST_DECISION'))

    // 2. Execute Boot Context before workspace mount -> allowWorkspaceWrite === false
    const execUnmounted = compileBootContext(kernel.repo, {
      role: 'execute',
      workId: target.id,
    })
    assert.equal(execUnmounted.allowWorkspaceWrite, false)
    assert.equal(execUnmounted.maxBytes, 4096)
    assert.equal(execUnmounted.rotateAtWatermark, 0.6)
    assert.equal(execUnmounted.byteLength, Buffer.byteLength(execUnmounted.systemBrief, 'utf8'))
    assert.ok(execUnmounted.byteLength <= 4096)
    assert.ok(execUnmounted.failedAttempts.length >= 2)
    assert.ok(execUnmounted.systemBrief.includes('DO NOT REPEAT'))
    assert.ok(execUnmounted.systemBrief.includes(blocker.id))
    assert.ok(execUnmounted.systemBrief.includes(child.id))
    assert.ok(execUnmounted.systemBrief.includes(diffArt.id))
    assert.ok(!execUnmounted.systemBrief.includes('DIFF_RAW_BODY_DO_NOT_INLINE'))

    // Mount real folder workspace -> execute gets allowWorkspaceWrite === true, ask STILL false!
    await kernel.mountWorkspace(target.id, { driver: 'folder', rootPath: workspaceDir })
    const execMounted = compileBootContext(kernel.repo, {
      role: 'execute',
      workId: target.id,
    })
    assert.equal(execMounted.allowWorkspaceWrite, true)
    assert.ok(execMounted.byteLength <= 4096)

    // 3. Ask (Read-Only Q&A) Boot Context (<= 3277 bytes / 3.2 KiB)
    const askCtx = compileBootContext(kernel.repo, {
      role: 'ask',
      workId: target.id,
      question: 'Why did we pick SQLite WAL?',
    })
    assert.equal(askCtx.runKind, 'ask')
    assert.equal(askCtx.maxBytes, 3277)
    assert.equal(askCtx.rotateAtWatermark, 0.45)
    assert.equal(askCtx.allowWorkspaceWrite, false)
    assert.deepEqual(askCtx.allowedMcpVerbs, ['work_query', 'work_recall', 'work_signal'])
    assert.ok(!askCtx.allowedMcpVerbs.includes('work_mutate'))
    assert.equal(askCtx.byteLength, Buffer.byteLength(askCtx.systemBrief, 'utf8'))
    assert.ok(askCtx.byteLength <= 3277)
    assert.ok(askCtx.systemBrief.includes(freshDecision.id))
    assert.ok(askCtx.systemBrief.includes(failedRun.id))
    assert.ok(askCtx.recallPointers.includes(`run:${failedRun.id}`))
    assert.ok(!askCtx.systemBrief.includes('DIRTY_EXECUTION_TRANSCRIPT_SECRET_LINE_999'))
    assert.ok(!askCtx.systemBrief.includes('RAW_DECISION_BODY_SHOULD_NOT_BE_DUMPED'))

    // 4. Audit & Hygiene compact read-only budgets
    const auditCtx = compileBootContext(kernel.repo, { role: 'audit', workId: target.id })
    assert.equal(auditCtx.allowWorkspaceWrite, false)
    assert.ok(!auditCtx.allowedMcpVerbs.includes('work_mutate'))
    assert.ok(auditCtx.byteLength <= 3277)

    const hygieneCtx = compileBootContext(kernel.repo, { role: 'hygiene' })
    assert.equal(hygieneCtx.allowWorkspaceWrite, false)
    assert.ok(!hygieneCtx.allowedMcpVerbs.includes('work_mutate'))
    assert.ok(hygieneCtx.byteLength <= 2867)
  })

  it('rotates runs deterministically at role watermark thresholds without lossy compaction and replays unread inputs', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T09:00:00.000Z')
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    const mockExec = new MockExecutorDriver({ id: 'worker_mock', clock })
    const dispatcher = createWorkDispatcher({ kernel, executors: [mockExec] })

    const work = (
      await kernel.createWork({
        title: 'Long-running refactor work',
        status: 'ready',
        acceptance: ['All tests pass'],
      })
    ).work

    const dispatched = await dispatcher.dispatchWork(work.id, {
      kind: 'execute',
      channelId: 'desktop',
      threadKey: 'thread-rot-1',
    })
    assert.equal(dispatched.dispatched, true)
    const run1 = dispatched.run

    // Deliver 2 messages; worker only acks message 1
    await dispatcher.deliverInputToRun(run1.id, { from: 'human', text: 'First step' })
    await dispatcher.deliverInputToRun(run1.id, { from: 'human', text: 'Second unread step' })
    dispatcher.ackRunInputsRead(run1.id, 1)

    // Below 0.60 watermark -> no rotation
    await mockExec.emitWatermark(run1.id, 0.52)
    const noRotate = rotateRunIfNeeded(kernel, run1.id)
    assert.equal(noRotate.rotated, false)
    assert.equal(noRotate.reason, 'below_watermark')
    assert.equal(noRotate.newRun, null)

    // Reach 0.60 watermark -> rotateRun closes old Run, flushes handoff artifact & event, boots fresh Run, rebinds sub, replays unread input!
    clock.advanceMs(5_000)
    const rotated = await dispatcher.rotateRun(run1.id, {
      watermark: BOOT_CONTEXT_POLICIES.execute.rotateAtWatermark,
      handoffSummary: 'Completed phase 1; next apply unit tests',
      handoff: {
        establishedFacts: ['Schema v1 verified'],
        failedAttempts: ['Regex parser failed on nested quotes'],
        nextAtomicGoal: 'Implement token scanner',
      },
      startNewRun: true,
    })

    assert.equal(rotated.rotated, true)
    assert.equal(rotated.previousRun.status, 'rotated')
    assert.ok(rotated.previousRun.endedAt !== null)
    assert.ok(rotated.handoffArtifact !== null)
    assert.ok(rotated.newRun !== null)
    assert.notEqual(rotated.newRun.id, run1.id)
    assert.equal(rotated.bootContext?.rotatedFromRunId, run1.id)
    assert.ok(rotated.bootContext!.byteLength <= 4096)
    assert.ok(rotated.bootContext!.failedAttempts.includes('Regex parser failed on nested quotes'))
    assert.equal(rotated.reboundSubscriptions, 1)

    // Subscription now points to newRun
    const sub = kernel.getSubscription('desktop', 'thread-rot-1')
    assert.equal(sub?.runId, rotated.newRun.id)
    assert.equal(sub?.active, true)

    // Old executor stopped with reason 'rotate'
    assert.ok(
      mockExec.stoppedRuns.some(
        (s) => s.handle.runId === run1.id && s.reason === 'rotate',
      ),
    )

    // Unread message #2 was replayed cleanly onto the rotated fresh Run
    const deliveredToNew = mockExec.getDeliveredForRun(rotated.newRun.id)
    assert.equal(deliveredToNew.length, 1)
    assert.equal(deliveredToNew[0]?.text, 'Second unread step')
  })

  it('supports O(1) direct thread bypass, off/observe/auto gate, 20-item Router batching, and worker handback', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T10:00:00.000Z')
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    const workerExec = new MockExecutorDriver({ id: 'worker_exec', clock })
    const routerExec = new MockExecutorDriver({ id: 'router_exec', clock })
    const dispatcher = createWorkDispatcher({
      kernel,
      executors: [workerExec, routerExec],
      defaultExecutorId: 'worker_exec',
      routerExecutorId: 'router_exec',
      maxRouterBatchSize: 20,
    })

    const work = (await kernel.createWork({ title: 'API auth fix', status: 'ready' })).work
    const dispatched = await dispatcher.dispatchWork(work.id, {
      kind: 'execute',
      channelId: 'im:feishu',
      threadKey: 'th_auth_42',
    })
    assert.equal(dispatched.dispatched, true)

    // 1. Subscribed thread -> O(1) direct delivery with ZERO Router invocation!
    const directRes = await dispatcher.routeInboundEvent({
      channelId: 'im:feishu',
      threadKey: 'th_auth_42',
      actor: 'human',
      text: 'Also validate expired refresh tokens',
      receivedAt: clock.nowIso(),
    })
    assert.equal(directRes.route, 'subscription_direct')
    assert.equal(directRes.routerInvoked, false)
    assert.equal(directRes.runId, dispatched.run.id)
    assert.equal(routerExec.startedRequests.length, 0)
    assert.equal(workerExec.getDeliveredForRun(dispatched.run.id).length, 1)
    assert.equal(kernel.getRun(dispatched.run.id)?.inputsDelivered, 1)

    // 2. Worker handback returns out-of-scope follow-up to Router and deactivates subscription
    const hb = await dispatcher.handback(dispatched.run.id, {
      reason: 'User asked for new billing dashboard (out of auth scope)',
      payload: { requestedTopic: 'billing' },
      channelId: 'im:feishu',
      threadKey: 'th_auth_42',
    })
    assert.equal(hb.deactivatedSubscriptions, 1)
    assert.equal(hb.queueLength, 1)
    assert.equal(kernel.getSubscription('im:feishu', 'th_auth_42')?.active, false)

    // 3. Unbound 0-token gate: `off` drops passively, `observe` proposes without auto-dispatch
    const offRes = await dispatcher.routeInboundEvent(
      {
        channelId: 'im:feishu',
        threadKey: 'th_unbound_off',
        actor: 'human',
        text: 'Random chatter',
        receivedAt: clock.nowIso(),
      },
      { autonomy: 'off' },
    )
    assert.equal(offRes.route, 'dropped_off')
    assert.equal(offRes.routerInvoked, false)
    assert.equal(offRes.queuedForRouter, false)

    const obsRes = await dispatcher.routeInboundEvent(
      {
        channelId: 'im:feishu',
        threadKey: 'th_unbound_obs',
        actor: 'human',
        text: 'Maybe consider adding dark mode',
        receivedAt: clock.nowIso(),
      },
      { autonomy: 'observe' },
    )
    assert.equal(obsRes.route, 'observed')
    assert.equal(obsRes.routerInvoked, false)
    assert.equal(obsRes.queuedForRouter, false)
    assert.ok(obsRes.proposal !== undefined)
    assert.equal(routerExec.startedRequests.length, 0)

    // 4. Unbound `auto`: enqueue 24 more items (total 25 with handback) -> flushes in batches of 20 + 5 to cheap_fast Router!
    for (let i = 1; i <= 24; i += 1) {
      const qRes = await dispatcher.routeInboundEvent(
        {
          channelId: 'im:feishu',
          threadKey: `th_auto_${i}`,
          actor: 'human',
          text: `Task idea #${i}`,
          receivedAt: clock.nowIso(),
        },
        { autonomy: 'auto' },
      )
      assert.equal(qRes.route, 'router_queued')
      assert.equal(qRes.queuedForRouter, true)
    }
    assert.equal(dispatcher.getRouterBatchQueue().length, 25)

    const batch1 = await dispatcher.flushRouterBatch()
    assert.equal(batch1.dispatched, true)
    assert.equal(batch1.batchSize, 20)
    assert.equal(batch1.remaining, 5)
    assert.equal(routerExec.startedRequests.length, 1)
    assert.equal(routerExec.startedRequests[0]?.modelTier, 'cheap_fast')
    assert.equal(routerExec.startedRequests[0]?.allowWorkspaceWrite, false)
    assert.equal(routerExec.startedRequests[0]?.role, 'router')

    const batch2 = await dispatcher.flushRouterBatch()
    assert.equal(batch2.dispatched, true)
    assert.equal(batch2.batchSize, 5)
    assert.equal(batch2.remaining, 0)
    assert.equal(routerExec.startedRequests.length, 2)
  })

  it('guarantees N+1 human-priority slot never starves when background workers are saturated', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock()
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    const mockExec = new MockExecutorDriver({ id: 'mock', clock })
    const dispatcher = createWorkDispatcher({
      kernel,
      executors: [mockExec],
      maxWorkers: 2,
      humanPrioritySlots: 1,
    })

    const w1 = (await kernel.createWork({ title: 'Background job 1', status: 'ready' })).work
    const w2 = (await kernel.createWork({ title: 'Background job 2', status: 'ready' })).work
    const w3 = (await kernel.createWork({ title: 'Background job 3', status: 'ready' })).work

    const d1 = await dispatcher.dispatchWork(w1.id, { kind: 'execute' })
    const d2 = await dispatcher.dispatchWork(w2.id, { kind: 'execute' })
    assert.equal(d1.dispatched, true)
    assert.equal(d2.dispatched, true)

    // All N=2 background slots saturated -> 3rd background execute refused
    const d3 = await dispatcher.dispatchWork(w3.id, { kind: 'execute' })
    assert.equal(d3.dispatched, false)
    assert.equal(d3.reason, 'worker_slots_saturated')

    const poolBeforeAsk = dispatcher.getPoolStatus()
    assert.equal(poolBeforeAsk.activeBackground, 2)
    assert.equal(poolBeforeAsk.availableBackground, 0)
    assert.equal(poolBeforeAsk.availableHuman, 1)

    // Human ask IMMEDIATELY acquires the reserved +1 human-priority slot!
    const askRes = await dispatcher.askWork(w1.id, 'What is the current progress?')
    assert.equal(askRes.dispatched, true)
    assert.equal(askRes.slotPool, 'human')
    assert.equal(askRes.bootContext.allowWorkspaceWrite, false)
    assert.ok(!askRes.bootContext.allowedMcpVerbs.includes('work_mutate'))

    const poolDuringAsk = dispatcher.getPoolStatus()
    assert.equal(poolDuringAsk.activeBackground, 2)
    assert.equal(poolDuringAsk.activeHuman, 1)

    // Completing d1 frees a background slot so w3 can now dispatch
    await mockExec.emitCompleted(d1.run.id, 'Finished job 1')
    const d3Retry = await dispatcher.dispatchWork(w3.id, { kind: 'execute' })
    assert.equal(d3Retry.dispatched, true)
    assert.equal(d3Retry.slotPool, 'background')
  })

  it('halts background execute dispatches on Review Backpressure while allowing ask, audit, and hygiene', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock()
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen,
      attentionPolicy: { maxPendingReviews: 2, maxAndonsPer4h: 2 },
    })
    cleanup.add(() => kernel.close())

    const mockExec = new MockExecutorDriver({ id: 'mock', clock })
    const dispatcher = createWorkDispatcher({ kernel, executors: [mockExec], maxWorkers: 4 })

    await kernel.createWork({ title: 'Pending review A', status: 'review' })
    await kernel.createWork({ title: 'Pending review B', status: 'review' })
    const readyWork = (await kernel.createWork({ title: 'Next feature ready', status: 'ready' })).work

    // Background execute MUST be blocked by review backpressure
    const execRes = await dispatcher.dispatchWork(readyWork.id, { kind: 'execute' })
    assert.equal(execRes.dispatched, false)
    assert.equal(execRes.reason, 'review_backpressure')
    assert.equal(execRes.backpressure?.pendingReviews, 2)

    const nextRes = await dispatcher.dispatchNextReady()
    assert.equal(nextRes.dispatched, false)
    assert.equal(nextRes.reason, 'review_backpressure')

    // Read-only ask, audit, and hygiene STILL permitted during backpressure!
    const askRes = await dispatcher.askWork(readyWork.id, 'Clarify acceptance criteria')
    assert.equal(askRes.dispatched, true)

    const auditRes = await dispatcher.dispatchWork(readyWork.id, { kind: 'audit' })
    assert.equal(auditRes.dispatched, true)
    assert.equal(auditRes.bootContext.allowWorkspaceWrite, false)

    const hygieneRes = await dispatcher.dispatchWork(null, { kind: 'hygiene' })
    assert.equal(hygieneRes.dispatched, true)
    assert.equal(hygieneRes.bootContext.allowWorkspaceWrite, false)
  })

  it('spawns clean read-only ask Run when latest execute Run is ended or dirty (watermark > 0.50)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock()
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    const mockExec = new MockExecutorDriver({ id: 'mock', clock })
    const dispatcher = createWorkDispatcher({ kernel, executors: [mockExec], maxWorkers: 2 })

    const work = (await kernel.createWork({ title: 'Payment retry logic', status: 'ready' })).work
    const execDisp = await dispatcher.dispatchWork(work.id, {
      kind: 'execute',
      channelId: 'desktop',
      threadKey: 'th-pay-1',
    })
    assert.equal(execDisp.dispatched, true)

    // Case 1: execute run becomes dirty (watermark 0.72 > 0.50)
    await mockExec.emitWatermark(execDisp.run.id, 0.72)

    // Inbound on subscribed thread MUST NOT append to dirty execute run — spawns clean qa_clean_run!
    const routeDirty = await dispatcher.routeInboundEvent({
      channelId: 'desktop',
      threadKey: 'th-pay-1',
      actor: 'human',
      text: 'Why is idempotency key 32 bytes?',
      receivedAt: clock.nowIso(),
    })
    assert.equal(routeDirty.route, 'qa_clean_run')
    assert.equal(routeDirty.routerInvoked, false)
    assert.notEqual(routeDirty.runId, execDisp.run.id)
    assert.equal(mockExec.getDeliveredForRun(execDisp.run.id).length, 0)

    const qaReq = mockExec.getStartRequest(routeDirty.runId!)
    assert.equal(qaReq?.role, 'qa')
    assert.equal(qaReq?.allowWorkspaceWrite, false)
    assert.deepEqual(qaReq?.allowedMcpVerbs, ['work_query', 'work_recall', 'work_signal'])

    // Case 2: execute run ended -> askWork spawns fresh clean ask Run
    await mockExec.emitCompleted(execDisp.run.id, 'Done')
    await mockExec.emitCompleted(routeDirty.runId!, 'Answered')

    const askAfterEnd = await dispatcher.askWork(work.id, 'Summarize final diff')
    assert.equal(askAfterEnd.dispatched, true)
    assert.equal(askAfterEnd.isolationReason, 'execute_ended')
    assert.equal(askAfterEnd.latestExecuteRunId, execDisp.run.id)
    assert.notEqual(askAfterEnd.run.id, execDisp.run.id)
    assert.ok(askAfterEnd.bootContext.recallPointers.includes(`run:${execDisp.run.id}`))
  })

  it('recovers unread inputs across crash/restart and dispatches outbox with exponential backoff and dead-lettering', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T12:00:00.000Z')
    const idGen = createSequentialIdGen()

    // Phase 1: persist 3 inputs, ack only 1, then close kernel (simulate crash!)
    const kernel1 = createWorkKernel({ dataDir, clock, idGen })
    const disp1 = createWorkDispatcher({ kernel: kernel1, executors: [new MockExecutorDriver({ clock })] })
    const work = (await kernel1.createWork({ title: 'Crash recovery test', status: 'ready' })).work
    const run = kernel1.startRun({ workId: work.id, kind: 'execute', executorId: 'mock', status: 'running' })

    await disp1.deliverInputToRun(run.id, { from: 'human', text: 'msg-1', persistOnly: true })
    await disp1.deliverInputToRun(run.id, { from: 'human', text: 'msg-2', persistOnly: true })
    await disp1.deliverInputToRun(run.id, { from: 'human', text: 'msg-3', persistOnly: true })
    disp1.ackRunInputsRead(run.id, 1)

    // Enqueue 2 outbox items before crash
    const evtOk = kernel1.appendEvent({ workId: work.id, actor: 'kernel', type: 'notify.ok' })
    const evtFail = kernel1.appendEvent({ workId: work.id, actor: 'kernel', type: 'notify.fail' })
    const obxOk = kernel1.repo.enqueueOutbox({
      eventSeq: evtOk.seq,
      target: 'webhook:ok',
      payload: { msg: 'hello' },
    })
    const obxFail = kernel1.repo.enqueueOutbox({
      eventSeq: evtFail.seq,
      target: 'webhook:flaky',
      payload: { msg: 'flaky' },
    })
    kernel1.close()

    // Phase 2: restart brand-new kernel + dispatcher against same SQLite DB
    const kernel2 = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel2.close())
    const disp2 = createWorkDispatcher({
      kernel: kernel2,
      outboxMaxAttempts: 3,
      outboxBaseBackoffMs: 1_000,
      outboxMaxBackoffMs: 10_000,
    })

    const unread = disp2.getPendingRunInputs(run.id)
    assert.deepEqual(
      unread.map((u) => ({ seq: u.inputSeq, text: u.text })),
      [
        { seq: 2, text: 'msg-2' },
        { seq: 3, text: 'msg-3' },
      ],
    )

    // Ack monotonically and verify non-regression + upper clamp
    disp2.ackRunInputsRead(run.id, 3)
    disp2.ackRunInputsRead(run.id, 1) // must not regress
    assert.equal(kernel2.getRun(run.id)?.inputsRead, 3)
    assert.equal(disp2.getPendingRunInputs(run.id).length, 0)

    // Outbox dispatch attempt 1: obxOk delivers, obxFail retries with +1000ms backoff
    const seenIds: string[] = []
    const handler = async (item: { readonly id: string; readonly target: string }) => {
      seenIds.push(item.id)
      if (item.target === 'webhook:flaky') {
        throw new Error('HTTP 503 transient')
      }
    }

    const r1 = await disp2.dispatchOutbox(handler)
    assert.equal(r1.delivered.length, 1)
    assert.equal(r1.delivered[0]?.id, obxOk.id)
    assert.equal(r1.retried.length, 1)
    assert.equal(r1.retried[0]?.id, obxFail.id)
    assert.equal(r1.retried[0]?.attempts, 1)
    assert.equal(r1.retried[0]?.nextRetryAt, new Date(clock.nowMs() + 1_000).toISOString())

    // Before backoff elapses (+500ms): neither delivered item nor retrying item is dispatched
    clock.advanceMs(500)
    const rEarly = await disp2.dispatchOutbox(handler)
    assert.equal(rEarly.processed, 0)

    // At +1000ms: attempt 2 fails -> exponential backoff 2000ms
    clock.advanceMs(500)
    const r2 = await disp2.dispatchOutbox(handler)
    assert.equal(r2.retried.length, 1)
    assert.equal(r2.retried[0]?.attempts, 2)
    assert.equal(r2.retried[0]?.nextRetryAt, new Date(clock.nowMs() + 2_000).toISOString())

    // At +2000ms: attempt 3 fails -> reaches maxAttempts=3 -> dead-lettered!
    clock.advanceMs(2_000)
    const r3 = await disp2.dispatchOutbox(handler)
    assert.equal(r3.deadLettered.length, 1)
    assert.equal(r3.deadLettered[0]?.id, obxFail.id)
    assert.equal(r3.deadLettered[0]?.status, 'dead')
    assert.equal(r3.deadLettered[0]?.attempts, 3)

    // Dead-letter event audited and idempotent re-run processes nothing
    const dlqEvents = kernel2.listEvents({ type: 'outbox.dead_lettered' })
    assert.equal(dlqEvents.length, 1)
    const r4 = await disp2.dispatchOutbox(handler)
    assert.equal(r4.processed, 0)
    assert.equal(seenIds.filter((id) => id === obxOk.id).length, 1)
  })

  it('runs ShellExecutorDriver with shell:false safety, fast-injected auto-detach & clean stop, plus HumanExecutorDriver park & resume', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock()
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    // 1. ShellExecutorDriver security validation (empty command, NUL bytes)
    const invalidShell = new ShellExecutorDriver({ id: 'shell_bad', command: '' })
    const work = (await kernel.createWork({ title: 'Shell & Human driver test', status: 'ready' })).work
    const badDisp = createWorkDispatcher({ kernel, executors: [invalidShell] })
    await assert.rejects(
      () => badDisp.dispatchWork(work.id, { kind: 'execute' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    // 2. ShellExecutorDriver literal args (zero shell injection) + bounded output truncation
    const fastShell = new ShellExecutorDriver({
      id: 'shell_fast',
      command: process.execPath,
      args: ['-e', 'process.stdout.write(process.argv[1] + ":" + "x".repeat(500))', '$(echo pwned); rm -rf /'],
      detachAfterMs: 5_000,
      maxOutputBytes: 64,
      clock,
    })
    const fastDisp = createWorkDispatcher({ kernel, executors: [fastShell] })
    const fastRes = await fastDisp.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(fastRes.dispatched, true)
    const fastState = fastShell.getExecutionState(fastRes.run.id)
    assert.equal(fastState?.detached, false)
    assert.equal(fastState?.exitCode, 0)
    assert.equal(fastState?.stdoutTruncated, true)
    assert.ok(fastState?.stdout.startsWith('$(echo pwned); rm -rf /:'))
    assert.equal(Buffer.byteLength(fastState?.stdout ?? '', 'utf8'), 64)
    // Verify slot released cleanly even when command finished synchronously inside start()
    assert.equal(fastDisp.getPoolStatus().activeBackground, 0)

    // 3. ShellExecutorDriver 5s foreground-to-background auto-detach (fast-injected 30ms!) + clean stop()
    const longShell = new ShellExecutorDriver({
      id: 'shell_long',
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 10000)'],
      detachAfterMs: 30,
      killGraceMs: 200,
      clock,
    })
    const longDisp = createWorkDispatcher({ kernel, executors: [longShell] })
    const t0 = Date.now()
    const longRes = await longDisp.dispatchWork(work.id, { kind: 'execute' })
    const elapsedMs = Date.now() - t0
    assert.equal(longRes.dispatched, true)
    assert.ok(elapsedMs < 2000, `Expected fast detach, took ${elapsedMs}ms`)
    const detachedState = longShell.getExecutionState(longRes.run.id)
    assert.equal(detachedState?.detached, true)
    assert.equal(detachedState?.running, true)

    await longDisp.stopRun(longRes.run.id, 'abort')
    const stoppedState = longShell.getExecutionState(longRes.run.id)
    assert.equal(stoppedState?.running, false)
    assert.equal(longDisp.getPoolStatus().activeBackground, 0)

    // 4. HumanExecutorDriver parks run cleanly, enqueues GlassBoxCard to outbox, and resumes via deliver()
    const humanExec = new HumanExecutorDriver({ id: 'human', repo: kernel.repo, clock })
    const humanDisp = createWorkDispatcher({ kernel, executors: [humanExec] })
    const humanRes = await humanDisp.dispatchWork(work.id, { kind: 'execute', priority: 'human' })
    assert.equal(humanRes.dispatched, true)
    assert.equal(kernel.getRun(humanRes.run.id)?.status, 'parked')

    const parkedInfo = humanExec.getParkedRun(humanRes.run.id)
    assert.ok(parkedInfo !== undefined)
    assert.equal(parkedInfo.card.workId, work.id)
    const humanOutbox = kernel.listOutbox({ target: 'channel:human' })
    assert.equal(humanOutbox.length, 1)
    assert.equal(humanOutbox[0]?.id, parkedInfo.outboxItem.id)

    await humanDisp.deliverInputToRun(humanRes.run.id, {
      from: 'human',
      text: 'Approved with minor copy tweak',
    })
    const completedHumanRun = kernel.getRun(humanRes.run.id)
    assert.equal(completedHumanRun?.status, 'completed')
    assert.equal(completedHumanRun?.summary, 'Approved with minor copy tweak')
    assert.equal(humanDisp.getPoolStatus().activeHuman, 0)
  })

  it('persists rotated unread inputs atomically in queued status without double-incrementing or ghost running runs (P0 #4)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T16:00:00.000Z')
    const idGen = createSequentialIdGen()

    // 1. Crash-safe rotation with startNewRun:false persists unread inputs directly onto queued newRun
    const kernel1 = createWorkKernel({ dataDir, clock, idGen })
    const exec1 = new MockExecutorDriver({ id: 'mock', clock })
    const disp1 = createWorkDispatcher({ kernel: kernel1, executors: [exec1], maxWorkers: 1 })
    const work = (await kernel1.createWork({ title: 'Atomic rotation durability work', status: 'ready' })).work
    const d1 = await disp1.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(d1.dispatched, true)

    await disp1.deliverInputToRun(d1.run.id, { from: 'human', text: 'already read' })
    await disp1.deliverInputToRun(d1.run.id, { from: 'human', text: 'unread alpha' })
    await disp1.deliverInputToRun(d1.run.id, { from: 'human', text: 'unread beta' })
    disp1.ackRunInputsRead(d1.run.id, 1)

    const queuedRot = rotateRunIfNeeded(kernel1, d1.run.id, { watermark: 0.65 })
    assert.equal(queuedRot.rotated, true)
    assert.equal(queuedRot.newRun?.status, 'queued')
    assert.equal(queuedRot.newRun?.inputsDelivered, 2)
    assert.equal(queuedRot.newRun?.inputsRead, 0)
    const queuedNewRunId = queuedRot.newRun!.id
    kernel1.close()

    // Simulate process restart and verify unread inputs survived intact on newRun!
    const kernel2 = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel2.close())
    const recoveredPending = kernel2.getPendingRunInputs(queuedNewRunId)
    assert.deepEqual(
      recoveredPending.map((u) => ({ seq: u.inputSeq, text: u.text })),
      [
        { seq: 1, text: 'unread alpha' },
        { seq: 2, text: 'unread beta' },
      ],
    )

    // 2. rotateRun(startNewRun:true) replays unread inputs WITHOUT double-incrementing inputs_delivered
    const exec2 = new MockExecutorDriver({ id: 'mock', clock })
    const disp2 = createWorkDispatcher({ kernel: kernel2, executors: [exec2], maxWorkers: 2 })
    const d2 = await disp2.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(d2.dispatched, true)
    await disp2.deliverInputToRun(d2.run.id, { from: 'human', text: 'carry me once' })

    const liveRot = await disp2.rotateRun(d2.run.id, { watermark: 0.65, startNewRun: true })
    assert.equal(liveRot.rotated, true)
    assert.equal(liveRot.newRun?.status, 'running')
    assert.equal(liveRot.newRun?.inputsDelivered, 1, 'inputs_delivered must NOT be double-incremented')
    assert.equal(
      kernel2.listEvents({ runId: liveRot.newRun!.id, type: 'run.input_delivered' }).length,
      1,
    )
    assert.equal(exec2.getDeliveredForRun(liveRot.newRun!.id).length, 1)
    assert.equal(exec2.getDeliveredForRun(liveRot.newRun!.id)[0]?.seq, 1)
    assert.equal(exec2.getDeliveredForRun(liveRot.newRun!.id)[0]?.text, 'carry me once')
    await disp2.stopRun(liveRot.newRun!.id, 'abort')

    // 3. Throwing executor.stop() during rotateRun STILL releases old slot and leaves no ghost 'running' run
    const stopThrowsExec = new MockExecutorDriver({
      id: 'stop_throws',
      clock,
      onStop: () => {
        throw new Error('stop transport failure')
      },
    })
    const disp3 = createWorkDispatcher({ kernel: kernel2, executors: [stopThrowsExec], maxWorkers: 1 })
    const d3 = await disp3.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(d3.dispatched, true)
    await disp3.deliverInputToRun(d3.run.id, { from: 'human', text: 'must survive stop throw' })
    await assert.rejects(
      () => disp3.rotateRun(d3.run.id, { watermark: 0.7, startNewRun: true }),
      /stop transport failure/,
    )
    assert.equal(disp3.getPoolStatus().activeBackground, 0, 'old slot must be released in finally')
    const latestAfterStopThrow = kernel2.listRuns({ workId: work.id, limit: 1 })[0]!
    assert.equal(latestAfterStopThrow.status, 'queued', 'newRun must stay queued, never ghost running')
    assert.equal(kernel2.getPendingRunInputs(latestAfterStopThrow.id).length, 1)

    // 4. Slot exhaustion / unknown executor / start() throw during rotateRun(startNewRun:true) marks newRun 'failed'
    let failNextStart = false
    const flakyExec = new MockExecutorDriver({
      id: 'flaky',
      clock,
      onStart: () => {
        if (failNextStart) throw new Error('boom on rotated start')
      },
    })
    const disp4 = createWorkDispatcher({ kernel: kernel2, executors: [flakyExec], maxWorkers: 1 })
    const d4 = await disp4.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(d4.dispatched, true)
    failNextStart = true
    await assert.rejects(
      () => disp4.rotateRun(d4.run.id, { watermark: 0.7, startNewRun: true }),
      /boom on rotated start/,
    )
    assert.equal(disp4.getPoolStatus().activeBackground, 0)
    const failedRotatedRun = kernel2.listRuns({ workId: work.id, limit: 1 })[0]!
    assert.equal(failedRotatedRun.status, 'failed')

    // Unknown executorId during rotateRun(startNewRun:true)
    failNextStart = false
    const d5 = await disp4.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(d5.dispatched, true)
    await assert.rejects(
      () =>
        disp4.rotateRun(d5.run.id, {
          watermark: 0.7,
          executorId: 'missing_exec',
          startNewRun: true,
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_EXECUTOR_NOT_FOUND',
    )
    assert.equal(disp4.getPoolStatus().activeBackground, 0)
    const missingExecRun = kernel2.listRuns({ workId: work.id, limit: 1 })[0]!
    assert.equal(missingExecRun.status, 'failed')

    // Slot exhaustion during rotateRun(startNewRun:true) when rotating a non-active run on a full pool
    const occupant = await disp4.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(occupant.dispatched, true)
    const orphanRun = kernel2.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'flaky',
      status: 'running',
    })
    await assert.rejects(
      () => disp4.rotateRun(orphanRun.id, { watermark: 0.7, startNewRun: true }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_SLOT_EXHAUSTED',
    )
    const slotExhaustedRun = kernel2.listRuns({ workId: work.id, limit: 1 })[0]!
    assert.equal(slotExhaustedRun.status, 'failed')
    await disp4.stopRun(occupant.run.id, 'abort')
  })

  it('prevents slot leaks on stopRun throw, cleans up mid-start stopRun handles, and stops once on terminal events (P0 #5)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T16:30:00.000Z')
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    const work = (await kernel.createWork({ title: 'StopRun resilience work', status: 'ready' })).work

    // 1. Throwing executor.stop() STILL releases slot and transitions run to cancelled
    const throwingExec = new MockExecutorDriver({
      id: 'throw_stop',
      clock,
      onStop: () => {
        throw new Error('driver stop exploded')
      },
    })
    const disp1 = createWorkDispatcher({ kernel, executors: [throwingExec], maxWorkers: 1 })
    const d1 = await disp1.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(d1.dispatched, true)
    await assert.rejects(() => disp1.stopRun(d1.run.id, 'abort'), /driver stop exploded/)
    assert.equal(disp1.getPoolStatus().activeBackground, 0)
    assert.equal(kernel.getRun(d1.run.id)?.status, 'cancelled')

    // 2. Mid-start stopRun() while executor.start() is still in flight stops handle immediately when start resolves!
    let resolveStartGate!: () => void
    let startedRunId: string | null = null
    const startGate = new Promise<void>((resolve) => {
      resolveStartGate = resolve
    })
    const slowStartExec = new MockExecutorDriver({
      id: 'slow_start',
      clock,
      onStart: async (req) => {
        startedRunId = req.runId
        await startGate
      },
    })
    const disp2 = createWorkDispatcher({ kernel, executors: [slowStartExec], maxWorkers: 1 })
    const dispatchPromise = disp2.dispatchWork(work.id, { kind: 'execute' })
    // Yield until onStart has run (entry.handle is still null while startGate is pending)
    await new Promise((r) => setTimeout(r, 10))
    assert.ok(startedRunId !== null)
    const stoppedRun = await disp2.stopRun(startedRunId as `run_${string}`, 'abort')
    assert.equal(stoppedRun.status, 'cancelled')
    assert.equal(disp2.getPoolStatus().activeBackground, 0)
    assert.equal(slowStartExec.stoppedRuns.length, 0)

    // Now start() resolves -> dispatcher MUST immediately stop the newly-resolved handle!
    resolveStartGate()
    await dispatchPromise
    assert.equal(slowStartExec.stoppedRuns.length, 1)
    assert.equal(slowStartExec.stoppedRuns[0]?.handle.runId, startedRunId)
    assert.equal(slowStartExec.stoppedRuns[0]?.reason, 'abort')
    assert.equal(disp2.getPoolStatus().activeBackground, 0)
    assert.equal(kernel.getRun(startedRunId as `run_${string}`)?.status, 'cancelled')

    // 3. Terminal executor event (`completed`) triggers executor.stop() cleanup exactly once without deadlock
    const normalExec = new MockExecutorDriver({ id: 'normal_cleanup', clock })
    const disp3 = createWorkDispatcher({ kernel, executors: [normalExec], maxWorkers: 1 })
    const d3 = await disp3.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(d3.dispatched, true)
    await normalExec.emitCompleted(d3.run.id, 'cleanly finished')
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(disp3.getPoolStatus().activeBackground, 0)
    assert.equal(
      normalExec.stoppedRuns.filter((s) => s.handle.runId === d3.run.id).length,
      1,
      'terminal event must invoke executor.stop() exactly once',
    )
  })

  it('reclaims crashed processing outbox items after leaseMs expiry without schema change (P0 #6)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T17:00:00.000Z')
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    const evt = kernel.appendEvent({ actor: 'kernel', type: 'outbox.lease_test' })
    const item = kernel.repo.enqueueOutbox({
      eventSeq: evt.seq,
      target: 'webhook:lease',
      payload: { hello: 'world' },
    })

    // Worker 1 claims item with 10_000ms lease and "crashes" without calling markOutboxStatus
    const t0Iso = clock.nowIso()
    const leaseUntil = new Date(clock.nowMs() + 10_000).toISOString()
    const claimed1 = kernel.repo.claimOutboxItem(item.id, t0Iso, leaseUntil)
    assert.ok(claimed1 !== null)
    assert.equal(claimed1.status, 'processing')
    assert.equal(claimed1.nextRetryAt, leaseUntil)

    // Before lease expires (+5000ms): NOT due and CANNOT be re-claimed
    clock.advanceMs(5_000)
    assert.equal(kernel.repo.listDueOutbox(clock.nowIso()).length, 0)
    assert.equal(kernel.repo.claimOutboxItem(item.id, clock.nowIso()), null)

    const dispatcher = createWorkDispatcher({ kernel, outboxLeaseMs: 10_000 })
    const deliveredIds: string[] = []
    const earlyRes = await dispatcher.dispatchOutbox(async (obx) => {
      deliveredIds.push(obx.id)
    })
    assert.equal(earlyRes.processed, 0)

    // Once lease expires (+5000ms -> +10000ms total): listDueOutbox returns it and dispatchOutbox reclaims & delivers!
    clock.advanceMs(5_000)
    const dueAfterExpiry = kernel.repo.listDueOutbox(clock.nowIso())
    assert.equal(dueAfterExpiry.length, 1)
    assert.equal(dueAfterExpiry[0]?.id, item.id)

    const recoveredRes = await dispatcher.dispatchOutbox(
      async (obx) => {
        deliveredIds.push(obx.id)
      },
      { leaseMs: 15_000 },
    )
    assert.equal(recoveredRes.delivered.length, 1)
    assert.equal(recoveredRes.delivered[0]?.id, item.id)
    assert.equal(recoveredRes.delivered[0]?.status, 'delivered')
    assert.deepEqual(deliveredIds, [item.id])
  })

  it('delivers askWork question atomically in start() initialInput without two-turn race and frees dirty ask_only slot on follow-up (P1 #6 & #7)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T17:30:00.000Z')
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())

    const work = (await kernel.createWork({ title: 'Single-turn ask and slot recycling', status: 'ready' })).work
    const bg1 = (await kernel.createWork({ title: 'Background worker alpha', status: 'ready' })).work
    const bg2 = (await kernel.createWork({ title: 'Background worker beta', status: 'ready' })).work

    // 1. P1 #6: Fast executor that emits `completed` synchronously inside start() still receives question via initialInput!
    const receivedInitialInputs: string[] = []
    const fastAskExec = new MockExecutorDriver({
      id: 'fast_ask',
      clock,
      onStart: async (req) => {
        if (req.initialInput !== undefined) {
          receivedInitialInputs.push(req.initialInput)
        }
        await req.onEvent({
          type: 'completed',
          runId: req.runId,
          summary: `Answered: ${req.initialInput ?? ''}`,
          ts: clock.nowIso(),
        })
      },
    })
    const fastDisp = createWorkDispatcher({ kernel, executors: [fastAskExec] })
    const fastAsk = await fastDisp.askWork(work.id, 'Why did we pick SQLite WAL?')
    assert.equal(fastAsk.dispatched, true)
    assert.deepEqual(receivedInitialInputs, ['Why did we pick SQLite WAL?'])
    assert.equal(fastAskExec.getDeliveredForRun(fastAsk.run.id).length, 0, 'must NOT send turn-2 deliver()')
    assert.equal(fastAsk.run.status, 'completed')
    assert.equal(fastAsk.run.inputsDelivered, 1)
    assert.equal(fastAsk.run.summary, 'Answered: Why did we pick SQLite WAL?')

    // 2. P1 #7: Dirty `ask_only` thread follow-up stops old dirty ask run FIRST so reserved +1 human slot never starves!
    const mockExec = new MockExecutorDriver({ id: 'mock_qa', clock })
    const disp = createWorkDispatcher({
      kernel,
      executors: [mockExec],
      maxWorkers: 2,
      humanPrioritySlots: 1,
    })

    // Saturate all N=2 background slots
    assert.equal((await disp.dispatchWork(bg1.id, { kind: 'execute' })).dispatched, true)
    assert.equal((await disp.dispatchWork(bg2.id, { kind: 'execute' })).dispatched, true)

    // Occupy the sole +1 human slot with an ask run bound to thread `th-ask-dirty`
    const firstAsk = await disp.askWork(work.id, 'Initial question', {
      channelId: 'desktop',
      threadKey: 'th-ask-dirty',
    })
    assert.equal(firstAsk.dispatched, true)
    assert.equal(disp.getPoolStatus().availableBackground, 0)
    assert.equal(disp.getPoolStatus().availableHuman, 0)

    // Push the ask run to dirty watermark (>= 0.45)
    await mockExec.emitWatermark(firstAsk.run.id, BOOT_CONTEXT_POLICIES.ask.rotateAtWatermark)

    // Follow-up in same thread MUST stop the old dirty ask run first and immediately dispatch a clean replacement!
    const followUp = await disp.routeInboundEvent({
      channelId: 'desktop',
      threadKey: 'th-ask-dirty',
      actor: 'human',
      text: 'Follow-up after watermark dirty',
      receivedAt: clock.nowIso(),
    })
    assert.equal(followUp.route, 'qa_clean_run')
    assert.equal(followUp.dispatchBlockedReason, undefined)
    assert.ok(followUp.runId !== undefined && followUp.runId !== firstAsk.run.id)
    assert.equal(kernel.getRun(firstAsk.run.id)?.status, 'rotated')
    assert.equal(mockExec.getStartRequest(followUp.runId!)?.initialInput, 'Follow-up after watermark dirty')
    assert.equal(disp.getPoolStatus().activeHuman, 1)
  })

  it('bounds ShellExecutorDriver tracked map, destroys pipes on SIGKILL, keeps UTF-8 truncation valid, and guards compileBootContext maxBytes (P1 #9 & P2)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T18:00:00.000Z')
    const idGen = createSequentialIdGen()
    const kernel = createWorkKernel({ dataDir, clock, idGen })
    cleanup.add(() => kernel.close())
    const work = (await kernel.createWork({ title: 'Shell hardening & boot maxBytes test', status: 'ready' })).work

    // 1. P2: compileBootContext guards non-finite / <= 0 req.maxBytes cleanly
    for (const badMaxBytes of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -50]) {
      const ctx = compileBootContext(kernel.repo, {
        role: 'execute',
        workId: work.id,
        maxBytes: badMaxBytes,
      })
      assert.equal(ctx.maxBytes, BOOT_CONTEXT_POLICIES.execute.maxBytes)
      assert.ok(Number.isFinite(ctx.byteLength) && ctx.byteLength <= ctx.maxBytes)
    }

    // 2. P1 #9: Bounded `this.tracked` evicts oldest completed runs beyond maxTracked
    const boundedShell = new ShellExecutorDriver({
      id: 'shell_bounded',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("ok")'],
      maxTracked: 3,
      clock,
    })
    const boundedDisp = createWorkDispatcher({ kernel, executors: [boundedShell] })
    const runIds: Array<`run_${string}`> = []
    for (let i = 0; i < 5; i += 1) {
      const res = await boundedDisp.dispatchWork(work.id, { kind: 'execute' })
      assert.equal(res.dispatched, true)
      runIds.push(res.run.id)
    }
    assert.equal(boundedShell.getTrackedCount(), 3)
    assert.equal(boundedShell.getExecutionState(runIds[0]!), undefined)
    assert.equal(boundedShell.getExecutionState(runIds[1]!), undefined)
    assert.ok(boundedShell.getExecutionState(runIds[4]!) !== undefined)

    // 3. P2: UTF-8 safe appendBounded never emits U+FFFD replacement characters when slicing multi-byte UTF-8 (3-byte CJK & 4-byte emoji)
    const utf8Shell = new ShellExecutorDriver({
      id: 'shell_utf8',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("中文测试🚀表情符号")'],
      maxOutputBytes: 5, // 3 bytes ('中') + 2 bytes of '文' -> must cleanly trim to '中' (3 bytes)!
      clock,
    })
    const utf8Disp = createWorkDispatcher({ kernel, executors: [utf8Shell] })
    const utf8Res = await utf8Disp.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(utf8Res.dispatched, true)
    const utf8State = utf8Shell.getExecutionState(utf8Res.run.id)
    assert.equal(utf8State?.stdoutTruncated, true)
    assert.equal(utf8State?.stdout, '中')
    assert.equal(utf8State?.stdout.includes('\uFFFD'), false)

    const emojiShell = new ShellExecutorDriver({
      id: 'shell_emoji',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("a🚀b")'],
      maxOutputBytes: 3, // 'a' (1B) + 2 bytes of 4B '🚀' -> must cleanly trim to 'a' (1B)!
      clock,
    })
    const emojiDisp = createWorkDispatcher({ kernel, executors: [emojiShell] })
    const emojiRes = await emojiDisp.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(emojiRes.dispatched, true)
    const emojiState = emojiShell.getExecutionState(emojiRes.run.id)
    assert.equal(emojiState?.stdoutTruncated, true)
    assert.equal(emojiState?.stdout, 'a')
    assert.equal(emojiState?.stdout.includes('\uFFFD'), false)

    // 4. P1 #9: SIGKILL timeout destroys stdout/stderr pipes so SIGTERM-ignoring process + grandchild stdio cannot hang stop()
    const stubbornShell = new ShellExecutorDriver({
      id: 'shell_stubborn',
      command: process.execPath,
      args: [
        '-e',
        'process.on("SIGTERM", () => {}); const { spawn } = require("node:child_process"); const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2500)"], { stdio: "inherit" }); gc.unref(); setTimeout(() => {}, 2500);',
      ],
      detachAfterMs: 30,
      killGraceMs: 80,
      clock,
    })
    const stubbornDisp = createWorkDispatcher({ kernel, executors: [stubbornShell] })
    const stubbornRes = await stubbornDisp.dispatchWork(work.id, { kind: 'execute' })
    assert.equal(stubbornRes.dispatched, true)
    const stopStart = Date.now()
    await stubbornDisp.stopRun(stubbornRes.run.id, 'abort')
    const stopElapsedMs = Date.now() - stopStart
    assert.ok(stopElapsedMs < 1_500, `Expected prompt SIGKILL pipe teardown, took ${stopElapsedMs}ms`)
    assert.equal(stubbornDisp.getPoolStatus().activeBackground, 0)
  })
})
