import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createWorkKernel,
  type IntakeClassifier,
  WorkKernelError,
} from '../src/index.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

describe('Fork-bomb 4 hard guards, human-only override & 2-stage Intake funnel', () => {
  it('enforces maxDepth=3, maxActiveChildren=8, maxBlockingSpawnsPerRun=3, and atomic granularity', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // 1. maxDepth = 3 (root=0 -> L1=1 -> L2=2 -> L3=3 succeeds; L4=4 fails)
    const root = (await kernel.createWork({ title: 'Root initiative' })).work
    const l1 = (await kernel.createWork({ title: 'Level 1 milestone', parentId: root.id })).work
    const l2 = (await kernel.createWork({ title: 'Level 2 feature', parentId: l1.id })).work
    const l3 = (await kernel.createWork({ title: 'Level 3 module', parentId: l2.id })).work

    await assert.rejects(
      () => kernel.createWork({ title: 'Level 4 over-nested', parentId: l3.id }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_MAX_DEPTH',
    )

    // 2. maxActiveChildren = 8
    const hub = (await kernel.createWork({ title: 'Fan-out parent hub' })).work
    const childIds = []
    for (let i = 1; i <= 8; i += 1) {
      const res = await kernel.createWork({
        title: `Active child work ${i}`,
        parentId: hub.id,
        skipDedup: true,
      })
      childIds.push(res.work.id)
    }

    await assert.rejects(
      () =>
        kernel.createWork({
          title: 'Active child work 9 exceeds limit',
          parentId: hub.id,
          skipDedup: true,
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_MAX_CHILDREN',
    )

    // Completing one child frees a slot under maxActiveChildren
    kernel.transitionWork(childIds[0]!, 'done')
    const ninthAfterDone = await kernel.createWork({
      title: 'Replacement active child work',
      parentId: hub.id,
      skipDedup: true,
    })
    assert.equal(ninthAfterDone.outcome, 'created')

    // 3. maxBlockingSpawnsPerRun = 3 for non-human agent run
    const agentParent = (await kernel.createWork({ title: 'Agent execution parent' })).work
    const run = kernel.startRun({
      workId: agentParent.id,
      kind: 'execute',
      executorId: 'worker-1',
      status: 'running',
    })

    for (let i = 1; i <= 3; i += 1) {
      await kernel.createWork({
        title: `Agent spawned subtask ${i}`,
        parentId: agentParent.id,
        runId: run.id,
        actor: 'agent:worker-1',
        skipDedup: true,
      })
    }
    assert.equal(kernel.getRun(run.id)?.spawnsUsed, 3)

    await assert.rejects(
      () =>
        kernel.createWork({
          title: 'Agent 4th blocking spawn rejected',
          parentId: agentParent.id,
          runId: run.id,
          actor: 'agent:worker-1',
          skipDedup: true,
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_RUN_QUOTA',
    )

    // 4. Atomic granularity validator ("an action is not a Work")
    for (const badTitle of ['run tests', 'read src/kernel.ts', 'fix typo', '跑单测', '读文件']) {
      await assert.rejects(
        () => kernel.createWork({ title: badTitle }),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_NOT_ATOMIC_WORK',
      )
    }

    await assert.rejects(
      () => kernel.createWork({ title: 'Tiny single-step tweak', estimatedRuns: 1 }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_NOT_ATOMIC_WORK',
    )

    // Supplying independent acceptance criteria passes granularity gate
    const accepted = await kernel.createWork({
      title: 'run tests',
      acceptance: ['All packages pass CI matrix on Linux and Windows'],
      skipDedup: true,
    })
    assert.equal(accepted.outcome, 'created')

    // Rolling-wave check: blocked parent cannot create 'ready' child (must stay shaping)
    const blocker = (await kernel.createWork({ title: 'Upstream design blocker', status: 'active' })).work
    const blockedParent = (await kernel.createWork({ title: 'Downstream phase parent', status: 'blocked' })).work
    kernel.addEdge({ fromId: blocker.id, toId: blockedParent.id, kind: 'blocks' })

    await assert.rejects(
      () =>
        kernel.createWork({
          title: 'Premature ready child under blocked parent',
          parentId: blockedParent.id,
          status: 'ready',
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_NON_FRONTIER',
    )
    const shapingChild = await kernel.createWork({
      title: 'Coarse shaping child under blocked parent',
      parentId: blockedParent.id,
      status: 'shaping',
    })
    assert.equal(shapingChild.outcome, 'created')
  })

  it('allows only humans to override fork guards and atomically emits guard.overridden + friction.recorded', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // Non-human override MUST be forbidden
    await assert.rejects(
      () =>
        kernel.createWork({
          title: 'run tests',
          actor: 'agent:worker',
          override: {
            reason: 'agent trying to bypass',
            allowGuards: ['ERR_FORK_NOT_ATOMIC_WORK'],
          },
        }),
      (err: unknown) =>
        err instanceof WorkKernelError && err.code === 'ERR_GUARD_OVERRIDE_FORBIDDEN',
    )

    // Human override succeeds AND emits BOTH audit events
    const res = await kernel.createWork({
      title: 'run tests',
      actor: 'human',
      override: {
        reason: 'Explicitly tracking release verification gate as standalone work',
        allowGuards: ['ERR_FORK_NOT_ATOMIC_WORK'],
      },
    })
    assert.equal(res.outcome, 'created')

    const overriddenEvents = kernel.listEvents({ type: 'guard.overridden' })
    const frictionEvents = kernel.listEvents({ type: 'friction.recorded' })
    assert.equal(overriddenEvents.length, 1)
    assert.equal(frictionEvents.length, 1)
    assert.equal(overriddenEvents[0]?.payload.guard, 'ERR_FORK_NOT_ATOMIC_WORK')
    assert.equal(frictionEvents[0]?.payload.category, 'fork_guard_override')
    assert.equal(frictionEvents[0]?.payload.guard, 'ERR_FORK_NOT_ATOMIC_WORK')
  })

  it('runs 2-stage Intake funnel: 0-token bypass, duplicate merge, contradiction freeze + L3 outbox, and fail-safe fallback', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    let classifierCalls = 0
    let mode: 'duplicate' | 'contradicts' | 'throw' = 'duplicate'

    const classifier: IntakeClassifier = (_candidate, matches) => {
      classifierCalls += 1
      const top = matches[0]!
      if (mode === 'duplicate') {
        return {
          decision: 'duplicate',
          targetWorkId: top.id,
          confidence: 0.92,
          mergeNote: 'Same intent as existing storage task',
        }
      }
      if (mode === 'contradicts') {
        return {
          decision: 'contradicts',
          targetWorkId: top.id,
          confidence: 0.95,
          conflictSummary: 'Switching to PostgreSQL contradicts SQLite-only single-file ledger',
          proposedOptions: ['Keep SQLite ledger', 'Supersede with PostgreSQL'],
        }
      }
      throw new Error('classifier network timeout')
    }

    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
      classifier,
    })
    cleanup.add(() => kernel.close())

    // 1. First work has 0 stage-1 hits -> classifier NOT called (0 tokens!)
    const first = await kernel.createWork({
      title: 'Build SQLite WAL storage ledger',
      summary: 'Single-file zero-dependency SQLite ledger',
      status: 'ready',
      projectKey: 'work-os',
    })
    assert.equal(first.outcome, 'created')
    assert.equal(classifierCalls, 0)

    // 2. Duplicate intake merges note into existing work instead of creating duplicate node
    mode = 'duplicate'
    const dup = await kernel.createWork({
      title: 'SQLite WAL storage ledger',
      summary: 'Additional notes about busy_timeout=5000',
      projectKey: 'work-os',
    })
    assert.equal(dup.outcome, 'merged')
    assert.equal(classifierCalls, 1)
    assert.equal(dup.work.id, first.work.id)
    assert.equal(kernel.listWorks().length, 1)
    assert.equal(kernel.listArtifacts({ workId: first.work.id, kinds: ['note'] }).length, 1)
    assert.equal(kernel.listEvents({ type: 'intake.merged' }).length, 1)

    // 3. Contradicting intake freezes BOTH works to blocked, writes contradicts edge, and enqueues L3 outbox card
    mode = 'contradicts'
    const conflict = await kernel.createWork({
      title: 'Replace SQLite WAL storage with PostgreSQL cluster',
      status: 'ready',
      projectKey: 'work-os',
    })
    assert.equal(conflict.outcome, 'contradiction_frozen')
    assert.equal(conflict.work.status, 'blocked')
    assert.equal(conflict.targetWork.status, 'blocked')
    assert.equal(conflict.card.kind, 'conflict')
    assert.equal(conflict.card.attentionLevel, 'L3')
    assert.equal(conflict.card.l1.intentionalFriction, true)

    const edges = kernel.listEdges(conflict.work.id, { direction: 'out', kind: 'contradicts' })
    assert.equal(edges.length, 1)
    assert.equal(edges[0]?.toId, first.work.id)

    const outbox = kernel.listOutbox({ target: 'attention:L3' })
    assert.equal(outbox.length, 1)
    assert.equal(outbox[0]?.id, conflict.outboxItem.id)

    // 4. Classifier error fails safe to distinct + weak relates_to edge (never blocks intake)
    mode = 'throw'
    const fallback = await kernel.createWork({
      title: 'SQLite WAL storage benchmark',
      projectKey: 'work-os',
    })
    assert.equal(fallback.outcome, 'created')
    assert.equal(fallback.classifierFallback, true)
    assert.equal(
      kernel.listEdges(fallback.work.id, { direction: 'out', kind: 'relates_to' }).length,
      1,
    )
    assert.equal(kernel.listEvents({ type: 'intake.classifier_fallback' }).length, 1)
  })

  it('closes fork-bomb bypasses: subtree depth on addEdge, transition/update reactivation & non-frontier, and rollingWaveMaxReadyFrontier (P0 #3)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // 1. Subtree height check on addEdge(parent_of):
    //    Chain A (depth 2): a0 -> a1 -> a2
    //    Chain B (height 1): b0 -> b1
    //    Attaching b0 under a2 would make b1 depth = 2 + 1 + 1 = 4 > maxDepth (3) -> MUST fail!
    const a0 = (await kernel.createWork({ title: 'Chain A root initiative', skipDedup: true })).work
    const a1 = (await kernel.createWork({ title: 'Chain A level 1', parentId: a0.id, skipDedup: true })).work
    const a2 = (await kernel.createWork({ title: 'Chain A level 2', parentId: a1.id, skipDedup: true })).work
    const b0 = (await kernel.createWork({ title: 'Chain B subtree root', skipDedup: true })).work
    const b1 = (await kernel.createWork({ title: 'Chain B subtree leaf', parentId: b0.id, skipDedup: true })).work
    assert.equal(kernel.repo.getSubtreeHeight(b0.id), 1)
    assert.equal(kernel.repo.getSubtreeHeight(b1.id), 0)

    assert.throws(
      () => kernel.addEdge({ fromId: a2.id, toId: b0.id, kind: 'parent_of' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_MAX_DEPTH',
    )
    // Attaching b0 under a1 gives depth 1 + 1 + 1 = 3 <= maxDepth (3) -> allowed
    kernel.addEdge({ fromId: a1.id, toId: b0.id, kind: 'parent_of' })
    assert.equal(kernel.repo.getDepth(b1.id), 3)

    // 2. Re-activating a terminal child when parent already has maxActiveChildren (8) MUST fail
    const hub = (await kernel.createWork({ title: 'Reactivation guard hub', skipDedup: true })).work
    for (let i = 1; i <= 8; i += 1) {
      await kernel.createWork({
        title: `Hub active child ${i}`,
        parentId: hub.id,
        status: 'shaping',
        skipDedup: true,
      })
    }
    const doneChild = (
      await kernel.createWork({
        title: 'Hub previously done child',
        parentId: hub.id,
        status: 'done',
        skipDedup: true,
      })
    ).work

    assert.throws(
      () => kernel.transitionWork(doneChild.id, 'shaping'),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_MAX_CHILDREN',
    )
    assert.throws(
      () => kernel.updateWork(doneChild.id, { status: 'active' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_MAX_CHILDREN',
    )
    // Non-human override MUST be forbidden on transitionWork/updateWork
    assert.throws(
      () =>
        kernel.transitionWork(doneChild.id, 'shaping', {
          actor: 'agent:worker',
          override: { reason: 'agent bypass', allowGuards: ['ERR_FORK_MAX_CHILDREN'] },
        }),
      (err: unknown) =>
        err instanceof WorkKernelError && err.code === 'ERR_GUARD_OVERRIDE_FORBIDDEN',
    )
    // Human override succeeds and records audit events
    const reactivated = kernel.transitionWork(doneChild.id, 'shaping', {
      actor: 'human',
      override: { reason: 'Human explicitly reopened child', allowGuards: ['ERR_FORK_MAX_CHILDREN'] },
    })
    assert.equal(reactivated.work.status, 'shaping')

    // 3. Blocked parent -> child created as 'shaping' cannot transition/update into 'ready'
    const upstreamBlocker = (
      await kernel.createWork({ title: 'Upstream design gate', status: 'active', skipDedup: true })
    ).work
    const blockedParent = (
      await kernel.createWork({ title: 'Blocked phase epic', status: 'blocked', skipDedup: true })
    ).work
    kernel.addEdge({ fromId: upstreamBlocker.id, toId: blockedParent.id, kind: 'blocks' })
    const shapingChild = (
      await kernel.createWork({
        title: 'Child kept in shaping',
        parentId: blockedParent.id,
        status: 'shaping',
        skipDedup: true,
      })
    ).work

    assert.throws(
      () => kernel.transitionWork(shapingChild.id, 'ready'),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_NON_FRONTIER',
    )
    assert.throws(
      () => kernel.updateWork(shapingChild.id, { status: 'ready' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_NON_FRONTIER',
    )

    // 4. rollingWaveMaxReadyFrontier (default = 12): fill 12 ready works, then 13th MUST be rejected
    for (let i = 1; i <= 12; i += 1) {
      await kernel.createWork({
        title: `Ready frontier slot number ${i}`,
        status: 'ready',
        skipDedup: true,
      })
    }

    await assert.rejects(
      () =>
        kernel.createWork({
          title: 'Thirteenth ready work exceeds rolling wave cap',
          status: 'ready',
          skipDedup: true,
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_NON_FRONTIER',
    )

    const queuedShaping = (
      await kernel.createWork({
        title: 'Candidate shaping work waiting for frontier slot',
        status: 'shaping',
        skipDedup: true,
      })
    ).work

    assert.throws(
      () => kernel.transitionWork(queuedShaping.id, 'ready'),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_NON_FRONTIER',
    )
    assert.throws(
      () => kernel.updateWork(queuedShaping.id, { status: 'ready' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_NON_FRONTIER',
    )

    // Human override allows exceeding rollingWaveMaxReadyFrontier with audit trail
    const overriddenReady = kernel.updateWork(queuedShaping.id, {
      status: 'ready',
      actor: 'human',
      override: {
        reason: 'Urgent production hotfix requires 13th ready slot',
        allowGuards: ['ERR_FORK_NON_FRONTIER'],
      },
    })
    assert.equal(overriddenReady.status, 'ready')
    assert.ok(
      kernel
        .listEvents({ workId: queuedShaping.id, type: 'guard.overridden' })
        .some((e) => e.payload.guard === 'ERR_FORK_NON_FRONTIER'),
    )
    assert.ok(
      kernel
        .listEvents({ workId: queuedShaping.id, type: 'friction.recorded' })
        .some((e) => e.payload.guard === 'ERR_FORK_NON_FRONTIER'),
    )
  })
})
