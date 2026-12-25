import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runWorkCli, SCHEMA_VERSION, type WorkId } from '../src/index.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

describe('runWorkCli end-to-end (human & --json modes) + package manifest invariants', () => {
  it('enforces zero runtime dependencies and no standalone bin in package.json', () => {
    const testDir = dirname(fileURLToPath(import.meta.url))
    const pkg = JSON.parse(readFileSync(join(testDir, '..', 'package.json'), 'utf8')) as {
      name?: string
      bin?: unknown
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }
    assert.equal(pkg.name, '@metis/work-core')
    assert.equal(pkg.bin, undefined)
    assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0)
    assert.equal(Object.keys(pkg.peerDependencies ?? {}).length, 0)
    assert.equal(Object.keys(pkg.optionalDependencies ?? {}).length, 0)
  })

  it('executes full workflow via runWorkCli in both human and --json modes', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const workspaceDir = createTempDir(cleanup, 'metis-cli-ws-')
    writeFileSync(join(workspaceDir, 'README.md'), '# Sample workspace\n', 'utf8')
    const clock = createTestClock('2026-12-21T00:00:00.000Z')
    const idGen = createSequentialIdGen()

    const deps = { dataDir, clock, idGen }

    // 1. help references `metis work`
    const helpRes = await runWorkCli(['--help'], deps)
    assert.equal(helpRes.exitCode, 0)
    assert.match(helpRes.stdout, /metis work <command>/)

    // 2. init
    const initRes = await runWorkCli(['init', '--json'], deps)
    assert.equal(initRes.exitCode, 0)
    const initJson = JSON.parse(initRes.stdout) as { ok: boolean; data: { schemaVersion: number } }
    assert.equal(initJson.ok, true)
    assert.equal(initJson.data.schemaVersion, SCHEMA_VERSION)

    // 3. add two works (including Chinese memory topic)
    const addA = await runWorkCli(
      [
        'add',
        '设计记忆检索核心',
        '--summary',
        '支持中文短词与 FTS5 混合搜索',
        '--project',
        'core',
        '--status',
        'ready',
        '--json',
      ],
      deps,
    )
    assert.equal(addA.exitCode, 0)
    const workAId = (JSON.parse(addA.stdout) as { data: { work: { id: WorkId } } }).data.work.id

    const addB = await runWorkCli(
      [
        'add',
        '接入桌面玻璃箱面板',
        '--project',
        'desktop',
        '--status',
        'ready',
        '--json',
      ],
      deps,
    )
    assert.equal(addB.exitCode, 0)
    const workBId = (JSON.parse(addB.stdout) as { data: { work: { id: WorkId } } }).data.work.id

    // 4. edge (cross-project blocks)
    const edgeRes = await runWorkCli(
      ['edge', workAId, 'blocks', workBId, '--reason', 'UI depends on core API', '--json'],
      deps,
    )
    assert.equal(edgeRes.exitCode, 0)

    // 5. ready (only A is ready because B is blocked)
    const readyRes = await runWorkCli(['ready', '--json'], deps)
    assert.equal(readyRes.exitCode, 0)
    const readyIds = (
      JSON.parse(readyRes.stdout) as { data: { frontier: Array<{ work: { id: WorkId } }> } }
    ).data.frontier.map((e) => e.work.id)
    assert.deepEqual(readyIds, [workAId])

    // 6. mount & unmount folder workspace
    const mountRes = await runWorkCli(['mount', workAId, 'folder', workspaceDir, '--json'], deps)
    assert.equal(mountRes.exitCode, 0)

    const showRes = await runWorkCli(['show', workAId], deps)
    assert.equal(showRes.exitCode, 0)
    assert.match(showRes.stdout, /folder:/)

    const unmountRes = await runWorkCli(['unmount', workAId, '--json'], deps)
    assert.equal(unmountRes.exitCode, 0)

    // 7. update A -> done (unlocks B!)
    const updateRes = await runWorkCli(['update', workAId, '--status', 'done', '--json'], deps)
    assert.equal(updateRes.exitCode, 0)
    const updateData = JSON.parse(updateRes.stdout) as {
      data: { work: { status: string }; unlockedWorks: Array<{ id: WorkId }> }
    }
    assert.equal(updateData.data.work.status, 'done')
    assert.deepEqual(
      updateData.data.unlockedWorks.map((w) => w.id),
      [workBId],
    )

    // 8. recall Chinese 2-char token "记忆"
    const recallRes = await runWorkCli(['recall', '记忆', '--json'], deps)
    assert.equal(recallRes.exitCode, 0)
    const recallData = JSON.parse(recallRes.stdout) as {
      data: { hits: Array<{ workId: WorkId }> }
    }
    assert.ok(recallData.data.hits.some((h) => h.workId === workAId))

    // 9. supersede, compost, inherit, hygiene, digest, ls
    const addC = await runWorkCli(['add', '新一代图谱工作流方案', '--status', 'ready', '--json'], deps)
    const workCId = (JSON.parse(addC.stdout) as { data: { work: { id: WorkId } } }).data.work.id

    const superRes = await runWorkCli(['supersede', workBId, workCId, '--json'], deps)
    assert.equal(superRes.exitCode, 0)

    const inheritRes = await runWorkCli(['inherit', workBId, workCId, '--json'], deps)
    assert.equal(inheritRes.exitCode, 0)

    const compostRes = await runWorkCli(['compost', workCId, '--reason', 'Done testing', '--json'], deps)
    assert.equal(compostRes.exitCode, 0)

    const lsRes = await runWorkCli(['ls'], deps)
    assert.equal(lsRes.exitCode, 0)
    assert.match(lsRes.stdout, /wrk_0001/)

    const hygieneRes = await runWorkCli(['hygiene'], deps)
    assert.equal(hygieneRes.exitCode, 0)
    assert.match(hygieneRes.stdout, /Hygiene pass complete/)

    const digestRes = await runWorkCli(['digest', '--json'], deps)
    assert.equal(digestRes.exitCode, 0)
    assert.equal(JSON.parse(digestRes.stdout).ok, true)

    // 10. Error handling returns exitCode 1 with structured error code
    const badRes = await runWorkCli(['add', 'run tests', '--json'], deps)
    assert.equal(badRes.exitCode, 1)
    const badJson = JSON.parse(badRes.stdout) as { ok: boolean; error: { code: string } }
    assert.equal(badJson.ok, false)
    assert.equal(badJson.error.code, 'ERR_FORK_NOT_ATOMIC_WORK')

    const unknownCmd = await runWorkCli(['nonexistent-cmd'], deps)
    assert.equal(unknownCmd.exitCode, 1)
    assert.match(unknownCmd.stderr, /ERR_INVALID_INPUT/)
  })

  it('validates CLI flags, -- terminator, --edge, numeric flags, and single-mutation update --status (P1 #3, #4, #5)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const deps = {
      dataDir,
      clock: createTestClock('2026-12-21T00:00:00.000Z'),
      idGen: createSequentialIdGen(),
    }

    // 1. `--` end-of-options terminator allows titles starting with `--`
    const dashTitleRes = await runWorkCli(
      ['add', '--json', '--', '--leading-dash-feature-work'],
      deps,
    )
    assert.equal(dashTitleRes.exitCode, 0)
    const dashWork = (
      JSON.parse(dashTitleRes.stdout) as { data: { work: { id: WorkId; title: string; revision: number } } }
    ).data.work
    assert.equal(dashWork.title, '--leading-dash-feature-work')
    assert.equal(dashWork.revision, 1)

    // 2. P1 #4: `update --status` with NO non-status fields increments revision by +1 (NOT +2)
    const statusOnlyRes = await runWorkCli(
      ['update', dashWork.id, '--status', 'ready', '--json'],
      deps,
    )
    assert.equal(statusOnlyRes.exitCode, 0)
    const afterStatus = (
      JSON.parse(statusOnlyRes.stdout) as { data: { work: { status: string; revision: number } } }
    ).data.work
    assert.equal(afterStatus.status, 'ready')
    assert.equal(afterStatus.revision, 2)

    // 3. Missing value on value-taking flag & swallowing `--json` MUST return exitCode 1
    const missingVal = await runWorkCli(['add', 'Valid title here', '--project'], deps)
    assert.equal(missingVal.exitCode, 1)
    assert.match(missingVal.stderr, /ERR_INVALID_INPUT/)

    const swallowedJson = await runWorkCli(['add', 'Valid title here', '--project', '--json'], deps)
    assert.equal(swallowedJson.exitCode, 1)
    const swallowedPayload = JSON.parse(swallowedJson.stdout) as { ok: boolean; error: { code: string } }
    assert.equal(swallowedPayload.ok, false)
    assert.equal(swallowedPayload.error.code, 'ERR_INVALID_INPUT')

    // 4. Invalid --limit and --priority MUST fail with exitCode 1
    for (const badLimit of ['-1', '0', '1.5', 'NaN', 'abc']) {
      const res = await runWorkCli(['ls', '--limit', badLimit, '--json'], deps)
      assert.equal(res.exitCode, 1, `Expected --limit ${badLimit} to fail`)
      assert.equal((JSON.parse(res.stdout) as { error: { code: string } }).error.code, 'ERR_INVALID_INPUT')
    }
    for (const badPriority of ['NaN', 'Infinity', 'abc']) {
      const res = await runWorkCli(
        ['update', dashWork.id, '--priority', badPriority, '--json'],
        deps,
      )
      assert.equal(res.exitCode, 1, `Expected --priority ${badPriority} to fail`)
      assert.equal((JSON.parse(res.stdout) as { error: { code: string } }).error.code, 'ERR_INVALID_INPUT')
    }

    // 5. P1 #3: `inherit --edge bogus` MUST fail with ERR_INVALID_INPUT instead of silent fallback
    const work2Res = await runWorkCli(['add', 'Second work for inherit edge test', '--json'], deps)
    const work2Id = (JSON.parse(work2Res.stdout) as { data: { work: { id: WorkId } } }).data.work.id
    const badEdgeRes = await runWorkCli(
      ['inherit', dashWork.id, work2Id, '--edge', 'bogus_edge', '--json'],
      deps,
    )
    assert.equal(badEdgeRes.exitCode, 1)
    assert.equal((JSON.parse(badEdgeRes.stdout) as { error: { code: string } }).error.code, 'ERR_INVALID_INPUT')
  })

  it('supports Scenario A (Learning FSRS) and Scenario B (GPUI->Electron heritage) end-to-end via CLI (P2)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const clock = createTestClock('2026-12-21T00:00:00.000Z')
    const idGen = createSequentialIdGen()
    const deps = { dataDir, clock, idGen }

    // --- Scenario A: Learning FSRS end-to-end via CLI ---
    const learnAdd = await runWorkCli(
      [
        'add',
        'Master Raft leader election proof',
        '--cadence',
        'decaying',
        '--status',
        'done',
        '--project',
        'learning',
        '--json',
      ],
      deps,
    )
    assert.equal(learnAdd.exitCode, 0)
    const learnId = (JSON.parse(learnAdd.stdout) as { data: { work: { id: WorkId } } }).data.work.id

    // Advance 3 days -> hygiene re-awakens -> ready shows it
    clock.advanceDays(3)
    const hyg1 = await runWorkCli(['hygiene', '--json'], deps)
    assert.equal(hyg1.exitCode, 0)
    assert.equal(
      (JSON.parse(hyg1.stdout) as { data: { cadences: { reawakenedWorks: unknown[] } } }).data
        .cadences.reawakenedWorks.length,
      1,
    )

    const readyCheck = await runWorkCli(['ready', '--project', 'learning', '--json'], deps)
    assert.equal(readyCheck.exitCode, 0)
    assert.equal(
      (JSON.parse(readyCheck.stdout) as { data: { frontier: Array<{ work: { id: WorkId } }> } })
        .data.frontier[0]?.work.id,
      learnId,
    )

    // Review via `metis work review <id> --rating good` -> returns to done, increases stabilityDays
    const reviewRes = await runWorkCli(['review', learnId, '--rating', 'good', '--json'], deps)
    assert.equal(reviewRes.exitCode, 0)
    const reviewed = (
      JSON.parse(reviewRes.stdout) as {
        data: { work: { status: string; cadenceState: { stabilityDays: number } } }
      }
    ).data.work
    assert.equal(reviewed.status, 'done')
    assert.equal(reviewed.cadenceState.stabilityDays, 2)

    // Immediate hygiene stays done (no infinite loop)
    const hyg2 = await runWorkCli(['hygiene', '--json'], deps)
    assert.equal(hyg2.exitCode, 0)
    assert.equal(
      (JSON.parse(hyg2.stdout) as { data: { cadences: { reawakenedWorks: unknown[] } } }).data
        .cadences.reawakenedWorks.length,
      0,
    )

    // --- Scenario B: GPUI -> Electron heritage end-to-end via CLI ---
    const gpuiAdd = await runWorkCli(
      [
        'add',
        'Metis Desktop GPUI Client',
        '--project',
        'desktop-gpui',
        '--spec',
        '3-layer Glass-Box desktop experience',
        '--acceptance',
        'Sub-50ms local card expand',
        '--status',
        'active',
        '--json',
      ],
      deps,
    )
    assert.equal(gpuiAdd.exitCode, 0)
    const gpuiId = (JSON.parse(gpuiAdd.stdout) as { data: { work: { id: WorkId } } }).data.work.id

    const decAdd = await runWorkCli(
      [
        'artifact',
        'add',
        gpuiId,
        '--kind',
        'decision',
        '--title',
        'Single METIS_HOME WAL root',
        '--body',
        'All persistent desktop state converges under METIS_HOME.',
        '--json',
      ],
      deps,
    )
    assert.equal(decAdd.exitCode, 0)

    const lessonAdd = await runWorkCli(
      [
        'artifact',
        'add',
        gpuiId,
        '--kind',
        'lesson',
        '--title',
        'NTFS junction safe deletion',
        '--body',
        'Always call rmdirSync before descending to avoid deleting junction targets.',
        '--json',
      ],
      deps,
    )
    assert.equal(lessonAdd.exitCode, 0)

    const diffAdd = await runWorkCli(
      [
        'artifact',
        'add',
        gpuiId,
        '--kind',
        'diff',
        '--title',
        'GPUI Cargo.toml diff',
        '--body',
        'diff --git a/Cargo.toml b/Cargo.toml',
        '--json',
      ],
      deps,
    )
    assert.equal(diffAdd.exitCode, 0)

    const compostRes = await runWorkCli(
      ['compost', gpuiId, '--reason', 'Pivoting desktop shell to Electron', '--json'],
      deps,
    )
    assert.equal(compostRes.exitCode, 0)

    const electronAdd = await runWorkCli(
      [
        'add',
        'Metis Desktop Electron Client',
        '--project',
        'desktop-electron',
        '--status',
        'ready',
        '--json',
      ],
      deps,
    )
    assert.equal(electronAdd.exitCode, 0)
    const electronId = (JSON.parse(electronAdd.stdout) as { data: { work: { id: WorkId } } }).data
      .work.id

    const inheritRes = await runWorkCli(['inherit', gpuiId, electronId, '--json'], deps)
    assert.equal(inheritRes.exitCode, 0)
    const inheritedData = (
      JSON.parse(inheritRes.stdout) as {
        data: { inheritedArtifacts: Array<{ kind: string; title: string }> }
      }
    ).data
    assert.equal(inheritedData.inheritedArtifacts.length, 2)
    assert.ok(inheritedData.inheritedArtifacts.every((a) => a.kind !== 'diff'))

    const showElectron = await runWorkCli(['show', electronId, '--json'], deps)
    assert.equal(showElectron.exitCode, 0)
    const shown = (
      JSON.parse(showElectron.stdout) as {
        data: { work: { livingSpec: string; acceptance: string[] }; artifacts: unknown[] }
      }
    ).data
    assert.equal(shown.work.livingSpec, '3-layer Glass-Box desktop experience')
    assert.deepEqual(shown.work.acceptance, ['Sub-50ms local card expand'])
    assert.equal(shown.artifacts.length, 2)

    const recallRes = await runWorkCli(
      ['recall', 'NTFS junction', '--work', electronId, '--json'],
      deps,
    )
    assert.equal(recallRes.exitCode, 0)
    const recalled = (
      JSON.parse(recallRes.stdout) as { data: { hits: Array<{ workId: WorkId; source: string }> } }
    ).data.hits
    assert.ok(recalled.some((h) => h.workId === electronId && h.source === 'artifact'))
  })
})
