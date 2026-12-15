import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  computeNightlyVersion,
  decideNightlyBuild,
  decideNightlyBuildFromCommits,
  parseMainCommitLog,
  readMainCommits,
} from './nightly-check.mjs'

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

  it('does not publish when only skip-nightly commits follow the latest nightly', () => {
    const decision = decideNightlyBuildFromCommits({
      commits: [
        {
          committedAt: '2026-12-15T06:00:00Z',
          message: 'chore(nix): update nightly pin\n\n[skip-nightly]',
        },
        { committedAt: '2026-12-15T03:00:00Z', message: 'feat: real work' },
      ],
      latestNightlyReleaseIso: '2026-12-15T04:00:00Z',
    })
    assert.equal(decision.shouldPublish, false)
  })

  it('publishes when a real commit follows a skip-nightly pin commit', () => {
    const decision = decideNightlyBuildFromCommits({
      commits: [
        { committedAt: '2026-12-15T07:00:00Z', message: 'fix: real follow-up' },
        {
          committedAt: '2026-12-15T06:00:00Z',
          message: 'chore(nix): update nightly pin [skip-nightly]',
        },
        { committedAt: '2026-12-15T03:00:00Z', message: 'feat: released work' },
      ],
      latestNightlyReleaseIso: '2026-12-15T04:00:00Z',
    })
    assert.equal(decision.shouldPublish, true)
  })

  it('keeps timestamp behavior unchanged when no commit has the marker', () => {
    const commits = [
      { committedAt: '2026-12-15T03:00:00Z', message: 'fix: released work' },
      { committedAt: '2026-12-14T08:00:00Z', message: 'feat: older work' },
    ]
    assert.equal(
      decideNightlyBuildFromCommits({
        commits,
        latestNightlyReleaseIso: '2026-12-15T04:00:00Z',
      }).shouldPublish,
      false,
    )
    assert.equal(
      decideNightlyBuildFromCommits({
        commits: [{ ...commits[0], committedAt: '2026-12-15T05:00:00Z' }, commits[1]],
        latestNightlyReleaseIso: '2026-12-15T04:00:00Z',
      }).shouldPublish,
      true,
    )
  })

  it('parses multiline git log records with an injectable runner', () => {
    const output = '2026-12-15T06:00:00Z\x1fpin subject\n\n[skip-nightly]\x1e\n2026-12-15T03:00:00Z\x1freal subject\x1e\n'
    assert.deepEqual(parseMainCommitLog(output), [
      {
        committedAt: '2026-12-15T06:00:00Z',
        message: 'pin subject\n\n[skip-nightly]',
      },
      { committedAt: '2026-12-15T03:00:00Z', message: 'real subject' },
    ])
    const commits = readMainCommits({
      cwd: '/repo',
      run: (command, args, options) => {
        assert.equal(command, 'git')
        assert.deepEqual(args, ['log', '--format=%cI%x1f%B%x1e', 'HEAD'])
        assert.deepEqual(options, { cwd: '/repo' })
        return { status: 0, stdout: output, stderr: '' }
      },
    })
    assert.equal(commits.length, 2)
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
