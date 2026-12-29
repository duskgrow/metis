import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import {
  buildCardForWork,
  buildDigestSummary,
  compileSessionWorkContext,
  createWorkKernel,
  createWorkMcpServer,
  deriveWorkAcceptanceChecks,
  getWorkMcpToolsByteSize,
  MAINLINE_WORK_STATUSES,
  SCHEMA_VERSION,
  WORK_MUTATE_AGENT_STATUSES,
  WORK_SIGNAL_TARGET_STAGES,
  WorkKernelError,
  type MountId,
} from '../src/index.ts'
import {
  SCHEMA_V1_SQL,
  SCHEMA_V3_SQL,
  SCHEMA_V4_ADDITIVE_COLUMNS_SQL,
  SCHEMA_V4_ARTIFACTS_REBUILD_SQL,
  SCHEMA_V4_SQL,
} from '../src/ledger/schema.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

describe('Plan Review Gate & Schema v5 Migration (work-core)', () => {
  it('migrates an authentic Schema v4 ledger to v5 without losing any rows across all 6 FK child tables', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const dbPath = join(dataDir, 'ledger.sqlite')

    // Build an authentic Schema v4 database where `works.status` CHECK omits `plan_review`
    const legacyV4WorksSql = SCHEMA_V1_SQL.replace(/,\s*'plan_review'/g, '')
    assert.ok(
      !legacyV4WorksSql.includes(`'plan_review'`),
      'legacy v4 DDL fixture must exclude plan_review',
    )

    const raw = new DatabaseSync(dbPath)
    raw.exec('PRAGMA foreign_keys = ON;')
    raw.exec(legacyV4WorksSql)
    raw.exec(SCHEMA_V3_SQL)
    raw.exec(SCHEMA_V4_SQL)
    raw.exec(SCHEMA_V4_ADDITIVE_COLUMNS_SQL)
    raw.exec(SCHEMA_V4_ARTIFACTS_REBUILD_SQL)
    raw.exec(
      `INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-12-01T00:00:00.000Z'), (3, '2026-12-10T00:00:00.000Z'), (4, '2026-12-20T00:00:00.000Z');`,
    )

    const now = '2026-12-25T00:00:00.000Z'
    raw.exec(`
      INSERT INTO workspace_mounts (id, driver, root_path, config_json, created_at)
      VALUES ('mnt_v4', 'git', '/repo/metis', '{}', '${now}');

      INSERT INTO works (id, title, summary, status, cadence, project_key, workspace_mount_id, priority_score, living_spec, created_at, updated_at)
      VALUES
        ('wrk_v4_a', 'V4 Parent Work', 'alpha spec', 'shaping', 'once', 'metis', 'mnt_v4', 10, 'v4 spec body', '${now}', '${now}'),
        ('wrk_v4_b', 'V4 Child Work', 'beta spec', 'ready', 'once', 'metis', 'mnt_v4', 5, 'child spec', '${now}', '${now}');

      INSERT INTO work_edges (from_id, to_id, kind, reason, source, created_at)
      VALUES ('wrk_v4_a', 'wrk_v4_b', 'parent_of', 'v4 edge', 'human', '${now}');

      INSERT INTO execution_leases (id, mount_id, work_id, isolation_kind, access, status, checkout_path, created_at)
      VALUES ('lse_v4_1', 'mnt_v4', 'wrk_v4_a', 'git_worktree', 'read_write', 'active', '/repo/metis-wt', '${now}');

      INSERT INTO runs (id, work_id, kind, executor_id, status, lease_id, stage, started_at)
      VALUES ('run_v4_1', 'wrk_v4_a', 'execute', 'session:ses_v4', 'completed', 'lse_v4_1', 'active', '${now}');

      INSERT INTO artifacts (id, work_id, run_id, kind, title, content_hash, l1_summary, stage, created_at)
      VALUES ('art_v4_1', 'wrk_v4_a', 'run_v4_1', 'spec', 'V4 Spec', 'hash_v4_1', 'v4 summary', 'shaping', '${now}');

      INSERT INTO subscriptions (id, channel_id, thread_key, work_id, mode, active, created_at, updated_at)
      VALUES ('sub_v4_1', 'metis:session', 'ses_v4', 'wrk_v4_a', 'direct', 1, '${now}', '${now}');

      INSERT INTO sidecar_threads (id, title, promoted_work_id, created_at, updated_at)
      VALUES ('sct_v4_1', 'Promoted v4 note', 'wrk_v4_a', '${now}', '${now}');
    `)
    raw.close()

    // Opening with WorkKernel MUST run outer PRAGMA foreign_keys = OFF rebuild cleanly
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    assert.equal(SCHEMA_VERSION, 5)
    assert.equal(kernel.getSchemaVersion(), 5)

    // Foreign keys must be restored to ON and pass integrity check
    const fkRow = kernel.store.get<{ foreign_keys: number }>('PRAGMA foreign_keys;')
    assert.equal(Number(fkRow?.foreign_keys), 1, 'PRAGMA foreign_keys must be restored to ON')
    const fkViolations = kernel.store.all('PRAGMA foreign_key_check;')
    assert.equal(fkViolations.length, 0, 'zero FK violations after v4 -> v5 rebuild')

    // All 6 FK child tables must preserve their exact rows (no CASCADE delete or SET NULL)
    const edgesCount = kernel.store.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM work_edges')
    const runsCount = kernel.store.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM runs')
    const artifactsCount = kernel.store.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM artifacts')
    const subsCount = kernel.store.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM subscriptions')
    const leasesCount = kernel.store.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM execution_leases')
    const sidecarRow = kernel.store.get<{ promoted_work_id: string | null }>(
      `SELECT promoted_work_id FROM sidecar_threads WHERE id = 'sct_v4_1'`,
    )
    assert.equal(Number(edgesCount?.cnt), 1, 'work_edges preserved')
    assert.equal(Number(runsCount?.cnt), 1, 'runs preserved')
    assert.equal(Number(artifactsCount?.cnt), 1, 'artifacts preserved')
    assert.equal(Number(subsCount?.cnt), 1, 'subscriptions preserved')
    assert.equal(Number(leasesCount?.cnt), 1, 'execution_leases preserved')
    assert.equal(
      sidecarRow?.promoted_work_id,
      'wrk_v4_a',
      'sidecar_threads.promoted_work_id preserved (not SET NULL)',
    )

    // Transitioning migrated work into new first-class status plan_review succeeds & updates works_fts
    const moved = kernel.transitionWork('wrk_v4_a' as never, 'plan_review', {
      actor: 'planner',
      reason: 'spec ready for review',
    })
    assert.equal(moved.work.status, 'plan_review')

    const hits = await kernel.recall('V4 Parent Work')
    assert.ok(
      hits.some((h) => h.id === 'wrk_v4_a'),
      'works_fts triggers must stay healthy after v5 rebuild',
    )
  })

  it('hard-blocks non-human actors from advancing shaping/plan_review directly to ready/active', async (t) => {
    const cleanup = createLifoCleanup(t)
    const kernel = createWorkKernel({
      dataDir: createTempDir(cleanup),
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const created = (
      await kernel.createWork({
        title: 'Auth redesign',
        status: 'shaping',
        livingSpec: '## Plan\nDetails here.',
      })
    ).work

    for (const actor of ['planner', 'agent:planner', 'agent:orchestrator', 'system']) {
      for (const target of ['ready', 'active'] as const) {
        assert.throws(
          () => kernel.transitionWork(created.id, target, { actor }),
          (err: unknown) =>
            err instanceof WorkKernelError && err.code === 'ERR_GUARD_OVERRIDE_FORBIDDEN',
          `non-human ${actor} must be blocked from shaping -> ${target}`,
        )
      }
    }

    // Non-human CAN advance shaping -> plan_review
    const inPlanReview = kernel.transitionWork(created.id, 'plan_review', {
      actor: 'planner',
    })
    assert.equal(inPlanReview.work.status, 'plan_review')

    // Non-human still blocked from plan_review -> ready / active
    for (const actor of ['planner', 'agent:reviewer', 'system']) {
      for (const target of ['ready', 'active'] as const) {
        assert.throws(
          () => kernel.transitionWork(created.id, target, { actor }),
          (err: unknown) =>
            err instanceof WorkKernelError && err.code === 'ERR_GUARD_OVERRIDE_FORBIDDEN',
          `non-human ${actor} must be blocked from plan_review -> ${target}`,
        )
      }
    }

    // Non-human CAN bounce plan_review -> shaping on consensus backflow
    const bounced = kernel.transitionWork(created.id, 'shaping', {
      actor: 'agent:reviewer',
      reason: 'ambiguous requirement',
    })
    assert.equal(bounced.work.status, 'shaping')

    // Human actor CAN approve plan_review -> ready
    kernel.transitionWork(created.id, 'plan_review', { actor: 'planner' })
    const approved = kernel.transitionWork(created.id, 'ready', {
      actor: 'human:owner',
    })
    assert.equal(approved.work.status, 'ready')
  })

  it('normalizes stage_ready in shaping/plan_review to plan_review, allows update_spec in plan_review, and keeps MCP byte budget <= 2350 B', async (t) => {
    const cleanup = createLifoCleanup(t)
    const kernel = createWorkKernel({
      dataDir: createTempDir(cleanup),
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    assert.ok(MAINLINE_WORK_STATUSES.includes('plan_review'))
    assert.ok(WORK_MUTATE_AGENT_STATUSES.includes('plan_review'))
    assert.ok(WORK_SIGNAL_TARGET_STAGES.includes('plan_review'))
    assert.ok(
      getWorkMcpToolsByteSize('orchestrator') <= 2_350,
      `orchestrator MCP tools must fit <= 2350 B, got ${getWorkMcpToolsByteSize('orchestrator')}`,
    )

    const work = (
      await kernel.createWork({
        title: 'MCP signal check',
        status: 'shaping',
      })
    ).work

    const mcp = createWorkMcpServer(kernel, {
      role: 'planner',
      boundWorkId: work.id,
      sessionId: 'ses_plan_1',
    })

    // stage_ready with legacy targetStage='ready' in shaping normalizes to 'plan_review'
    const sigBody = (await mcp.callTool('work_signal', {
      op: 'stage_ready',
      targetStage: 'ready',
      summary: 'Spec drafted and ready for blind audit',
    })) as {
      event?: { payload?: { targetStage?: string } }
    }
    assert.equal(sigBody.event?.payload?.targetStage, 'plan_review')

    // Preserves lastStageReady across shaping -> plan_review
    kernel.transitionWork(work.id, 'plan_review', { actor: 'planner' })
    const afterPlanReview = kernel.getWork(work.id)!
    assert.ok(afterPlanReview.traits.lastStageReady)

    // update_spec is allowed during plan_review for technical spec polish
    const updBody = (await mcp.callTool('work_signal', {
      op: 'update_spec',
      livingSpec: '## Refined Spec\nFixed missing edge case.',
      acceptance: ['Unit tests pass'],
    })) as { work?: { livingSpec?: string } }
    assert.ok(updBody.work?.livingSpec?.includes('Fixed missing edge case'))
    assert.ok(kernel.getWork(work.id)!.livingSpec.includes('Fixed missing edge case'))

    // Transitioning plan_review -> ready clears lastStageReady
    kernel.transitionWork(work.id, 'ready', { actor: 'human:owner' })
    assert.equal(kernel.getWork(work.id)!.traits.lastStageReady ?? null, null)
  })

  it('isolates plan_review artifacts from delivery acceptance checks and renders plan_review directives & cards', async (t) => {
    const cleanup = createLifoCleanup(t)
    const kernel = createWorkKernel({
      dataDir: createTempDir(cleanup),
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const work = (
      await kernel.createWork({
        title: 'Isolated review phases',
        status: 'plan_review',
        livingSpec: '## Architecture\nComplete spec.',
        acceptance: ['代码审查通过（review）', 'All unit tests pass'],
      })
    ).work

    // Report a spec review artifact in plan_review stage
    kernel.recordArtifact({
      workId: work.id,
      kind: 'review',
      title: 'Plan Review: approved',
      content: 'Spec looks solid.',
      stage: 'plan_review',
      originRoleId: 'reviewer',
      l2Detail: {
        envelopeKind: 'review_brief_v1',
        reviewPhase: 'plan_review',
        verdict: 'approved',
        summary: 'Spec approved',
        findings: [],
        reviewerSessionId: 'ses_rev_spec',
      },
    })

    // 1. Context compiler gives reviewer blind spec-audit directive & strips self-narration without truncating tail contract
    const reviewerCtx = compileSessionWorkContext(kernel.repo, work.id, {
      roleId: 'reviewer',
      archetype: 'reviewer',
      kind: 'work_transition',
      fromStage: 'shaping',
    })
    assert.ok(reviewerCtx.text.includes('plan_review'))
    assert.ok(!reviewerCtx.text.includes('lastStageReady'))
    assert.ok(
      reviewerCtx.text.includes('verdict="approved"'),
      'plan_review reviewer STAGE_DIRECTIVE must not truncate verdict="approved"',
    )
    assert.ok(
      reviewerCtx.text.includes('review_brief_v2'),
      'plan_review reviewer STAGE_DIRECTIVE must not truncate review_brief_v2 submission contract',
    )

    // 2. Context compiler gives planner spec-polish directive using virtual spec_brief_v2 slot (zero .metis/plans) and intact needs_input guardrail
    const reworkCtx = compileSessionWorkContext(kernel.repo, work.id, {
      roleId: 'planner',
      archetype: 'planner',
      kind: 'review_feedback',
      reviewFeedback: {
        summary: 'Missing rollback section',
        round: 1,
        maxRounds: 2,
      },
    })
    assert.ok(reworkCtx.text.includes('Missing rollback section'))
    assert.ok(reworkCtx.text.includes('plan_review'))
    assert.ok(reworkCtx.text.includes('1/2'))
    assert.equal(reworkCtx.text.includes('undefined/undefined'), false)
    assert.equal(
      reworkCtx.text.includes('.metis/plans'),
      false,
      'read-only planner spec-polish directive must NEVER instruct writing forbidden .metis/plans/**',
    )
    assert.ok(
      reworkCtx.text.includes('spec_brief_v2'),
      'planner spec-polish directive must reference managed spec_brief_v2 artifact contract',
    )
    assert.ok(
      reworkCtx.text.includes('needs_input'),
      'planner spec-polish directive must not truncate needs_input consensus backflow guardrail',
    )

    // 3. Card & digest recognize plan_review awaiting_human
    const card = buildCardForWork(kernel.repo, work.id)
    assert.ok(card.l1.badge.includes('待审方案'))
    assert.ok(card.l1.actions.some((a) => a.label.includes('批准定稿')))
    const digest = buildDigestSummary(kernel.repo, [])
    assert.ok(digest.pendingReviewCards.some((c) => c.workId === work.id))

    // 4. Move to review stage: plan_review approval artifact MUST NOT verify delivery acceptance checks,
    // while a genuine stage='review' approval artifact MUST verify the review-signaled criterion!
    kernel.transitionWork(work.id, 'ready', { actor: 'human:owner' })
    kernel.transitionWork(work.id, 'active', { actor: 'human:owner' })
    const inDeliveryReview = kernel.transitionWork(work.id, 'review', {
      actor: 'agent:orchestrator',
    }).work
    const checksBeforeDeliveryReview = deriveWorkAcceptanceChecks(
      inDeliveryReview,
      kernel.listArtifacts({ workId: work.id }),
    )
    assert.equal(checksBeforeDeliveryReview.length, 2)
    const reviewCheckBefore = checksBeforeDeliveryReview.find((c) =>
      c.text.includes('代码审查通过'),
    )
    assert.ok(reviewCheckBefore, 'expected review-signaled acceptance criterion')
    assert.notEqual(
      reviewCheckBefore.verdict,
      'verified',
      'plan_review review artifact must NEVER verify delivery acceptance checks',
    )

    kernel.recordArtifact({
      workId: work.id,
      kind: 'review',
      title: 'Delivery Review: approved',
      content: 'Code implementation verified.',
      stage: 'review',
      originRoleId: 'reviewer',
      l2Detail: {
        envelopeKind: 'review_brief_v1',
        reviewPhase: 'delivery_review',
        verdict: 'approved',
        summary: 'Delivery approved',
        findings: [],
        reviewerSessionId: 'ses_rev_delivery',
      },
    })
    const checksAfterDeliveryReview = deriveWorkAcceptanceChecks(
      inDeliveryReview,
      kernel.listArtifacts({ workId: work.id }),
    )
    const reviewCheckAfter = checksAfterDeliveryReview.find((c) =>
      c.text.includes('代码审查通过'),
    )
    assert.equal(
      reviewCheckAfter?.verdict,
      'verified',
      'genuine stage=review approved artifact must verify review-signaled criterion',
    )
    assert.equal(reviewCheckAfter?.evidence, 'Delivery Review: approved')
    // Suppress unused type import warning cleanly
    const _mountId: MountId | null = null
    assert.equal(_mountId, null)
  })
})
