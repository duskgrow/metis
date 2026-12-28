import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  METIS_WORK_ROUTES,
  normalizeWorkL1Summary,
  parseWorkAcceptanceCheckVerdict,
  parseWorkActionType,
  parseWorkArtifactKind,
  parseWorkArtifactL2Envelope,
  parseWorkDecompositionBoundaryReason,
  parseWorkDispatchIsolationMode,
  parseWorkEdgeSource,
  parseWorkIsolationKind,
  parseWorkLeaseAccess,
  parseWorkLeaseStatus,
  parseWorkLiveExecutionState,
  parseWorkSizingTier,
  parseWorkStopReason,
  WORK_ACCEPTANCE_CHECK_VERDICTS,
  WORK_ACTION_TYPES,
  WORK_ARTIFACT_KINDS,
  type WorkAcceptanceCheckDto,
  type WorkActionRequest,
  type WorkActionResponse,
  type WorkDetailResponse,
  type WorkGlassBoxCardDto,
} from '../src/work.ts'

describe('Work OS v2 M1 Protocol Contracts', () => {
  it('exposes exact static autopilot route and v2 enum parsers', () => {
    assert.equal(METIS_WORK_ROUTES.autopilot, '/api/metis/work/autopilot')
    for (const path of Object.values(METIS_WORK_ROUTES)) {
      assert.equal(path.includes(':'), false, `route must be exact static path: ${path}`)
    }

    assert.ok(WORK_ARTIFACT_KINDS.includes('review'))
    assert.ok(WORK_ARTIFACT_KINDS.includes('media'))
    assert.equal(parseWorkArtifactKind('REVIEW'), 'review')
    assert.equal(parseWorkArtifactKind('media'), 'media')

    assert.ok(WORK_ACTION_TYPES.includes('override_block'))
    assert.ok(WORK_ACTION_TYPES.includes('materialize_split'))
    assert.ok(WORK_ACTION_TYPES.includes('reawaken'))
    assert.equal(parseWorkActionType('override_block'), 'override_block')
    assert.equal(parseWorkActionType('materialize_split'), 'materialize_split')
    assert.equal(parseWorkActionType('reawaken'), 'reawaken')

    assert.equal(parseWorkIsolationKind('git_worktree'), 'git_worktree')
    assert.equal(parseWorkIsolationKind('copy_on_write'), 'copy_on_write')
    assert.equal(parseWorkIsolationKind('invalid'), undefined)

    assert.equal(parseWorkLeaseAccess('read_only'), 'read_only')
    assert.equal(parseWorkLeaseAccess('read_write'), 'read_write')
    assert.equal(parseWorkLeaseStatus('orphaned'), 'orphaned')

    assert.equal(parseWorkLiveExecutionState('discussing'), 'discussing')
    assert.equal(parseWorkLiveExecutionState('awaiting_human'), 'awaiting_human')
    assert.equal(parseWorkStopReason('ready_for_review'), 'ready_for_review')
    assert.equal(parseWorkStopReason('blocked_external'), 'blocked_external')

    assert.equal(parseWorkSizingTier('milestone'), 'milestone')
    assert.equal(parseWorkEdgeSource('hotspot'), 'hotspot')
    assert.equal(parseWorkEdgeSource('supersede'), 'supersede')
    assert.equal(parseWorkDecompositionBoundaryReason('independent_deliverable'), 'independent_deliverable')
    assert.equal(parseWorkDispatchIsolationMode('in_place'), 'in_place')
  })

  it('supports v2.1 acceptance checks and two-way redirect action contracts', () => {
    assert.deepEqual(WORK_ACCEPTANCE_CHECK_VERDICTS, ['verified', 'attention', 'pending'])
    assert.equal(parseWorkAcceptanceCheckVerdict('VERIFIED'), 'verified')
    assert.equal(parseWorkAcceptanceCheckVerdict('attention'), 'attention')
    assert.equal(parseWorkAcceptanceCheckVerdict('pending'), 'pending')
    assert.equal(parseWorkAcceptanceCheckVerdict('bogus'), undefined)

    const check: WorkAcceptanceCheckDto = {
      text: '单测与契约门禁通过',
      verdict: 'verified',
      evidence: 'CI Proof',
      artifactId: 'art_001',
      verifiedBy: 'ci',
    }
    const cardL2: Pick<WorkGlassBoxCardDto['l2'], 'acceptanceChecks'> = {
      acceptanceChecks: [check],
    }
    const detailChecks: Pick<WorkDetailResponse, 'acceptanceChecks'> = {
      acceptanceChecks: [check],
    }
    const redirectReq: WorkActionRequest = {
      workId: 'wrk_1',
      action: 'redirect',
      toStatus: 'shaping',
      note: '重新确认隔离边界',
      criterion: '单测与契约门禁通过',
      dispatchFollowup: true,
    }
    const redirectRes: Pick<WorkActionResponse, 'deliveredToSessionId' | 'followupError'> = {
      deliveredToSessionId: 'sess_main_1',
      followupError: null,
    }
    assert.equal(cardL2.acceptanceChecks?.[0]?.verdict, 'verified')
    assert.equal(detailChecks.acceptanceChecks?.[0]?.artifactId, 'art_001')
    assert.equal(redirectReq.criterion, '单测与契约门禁通过')
    assert.equal(redirectReq.dispatchFollowup, true)
    assert.equal(redirectRes.deliveredToSessionId, 'sess_main_1')
    assert.equal(redirectRes.followupError, null)
  })

  it('parses spec_brief_v1, delivery_brief_v1, and review_brief_v1 L2 envelopes safely and normalizes L1 summaries', () => {
    const spec = parseWorkArtifactL2Envelope({
      envelopeKind: 'spec_brief_v1',
      goal: '统一角色原型与渐进交付视图',
      sizingTier: 'milestone',
      affectedModules: ['packages/protocol', 'apps/desktop'],
      mermaidDiagram: 'flowchart LR\n  A --> B',
      keyDecisions: [{ topic: '角色模型', decision: '5原型', tradeoff: '隐藏 legacy workRole' }],
      nonGoals: ['不引入新依赖'],
    })
    assert.equal(spec?.envelopeKind, 'spec_brief_v1')
    assert.equal(spec?.keyDecisions.length, 1)

    const delivery = parseWorkArtifactL2Envelope({
      envelopeKind: 'delivery_brief_v1',
      filesChanged: 4,
      insertions: 120,
      deletions: 18,
      cohorts: [
        {
          title: 'packages/protocol',
          intent: '更新契约类型',
          paths: ['packages/protocol/src/work.ts'],
          risk: 'high',
        },
      ],
      verifications: [{ command: 'pnpm test', passed: true, summary: 'all passed' }],
    })
    assert.equal(delivery?.envelopeKind, 'delivery_brief_v1')
    assert.equal(delivery?.cohorts[0]?.risk, 'high')

    const review = parseWorkArtifactL2Envelope({
      envelopeKind: 'review_brief_v1',
      verdict: 'changes_requested',
      criteriaMatrix: [{ criterion: '测试通过', status: 'verified', evidence: 'proof' }],
      findings: [
        {
          severity: 'major',
          title: '边界未检查',
          location: 'packages/work-core/src/mcp/server.ts:1500',
          scenario: '传入超长 l2',
          fix: '增加 32 KiB 校验',
        },
      ],
      round: 1,
      maxRounds: 3,
    })
    assert.equal(review?.envelopeKind, 'review_brief_v1')
    assert.equal(review?.counts.major, 1)
    assert.equal(review?.counts.critical, 0)

    // Legacy/malformed objects fail safely to null without throwing
    assert.equal(parseWorkArtifactL2Envelope(null), null)
    assert.equal(parseWorkArtifactL2Envelope({ summary: 'legacy artifact' }), null)
    assert.equal(parseWorkArtifactL2Envelope({ envelopeKind: 'spec_brief_v1' }), null)
    assert.equal(
      parseWorkArtifactL2Envelope({ envelopeKind: 'review_brief_v1', verdict: 'bogus' }),
      null,
    )

    // /unslop L1 normalization
    assert.equal(
      normalizeWorkL1Summary('总结：\n  完成了 M2 渐进交付   卡片与契约  '),
      '完成了 M2 渐进交付 卡片与契约',
    )
    const longLine = 'A'.repeat(140)
    const clipped = normalizeWorkL1Summary(longLine, 100)
    assert.equal(Array.from(clipped).length, 100)
    assert.ok(clipped.endsWith('…'))
  })
})
