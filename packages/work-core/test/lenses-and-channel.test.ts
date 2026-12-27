import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { describe, it } from 'node:test'
import {
  buildLearningLensView,
  buildLifeLensView,
  createFetchHttpClient,
  createWorkKernel,
  parseWebhookInbound,
  proposeMetaWorks,
  recordLifeCheckIn,
  runWorkCli,
  signWebhookPayload,
  solveFsrsThresholdDays,
  synthesizeFrictionClusters,
  validateWebhookUrl,
  verifyWebhookSignature,
  WebhookChannelDriver,
  type CardActionInput,
  type Clock,
  type HttpClient,
  type HttpRequest,
  type InboundSignal,
  type WorkId,
  WorkKernelError,
} from '../src/index.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

describe('Phase 4A: Userland Lenses (Learning, Life, Evolution), WebhookChannelDriver & CLI', () => {
  it('Learning Lens projects dueNow, FSRS decay tide buckets, retention stats, and prerequisite frontier with zero new tables', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T00:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // Empty deck stats must be finite and clamped
    const emptyView = kernel.getLearningLens()
    assert.equal(emptyView.lens, 'learning')
    assert.equal(emptyView.stats.total, 0)
    assert.equal(emptyView.stats.mastered, 0)
    assert.equal(emptyView.stats.dueNowCount, 0)
    assert.equal(emptyView.stats.averageRetention, 0)

    // Verify exact FSRS threshold inverse math: at targetR=0.9, t* === S
    assert.ok(Math.abs(solveFsrsThresholdDays(5, 0.9) - 5) < 1e-9)
    assert.ok(Number.isFinite(solveFsrsThresholdDays(Number.NaN, Number.NaN)))

    // 1. Due now because retrievability < targetRetrievability (done, S=2d, reviewed 4d ago)
    const decayedDue = (
      await kernel.createWork({
        title: 'Raft log replication safety invariant',
        cadence: 'decaying',
        status: 'done',
        projectKey: 'learning',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 2,
          targetRetrievability: 0.9,
          lastReviewedAt: '2026-12-17T00:00:00.000Z',
          reviewCount: 3,
        },
        skipDedup: true,
      })
    ).work

    // 2. Upcoming tide: within24h (S=0.5d, reviewed now)
    const within24hWork = (
      await kernel.createWork({
        title: 'TCP congestion control slow-start formula',
        cadence: 'decaying',
        status: 'done',
        projectKey: 'learning',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 0.5,
          targetRetrievability: 0.9,
          lastReviewedAt: clock.nowIso(),
        },
        skipDedup: true,
      })
    ).work

    // 3. Upcoming tide: within7d (S=4d, reviewed now)
    const within7dWork = (
      await kernel.createWork({
        title: 'SQLite WAL checkpoint starvation modes',
        cadence: 'decaying',
        status: 'done',
        projectKey: 'learning',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 4,
          targetRetrievability: 0.9,
          lastReviewedAt: clock.nowIso(),
        },
        skipDedup: true,
      })
    ).work

    // 4. Upcoming tide: within14d (S=10d, reviewed now)
    const within14dWork = (
      await kernel.createWork({
        title: 'B-Tree vs LSM-Tree write amplification tradeoffs',
        cadence: 'decaying',
        status: 'done',
        projectKey: 'learning',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 10,
          targetRetrievability: 0.9,
          lastReviewedAt: clock.nowIso(),
        },
        skipDedup: true,
      })
    ).work

    // 5. Upcoming tide: stable (S=30d, reviewed now)
    const stableWork = (
      await kernel.createWork({
        title: 'Vector clocks happens-before partial order',
        cadence: 'decaying',
        status: 'done',
        projectKey: 'learning',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 30,
          targetRetrievability: 0.9,
          lastReviewedAt: clock.nowIso(),
        },
        skipDedup: true,
      })
    ).work

    // 6. Prerequisite chain: prereqConcept (ready) blocks advancedConcept (blocked)
    const prereqConcept = (
      await kernel.createWork({
        title: 'Understand Lamport logical clocks',
        cadence: 'decaying',
        status: 'ready',
        projectKey: 'learning',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 3,
          targetRetrievability: 0.9,
          lastReviewedAt: clock.nowIso(),
        },
        skipDedup: true,
      })
    ).work

    const advancedConcept = (
      await kernel.createWork({
        title: 'Understand Chandy-Lamport distributed snapshots',
        cadence: 'decaying',
        status: 'ready',
        projectKey: 'learning',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 3,
          targetRetrievability: 0.9,
          lastReviewedAt: clock.nowIso(),
        },
        skipDedup: true,
      })
    ).work

    kernel.addEdge({
      fromId: prereqConcept.id,
      toId: advancedConcept.id,
      kind: 'blocks',
      reason: 'Lamport clocks are prerequisite for distributed snapshots',
    })
    assert.equal(kernel.requireWork(advancedConcept.id).status, 'blocked')

    // 7. Archived decaying works and non-decaying works MUST be excluded
    await kernel.createWork({
      title: 'Composted decaying concept',
      cadence: 'decaying',
      status: 'composted',
      skipDedup: true,
    })
    await kernel.createWork({
      title: 'Superseded decaying concept',
      cadence: 'decaying',
      status: 'superseded',
      skipDedup: true,
    })
    await kernel.createWork({
      title: 'Regular once engineering task',
      cadence: 'once',
      status: 'ready',
      skipDedup: true,
    })

    const view1 = buildLearningLensView(kernel.repo, clock.nowIso())
    assert.equal(view1.stats.total, 7)
    assert.equal(view1.stats.mastered, 4) // within24h, within7d, within14d, stable
    assert.equal(view1.stats.dueNowCount, 2) // decayedDue (R < 0.9) + prereqConcept (ready)
    assert.ok(view1.stats.averageRetention > 0 && view1.stats.averageRetention <= 1)

    const dueIds = view1.dueNow.map((i) => i.work.id)
    assert.deepEqual(dueIds, [decayedDue.id, prereqConcept.id])
    assert.deepEqual(
      view1.tide.within24h.map((i) => i.work.id),
      [within24hWork.id],
    )
    assert.deepEqual(
      view1.tide.within7d.map((i) => i.work.id),
      [advancedConcept.id, within7dWork.id],
    )
    assert.deepEqual(
      view1.tide.within14d.map((i) => i.work.id),
      [within14dWork.id],
    )
    assert.deepEqual(
      view1.tide.stable.map((i) => i.work.id),
      [stableWork.id],
    )

    // Prerequisite frontier: ONLY prereqConcept is reachable right now; advancedConcept is blocked!
    assert.deepEqual(
      view1.prerequisiteFrontier.map((i) => i.work.id),
      [prereqConcept.id],
    )

    // Complete prereqConcept -> unlocks advancedConcept into prerequisiteFrontier!
    kernel.transitionWork(prereqConcept.id, 'done')
    const view2 = kernel.getLearningLens()
    assert.deepEqual(
      view2.prerequisiteFrontier.map((i) => i.work.id),
      [advancedConcept.id],
    )
    assert.equal(view2.stats.mastered, 5)

    // Verify ZERO lens-specific SQLite tables were added (core v4 tables + schema_migrations; FTS virtual tables excluded)
    const tables = kernel.store
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name ASC",
      )
      .map((r) => r.name)
    assert.deepEqual(tables, [
      'artifacts',
      'events',
      'execution_leases',
      'outbox',
      'runs',
      'schema_migrations',
      'sidecar_messages',
      'sidecar_threads',
      'subscriptions',
      'work_edges',
      'works',
      'workspace_mounts',
    ])
  })

  it('Life Rhythm Lens tracks forgiving streaks, compassionate skips with zero overdue debt, bounded history, and pillar summaries', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T08:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const runHabit = (
      await kernel.createWork({
        title: 'Morning zone-2 jog for 30 minutes',
        cadence: 'recurring',
        cadenceState: { intervalDays: 1 },
        traits: { pillar: 'health' },
        status: 'ready',
        skipDedup: true,
      })
    ).work

    const journalHabit = (
      await kernel.createWork({
        title: 'Evening reflection journal entry',
        cadence: 'recurring',
        cadenceState: { intervalDays: 2 },
        status: 'ready', // no pillar -> defaults to 'general'
        skipDedup: true,
      })
    ).work

    const onceWork = (
      await kernel.createWork({
        title: 'One-off non-recurring work item',
        cadence: 'once',
        status: 'ready',
        skipDedup: true,
      })
    ).work

    // Rejects non-recurring work with ERR_INVALID_INPUT
    assert.throws(
      () => recordLifeCheckIn(kernel, onceWork.id, { outcome: 'completed' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    // Day 1 completed check-in on health rhythm
    const c1 = kernel.recordLifeCheckIn(runHabit.id, {
      outcome: 'completed',
      note: 'Felt energized in the park',
    })
    assert.equal(c1.work.status, 'done')
    assert.equal(c1.currentStreak, 1)
    assert.equal(c1.bestStreak, 1)
    assert.equal(c1.nextGentleWindowAt, '2026-12-22T08:00:00.000Z')
    assert.equal(c1.event.type, 'life.checkin')

    // Immediately after check-in: NOT due for gentle nudge
    const lensDay1 = buildLifeLensView(kernel.repo, clock.nowIso())
    assert.equal(lensDay1.stats.totalRhythms, 2)
    assert.equal(lensDay1.stats.dueForGentleNudgeCount, 1) // only journalHabit
    const runItem1 = lensDay1.rhythms.find((r) => r.work.id === runHabit.id)!
    assert.equal(runItem1.dueForGentleNudge, false)
    assert.equal(runItem1.currentStreak, 1)
    assert.equal(runItem1.recentCheckIns7d, 1)
    assert.equal(runItem1.pillar, 'health')

    // Pillar summary groups health & general cleanly
    assert.deepEqual(
      lensDay1.pillarSummary.map((p) => p.pillar),
      ['general', 'health'],
    )
    assert.equal(lensDay1.pillarSummary.find((p) => p.pillar === 'health')?.recentCheckIns7d, 1)
    assert.equal(lensDay1.pillarSummary.find((p) => p.pillar === 'general')?.dueForGentleNudge, 1)

    // Advance 1 day -> Day 2 completed -> streak 2, bestStreak 2
    clock.advanceDays(1)
    const c2 = kernel.recordLifeCheckIn(runHabit.id, { outcome: 'completed' })
    assert.equal(c2.currentStreak, 2)
    assert.equal(c2.bestStreak, 2)

    // Advance 10 days with ZERO check-ins -> STILL single entity (ZERO overdue task copies!)
    clock.advanceDays(10)
    const afterGap = kernel.getLifeLens()
    assert.equal(afterGap.rhythms.length, 2)
    assert.equal(kernel.listWorks({ cadence: 'recurring' }).length, 2)
    const runAfterGap = afterGap.rhythms.find((r) => r.work.id === runHabit.id)!
    assert.equal(runAfterGap.dueForGentleNudge, true)
    assert.equal(runAfterGap.recentCheckIns7d, 0) // older than 7d window

    // Compassionate skip: preserves bestStreak (2), advances nextDueAt cleanly from now without punitive debt
    const skipRes = kernel.recordLifeCheckIn(runHabit.id, {
      outcome: 'skipped',
      note: 'Rest day for knee recovery',
    })
    assert.equal(skipRes.outcome, 'skipped')
    assert.equal(skipRes.work.status, 'done')
    assert.equal(skipRes.currentStreak, 0)
    assert.equal(skipRes.bestStreak, 2)
    assert.equal(skipRes.nextGentleWindowAt, '2027-01-02T08:00:00.000Z')
    assert.equal(skipRes.event.type, 'life.checkin')
    assert.equal(skipRes.event.payload.outcome, 'skipped')

    const afterSkip = kernel.getLifeLens()
    assert.equal(afterSkip.rhythms.find((r) => r.work.id === runHabit.id)?.dueForGentleNudge, false)
    assert.equal(afterSkip.rhythms.find((r) => r.work.id === runHabit.id)?.bestStreak, 2)

    // Bounded history check: 35 completions keep cadenceState.checkIns strictly <= 30
    for (let i = 0; i < 35; i += 1) {
      clock.advanceDays(1)
      kernel.recordLifeCheckIn(journalHabit.id, { outcome: 'completed' })
    }
    const updatedJournal = kernel.requireWork(journalHabit.id)
    assert.ok(Array.isArray(updatedJournal.cadenceState.checkIns))
    assert.equal((updatedJournal.cadenceState.checkIns as unknown[]).length, 30)

    // Corrupt intervalDays clamps cleanly into [1, 365]
    const corruptIntervalHabit = (
      await kernel.createWork({
        title: 'Annual checkup with out-of-range interval',
        cadence: 'recurring',
        cadenceState: { intervalDays: 9999 },
        status: 'ready',
        skipDedup: true,
      })
    ).work
    const clampedRes = kernel.recordLifeCheckIn(corruptIntervalHabit.id, { outcome: 'completed' })
    assert.equal(clampedRes.work.cadenceState.intervalDays, 365)
  })

  it('Double-Loop Self-Evolution clusters friction signals, proposes MetaWorks with evidence, and is 100% idempotent', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-01T00:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const syncWork = (
      await kernel.createWork({
        title: 'Realtime sync worker pipeline',
        projectKey: 'sync-engine',
        status: 'active',
        skipDedup: true,
      })
    ).work

    // Seed an old friction event outside 30-day window (must be excluded later)
    kernel.appendEvent({
      workId: syncWork.id,
      actor: 'human',
      type: 'friction.recorded',
      payload: { kind: 'ancient_flaky_lint', reason: 'Old lint issue' },
    })
    kernel.appendEvent({
      workId: syncWork.id,
      actor: 'human',
      type: 'friction.recorded',
      payload: { kind: 'ancient_flaky_lint', reason: 'Old lint issue 2' },
    })

    // Advance 45 days -> previous events fall outside 30-day window
    clock.advanceDays(45)

    // Seed 2 guard.overridden events (same guard code, different casing -> normalized canonically)
    const g1 = kernel.appendEvent({
      workId: syncWork.id,
      actor: 'human',
      type: 'guard.overridden',
      payload: { guard: 'ERR_FORK_MAX_DEPTH', reason: 'Deep migration tree needed' },
    })
    const g2 = kernel.appendEvent({
      workId: syncWork.id,
      actor: 'human',
      type: 'guard.overridden',
      payload: { guard: 'err_fork_max_depth', reason: 'Second deep migration override' },
    })

    // Seed 3 run.handback events in the same reason bucket
    const h1 = kernel.appendEvent({
      workId: syncWork.id,
      actor: 'run:run_1',
      type: 'run.handback',
      payload: { reason: 'Out of scope: requires DB schema approval' },
    })
    const h2 = kernel.appendEvent({
      workId: syncWork.id,
      actor: 'run:run_2',
      type: 'run.handback',
      payload: { reason: 'out_of_scope' },
    })
    const h3 = kernel.appendEvent({
      workId: syncWork.id,
      actor: 'run:run_3',
      type: 'run.handback',
      payload: { reason: 'Out of scope for worker sandbox' },
    })

    // Seed 25 friction.recorded events of one kind -> verify evidenceEventSeqs bounded <= 20
    const frictionSeqs: number[] = []
    for (let i = 0; i < 25; i += 1) {
      const evt = kernel.appendEvent({
        workId: null,
        actor: 'worker:ci',
        type: 'friction.recorded',
        payload: { kind: 'slow_test_fixture', reason: `Fixture timed out #${i + 1}` },
      })
      frictionSeqs.push(evt.seq)
    }

    // Seed 1 isolated friction event (below minOccurrences=2 -> must NOT cluster)
    kernel.appendEvent({
      workId: syncWork.id,
      actor: 'human',
      type: 'friction.recorded',
      payload: { kind: 'one_off_blip', reason: 'Single transient blip' },
    })

    // Verify real single guard override via fork-bomb guard does NOT double-count companion friction.recorded!
    const overrideRoot = (
      await kernel.createWork({
        title: 'Override single occurrence test parent',
        status: 'shaping',
        skipDedup: true,
      })
    ).work
    await kernel.createWork({
      title: 'run tests',
      parentId: overrideRoot.id,
      status: 'shaping',
      actor: 'human',
      override: {
        reason: 'One-time human override must only count once',
        allowGuards: ['ERR_FORK_NOT_ATOMIC_WORK'],
      },
      skipDedup: true,
    })

    // Seed 2 work.contradicted and 2 work.superseded events to cover all 5 friction signal classes
    kernel.appendEvent({
      workId: syncWork.id,
      actor: 'intake:classifier',
      type: 'work.contradicted',
      payload: { conflictSummary: 'Competing sync cursor format A vs B' },
    })
    kernel.appendEvent({
      workId: syncWork.id,
      actor: 'intake:classifier',
      type: 'work.contradicted',
      payload: { conflictSummary: 'Competing retry policy C vs D' },
    })
    kernel.appendEvent({
      workId: syncWork.id,
      actor: 'human',
      type: 'work.superseded',
      payload: { reason: 'Spec churn #1' },
    })
    kernel.appendEvent({
      workId: syncWork.id,
      actor: 'human',
      type: 'work.superseded',
      payload: { reason: 'Spec churn #2' },
    })

    const clusters = synthesizeFrictionClusters(kernel.repo, {
      nowIso: clock.nowIso(),
      windowDays: 30,
      minOccurrences: 2,
    })

    assert.equal(clusters.length, 5)
    assert.deepEqual(
      clusters.map((c) => c.patternKey),
      [
        'friction:slow_test_fixture',
        'handback:out_of_scope',
        'contradiction:sync_engine',
        'guard:err_fork_max_depth',
        'supersede_churn:sync_engine',
      ],
    )

    const slowCluster = clusters[0]!
    assert.equal(slowCluster.count, 25)
    assert.equal(slowCluster.evidenceEventSeqs.length, 20)
    assert.deepEqual(slowCluster.evidenceEventSeqs, frictionSeqs.slice(-20))
    assert.equal(slowCluster.projectKey, null)

    const handbackCluster = clusters[1]!
    assert.equal(handbackCluster.count, 3)
    assert.equal(handbackCluster.projectKey, 'sync-engine')
    assert.deepEqual(handbackCluster.evidenceEventSeqs, [h1.seq, h2.seq, h3.seq])

    const guardCluster = clusters.find((c) => c.patternKey === 'guard:err_fork_max_depth')!
    assert.equal(guardCluster.count, 2)
    assert.equal(guardCluster.projectKey, 'sync-engine')
    assert.deepEqual(guardCluster.evidenceEventSeqs, [g1.seq, g2.seq])

    // First proposeMetaWorks -> creates 5 first-class shaping MetaWorks
    const firstRun = await proposeMetaWorks(kernel, {
      nowIso: clock.nowIso(),
      windowDays: 30,
      minOccurrences: 2,
    })
    assert.equal(firstRun.createdWorks.length, 5)
    assert.deepEqual(firstRun.skippedPatterns, [])

    const slowMeta = firstRun.createdWorks.find(
      (w) => w.traits.frictionPattern === 'friction:slow_test_fixture',
    )!
    assert.equal(slowMeta.status, 'shaping')
    assert.equal(slowMeta.projectKey, 'metis-system') // null projectKey defaults to 'metis-system'
    assert.equal(slowMeta.traits.lens, 'evolution')
    assert.equal(slowMeta.traits.metaWork, true)
    assert.deepEqual(slowMeta.traits.evidenceEventSeqs, frictionSeqs.slice(-20))
    assert.ok(slowMeta.livingSpec.includes('friction:slow_test_fixture'))

    const guardMeta = firstRun.createdWorks.find(
      (w) => w.traits.frictionPattern === 'guard:err_fork_max_depth',
    )!
    assert.equal(guardMeta.projectKey, 'sync-engine')

    // Second proposeMetaWorks -> 100% IDEMPOTENT (0 duplicates!)
    const secondRun = await kernel.proposeMetaWorks({
      windowDays: 30,
      minOccurrences: 2,
    })
    assert.equal(secondRun.createdWorks.length, 0)
    assert.equal(secondRun.skippedPatterns.length, 5)

    // Evolution lens view reflects 5 open MetaWorks and 0 unaddressed clusters
    const evoView = kernel.getEvolutionLens({ windowDays: 30, minOccurrences: 2 })
    assert.equal(evoView.stats.clusterCount, 5)
    assert.equal(evoView.stats.openMetaWorkCount, 5)
    assert.equal(evoView.stats.unaddressedClusterCount, 0)

    // Completing one MetaWork makes its pattern eligible again if friction persists
    kernel.transitionWork(guardMeta.id, 'done')
    const thirdRun = await kernel.proposeMetaWorks({ windowDays: 30, minOccurrences: 2 })
    assert.equal(thirdRun.createdWorks.length, 1)
    assert.equal(thirdRun.createdWorks[0]?.traits.frictionPattern, 'guard:err_fork_max_depth')
  })

  it('WebhookChannelDriver enforces SSRF protection, HMAC-SHA256 sign/verify, outbound delivery, and inbound normalization', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T12:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // 1. SSRF URL rejections
    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:8080/hook',
      'https://127.0.0.1/hook',
      'https://localhost/hook',
      'https://10.0.0.1/hook',
      'https://172.16.0.1/hook',
      'https://172.31.255.254/hook',
      'https://192.168.1.10/hook',
      'https://0.0.0.0/hook',
      'https://[::1]/hook',
      'https://[fc00::1]/hook',
      'https://[fd12:3456::1]/hook',
      'https://[fe80::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:10.0.0.1]/hook',
      'https://[::ffff:8.8.8.8]/hook',
      'https://user:pass@hooks.example.com/metis',
      'https://token@hooks.example.com/metis',
      'http://hooks.example.com/metis',
      'ftp://hooks.example.com/metis',
      'https://metadata.google.internal/computeMetadata',
      'https://2130706433/hook',
      'https://169.254.169.254./hook',
    ]
    for (const badUrl of blockedUrls) {
      assert.throws(
        () => validateWebhookUrl(badUrl),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
        `Expected SSRF rejection for ${badUrl}`,
      )
    }

    // Localhost http ONLY allowed when allowHttpLocalhost=true AND host is loopback
    assert.equal(
      validateWebhookUrl('http://127.0.0.1:8787/hook', { allowHttpLocalhost: true }).hostname,
      '127.0.0.1',
    )
    assert.equal(
      validateWebhookUrl('http://localhost:8787/hook', { allowHttpLocalhost: true }).hostname,
      'localhost',
    )
    assert.throws(
      () => validateWebhookUrl('http://hooks.example.com/hook', { allowHttpLocalhost: true }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    // allowedHosts allow-list
    assert.equal(
      validateWebhookUrl('https://hooks.example.com/v1', {
        allowedHosts: ['hooks.example.com'],
      }).hostname,
      'hooks.example.com',
    )
    assert.equal(
      validateWebhookUrl('https://bot.alerts.example.com/v1', {
        allowedHosts: ['*.alerts.example.com'],
      }).hostname,
      'bot.alerts.example.com',
    )
    assert.throws(
      () =>
        validateWebhookUrl('https://evil.other.com/v1', {
          allowedHosts: ['hooks.example.com'],
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    // 2. HMAC-SHA256 signing & constant-time verification
    const secret = 'test-signing-secret-xyz'
    const sampleBody = JSON.stringify({ hello: 'metis' })
    const sig = signWebhookPayload(sampleBody, secret)
    assert.ok(sig.startsWith('sha256='))
    assert.equal(verifyWebhookSignature(sampleBody, sig, secret), true)
    assert.equal(verifyWebhookSignature(`${sampleBody} `, sig, secret), false) // tampered body
    assert.equal(verifyWebhookSignature(sampleBody, sig, 'wrong-secret'), false)
    assert.equal(verifyWebhookSignature(sampleBody, 'sha256=abcd', secret), false) // wrong length (no throw)
    assert.equal(verifyWebhookSignature(sampleBody, 'invalid-prefix', secret), false)
    assert.equal(verifyWebhookSignature(sampleBody, '', secret), false)
    assert.equal(verifyWebhookSignature(sampleBody, undefined, secret), false)

    // 3. Outbound presentCard & notify via mock HttpClient
    const sentRequests: HttpRequest[] = []
    const mockHttp: HttpClient = {
      async request(req: HttpRequest) {
        sentRequests.push(req)
        return {
          status: 200,
          headers: { 'x-message-id': `msg_${sentRequests.length}` },
          body: JSON.stringify({ ok: true }),
        }
      },
    }

    const driver = new WebhookChannelDriver({
      id: 'webhook:ops',
      webhookUrl: 'https://hooks.example.com/metis',
      signingSecret: secret,
      allowedHosts: ['hooks.example.com'],
      http: mockHttp,
      clock,
    })

    const work = (
      await kernel.createWork({
        title: 'Ship zero-table userland lenses',
        summary: 'Learning, Life, and Evolution projections',
        status: 'review',
        projectKey: 'work-core',
        skipDedup: true,
      })
    ).work
    const card = kernel.buildWorkCard(work.id)

    const receivedActions: CardActionInput[] = []
    const presented = await driver.presentCard(card, async (action) => {
      receivedActions.push(action)
    })
    assert.equal(presented.messageRef, 'msg_1')
    assert.equal(sentRequests.length, 1)
    const cardReq = sentRequests[0]!
    assert.equal(cardReq.method, 'POST')
    assert.equal(cardReq.url, 'https://hooks.example.com/metis')
    assert.equal(
      verifyWebhookSignature(
        cardReq.body ?? '',
        cardReq.headers?.['X-Metis-Signature-256'],
        secret,
      ),
      true,
    )
    const parsedCardPayload = JSON.parse(cardReq.body ?? '{}') as {
      type: string
      card: { cardId: string; workId: string }
    }
    assert.equal(parsedCardPayload.type, 'metis.card')
    assert.equal(parsedCardPayload.card.cardId, card.cardId)
    assert.equal(parsedCardPayload.card.workId, work.id)

    await driver.notify({
      level: 'L2',
      title: 'Digest ready',
      summary: '3 ready works waiting in frontier',
      workId: work.id,
      silent: false,
    })
    assert.equal(sentRequests.length, 2)
    const notifyReq = sentRequests[1]!
    assert.equal(
      verifyWebhookSignature(
        notifyReq.body ?? '',
        notifyReq.headers?.['X-Metis-Signature-256'],
        secret,
      ),
      true,
    )

    // 4. Inbound parsing (quick_capture, thread_reply, approval_reply) + signature enforcement
    const quickBody = JSON.stringify({
      kind: 'quick_capture',
      actor: 'human:alice',
      text: 'Investigate SQLite checkpoint latency spikes',
      projectKey: 'work-core',
    })
    assert.throws(
      () => parseWebhookInbound(quickBody, { signatureHeader: 'sha256=bad', secret }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    const capturedSignals: InboundSignal[] = []
    const unsub = await driver.ingest(async (signal) => {
      capturedSignals.push(signal)
      return { route: 'router_triage', eventSeq: capturedSignals.length }
    })

    const quickRes = await driver.handleInboundWebhook(quickBody, {
      signatureHeader: signWebhookPayload(quickBody, secret),
    })
    assert.equal(quickRes.handled, true)
    assert.equal(quickRes.message.kind, 'quick_capture')
    assert.equal(capturedSignals.length, 1)
    assert.equal(capturedSignals[0]?.channelId, 'webhook:ops')
    assert.equal(capturedSignals[0]?.projectKeyHint, 'work-core')

    const threadBody = JSON.stringify({
      actor: 'human:bob',
      threadKey: 'thr_42',
      text: 'Can we benchmark WAL autocheckpoint = 1000?',
    })
    const threadRes = await driver.handleInboundWebhook(threadBody, {
      signatureHeader: signWebhookPayload(threadBody, secret),
    })
    assert.equal(threadRes.handled, true)
    assert.equal(threadRes.message.kind, 'thread_reply')
    assert.equal(capturedSignals.length, 2)
    assert.equal(capturedSignals[1]?.threadKey, 'thr_42')

    const approvalBody = JSON.stringify({
      kind: 'approval_reply',
      cardId: card.cardId,
      workId: work.id,
      actionId: 'approve',
      actor: 'human:alice',
      note: 'Looks solid, ship it',
    })
    const approvalRes = await driver.handleInboundWebhook(approvalBody, {
      signatureHeader: signWebhookPayload(approvalBody, secret),
    })
    assert.equal(approvalRes.handled, true)
    assert.equal(approvalRes.actionDispatched, true)
    assert.equal(approvalRes.message.kind, 'approval_reply')
    assert.equal(receivedActions.length, 1)
    assert.equal(receivedActions[0]?.actionId, 'approve')
    assert.equal(receivedActions[0]?.workId, work.id)

    unsub()
    const afterUnsub = await driver.handleInboundWebhook(quickBody, {
      signatureHeader: signWebhookPayload(quickBody, secret),
    })
    assert.equal(afterUnsub.handled, false)
    assert.equal(capturedSignals.length, 2)

    // Non-2xx webhook response surfaces ERR_CHANNEL_FAILED
    const failingDriver = new WebhookChannelDriver({
      webhookUrl: 'https://hooks.example.com/failing',
      http: {
        async request() {
          return { status: 503, headers: {}, body: 'Service Unavailable' }
        },
      },
      clock,
    })
    await assert.rejects(
      () =>
        failingDriver.notify({
          level: 'L1',
          title: 'Health ping',
          summary: 'Should fail with 503',
          silent: true,
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CHANNEL_FAILED',
    )
  })

  it('CLI executes lens, checkin, and evolve --propose round-trips in both --json and human modes', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T09:00:00.000Z')
    const idGen = createSequentialIdGen()
    const deps = { dataDir, clock, idGen }

    // Help mentions new commands under `metis work`
    const helpRes = await runWorkCli(['--help'], deps)
    assert.equal(helpRes.exitCode, 0)
    assert.match(helpRes.stdout, /lens <learning\|life\|evolution>/)
    assert.match(helpRes.stdout, /checkin <workId>/)
    assert.match(helpRes.stdout, /evolve \[--propose\]/)

    // Seed learning work + recurring work + friction events via CLI + kernel
    const learnAdd = await runWorkCli(
      [
        'add',
        'Practice CRDT state-based merge lattice proofs',
        '--cadence',
        'decaying',
        '--status',
        'ready',
        '--project',
        'learning',
        '--json',
      ],
      deps,
    )
    assert.equal(learnAdd.exitCode, 0)

    const habitAdd = await runWorkCli(
      [
        'add',
        'Daily 20-minute mobility stretch',
        '--cadence',
        'recurring',
        '--status',
        'ready',
        '--project',
        'life',
        '--json',
      ],
      deps,
    )
    assert.equal(habitAdd.exitCode, 0)
    const habitId = (JSON.parse(habitAdd.stdout) as { data: { work: { id: WorkId } } }).data.work
      .id

    // lens learning (--json and human)
    const learnJsonRes = await runWorkCli(['lens', 'learning', '--json'], deps)
    assert.equal(learnJsonRes.exitCode, 0)
    const learnData = JSON.parse(learnJsonRes.stdout) as {
      ok: boolean
      data: { lens: string; stats: { total: number; dueNowCount: number } }
    }
    assert.equal(learnData.ok, true)
    assert.equal(learnData.data.lens, 'learning')
    assert.equal(learnData.data.stats.total, 1)
    assert.equal(learnData.data.stats.dueNowCount, 1)

    const learnHumanRes = await runWorkCli(['lens', 'learning'], deps)
    assert.equal(learnHumanRes.exitCode, 0)
    assert.match(learnHumanRes.stdout, /Learning Lens/)

    // checkin completed + skipped (--json and human)
    const checkinOk = await runWorkCli(
      ['checkin', habitId, '--note', 'Completed morning mobility', '--json'],
      deps,
    )
    assert.equal(checkinOk.exitCode, 0)
    const checkinOkData = JSON.parse(checkinOk.stdout) as {
      ok: boolean
      data: { outcome: string; currentStreak: number; bestStreak: number }
    }
    assert.equal(checkinOkData.ok, true)
    assert.equal(checkinOkData.data.outcome, 'completed')
    assert.equal(checkinOkData.data.currentStreak, 1)
    assert.equal(checkinOkData.data.bestStreak, 1)

    clock.advanceDays(1)
    const checkinSkip = await runWorkCli(
      ['checkin', habitId, '--skip', '--note', 'Traveling today'],
      deps,
    )
    assert.equal(checkinSkip.exitCode, 0)
    assert.match(checkinSkip.stdout, /\(skipped\): streak=0 \(best=1\)/)

    // lens life (--json and human)
    const lifeJsonRes = await runWorkCli(['lens', 'life', '--json'], deps)
    assert.equal(lifeJsonRes.exitCode, 0)
    const lifeData = JSON.parse(lifeJsonRes.stdout) as {
      ok: boolean
      data: { lens: string; stats: { totalRhythms: number; dueForGentleNudgeCount: number } }
    }
    assert.equal(lifeData.ok, true)
    assert.equal(lifeData.data.lens, 'life')
    assert.equal(lifeData.data.stats.totalRhythms, 1)
    assert.equal(lifeData.data.stats.dueForGentleNudgeCount, 0)

    const lifeHumanRes = await runWorkCli(['lens', 'life'], deps)
    assert.equal(lifeHumanRes.exitCode, 0)
    assert.match(lifeHumanRes.stdout, /Life Rhythm Lens/)

    // Seed friction events directly via a kernel pointing at the same dataDir
    const seedKernel = createWorkKernel({ dataDir, clock, idGen })
    try {
      seedKernel.appendEvent({
        workId: null,
        actor: 'worker:1',
        type: 'friction.recorded',
        payload: { kind: 'flaky_db_lock', reason: 'SQLITE_BUSY during parallel import' },
      })
      seedKernel.appendEvent({
        workId: null,
        actor: 'worker:2',
        type: 'friction.recorded',
        payload: { kind: 'flaky_db_lock', reason: 'SQLITE_BUSY on bulk update' },
      })
    } finally {
      seedKernel.close()
    }

    // evolve preview (no --propose -> 0 MetaWorks created yet)
    const evolvePreview = await runWorkCli(
      ['evolve', '--window-days', '30', '--min', '2', '--json'],
      deps,
    )
    assert.equal(evolvePreview.exitCode, 0)
    const previewData = JSON.parse(evolvePreview.stdout) as {
      ok: boolean
      data: { stats: { clusterCount: number; openMetaWorkCount: number } }
    }
    assert.equal(previewData.ok, true)
    assert.equal(previewData.data.stats.clusterCount, 1)
    assert.equal(previewData.data.stats.openMetaWorkCount, 0)

    // evolve --propose -> creates 1 MetaWork
    const evolvePropose = await runWorkCli(
      ['evolve', '--propose', '--window-days', '30', '--min', '2', '--json'],
      deps,
    )
    assert.equal(evolvePropose.exitCode, 0)
    const proposeData = JSON.parse(evolvePropose.stdout) as {
      ok: boolean
      data: { createdWorks: Array<{ id: WorkId; traits: { frictionPattern: string } }>; skippedPatterns: string[] }
    }
    assert.equal(proposeData.ok, true)
    assert.equal(proposeData.data.createdWorks.length, 1)
    assert.equal(proposeData.data.createdWorks[0]?.traits.frictionPattern, 'friction:flaky_db_lock')

    // Second evolve --propose (human output) -> idempotent (0 created, 1 skipped)
    const evolveSecond = await runWorkCli(['evolve', '--propose', '--min', '2'], deps)
    assert.equal(evolveSecond.exitCode, 0)
    assert.match(evolveSecond.stdout, /Proposed MetaWorks: 0 \| Skipped existing: 1/)

    // lens evolution
    const evoLensHuman = await runWorkCli(['lens', 'evolution'], deps)
    assert.equal(evoLensHuman.exitCode, 0)
    assert.match(evoLensHuman.stdout, /Evolution Lens/)
    assert.match(evoLensHuman.stdout, /Open MetaWorks: 1/)

    // Error paths return exitCode 1 with ERR_INVALID_INPUT
    const badLens = await runWorkCli(['lens', 'unknown', '--json'], deps)
    assert.equal(badLens.exitCode, 1)
    assert.equal(
      (JSON.parse(badLens.stdout) as { error: { code: string } }).error.code,
      'ERR_INVALID_INPUT',
    )

    const badMin = await runWorkCli(['evolve', '--min', '0', '--json'], deps)
    assert.equal(badMin.exitCode, 1)
    assert.equal(
      (JSON.parse(badMin.stdout) as { error: { code: string } }).error.code,
      'ERR_INVALID_INPUT',
    )
  })

  it('Hardening P0-1 / P2-4: fails closed on empty secret / signingSecret across parse, driver, and signer', () => {
    const validBody = JSON.stringify({ kind: 'quick_capture', text: 'Ping' })

    // P0-1: parseWebhookInbound with explicit empty secret MUST fail closed
    assert.throws(
      () => parseWebhookInbound(validBody, { secret: '' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )
    assert.throws(
      () =>
        parseWebhookInbound(validBody, {
          secret: '',
          signatureHeader: `sha256=${'0'.repeat(64)}`,
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    // P0-1: WebhookChannelDriver rejects explicit empty signingSecret
    assert.throws(
      () =>
        new WebhookChannelDriver({
          webhookUrl: 'https://hooks.example.com/metis',
          signingSecret: '',
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    // P2-4: signWebhookPayload rejects empty secret symmetrically
    assert.throws(
      () => signWebhookPayload(validBody, ''),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )
  })

  it('Hardening P0-2: sanitizes NaN / Infinity / oversized maxBodyBytes, timeoutMs, and maxPayloadBytes', async () => {
    // 260 KiB inbound body exceeds the 256 KiB DoS cap
    const oversizedInbound = JSON.stringify({
      kind: 'quick_capture',
      text: 'x'.repeat(260 * 1024),
    })

    for (const badLimit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 10_000_000]) {
      assert.throws(
        () => parseWebhookInbound(oversizedInbound, { maxBodyBytes: badLimit }),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
        `Expected 256 KiB cap enforcement for maxBodyBytes=${String(badLimit)}`,
      )
    }

    // Small payload still succeeds when maxBodyBytes is NaN (falls back safely to 256 KiB)
    const smallMsg = parseWebhookInbound(JSON.stringify({ text: 'ok' }), {
      maxBodyBytes: Number.NaN,
    })
    assert.equal(smallMsg.text, 'ok')

    // timeoutMs and maxPayloadBytes NaN / Infinity fall back to finite defaults and keep caps active
    const observedTimeouts: Array<number | undefined> = []
    const mockHttp: HttpClient = {
      async request(req: HttpRequest) {
        observedTimeouts.push(req.timeoutMs)
        return { status: 200, headers: {}, body: '{}' }
      },
    }

    for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const driver = new WebhookChannelDriver({
        webhookUrl: 'https://hooks.example.com/metis',
        timeoutMs: badNum,
        maxPayloadBytes: badNum,
        http: mockHttp,
      })
      await driver.notify({
        level: 'L1',
        title: 'Finite timeout check',
        summary: 'Ensure finite defaults',
        silent: true,
      })
      const recordedTimeout = observedTimeouts[observedTimeouts.length - 1]
      assert.equal(typeof recordedTimeout, 'number')
      assert.ok(Number.isFinite(recordedTimeout) && recordedTimeout >= 100 && recordedTimeout <= 60_000)

      // Oversized outbound payload (> 64 KiB default) MUST still be rejected when maxPayloadBytes is NaN/Infinity
      const oversizedDriver = new WebhookChannelDriver({
        id: 'c'.repeat(70 * 1024),
        webhookUrl: 'https://hooks.example.com/metis',
        maxPayloadBytes: badNum,
        http: mockHttp,
      })
      await assert.rejects(
        () =>
          oversizedDriver.notify({
            level: 'L1',
            title: 'Overflow check',
            summary: 'Should trip 64 KiB outbound cap',
            silent: true,
          }),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
      )
    }
  })

  it('Hardening P0-3: binds cardId <-> workId and rejects cross-workId approval_reply spoofing', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T12:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const workA = (
      await kernel.createWork({
        title: 'Legitimate review work A',
        status: 'review',
        skipDedup: true,
      })
    ).work
    const workB = (
      await kernel.createWork({
        title: 'Protected high-impact work B',
        status: 'review',
        skipDedup: true,
      })
    ).work

    const secret = 'card-binding-secret'
    const driver = new WebhookChannelDriver({
      id: 'webhook:binding',
      webhookUrl: 'https://hooks.example.com/metis',
      signingSecret: secret,
      http: {
        async request() {
          return { status: 200, headers: { 'x-message-id': 'msg_bind_1' }, body: '{}' }
        },
      },
      clock,
    })

    const cardA = kernel.buildWorkCard(workA.id)
    const dispatched: CardActionInput[] = []
    await driver.presentCard(cardA, async (action) => {
      dispatched.push(action)
    })

    // Spoofed approval_reply using cardA.cardId but workB.id MUST throw and NOT invoke handler
    const spoofedBody = JSON.stringify({
      kind: 'approval_reply',
      cardId: cardA.cardId,
      workId: workB.id,
      actionId: 'approve',
      actor: 'human:attacker',
    })
    await assert.rejects(
      () =>
        driver.handleInboundWebhook(spoofedBody, {
          signatureHeader: signWebhookPayload(spoofedBody, secret),
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )
    assert.equal(dispatched.length, 0)

    // Matching cardId + workA.id succeeds cleanly
    const legitBody = JSON.stringify({
      kind: 'approval_reply',
      cardId: cardA.cardId,
      workId: workA.id,
      actionId: 'approve',
      actor: 'human:alice',
    })
    const okRes = await driver.handleInboundWebhook(legitBody, {
      signatureHeader: signWebhookPayload(legitBody, secret),
    })
    assert.equal(okRes.handled, true)
    assert.equal(okRes.actionDispatched, true)
    assert.equal(dispatched.length, 1)
    assert.equal(dispatched[0]?.workId, workA.id)
  })

  it('Hardening P0-4: concurrent Promise.all(proposeMetaWorks) is atomic and creates zero duplicate MetaWorks', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T12:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    for (let i = 0; i < 2; i += 1) {
      kernel.appendEvent({
        workId: null,
        actor: 'worker:ci',
        type: 'friction.recorded',
        payload: { kind: 'flake_pattern_alpha', reason: `Alpha #${i + 1}` },
      })
      kernel.appendEvent({
        workId: null,
        actor: 'worker:ci',
        type: 'friction.recorded',
        payload: { kind: 'flake_pattern_beta', reason: `Beta #${i + 1}` },
      })
    }

    const [r1, r2, r3] = await Promise.all([
      kernel.proposeMetaWorks({ windowDays: 30, minOccurrences: 2 }),
      kernel.proposeMetaWorks({ windowDays: 30, minOccurrences: 2 }),
      kernel.proposeMetaWorks({ windowDays: 30, minOccurrences: 2 }),
    ])

    const allCreated = [...r1.createdWorks, ...r2.createdWorks, ...r3.createdWorks]
    assert.equal(allCreated.length, 2)
    assert.equal(r1.createdWorks.length, 2)
    assert.equal(r2.createdWorks.length, 0)
    assert.equal(r2.skippedPatterns.length, 2)
    assert.equal(r3.createdWorks.length, 0)
    assert.equal(r3.skippedPatterns.length, 2)

    const openMetaWorks = kernel
      .listWorks({ statuses: ['shaping', 'ready', 'active', 'blocked', 'review'] })
      .filter((w) => w.traits.metaWork === true)
    assert.equal(openMetaWorks.length, 2)

    // Each MetaWork must have both `work.created` and `evolution.meta_work_proposed` events
    for (const meta of openMetaWorks) {
      const workEvents = kernel.listEvents({ workId: meta.id, order: 'asc' })
      assert.ok(workEvents.some((e) => e.type === 'work.created'))
      assert.ok(workEvents.some((e) => e.type === 'evolution.meta_work_proposed'))
    }
  })

  it('Hardening P1-1: blocks NAT64/Teredo/local-alias SSRF vectors and bounds createFetchHttpClient response body', async (t) => {
    const cleanup = createLifoCleanup(t)

    const extraBlockedUrls = [
      'https://[64:ff9b:1::127.0.0.1]/hook',
      'https://[64:ff9b:1:cafe::1]/hook',
      'https://[2001::1]/hook',
      'https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/hook',
      'https://localhost.localdomain/hook',
      'https://sub.localhost.localdomain/hook',
      'https://ip6-localhost/hook',
      'https://ip6-loopback/hook',
      'https://metadata.google/computeMetadata/v1/',
      'https://sub.metadata.google/computeMetadata/v1/',
    ]
    for (const badUrl of extraBlockedUrls) {
      assert.throws(
        () => validateWebhookUrl(badUrl),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
        `Expected SSRF rejection for ${badUrl}`,
      )
    }

    // allowHttpLocalhost must NOT permit non-canonical aliases like localhost.localdomain / ip6-localhost
    assert.throws(
      () => validateWebhookUrl('http://localhost.localdomain/hook', { allowHttpLocalhost: true }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )
    assert.throws(
      () => validateWebhookUrl('http://ip6-localhost/hook', { allowHttpLocalhost: true }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    // Public global IPv6 outside blocked ranges remains valid
    assert.equal(
      validateWebhookUrl('https://[2001:4860:4860::8888]/hook').hostname,
      '[2001:4860:4860::8888]',
    )

    // Bounded response stream reader caps oversized responses at 64 KiB and cancels stream
    const server = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      if (req.url === '/small') {
        res.end('{"ok":true}')
        return
      }
      // Stream 256 KiB in 16 KiB chunks
      const chunk = 'A'.repeat(16 * 1024)
      let sent = 0
      const pump = (): void => {
        while (sent < 16 && !res.destroyed) {
          sent += 1
          if (!res.write(chunk)) {
            res.once('drain', pump)
            return
          }
        }
        if (!res.destroyed) res.end()
      }
      pump()
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    cleanup.add(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections()
          server.close(() => resolve())
        }),
    )

    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const baseUrl = `http://127.0.0.1:${addr.port}`

    const client = createFetchHttpClient(5_000)
    const boundedRes = await client.request({
      method: 'POST',
      url: `${baseUrl}/large`,
      body: '{}',
    })
    assert.equal(boundedRes.status, 200)
    assert.equal(Buffer.byteLength(boundedRes.body, 'utf8'), 64 * 1024)

    const smallRes = await client.request({
      method: 'POST',
      url: `${baseUrl}/small`,
      body: '{}',
    })
    assert.equal(smallRes.status, 200)
    assert.equal(smallRes.body, '{"ok":true}')
  })

  it('Hardening P1-2: rejects non-string, blank, null, or conflicting kind/type in parseWebhookInbound', () => {
    const invalidPayloads = [
      JSON.stringify({ kind: 12345, text: 'numeric kind' }),
      JSON.stringify({ kind: '   ', text: 'blank kind' }),
      JSON.stringify({ kind: '', text: 'empty kind' }),
      JSON.stringify({ kind: null, text: 'null kind' }),
      JSON.stringify({ type: 99, text: 'numeric type' }),
      JSON.stringify({ type: '   ', text: 'blank type' }),
      JSON.stringify({ kind: '   ', type: 'quick_capture', text: 'blank kind with valid type' }),
      JSON.stringify({
        kind: 'quick_capture',
        type: 'thread_reply',
        threadKey: 'thr_1',
        text: 'conflicting kind and type',
      }),
    ]

    for (const payload of invalidPayloads) {
      assert.throws(
        () => parseWebhookInbound(payload),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
        `Expected ERR_INVALID_INPUT for payload: ${payload}`,
      )
    }
  })

  it('Hardening P1-3: Learning Lens unlocks composted prereqs, excludes blocked from dueNow, and uses <= threshold', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T00:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // 1. Composted prerequisite MUST NOT permanently trap downstream child
    const compostPrereq = (
      await kernel.createWork({
        title: 'Deprecated prerequisite concept',
        cadence: 'decaying',
        status: 'ready',
        skipDedup: true,
      })
    ).work
    const childConcept = (
      await kernel.createWork({
        title: 'Downstream concept waiting on deprecated prereq',
        cadence: 'decaying',
        status: 'ready',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 10,
          targetRetrievability: 0.9,
          lastReviewedAt: clock.nowIso(),
        },
        skipDedup: true,
      })
    ).work
    kernel.addEdge({ fromId: compostPrereq.id, toId: childConcept.id, kind: 'blocks' })
    assert.equal(kernel.requireWork(childConcept.id).status, 'blocked')

    kernel.compostWork(compostPrereq.id, { reason: 'Obsolete concept' })
    const afterCompost = kernel.getLearningLens()
    const childItem = afterCompost.prerequisiteFrontier.find((i) => i.work.id === childConcept.id)
    assert.ok(childItem, 'Child should be unlocked into prerequisiteFrontier after prereq is composted')
    assert.deepEqual(childItem.unmetPrerequisiteIds, [])
    assert.equal(childItem.prerequisitesSatisfied, true)

    // 2. Blocked work MUST be excluded from dueNow even when severely decayed
    const activeBlocker = (
      await kernel.createWork({
        title: 'Active unfinished prerequisite',
        cadence: 'once',
        status: 'shaping',
        skipDedup: true,
      })
    ).work
    const decayedBlocked = (
      await kernel.createWork({
        title: 'Severely decayed but blocked concept',
        cadence: 'decaying',
        status: 'ready',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 1,
          targetRetrievability: 0.9,
          lastReviewedAt: '2026-12-01T00:00:00.000Z',
        },
        skipDedup: true,
      })
    ).work
    kernel.addEdge({ fromId: activeBlocker.id, toId: decayedBlocked.id, kind: 'blocks' })
    assert.equal(kernel.requireWork(decayedBlocked.id).status, 'blocked')

    // Standalone blocked work (without blocks edges) must also stay out of dueNow
    const manualBlocked = (
      await kernel.createWork({
        title: 'Manually blocked decayed concept',
        cadence: 'decaying',
        status: 'blocked',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 1,
          targetRetrievability: 0.9,
          lastReviewedAt: '2026-12-01T00:00:00.000Z',
        },
        skipDedup: true,
      })
    ).work

    // 3. Exact boundary R === targetRetrievability (t === S = 5d at targetR = 0.9 -> R = 0.9 exactly) MUST be dueNow
    const exactBoundaryWork = (
      await kernel.createWork({
        title: 'Exact FSRS boundary retrievability concept',
        cadence: 'decaying',
        status: 'done',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 5,
          targetRetrievability: 0.9,
          lastReviewedAt: '2026-12-16T00:00:00.000Z',
        },
        skipDedup: true,
      })
    ).work

    const view = buildLearningLensView(kernel.repo, clock.nowIso())
    const dueIds = new Set(view.dueNow.map((i) => i.work.id))
    assert.equal(dueIds.has(decayedBlocked.id), false)
    assert.equal(dueIds.has(manualBlocked.id), false)
    assert.equal(dueIds.has(exactBoundaryWork.id), true)

    const boundaryItem = view.dueNow.find((i) => i.work.id === exactBoundaryWork.id)!
    assert.equal(boundaryItem.retrievability, 0.9)
    assert.equal(boundaryItem.isDueNow, true)
    assert.equal(boundaryItem.isMastered, false)
    assert.equal(boundaryItem.bucket, 'due_now')
  })

  it('Hardening P1-4 / P2-1 / P2-2: Life Lens clamps extreme dates, truncates emoji notes safely, and rejects archived check-ins', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T08:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // P1-4: extreme lastCheckInAt near JS Date upper/lower bounds must not throw RangeError
    const maxDateHabit = (
      await kernel.createWork({
        title: 'Extreme max timestamp habit',
        cadence: 'recurring',
        status: 'done',
        cadenceState: {
          intervalDays: 365,
          lastCheckInAt: '+275760-09-13T00:00:00.000Z',
        },
        skipDedup: true,
      })
    ).work
    const minDateHabit = (
      await kernel.createWork({
        title: 'Extreme min timestamp habit',
        cadence: 'recurring',
        status: 'done',
        cadenceState: {
          intervalDays: 1,
          lastCheckInAt: '-271821-04-20T00:00:00.000Z',
        },
        skipDedup: true,
      })
    ).work

    const view = buildLifeLensView(kernel.repo, clock.nowIso())
    const maxItem = view.rhythms.find((r) => r.work.id === maxDateHabit.id)!
    const minItem = view.rhythms.find((r) => r.work.id === minDateHabit.id)!
    assert.ok(Number.isFinite(Date.parse(maxItem.nextGentleWindowAt)))
    assert.ok(Number.isFinite(Date.parse(minItem.nextGentleWindowAt)))

    // P2-1: codepoint-safe 500-char truncation preserves surrogate-pair emoji without splitting
    const noteHabit = (
      await kernel.createWork({
        title: 'Emoji note truncation habit',
        cadence: 'recurring',
        status: 'ready',
        cadenceState: { intervalDays: 1 },
        skipDedup: true,
      })
    ).work
    const emojiNote = `${'a'.repeat(499)}🚀trailing`
    const checkInRes = kernel.recordLifeCheckIn(noteHabit.id, {
      outcome: 'completed',
      note: emojiNote,
    })
    const savedNote = String(checkInRes.work.cadenceState.lastNote ?? '')
    assert.equal(Array.from(savedNote).length, 500)
    assert.ok(savedNote.endsWith('🚀'))
    assert.equal(savedNote.isWellFormed(), true)

    // P2-2: recordLifeCheckIn rejects composted and superseded recurring works
    const compostedHabit = (
      await kernel.createWork({
        title: 'Composted recurring habit',
        cadence: 'recurring',
        status: 'composted',
        skipDedup: true,
      })
    ).work
    const supersededHabit = (
      await kernel.createWork({
        title: 'Superseded recurring habit',
        cadence: 'recurring',
        status: 'superseded',
        skipDedup: true,
      })
    ).work

    assert.throws(
      () => kernel.recordLifeCheckIn(compostedHabit.id, { outcome: 'completed' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )
    assert.throws(
      () => kernel.recordLifeCheckIn(supersededHabit.id, { outcome: 'skipped' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )
  })

  it('Hardening P1-5: Evolution Lens deduplicates companion guard friction by consecutive seq even across 1ms clock ticks', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)

    // Clock that advances by +1ms on every read, simulating a real millisecond boundary between inserts
    let tickMs = Date.parse('2026-12-21T12:00:00.000Z')
    const tickingClock: Clock = {
      nowMs() {
        tickMs += 1
        return tickMs
      },
      nowIso() {
        tickMs += 1
        return new Date(tickMs).toISOString()
      },
    }

    const kernel = createWorkKernel({
      dataDir,
      clock: tickingClock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const root = (
      await kernel.createWork({
        title: 'Parent work for ticking guard override',
        status: 'shaping',
        skipDedup: true,
      })
    ).work

    await kernel.createWork({
      title: 'run tests',
      parentId: root.id,
      status: 'shaping',
      actor: 'human',
      override: {
        reason: 'Override straddling a 1ms clock boundary',
        allowGuards: ['ERR_FORK_NOT_ATOMIC_WORK'],
      },
      skipDedup: true,
    })

    const guardEvents = kernel.listEvents({ type: 'guard.overridden', order: 'asc' })
    const frictionEvents = kernel.listEvents({ type: 'friction.recorded', order: 'asc' })
    assert.equal(guardEvents.length, 1)
    assert.equal(frictionEvents.length, 1)
    assert.notEqual(guardEvents[0]!.ts, frictionEvents[0]!.ts)
    assert.equal(frictionEvents[0]!.seq, guardEvents[0]!.seq + 1)

    const clusters = synthesizeFrictionClusters(kernel.repo, {
      nowIso: tickingClock.nowIso(),
      windowDays: 30,
      minOccurrences: 1,
    })
    assert.equal(clusters.length, 1)
    assert.equal(clusters[0]?.patternKey, 'guard:err_fork_not_atomic_work')
    assert.equal(clusters[0]?.count, 1)
  })
})
