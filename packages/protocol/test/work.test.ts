import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  METIS_WORK_ROUTES,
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
  WORK_ACTION_TYPES,
  WORK_ARTIFACT_KINDS,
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
})
