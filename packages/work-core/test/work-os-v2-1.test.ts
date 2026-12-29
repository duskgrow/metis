import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  createWorkKernel,
  deriveWorkAcceptanceChecks,
  getWorkMcpToolsByteSize,
  isMainlineWorkStatus,
  MAINLINE_WORK_STATUSES,
  type WorkAcceptanceCheckDto,
} from '../src/index.ts'
import { createSequentialIdGen, createTestClock } from './helpers.ts'

describe('Metis Work OS v2.1 Kernel Stage Stamping & Honest Acceptance Checks', () => {
  it('auto-stamps mainline stage at artifact write time across mainline, blocked, and terminal works', async () => {
    const clock = createTestClock('2026-12-27T01:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir: ':memory:',
      clock,
      idGen: createSequentialIdGen(),
    })

    try {
      assert.deepEqual(MAINLINE_WORK_STATUSES, [
        'shaping',
        'plan_review',
        'ready',
        'active',
        'review',
        'done',
      ])
      assert.equal(isMainlineWorkStatus('shaping'), true)
      assert.equal(isMainlineWorkStatus('blocked'), false)
      assert.equal(isMainlineWorkStatus('composted'), false)

      // 1. Mainline stages stamp directly and keep kind strictly orthogonal to stage
      const created = await kernel.createWork({
        title: 'Stage Stamping Mainline',
        status: 'shaping',
        skipDedup: true,
      })
      const workId = created.work.id

      const shapingImg = kernel.recordArtifact({
        workId,
        kind: 'media',
        title: 'Shaping wireframe PNG',
        content: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        mimeType: 'image/png',
      })
      assert.equal(shapingImg.kind, 'media')
      assert.equal(shapingImg.stage, 'shaping')

      kernel.transitionWork(workId, 'ready')
      const readyNote = kernel.recordArtifact({
        workId,
        kind: 'note',
        title: 'Ready checklist',
        content: 'Ready',
        stage: null,
      })
      assert.equal(readyNote.stage, 'ready')

      kernel.transitionWork(workId, 'active')
      const activeSpec = kernel.recordArtifact({
        workId,
        kind: 'spec',
        title: 'Active spec refinement',
        content: '# Spec',
      })
      assert.equal(activeSpec.kind, 'spec')
      assert.equal(activeSpec.stage, 'active')

      // Explicit stage is preserved when caller provides it
      const explicitStageArt = kernel.recordArtifact({
        workId,
        kind: 'note',
        title: 'Backfilled shaping note',
        content: 'Backfill',
        stage: 'shaping',
      })
      assert.equal(explicitStageArt.stage, 'shaping')

      // 2. Transitioning active -> blocked records blockedFromStage and stamps 'active'
      const blockedRes = kernel.transitionWork(workId, 'blocked', { reason: 'Waiting on API' })
      assert.equal(blockedRes.work.traits.blockedFromStage, 'active')
      const blockedArt = kernel.recordArtifact({
        workId,
        kind: 'note',
        title: 'Blocked investigation',
        content: 'Root cause',
      })
      assert.equal(blockedArt.stage, 'active')

      // Leaving blocked back to mainline clears blockedFromStage
      const resumed = kernel.transitionWork(workId, 'review')
      assert.equal(resumed.work.traits.blockedFromStage, undefined)
      const reviewArt = kernel.recordArtifact({
        workId,
        kind: 'review',
        title: 'Independent Review',
        content: 'OKAY',
      })
      assert.equal(reviewArt.stage, 'review')

      // 3. Blocked work without blockedFromStage trait falls back to work.status_changed history
      const histWork = (
        await kernel.createWork({
          title: 'Blocked From History',
          status: 'shaping',
          skipDedup: true,
        })
      ).work
      kernel.transitionWork(histWork.id, 'blocked', { reason: 'Needs decision' })
      // Clear blockedFromStage trait directly to test event history fallback
      kernel.repo.updateWork(histWork.id, { traits: {} })
      const histArt = kernel.recordArtifact({
        workId: histWork.id,
        kind: 'note',
        title: 'History fallback note',
        content: 'Derived from status_changed',
      })
      assert.equal(histArt.stage, 'shaping')

      // 4. Directly created blocked work (no history, no trait) falls back to 'active'
      const rawBlocked = (
        await kernel.createWork({
          title: 'Created Blocked Directly',
          status: 'blocked',
          skipDedup: true,
        })
      ).work
      const rawBlockedArt = kernel.recordArtifact({
        workId: rawBlocked.id,
        kind: 'note',
        title: 'Fallback active stage',
        content: 'Direct blocked',
      })
      assert.equal(rawBlockedArt.stage, 'active')

      // 5. Terminal composted work uses latest mainline stage, or 'done' if no mainline history
      const compostTarget = (
        await kernel.createWork({
          title: 'Compost After Review',
          status: 'shaping',
          skipDedup: true,
        })
      ).work
      kernel.transitionWork(compostTarget.id, 'review')
      kernel.compostWork(compostTarget.id, { reason: 'No longer needed' })
      const compostArt = kernel.recordArtifact({
        workId: compostTarget.id,
        kind: 'lesson',
        title: 'Post-compost lesson',
        content: 'Lesson',
      })
      assert.equal(compostArt.stage, 'review')

      const directComposted = (
        await kernel.createWork({
          title: 'Direct Composted',
          status: 'composted',
          skipDedup: true,
        })
      ).work
      const directCompostArt = kernel.recordArtifact({
        workId: directComposted.id,
        kind: 'lesson',
        title: 'Terminal fallback',
        content: 'Fallback done',
      })
      assert.equal(directCompostArt.stage, 'done')

      // 6. addEdge blocks moves ready -> blocked and records blockedFromStage = 'ready'
      const blocker = (
        await kernel.createWork({ title: 'Upstream Blocker', status: 'active', skipDedup: true })
      ).work
      const downstream = (
        await kernel.createWork({ title: 'Downstream Ready', status: 'ready', skipDedup: true })
      ).work
      kernel.addEdge({ fromId: blocker.id, toId: downstream.id, kind: 'blocks' })
      const downstreamAfter = kernel.requireWork(downstream.id)
      assert.equal(downstreamAfter.status, 'blocked')
      assert.equal(downstreamAfter.traits.blockedFromStage, 'ready')
      const downstreamArt = kernel.recordArtifact({
        workId: downstream.id,
        kind: 'note',
        title: 'Blocked while ready',
        content: 'Waiting on upstream',
      })
      assert.equal(downstreamArt.stage, 'ready')
    } finally {
      kernel.close()
    }
  })

  it('derives honest machine-verified acceptance checks without fabricating verdicts', async () => {
    const clock = createTestClock('2026-12-27T02:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir: ':memory:',
      clock,
      idGen: createSequentialIdGen(),
    })

    try {
      const criteria = [
        '通过全量单测与 CI 门禁验证',
        '完成独立代码审查无阻塞项',
        '实机视觉排版与深浅主题手感确认',
        '客户业务口径最终对齐',
        '历史人工勾选兼容项',
        '显式覆写项',
      ]

      const created = await kernel.createWork({
        title: 'Honest Acceptance Checks',
        status: 'active',
        acceptance: criteria,
        traits: {
          acceptanceDone: {
            '历史人工勾选兼容项': true,
          },
          acceptanceChecks: {
            '显式覆写项': {
              verdict: 'verified',
              evidence: 'explicit-check-v1',
              verifiedBy: 'custom-verifier',
            },
          },
        },
        skipDedup: true,
      })
      const workId = created.work.id

      // 1. Before review (active): unannotated items are 'pending'; explicit & legacy take precedence
      const activeChecks = deriveWorkAcceptanceChecks(kernel.requireWork(workId), [])
      assert.equal(activeChecks.length, criteria.length)
      assert.equal(activeChecks[0]?.verdict, 'pending')
      assert.equal(activeChecks[1]?.verdict, 'pending')
      assert.equal(activeChecks[2]?.verdict, 'pending')
      assert.equal(activeChecks[3]?.verdict, 'pending')
      assert.deepEqual(activeChecks[4], {
        text: '历史人工勾选兼容项',
        verdict: 'verified',
        evidence: '已确认',
        verifiedBy: 'human',
      })
      assert.deepEqual(activeChecks[5], {
        text: '显式覆写项',
        verdict: 'verified',
        evidence: 'explicit-check-v1',
        verifiedBy: 'custom-verifier',
      })

      // 2. Move to review WITHOUT proof/review artifacts -> unannotated items are 'attention'
      kernel.transitionWork(workId, 'review')
      const noProofCard = kernel.buildWorkCard(workId)
      const noProofChecks = noProofCard.l2.acceptanceChecks ?? []
      assert.equal(noProofChecks[0]?.verdict, 'attention')
      assert.equal(noProofChecks[0]?.evidence, '待人类确认')
      assert.equal(noProofChecks[1]?.verdict, 'attention')
      assert.equal(noProofChecks[2]?.verdict, 'attention')

      // 3. Failed proof or rejected review MUST NOT fabricate 'verified' verdicts
      kernel.recordArtifact({
        workId,
        kind: 'proof',
        title: 'CI 门禁失败',
        content: 'failed',
        l2Detail: { status: 'failed', failedCount: 1 },
      })
      kernel.recordArtifact({
        workId,
        kind: 'review',
        title: '审查要求修改',
        content: 'CHANGES_REQUESTED',
        originRoleId: 'reviewer',
        l2Detail: { verdict: 'changes_requested' },
      })
      const failedChecks = kernel.buildWorkCard(workId).l2.acceptanceChecks ?? []
      assert.equal(failedChecks[0]?.verdict, 'attention')
      assert.equal(failedChecks[1]?.verdict, 'attention')

      // 4. Fresh passing proof & review artifacts verify ONLY verifiable non-subjective criteria
      const proofArt = kernel.recordArtifact({
        workId,
        kind: 'proof',
        title: '验证证据 (3/3 通过)',
        content: 'all passed',
        l2Detail: { passedCount: 3, failedCount: 0 },
      })
      const reviewArt = kernel.recordArtifact({
        workId,
        kind: 'review',
        title: '独立只读审查通过',
        content: 'OKAY',
        originRoleId: 'reviewer',
        l2Detail: { verdict: 'approved' },
      })

      const reviewCard = kernel.buildWorkCard(workId)
      const reviewChecks = reviewCard.l2.acceptanceChecks ?? []
      assert.equal(reviewChecks[0]?.verdict, 'verified')
      assert.equal(reviewChecks[0]?.artifactId, proofArt.id)
      assert.equal(reviewChecks[0]?.evidence, proofArt.title)

      assert.equal(reviewChecks[1]?.verdict, 'verified')
      assert.equal(reviewChecks[1]?.artifactId, reviewArt.id)
      assert.equal(reviewChecks[1]?.evidence, reviewArt.title)
      assert.equal(reviewChecks[1]?.verifiedBy, 'reviewer')

      // Subjective UX/visual/手感/实机 confirmation MUST stay 'attention'
      assert.equal(reviewChecks[2]?.verdict, 'attention')
      assert.equal(reviewChecks[2]?.evidence, '待人类确认')
      assert.equal(reviewChecks[2]?.artifactId, undefined)

      // Generic non-automated business criterion MUST stay 'attention'
      assert.equal(reviewChecks[3]?.verdict, 'attention')
      assert.equal(reviewChecks[3]?.evidence, '待人类确认')

      // 5. Array form of traits.acceptanceChecks also takes precedence
      const arrChecks: readonly WorkAcceptanceCheckDto[] = [
        { text: '客户业务口径最终对齐', verdict: 'verified', evidence: '评审会纪要', verifiedBy: 'human' },
      ]
      kernel.updateWork(workId, {
        mergeTraits: { acceptanceChecks: arrChecks },
      })
      const withArrayOverride = kernel.buildWorkCard(workId).l2.acceptanceChecks ?? []
      assert.equal(withArrayOverride[3]?.verdict, 'verified')
      assert.equal(withArrayOverride[3]?.evidence, '评审会纪要')

      // 6. Done work marks remaining unannotated criteria as verified via acceptance
      kernel.transitionWork(workId, 'done')
      const doneChecks = kernel.buildWorkCard(workId).l2.acceptanceChecks ?? []
      assert.equal(doneChecks[2]?.verdict, 'verified')
      assert.equal(doneChecks[2]?.evidence, '已随事项验收通过')
    } finally {
      kernel.close()
    }
  })

  it('keeps MCP tool schema strictly within 2,350 B (< 2,560 B) with monotonic 5-role budgets', () => {
    const explorerBytes = getWorkMcpToolsByteSize('explorer')
    const reviewerBytes = getWorkMcpToolsByteSize('reviewer')
    const workerBytes = getWorkMcpToolsByteSize('worker')
    const plannerBytes = getWorkMcpToolsByteSize('planner')
    const orchBytes = getWorkMcpToolsByteSize('orchestrator')
    assert.ok(explorerBytes < reviewerBytes, `explorer (${explorerBytes}) < reviewer (${reviewerBytes})`)
    assert.ok(reviewerBytes < workerBytes, `reviewer (${reviewerBytes}) < worker (${workerBytes})`)
    assert.ok(workerBytes < plannerBytes, `worker (${workerBytes}) < planner (${plannerBytes})`)
    assert.ok(plannerBytes <= 1850, `planner (${plannerBytes}) <= 1850`)
    assert.ok(orchBytes <= 2350, `orchestrator (${orchBytes}) <= 2350`)
    assert.ok(orchBytes < 2560, `orchestrator (${orchBytes}) < 2560`)
  })

  it('P0-4 regression: deriveWorkAcceptanceChecks is fail-closed, latest-per-kind, never cross-falls-back, and narrows automated keywords', async () => {
    const clock = createTestClock('2026-12-27T03:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir: ':memory:',
      clock,
      idGen: createSequentialIdGen(),
    })

    try {
      const criteria = [
        '通过全量单测与 CI 门禁验证',
        '完成独立代码审查无阻塞项',
        '完成用户登录 API 接口路由与数据库 schema 迁移',
      ]
      const workId = (
        await kernel.createWork({
          title: 'Strict Acceptance Regression',
          status: 'review',
          acceptance: criteria,
          skipDedup: true,
        })
      ).work.id

      // 1. Fail-open guard: missing verdict on review & empty/non-passing l2Detail on proof MUST stay 'attention'
      kernel.recordArtifact({
        workId,
        kind: 'review',
        title: '无结论审查草稿',
        content: 'draft',
        l2Detail: {},
      })
      kernel.recordArtifact({
        workId,
        kind: 'proof',
        title: '未标注结果的构建日志',
        content: 'raw output',
        l2Detail: {},
      })
      let checks = kernel.buildWorkCard(workId).l2.acceptanceChecks ?? []
      assert.equal(checks[0]?.verdict, 'attention')
      assert.equal(checks[1]?.verdict, 'attention')
      assert.equal(checks[2]?.verdict, 'attention')

      // 2. Non-allowlisted review verdicts ('fail' | 'rejected' | 'blocked') & proof passed:false / status:'error'|'skipped' / 0 passed MUST NOT pass
      for (const badVerdict of ['fail', 'rejected', 'blocked', 'changes_requested', 'ambiguous']) {
        clock.advanceMs(1000)
        kernel.recordArtifact({
          workId,
          kind: 'review',
          title: `Review ${badVerdict}`,
          content: badVerdict,
          l2Detail: { verdict: badVerdict },
        })
        const c = kernel.buildWorkCard(workId).l2.acceptanceChecks ?? []
        assert.equal(c[1]?.verdict, 'attention', `review verdict '${badVerdict}' must not pass`)
      }
      for (const badProof of [
        { title: 'passed false', l2Detail: { passed: false } },
        { title: 'status error', l2Detail: { status: 'error' } },
        { title: 'status skipped', l2Detail: { status: 'skipped' } },
        { title: 'zero passed', l2Detail: { passedCount: 0, failedCount: 0 } },
        { title: 'CI 门禁 0/3 通过', l2Detail: {} },
      ]) {
        clock.advanceMs(1000)
        kernel.recordArtifact({
          workId,
          kind: 'proof',
          title: badProof.title,
          content: badProof.title,
          l2Detail: badProof.l2Detail,
        })
        const c = kernel.buildWorkCard(workId).l2.acceptanceChecks ?? []
        assert.equal(c[0]?.verdict, 'attention', `proof '${badProof.title}' must not pass`)
      }

      // 3. No cross-kind fallback: fresh passing proof MUST NOT verify review criterion; business words (API/路由/schema/迁移) MUST stay 'attention'
      clock.advanceMs(1000)
      const passingProof = kernel.recordArtifact({
        workId,
        kind: 'proof',
        title: 'CI 单测通过 (12/12)',
        content: 'ok',
        l2Detail: { status: 'passed', passedCount: 12, failedCount: 0 },
      })
      checks = kernel.buildWorkCard(workId).l2.acceptanceChecks ?? []
      assert.equal(checks[0]?.verdict, 'verified')
      assert.equal(checks[0]?.artifactId, passingProof.id)
      assert.equal(checks[1]?.verdict, 'attention', 'passing proof must NEVER satisfy review criterion')
      assert.equal(
        checks[2]?.verdict,
        'attention',
        'broad business terms (API/接口/路由/schema/迁移) must NOT be auto-verified',
      )

      // 4. Latest-per-kind ONLY: newer failing proof shadows older passing proof (no fallback to older passing!)
      clock.advanceMs(1000)
      kernel.recordArtifact({
        workId,
        kind: 'proof',
        title: 'CI 单测回归失败',
        content: 'failed',
        l2Detail: { status: 'failed', passedCount: 11, failedCount: 1 },
      })
      checks = kernel.buildWorkCard(workId).l2.acceptanceChecks ?? []
      assert.equal(
        checks[0]?.verdict,
        'attention',
        'newer failing proof must shadow older passing proof',
      )

      // 5. Fresh passing review MUST NOT cross-fall-back to CI/test criterion
      clock.advanceMs(1000)
      const passingReview = kernel.recordArtifact({
        workId,
        kind: 'review',
        title: '独立代码审查通过',
        content: 'OKAY',
        originRoleId: 'reviewer',
        l2Detail: { verdict: 'pass' },
      })
      checks = kernel.buildWorkCard(workId).l2.acceptanceChecks ?? []
      assert.equal(checks[0]?.verdict, 'attention', 'passing review must NEVER satisfy test/CI criterion')
      assert.equal(checks[1]?.verdict, 'verified')
      assert.equal(checks[1]?.artifactId, passingReview.id)
      assert.equal(checks[2]?.verdict, 'attention')

      // 6. Newer failing review shadows older passing review
      clock.advanceMs(1000)
      kernel.recordArtifact({
        workId,
        kind: 'review',
        title: '二轮审查打回',
        content: 'REJECTED',
        originRoleId: 'reviewer',
        l2Detail: { verdict: 'rejected' },
      })
      checks = kernel.buildWorkCard(workId).l2.acceptanceChecks ?? []
      assert.equal(
        checks[1]?.verdict,
        'attention',
        'newer failing review must shadow older passing review',
      )
    } finally {
      kernel.close()
    }
  })

  it('P1-4 & P1-5 regression: centralizes blockedFromStage/discussing invariants across graph mutations and normalizes non-mainline artifact stages', async () => {
    const clock = createTestClock('2026-12-27T03:30:00.000Z')
    const kernel = createWorkKernel({
      dataDir: ':memory:',
      clock,
      idGen: createSequentialIdGen(),
    })

    try {
      // 1. Leaving shaping via transitionWork and updateWork clears traits.discussing
      const shapingA = (
        await kernel.createWork({
          title: 'Discussing Transition',
          status: 'shaping',
          traits: { discussing: true },
          skipDedup: true,
        })
      ).work
      const afterTransition = kernel.transitionWork(shapingA.id, 'ready').work
      assert.equal(afterTransition.status, 'ready')
      assert.equal(afterTransition.traits.discussing, undefined)

      const shapingB = (
        await kernel.createWork({
          title: 'Discussing Update',
          status: 'shaping',
          traits: { discussing: true },
          skipDedup: true,
        })
      ).work
      const afterUpdate = kernel.updateWork(shapingB.id, { status: 'active' })
      assert.equal(afterUpdate.status, 'active')
      assert.equal(afterUpdate.traits.discussing, undefined)

      // 2. unlockDownstreamWorks clears blockedFromStage when upstream finishes
      const upstream1 = (
        await kernel.createWork({ title: 'Upstream 1', status: 'active', skipDedup: true })
      ).work
      const downstream1 = (
        await kernel.createWork({ title: 'Downstream 1', status: 'ready', skipDedup: true })
      ).work
      kernel.addEdge({ fromId: upstream1.id, toId: downstream1.id, kind: 'blocks' })
      assert.equal(kernel.requireWork(downstream1.id).status, 'blocked')
      assert.equal(kernel.requireWork(downstream1.id).traits.blockedFromStage, 'ready')

      // recordArtifact AND repo.createArtifact MUST normalize explicit non-mainline stage ('blocked'/'composted'/'superseded')
      const normalizedViaKernel = kernel.recordArtifact({
        workId: downstream1.id,
        kind: 'note',
        title: 'Explicit blocked stage passed',
        content: 'test',
        stage: 'blocked',
      })
      assert.equal(normalizedViaKernel.stage, 'ready')

      const normalizedViaRepo = kernel.repo.createArtifact({
        workId: downstream1.id,
        kind: 'note',
        title: 'Explicit composted stage passed to repo',
        content: 'test',
        stage: 'composted',
      })
      assert.equal(normalizedViaRepo.stage, 'ready')

      kernel.transitionWork(upstream1.id, 'done')
      const unblockedByDone = kernel.requireWork(downstream1.id)
      assert.equal(unblockedByDone.status, 'ready')
      assert.equal(
        unblockedByDone.traits.blockedFromStage,
        undefined,
        'unlockDownstreamWorks must clear blockedFromStage',
      )

      // 3. removeEdge clears blockedFromStage when last blocker edge is deleted
      const upstream2 = (
        await kernel.createWork({ title: 'Upstream 2', status: 'active', skipDedup: true })
      ).work
      const downstream2 = (
        await kernel.createWork({ title: 'Downstream 2', status: 'ready', skipDedup: true })
      ).work
      kernel.addEdge({ fromId: upstream2.id, toId: downstream2.id, kind: 'blocks' })
      assert.equal(kernel.requireWork(downstream2.id).traits.blockedFromStage, 'ready')
      kernel.removeEdge(upstream2.id, downstream2.id, 'blocks')
      const unblockedByRemove = kernel.requireWork(downstream2.id)
      assert.equal(unblockedByRemove.status, 'ready')
      assert.equal(
        unblockedByRemove.traits.blockedFromStage,
        undefined,
        'removeEdge unblock must clear blockedFromStage',
      )

      // 4. supersedeWork migration records blockedFromStage on newly-blocked target and clears it when unblocked
      const oldBlocker = (
        await kernel.createWork({ title: 'Old Blocker', status: 'active', skipDedup: true })
      ).work
      const newBlocker = (
        await kernel.createWork({ title: 'New Blocker', status: 'done', skipDedup: true })
      ).work
      const blockedChild = (
        await kernel.createWork({ title: 'Blocked Child', status: 'ready', skipDedup: true })
      ).work
      kernel.addEdge({ fromId: oldBlocker.id, toId: blockedChild.id, kind: 'blocks' })
      assert.equal(kernel.requireWork(blockedChild.id).traits.blockedFromStage, 'ready')
      kernel.supersedeWork(oldBlocker.id, newBlocker.id, { reason: 'Replaced' })
      const unblockedBySupersede = kernel.requireWork(blockedChild.id)
      assert.equal(unblockedBySupersede.status, 'ready')
      assert.equal(
        unblockedBySupersede.traits.blockedFromStage,
        undefined,
        'supersedeWork unblock must clear blockedFromStage',
      )
    } finally {
      kernel.close()
    }
  })

  it('S2: deriveWorkAcceptanceChecks syncs from latest fresh review criteriaMatrix by [AC-k] prefix and normalized text with clean fallback', async () => {
    const clock = createTestClock('2026-12-29T02:00:00.000Z')
    const kernel = createWorkKernel({
      dataDir: ':memory:',
      clock,
      idGen: createSequentialIdGen(),
    })

    try {
      const acceptance = [
        '[AC-1] 仓库零熵与零路径引导：禁写 .metis/**',
        '[AC-2] METIS_HOME 双仓打通与 L3 分页',
        '  所有核心单测必须通过  ',
        '通过 CI 门禁构建测试',
        '视觉观感人工确认',
      ]
      const work = (
        await kernel.createWork({
          title: 'CriteriaMatrix Sync Work',
          status: 'review',
          acceptance,
          skipDedup: true,
        })
      ).work

      const proofArt = kernel.recordArtifact({
        workId: work.id,
        kind: 'proof',
        title: 'CI 门禁全绿 (10/10)',
        content: 'all passed',
        l2Detail: { status: 'passed', passedCount: 10, failedCount: 0 },
      })

      clock.advanceMs(1000)
      const reviewArt = kernel.recordArtifact({
        workId: work.id,
        kind: 'review',
        title: '独立验收报告 v2',
        content: 'Review details',
        originRoleId: 'reviewer',
        l2Detail: {
          envelopeKind: 'review_brief_v2',
          verdict: 'changes_requested',
          counts: { critical: 0, major: 1, minor: 0 },
          criteriaMatrix: [
            {
              criterionId: 'AC-1',
              criterion: '仓库零熵',
              status: 'verified',
              evidence: 'planner 写权已移除且 .metis/** 拦截测试通过',
            },
            {
              criterion: '[AC-2] METIS_HOME 双仓打通与 L3 分页',
              status: 'failed',
              evidence: 'L3 分页边界未覆盖 4 字节 emoji',
            },
            {
              criterion: '所有核心单测必须通过',
              status: 'attention',
              evidence: '需补跑桌面端 UI 冒烟',
            },
            {
              criterionId: 'I-1',
              kind: 'invariant',
              criterion: 'SQLite Schema v4 不变',
              status: 'verified',
              evidence: 'schema.ts unchanged',
            },
          ],
          findings: [],
        },
      })

      const checks = deriveWorkAcceptanceChecks(
        kernel.requireWork(work.id),
        kernel.listArtifacts({ workId: work.id }),
      )

      assert.equal(checks.length, acceptance.length)

      // [AC-1] matched via criterionId -> verified
      assert.deepEqual(checks[0], {
        text: acceptance[0],
        verdict: 'verified',
        evidence: 'planner 写权已移除且 .metis/** 拦截测试通过',
        artifactId: reviewArt.id,
        verifiedBy: 'review',
      })

      // [AC-2] matched via [AC-2] prefix in criterion -> failed maps to attention with failure summary
      assert.deepEqual(checks[1], {
        text: acceptance[1],
        verdict: 'attention',
        evidence: '未通过：L3 分页边界未覆盖 4 字节 emoji',
        artifactId: reviewArt.id,
        verifiedBy: 'review',
      })

      // Normalized trimmed text match -> attention
      assert.deepEqual(checks[2], {
        text: acceptance[2],
        verdict: 'attention',
        evidence: '需补跑桌面端 UI 冒烟',
        artifactId: reviewArt.id,
        verifiedBy: 'review',
      })

      // Unmatched verifiable criterion falls back cleanly to fresh passing proof
      assert.deepEqual(checks[3], {
        text: acceptance[3],
        verdict: 'verified',
        evidence: proofArt.title,
        artifactId: proofArt.id,
        verifiedBy: 'ci',
      })

      // Unmatched subjective criterion falls back cleanly to 待人类确认
      assert.deepEqual(checks[4], {
        text: acceptance[4],
        verdict: 'attention',
        evidence: '待人类确认',
      })
    } finally {
      kernel.close()
    }
  })
})
