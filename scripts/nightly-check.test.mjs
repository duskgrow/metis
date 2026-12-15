import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { computeNightlyVersion, decideNightlyBuild } from './nightly-check.mjs'

describe('nightly-check', () => {
  it('computes date-suffixed nightly versions from an injected clock (UTC)', () => {
    const now = new Date('2026-12-15T04:00:00.000Z')
    assert.equal(computeNightlyVersion({ baseVersion: '0.1.0', now }), '0.1.0-nightly.20261215')
    // Late-evening local time must still use the UTC date.
    assert.equal(
      computeNightlyVersion({ baseVersion: '0.1.0', now: new Date('2026-12-15T23:59:00.000Z') }),
      '0.1.0-nightly.20261215',
    )
  })

  it('publishes when no nightly release exists yet', () => {
    const decision = decideNightlyBuild({ latestMainCommitIso: '2026-12-15T03:00:00Z', latestNightlyReleaseIso: '' })
    assert.deepEqual(decision, { shouldPublish: true, reason: 'no nightly release yet' })
  })

  it('publishes only when main has commits newer than the latest nightly release', () => {
    const newer = decideNightlyBuild({
      latestMainCommitIso: '2026-12-15T05:00:00Z',
      latestNightlyReleaseIso: '2026-12-15T04:00:00Z',
    })
    assert.equal(newer.shouldPublish, true)

    const older = decideNightlyBuild({
      latestMainCommitIso: '2026-12-15T03:00:00Z',
      latestNightlyReleaseIso: '2026-12-15T04:00:00Z',
    })
    assert.equal(older.shouldPublish, false)

    const equal = decideNightlyBuild({
      latestMainCommitIso: '2026-12-15T04:00:00Z',
      latestNightlyReleaseIso: '2026-12-15T04:00:00Z',
    })
    assert.equal(equal.shouldPublish, false)
  })

  it('rejects malformed timestamps instead of silently skipping', () => {
    assert.throws(
      () => decideNightlyBuild({ latestMainCommitIso: 'not-a-date', latestNightlyReleaseIso: '2026-12-15T04:00:00Z' }),
      /invalid main commit timestamp/,
    )
    assert.throws(
      () => decideNightlyBuild({ latestMainCommitIso: '2026-12-15T03:00:00Z', latestNightlyReleaseIso: 'garbage' }),
      /invalid nightly release timestamp/,
    )
  })
})
