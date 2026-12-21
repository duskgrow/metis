import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  classifyAttentionLevel,
  computeFsrsRetrievability,
  createWorkKernel,
} from '../src/index.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

describe('Hygiene (supersedes, compost, heritage, anchors), FSRS decaying cadence & Attention', () => {
  it('cascades supersedes staleness to downstream child works AND dependent doc artifacts', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const oldArch = (
      await kernel.createWork({
        title: 'Legacy HTTP polling sync protocol',
        projectKey: 'sync',
        status: 'active',
      })
    ).work

    const childWork = (
      await kernel.createWork({
        title: 'Implement polling retry backoff',
        parentId: oldArch.id,
        projectKey: 'sync',
        status: 'ready',
      })
    ).work

    const childDoc = kernel.recordArtifact({
      workId: childWork.id,
      kind: 'spec',
      title: 'Polling backoff design doc',
      content: 'Exponential polling intervals...',
      l1Summary: 'Polling retry doc',
    })

    // Cross-project doc artifact explicitly anchored to oldArch via depAnchors
    const docsWork = (
      await kernel.createWork({
        title: 'Maintain developer sync architecture guide',
        projectKey: 'docs',
        status: 'active',
      })
    ).work

    const crossProjectDoc = kernel.recordArtifact({
      workId: docsWork.id,
      kind: 'spec',
      title: 'Developer Sync Architecture Guide',
      content: 'Describes legacy HTTP polling...',
      l1Summary: 'Sync guide referencing polling protocol',
      depAnchors: [{ kind: 'work_ref', target: oldArch.id }],
    })

    const newArch = (
      await kernel.createWork({
        title: 'Event-driven SQLite append-only sync protocol',
        projectKey: 'sync',
        status: 'ready',
      })
    ).work

    const res = kernel.supersedeWork(oldArch.id, newArch.id, {
      reason: 'Replaced polling with append-only event log sync',
    })

    assert.equal(res.oldWork.status, 'superseded')
    assert.ok(res.staleWorkIds.includes(childWork.id))
    assert.ok(res.staleArtifactIds.includes(childDoc.id))
    assert.ok(res.staleArtifactIds.includes(crossProjectDoc.id))

    assert.equal(kernel.requireWork(childWork.id).traits.stale, true)
    assert.equal(kernel.getArtifact(childDoc.id)?.freshness, 'stale')
    assert.equal(kernel.getArtifact(crossProjectDoc.id)?.freshness, 'stale')

    const preflight = await kernel.checkPreflightFreshness(childWork.id)
    assert.equal(preflight.fresh, false)
    assert.equal(preflight.isStaleFlagged, true)
    assert.equal(preflight.staleArtifacts.length, 1)
  })

  it('composts a project tree (cascading cancels & subs) and inherits tech-stack-agnostic heritage (GPUI -> Electron)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // Old GPUI desktop project
    const gpuiRoot = (
      await kernel.createWork({
        title: 'Metis Desktop GPUI Client',
        livingSpec: 'Zero-latency 3-layer Glass-Box desktop experience',
        acceptance: ['Sub-50ms local card expansion', 'Zero hidden state'],
        projectKey: 'desktop-gpui',
        status: 'active',
      })
    ).work

    const gpuiChild = (
      await kernel.createWork({
        title: 'GPUI custom layout engine spike',
        parentId: gpuiRoot.id,
        projectKey: 'desktop-gpui',
        status: 'ready',
      })
    ).work

    const queuedRun = kernel.startRun({
      workId: gpuiChild.id,
      kind: 'execute',
      executorId: 'rust-worker',
      status: 'queued',
    })

    kernel.upsertSubscription({
      channelId: 'desktop',
      threadKey: 'gpui-thread-1',
      workId: gpuiRoot.id,
      mode: 'direct',
    })

    // Record 3 stack-agnostic heritage artifacts + 1 GPUI-specific diff (must NOT be inherited)
    const decisionArt = kernel.recordArtifact({
      workId: gpuiRoot.id,
      kind: 'decision',
      title: 'Single METIS_HOME SQLite WAL state root',
      content: 'All desktop state converges under METIS_HOME with WAL + FTS5.',
      l1Summary: 'Use single METIS_HOME SQLite WAL ledger',
    })
    const specArt = kernel.recordArtifact({
      workId: gpuiRoot.id,
      kind: 'spec',
      title: 'Glass-Box L1/L2/L3 card contract',
      content: 'L1 3-sec scan, L2 0ms inline detail, L3 raw CAS drilldown.',
      l1Summary: '3-layer progressive disclosure contract',
    })
    const lessonArt = kernel.recordArtifact({
      workId: gpuiChild.id,
      kind: 'lesson',
      title: 'Windows NTFS junction safe deletion',
      content: 'Always call rmdirSync before descending to avoid deleting junction targets.',
      l1Summary: 'Never call raw rmSync recursive on profile dirs',
    })
    const gpuiDiff = kernel.recordArtifact({
      workId: gpuiChild.id,
      kind: 'diff',
      title: 'Rust Cargo.toml GPUI renderer diff',
      content: 'diff --git a/Cargo.toml b/Cargo.toml',
      l1Summary: 'GPUI-specific Rust patch',
    })

    // 1. Compost GPUI project -> cascades to queued child, queued run, and active subscription
    const composted = kernel.compostWork(gpuiRoot.id, {
      reason: 'Pivoting desktop shell from Rust GPUI to Electron',
    })
    assert.equal(composted.work.status, 'composted')
    assert.deepEqual(composted.compostedChildIds, [gpuiChild.id])
    assert.equal(kernel.requireWork(gpuiChild.id).status, 'composted')
    assert.deepEqual(composted.cancelledRunIds, [queuedRun.id])
    assert.equal(kernel.getRun(queuedRun.id)?.status, 'cancelled')
    assert.equal(composted.deactivatedSubscriptionCount, 1)
    assert.equal(kernel.getSubscription('desktop', 'gpui-thread-1')?.active, false)

    // 2. Extract heritage -> keeps decision/spec/lesson, excludes GPUI diff!
    const heritage = kernel.extractHeritage(gpuiRoot.id)
    assert.equal(heritage.items.length, 3)
    const extractedIds = new Set(heritage.items.map((i) => i.sourceArtifactId))
    assert.ok(extractedIds.has(decisionArt.id))
    assert.ok(extractedIds.has(specArt.id))
    assert.ok(extractedIds.has(lessonArt.id))
    assert.ok(!extractedIds.has(gpuiDiff.id))

    // 3. Inherit heritage into brand-new Electron project (reuses CAS hashes, zero duplication)
    const electronRoot = (
      await kernel.createWork({
        title: 'Metis Desktop Electron Client',
        projectKey: 'desktop-electron',
        status: 'ready',
      })
    ).work

    const inherited = kernel.inheritHeritage(gpuiRoot.id, electronRoot.id)
    assert.equal(inherited.edge.kind, 'discovered_from')
    assert.equal(inherited.inheritedArtifacts.length, 3)
    const inheritedHashes = new Set(inherited.inheritedArtifacts.map((a) => a.contentHash))
    assert.ok(inheritedHashes.has(decisionArt.contentHash))
    assert.ok(inheritedHashes.has(specArt.contentHash))
    assert.ok(inheritedHashes.has(lessonArt.contentHash))
    assert.equal(
      kernel.requireWork(electronRoot.id).livingSpec,
      'Zero-latency 3-layer Glass-Box desktop experience',
    )

    // MemoryPort recalls inherited lessons cleanly
    const memHits = await kernel.recall('NTFS junction', { workId: electronRoot.id })
    assert.ok(memHits.length >= 1)
    assert.ok(memHits.some((h) => h.workId === electronRoot.id && h.source === 'artifact'))
  })

  it('reconciles file/custom anchors (stale & auto_resolved) and auto-composts expired TTL works', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T00:00:00.000Z')
    const anchorFile = join(dataDir, 'spec-source.md')
    const initialBody = 'v1 spec'
    writeFileSync(anchorFile, initialBody, 'utf8')
    const initialSha = createHash('sha256').update(initialBody).digest('hex')

    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
      anchorVerifier: (anchor) => {
        if (anchor.kind === 'pr_state' && anchor.target === 'PR#42') {
          return { anchor, status: 'resolved', observed: 'merged' }
        }
        return { anchor, status: 'valid' }
      },
    })
    cleanup.add(() => kernel.close())

    const prWork = (
      await kernel.createWork({
        title: 'Wait for upstream PR #42 merge',
        status: 'blocked',
        anchors: [{ kind: 'pr_state', target: 'PR#42', expected: 'merged' }],
      })
    ).work

    const docWork = (
      await kernel.createWork({
        title: 'Keep API docs synchronized',
        status: 'active',
      })
    ).work
    const docArt = kernel.recordArtifact({
      workId: docWork.id,
      kind: 'spec',
      title: 'API Spec Mirror',
      content: initialBody,
      depAnchors: [{ kind: 'file_sha256', target: anchorFile, expected: initialSha }],
    })

    const expiringWork = (
      await kernel.createWork({
        title: 'Transient brainstorm idea with 24h TTL',
        status: 'shaping',
        ttlAt: '2026-12-22T00:00:00.000Z',
      })
    ).work

    // Mutate file and advance clock past TTL
    writeFileSync(anchorFile, 'v2 spec changed!', 'utf8')
    clock.advanceDays(2)

    const report = await kernel.runHygiene()
    assert.deepEqual(report.anchors.autoResolvedWorkIds, [prWork.id])
    assert.equal(kernel.requireWork(prWork.id).status, 'done')
    assert.equal(kernel.requireWork(prWork.id).traits.resolution, 'auto_resolved')

    assert.deepEqual(report.anchors.staleArtifactIds, [docArt.id])
    assert.equal(kernel.getArtifact(docArt.id)?.freshness, 'stale')

    assert.equal(report.composted.length, 1)
    assert.equal(kernel.requireWork(expiringWork.id).status, 'composted')
  })

  it('auto re-awakens cadence=decaying works when simulated clock decays FSRS retrievability below target', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T00:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // Sanity check exact FSRS curve: R(0, S) = 1.0, R(S, S) = 0.9
    assert.equal(computeFsrsRetrievability(0, 2), 1.0)
    assert.ok(Math.abs(computeFsrsRetrievability(2, 2) - 0.9) < 1e-9)

    const learnWork = (
      await kernel.createWork({
        title: 'Master Raft consensus leader election invariants',
        cadence: 'decaying',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 2,
          targetRetrievability: 0.9,
          lastReviewedAt: clock.nowIso(),
        },
        status: 'done',
        projectKey: 'learning',
      })
    ).work

    // After 1 day: R > 0.9 -> stays done
    clock.advanceDays(1)
    const pass1 = await kernel.runHygiene()
    assert.equal(pass1.cadences.reawakenedWorks.length, 0)
    assert.equal(kernel.requireWork(learnWork.id).status, 'done')

    // After 2 more days (total 3 days > stability 2 days): R < 0.9 -> re-awakens done -> ready!
    clock.advanceDays(2)
    const pass2 = await kernel.runHygiene()
    assert.equal(pass2.cadences.reawakenedWorks.length, 1)
    assert.equal(pass2.cadences.reawakenedWorks[0]?.id, learnWork.id)
    assert.equal(kernel.requireWork(learnWork.id).status, 'ready')
    assert.equal(kernel.listEvents({ type: 'work.cadence_reawakened' }).length, 1)

    // Re-awakened learning item shows up in Ready Frontier
    const frontier = kernel.getReadyFrontier()
    assert.equal(frontier[0]?.work.id, learnWork.id)

    // Recording a 'good' review increases stabilityDays (2 -> 4) and returns to done
    const reviewed = kernel.recordDecayingReview(learnWork.id, { rating: 'good' })
    assert.equal(reviewed.status, 'done')
    assert.equal(reviewed.cadenceState.stabilityDays, 4)
  })

  it('triggers Review Backpressure at threshold and builds structured L1/L2/L3 Glass-Box cards & Digest', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // Attention rhythm classification
    assert.equal(
      classifyAttentionLevel({ kind: 'status_tick', risk: 'low', reversible: true }),
      'L0',
    )
    assert.equal(
      classifyAttentionLevel({ kind: 'review', risk: 'medium', reversible: true }),
      'L2',
    )
    assert.equal(
      classifyAttentionLevel({ kind: 'decision', risk: 'high', reversible: false }),
      'L3',
    )
    // Andon throttled beyond maxAndonsPer4h degrades to L2
    assert.equal(
      classifyAttentionLevel({
        kind: 'andon',
        risk: 'medium',
        reversible: true,
        andonsInLast4h: 2,
      }),
      'L2',
    )

    // Create 7 review works -> NOT yet backpressured (default maxPendingReviews = 8)
    let sampleWorkId = null
    for (let i = 1; i <= 7; i += 1) {
      const w = (
        await kernel.createWork({
          title: `Review candidate item number ${i}`,
          status: 'review',
          skipDedup: true,
        })
      ).work
      if (i === 1) sampleWorkId = w.id
    }
    assert.equal(kernel.isReviewBackpressured().backpressured, false)
    assert.equal(kernel.isReviewBackpressured().pendingReviews, 7)

    // 8th review work triggers Review Backpressure
    await kernel.createWork({
      title: 'Review candidate item number 8 triggers backpressure',
      status: 'review',
      skipDedup: true,
    })
    const bp = kernel.isReviewBackpressured()
    assert.equal(bp.backpressured, true)
    assert.equal(bp.pendingReviews, 8)
    assert.equal(bp.recommendedAction, 'pause_execute_run_audit_or_hygiene')

    // Attach decision + proof artifacts to inspect L1/L2/L3 card structure
    const dec = kernel.recordArtifact({
      workId: sampleWorkId!,
      kind: 'decision',
      title: 'Adopt WAL mode',
      l1Summary: 'WAL gives concurrent readers without blocking writes',
      content: 'Detailed WAL analysis...',
    })
    const proof = kernel.recordArtifact({
      workId: sampleWorkId!,
      kind: 'proof',
      title: 'Unit test suite',
      l1Summary: '42/42 tests passed',
      l2Detail: { status: 'passed' },
      content: 'TAP output...',
    })

    const card = kernel.buildWorkCard(sampleWorkId!, {
      risk: 'high',
      reversible: false,
    })
    assert.equal(card.attentionLevel, 'L3')
    assert.equal(card.l1.intentionalFriction, true)
    assert.ok(card.l1.title.length <= 48)
    assert.ok(card.l1.deltaLine.length <= 80)
    assert.ok((card.l1.actions[0]?.requiresChecklist?.length ?? 0) > 0)
    assert.equal(card.l2.testProofs.length, 1)
    assert.equal(card.l2.testProofs[0]?.artifactId, proof.id)
    assert.equal(card.l3.artifactRefs.length, 2)
    assert.ok(card.l3.artifactRefs.some((r) => r.artifactId === dec.id))
    assert.ok(card.l3.eventSeqRange[1] >= card.l3.eventSeqRange[0])

    const digest = kernel.buildDigest()
    assert.equal(digest.attentionLevel, 'L2')
    assert.equal(digest.backpressure.backpressured, true)
    assert.equal(digest.pendingReviewCards.length, 8)
  })

  it('prevents decaying cadence infinite re-awakening loop on transitionWork(done) and sanitizes corrupt state (P0 #5 & P1 #2)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T00:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // FSRS numerical edge cases MUST always return finite values in [0, 1]
    for (const [elapsed, stability] of [
      [Number.NaN, 2],
      [5, Number.NaN],
      [5, 0],
      [5, -10],
      [5, Number.POSITIVE_INFINITY],
      [5, Number.NEGATIVE_INFINITY],
      [Number.POSITIVE_INFINITY, 2],
      [Number.NEGATIVE_INFINITY, 2],
    ] as const) {
      const r = computeFsrsRetrievability(elapsed, stability)
      assert.ok(Number.isFinite(r) && r >= 0 && r <= 1, `Invalid R=${r} for (${elapsed}, ${stability})`)
    }

    const work = (
      await kernel.createWork({
        title: 'Spaced repetition distributed locks',
        cadence: 'decaying',
        cadenceState: {
          model: 'fsrs',
          stabilityDays: 2,
          targetRetrievability: 0.9,
          lastReviewedAt: clock.nowIso(),
        },
        status: 'done',
      })
    ).work

    // Advance 3 days -> re-awakens to ready
    clock.advanceDays(3)
    const pass1 = await kernel.runHygiene()
    assert.deepEqual(
      pass1.cadences.reawakenedWorks.map((w) => w.id),
      [work.id],
    )
    assert.equal(kernel.requireWork(work.id).status, 'ready')

    // Transition back to 'done' -> MUST refresh lastReviewedAt to nowIso and lastRetrievability to 1.0
    const completed = kernel.transitionWork(work.id, 'done').work
    assert.equal(completed.status, 'done')
    assert.equal(completed.cadenceState.lastReviewedAt, clock.nowIso())
    assert.equal(completed.cadenceState.lastRetrievability, 1.0)
    assert.equal(completed.cadenceState.stabilityDays, 2)

    // Immediate runHygiene MUST NOT re-awaken (no infinite loop!)
    const pass2 = await kernel.runHygiene()
    assert.equal(pass2.cadences.reawakenedWorks.length, 0)
    assert.equal(kernel.requireWork(work.id).status, 'done')

    // Corrupt cadenceState (stabilityDays=0, targetRetrievability=1.5) MUST be sanitized without clobbering defaults
    const corrupt = (
      await kernel.createWork({
        title: 'Corrupt decaying cadence item',
        cadence: 'decaying',
        cadenceState: {
          stabilityDays: 0,
          targetRetrievability: 1.5,
          lastReviewedAt: '2020-01-01T00:00:00.000Z',
        },
        status: 'ready',
      })
    ).work
    const fixed = kernel.transitionWork(corrupt.id, 'done').work
    assert.equal(fixed.cadenceState.stabilityDays, 1.0)
    assert.equal(fixed.cadenceState.targetRetrievability, 0.99)
    assert.equal(fixed.cadenceState.lastReviewedAt, clock.nowIso())
    assert.equal(fixed.cadenceState.lastRetrievability, 1.0)

    // Low targetRetrievability clamps to 0.05
    const lowTarget = (
      await kernel.createWork({
        title: 'Low target retrievability item',
        cadence: 'decaying',
        cadenceState: {
          stabilityDays: 2,
          targetRetrievability: 0.001,
        },
        status: 'ready',
      })
    ).work
    assert.equal(
      kernel.transitionWork(lowTarget.id, 'done').work.cadenceState.targetRetrievability,
      0.05,
    )

    // 1000 repeated 'easy' reviews MUST clamp stabilityDays at 36500 (never Infinity -> null)
    let current = completed
    for (let i = 0; i < 1000; i += 1) {
      current = kernel.recordDecayingReview(work.id, { rating: 'easy' })
    }
    assert.equal(current.cadenceState.stabilityDays, 36500)
    assert.equal(kernel.requireWork(work.id).cadenceState.stabilityDays, 36500)

    // Repeated 'again' reviews floor cleanly at 0.1
    for (let i = 0; i < 50; i += 1) {
      current = kernel.recordDecayingReview(work.id, { rating: 'again' })
    }
    assert.equal(current.cadenceState.stabilityDays, 0.1)
  })

  it('cancels running runs on compostWork & supersedeWork and handles compost descendants consistently (P0 #6)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // 1. supersedeWork cancels 'running' runs cleanly
    const oldW = (await kernel.createWork({ title: 'Old architecture work', status: 'active' })).work
    const newW = (await kernel.createWork({ title: 'New architecture work', status: 'ready' })).work
    const oldRunning = kernel.startRun({
      workId: oldW.id,
      kind: 'execute',
      executorId: 'worker-1',
      status: 'running',
    })
    kernel.supersedeWork(oldW.id, newW.id, { reason: 'Replaced' })
    const cancelledOldRun = kernel.getRun(oldRunning.id)
    assert.equal(cancelledOldRun?.status, 'cancelled')
    assert.ok(cancelledOldRun?.endedAt !== null)
    assert.match(cancelledOldRun?.summary ?? '', /was running/)

    // 2. compostWork (default cascade=false): cancels 'running' on root + unstarted children,
    //    but leaves non-composted 'active' and 'done' children's runs & subscriptions untouched!
    const root = (await kernel.createWork({ title: 'Parent tree to compost', status: 'active' })).work
    const readyChild = (
      await kernel.createWork({ title: 'Unstarted ready child', parentId: root.id, status: 'ready' })
    ).work
    const activeChild = (
      await kernel.createWork({ title: 'In-flight active child', parentId: root.id, status: 'active' })
    ).work
    const doneChild = (
      await kernel.createWork({ title: 'Completed child work', parentId: root.id, status: 'done' })
    ).work

    const rootRunning = kernel.startRun({
      workId: root.id,
      kind: 'execute',
      executorId: 'worker-root',
      status: 'running',
    })
    const readyChildRunning = kernel.startRun({
      workId: readyChild.id,
      kind: 'execute',
      executorId: 'worker-ready',
      status: 'running',
    })
    const activeChildRunning = kernel.startRun({
      workId: activeChild.id,
      kind: 'execute',
      executorId: 'worker-active',
      status: 'running',
    })

    kernel.upsertSubscription({ channelId: 'cli', threadKey: 'thr-root', workId: root.id })
    kernel.upsertSubscription({ channelId: 'cli', threadKey: 'thr-ready', workId: readyChild.id })
    kernel.upsertSubscription({ channelId: 'cli', threadKey: 'thr-active', workId: activeChild.id })
    kernel.upsertSubscription({ channelId: 'cli', threadKey: 'thr-done', workId: doneChild.id })

    const resDefault = kernel.compostWork(root.id, { reason: 'Deferring tree' })
    assert.deepEqual(resDefault.compostedChildIds, [readyChild.id])
    assert.ok(resDefault.cancelledRunIds.includes(rootRunning.id))
    assert.ok(resDefault.cancelledRunIds.includes(readyChildRunning.id))
    assert.equal(resDefault.cancelledRunIds.includes(activeChildRunning.id), false)
    assert.equal(kernel.getRun(rootRunning.id)?.status, 'cancelled')
    assert.equal(kernel.getRun(readyChildRunning.id)?.status, 'cancelled')
    assert.equal(kernel.getRun(activeChildRunning.id)?.status, 'running')
    assert.equal(kernel.requireWork(activeChild.id).status, 'active')
    assert.equal(resDefault.deactivatedSubscriptionCount, 2)
    assert.equal(kernel.getSubscription('cli', 'thr-root')?.active, false)
    assert.equal(kernel.getSubscription('cli', 'thr-ready')?.active, false)
    assert.equal(kernel.getSubscription('cli', 'thr-active')?.active, true)
    assert.equal(kernel.getSubscription('cli', 'thr-done')?.active, true)

    // 3. compostWork({ cascade: true }): composts active/review descendants too, cancels their running runs & subs,
    //    while still leaving already-done descendants intact!
    const root2 = (await kernel.createWork({ title: 'Full cascade compost tree', status: 'active' })).work
    const activeChild2 = (
      await kernel.createWork({ title: 'Active cascade child', parentId: root2.id, status: 'active' })
    ).work
    const doneChild2 = (
      await kernel.createWork({ title: 'Done cascade child', parentId: root2.id, status: 'done' })
    ).work
    const activeRun2 = kernel.startRun({
      workId: activeChild2.id,
      kind: 'execute',
      executorId: 'worker-c2',
      status: 'running',
    })
    kernel.upsertSubscription({ channelId: 'cli', threadKey: 'thr-c2-active', workId: activeChild2.id })
    kernel.upsertSubscription({ channelId: 'cli', threadKey: 'thr-c2-done', workId: doneChild2.id })

    const resCascade = kernel.compostWork(root2.id, { reason: 'Full pivot', cascade: true })
    assert.deepEqual(resCascade.compostedChildIds, [activeChild2.id])
    assert.equal(kernel.requireWork(activeChild2.id).status, 'composted')
    assert.equal(kernel.requireWork(doneChild2.id).status, 'done')
    assert.deepEqual(resCascade.cancelledRunIds, [activeRun2.id])
    assert.equal(kernel.getRun(activeRun2.id)?.status, 'cancelled')
    assert.equal(kernel.getSubscription('cli', 'thr-c2-active')?.active, false)
    assert.equal(kernel.getSubscription('cli', 'thr-c2-done')?.active, true)
  })

  it('propagates artifact_ref staleness transitively to fixpoint during supersedeWork (P1 #1)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const oldWork = (await kernel.createWork({ title: 'Legacy v1 protocol', status: 'active' })).work
    const childWork = (
      await kernel.createWork({ title: 'Legacy v1 framing', parentId: oldWork.id, status: 'ready' })
    ).work
    const unrelatedWork = (
      await kernel.createWork({ title: 'Cross-team documentation hub', status: 'active' })
    ).work
    const newWork = (await kernel.createWork({ title: 'Modern v2 protocol', status: 'ready' })).work

    // Chain 1: childWork's artA -> artB -> artC -> artD
    const artA = kernel.recordArtifact({
      workId: childWork.id,
      kind: 'spec',
      title: 'Hop 0 child framing spec',
    })
    const artB = kernel.recordArtifact({
      workId: unrelatedWork.id,
      kind: 'spec',
      title: 'Hop 1 SDK framing guide',
      depAnchors: [{ kind: 'artifact_ref', target: artA.id }],
    })
    const artC = kernel.recordArtifact({
      workId: unrelatedWork.id,
      kind: 'spec',
      title: 'Hop 2 tutorial referencing SDK guide',
      depAnchors: [{ kind: 'artifact_ref', target: artB.id }],
    })
    const artD = kernel.recordArtifact({
      workId: unrelatedWork.id,
      kind: 'note',
      title: 'Hop 3 cheatsheet referencing tutorial',
      depAnchors: [{ kind: 'artifact_ref', target: artC.id }],
    })

    // Chain 2: direct oldWork artifact -> hop1 -> hop2
    const oldArt = kernel.recordArtifact({
      workId: oldWork.id,
      kind: 'decision',
      title: 'Legacy v1 decision',
    })
    const directHop1 = kernel.recordArtifact({
      workId: unrelatedWork.id,
      kind: 'spec',
      title: 'Doc depending on legacy decision',
      depAnchors: [{ kind: 'artifact_ref', target: oldArt.id }],
    })
    const directHop2 = kernel.recordArtifact({
      workId: unrelatedWork.id,
      kind: 'note',
      title: 'Summary depending on doc',
      depAnchors: [{ kind: 'artifact_ref', target: directHop1.id }],
    })

    const untouchedArt = kernel.recordArtifact({
      workId: unrelatedWork.id,
      kind: 'note',
      title: 'Completely independent note',
    })

    const res = kernel.supersedeWork(oldWork.id, newWork.id, { reason: 'Protocol v2' })
    for (const id of [artA.id, artB.id, artC.id, artD.id, directHop1.id, directHop2.id]) {
      assert.ok(res.staleArtifactIds.includes(id), `Expected ${id} in staleArtifactIds`)
      assert.equal(kernel.getArtifact(id)?.freshness, 'stale')
    }
    assert.equal(kernel.getArtifact(untouchedArt.id)?.freshness, 'fresh')
  })

  it('handles inheritHeritage supersedes semantics, idempotency, and acceptance copy (P1 #3)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const oldWork = (
      await kernel.createWork({
        title: 'Legacy prototype shell',
        livingSpec: 'Unified shell living spec',
        acceptance: ['Zero hidden state', 'Sub-50ms local expand'],
        status: 'active',
        projectKey: 'v1',
      })
    ).work
    const oldChild = (
      await kernel.createWork({
        title: 'Legacy prototype sub-task',
        parentId: oldWork.id,
        status: 'ready',
        projectKey: 'v1',
      })
    ).work
    const oldRun = kernel.startRun({
      workId: oldWork.id,
      kind: 'execute',
      executorId: 'worker-v1',
      status: 'running',
    })
    kernel.recordArtifact({
      workId: oldWork.id,
      kind: 'decision',
      title: 'Use WAL SQLite',
      l1Summary: 'WAL ledger',
    })
    kernel.recordArtifact({
      workId: oldWork.id,
      kind: 'diff',
      title: 'Legacy throwaway patch',
      l1Summary: 'Must not be inherited',
    })

    const nextWork = (
      await kernel.createWork({
        title: 'Next-gen production shell',
        status: 'ready',
        projectKey: 'v2',
      })
    ).work

    // 1. inheritHeritage with edgeKind='supersedes' applies FULL supersede semantics + copies acceptance
    const first = kernel.inheritHeritage(oldWork.id, nextWork.id, { edgeKind: 'supersedes' })
    assert.equal(first.edge.kind, 'supersedes')
    assert.equal(first.inheritedArtifacts.length, 1)
    assert.equal(kernel.requireWork(oldWork.id).status, 'superseded')
    assert.equal(kernel.getRun(oldRun.id)?.status, 'cancelled')
    assert.equal(kernel.requireWork(oldChild.id).traits.stale, true)
    assert.deepEqual(kernel.requireWork(nextWork.id).acceptance, [
      'Zero hidden state',
      'Sub-50ms local expand',
    ])

    // 2. Calling inheritHeritage a second time is 100% idempotent (zero duplicate artifacts)
    const revBeforeRepeat = kernel.requireWork(nextWork.id).revision
    const second = kernel.inheritHeritage(oldWork.id, nextWork.id, { edgeKind: 'supersedes' })
    assert.equal(second.inheritedArtifacts.length, 0)
    assert.equal(kernel.listArtifacts({ workId: nextWork.id }).length, 1)
    assert.equal(kernel.requireWork(nextWork.id).revision, revBeforeRepeat)

    // 3. Preserves existing non-empty acceptance on target work
    const workWithAcceptance = (
      await kernel.createWork({
        title: 'Target with custom acceptance',
        acceptance: ['Custom criterion'],
        status: 'ready',
        projectKey: 'v3',
      })
    ).work
    kernel.inheritHeritage(oldWork.id, workWithAcceptance.id)
    assert.deepEqual(kernel.requireWork(workWithAcceptance.id).acceptance, ['Custom criterion'])
  })

  it('deduplicates contradicts conflict cards per canonical edge pair in buildDigest (P1 #7)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const workA = (
      await kernel.createWork({ title: 'Keep SQLite single-file ledger', status: 'blocked', skipDedup: true })
    ).work
    const workB = (
      await kernel.createWork({ title: 'Migrate ledger to PostgreSQL', status: 'blocked', skipDedup: true })
    ).work
    const workC = (
      await kernel.createWork({ title: 'Store ledger exclusively in Redis', status: 'blocked', skipDedup: true })
    ).work

    kernel.addEdge({ fromId: workB.id, toId: workA.id, kind: 'contradicts', reason: 'Storage engine conflict' })
    const digest1 = kernel.buildDigest()
    assert.equal(digest1.conflictCards.length, 1)

    // Adding a second distinct contradiction produces 2 conflict cards total (1 per edge pair)
    kernel.addEdge({ fromId: workC.id, toId: workA.id, kind: 'contradicts', reason: 'Second storage conflict' })
    const digest2 = kernel.buildDigest()
    assert.equal(digest2.conflictCards.length, 2)
  })
})
