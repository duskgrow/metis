import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  METIS_WORK_ROUTES,
  parseWorkAcceptanceCheckVerdict,
  parseWorkActionType,
  parseWorkArtifactKind,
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
})
