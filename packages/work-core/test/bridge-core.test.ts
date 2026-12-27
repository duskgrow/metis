import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  BUILTIN_CAPABILITY_PACKS,
  METIS_SESSION_CHANNEL_ID,
  SCHEMA_VERSION,
  WorkKernelError,
  createWorkKernel,
  createWorkMcpServer,
  installCapabilityPack,
  isCoordinatorRun,
  listCapabilityPacks,
  resetInMemoryCapabilityPacks,
  uninstallCapabilityPack,
  type WorkId,
} from '../src/index.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

test('user-locked livingSpec rejects non-human and MCP overwrites with ERR_CONFLICT while allowing human edits and unlock', async (t) => {
  const cleanup = createLifoCleanup(t)
  const clock = createTestClock('2026-12-21T09:00:00.000Z')
  const kernel = createWorkKernel({
    dataDir: ':memory:',
    clock,
    idGen: createSequentialIdGen(),
  })
  cleanup.add(() => kernel.close())

  assert.equal(kernel.getSchemaVersion(), SCHEMA_VERSION)
  assert.equal(SCHEMA_VERSION, 4)

  const created = await kernel.createWork({
    title: 'Bridge architecture specification',
    livingSpec: 'Initial agent draft',
    projectKey: 'metis',
    status: 'active',
  })
  const workId = created.work.id

  // Human edits livingSpec and locks it via lockSpec: true
  clock.advanceMs(5_000)
  const locked = kernel.updateWork(workId, {
    livingSpec: 'Human canonical spec v1',
    lockSpec: true,
    mergeTraits: { workspaces: ['metis', 'hub'] },
    actor: 'human',
  })
  assert.equal(locked.livingSpec, 'Human canonical spec v1')
  assert.equal(locked.traits.specLockedByUser, true)
  assert.equal(locked.traits.specLockedAt, '2026-12-21T09:00:05.000Z')
  assert.deepEqual(locked.traits.workspaces, ['metis', 'hub'])

  // Direct non-human actor attempting to overwrite livingSpec -> ERR_CONFLICT
  assert.throws(
    () =>
      kernel.updateWork(
        workId,
        { livingSpec: 'Agent attempted rewrite' },
        'executor:dsh',
      ),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
  )

  // MCP work_mutate(update) attempting to overwrite livingSpec -> ERR_CONFLICT
  const mcp = createWorkMcpServer(kernel, { role: 'orchestrator', boundWorkId: workId })
  await assert.rejects(
    () =>
      mcp.callTool('work_mutate', {
        op: 'update',
        id: workId,
        data: { livingSpec: 'MCP rewrite attempt' },
      }),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
  )

  // Non-human actor attempting to unlock -> ERR_CONFLICT
  assert.throws(
    () =>
      kernel.updateWork(workId, {
        lockSpec: false,
        actor: 'mcp:worker',
      }),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
  )
  assert.throws(
    () =>
      kernel.updateWork(workId, {
        traits: { specLockedByUser: false },
        actor: 'mcp:worker',
      }),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
  )

  // Non-human actor updating non-spec fields succeeds and preserves lock + traits
  const summaryUpdated = kernel.updateWork(workId, {
    summary: 'Agent refined summary without touching spec',
    actor: 'mcp:worker',
  })
  assert.equal(summaryUpdated.summary, 'Agent refined summary without touching spec')
  assert.equal(summaryUpdated.livingSpec, 'Human canonical spec v1')
  assert.equal(summaryUpdated.traits.specLockedByUser, true)
  assert.deepEqual(summaryUpdated.traits.workspaces, ['metis', 'hub'])

  // Human can still edit locked livingSpec (refreshes specLockedAt)
  clock.advanceMs(10_000)
  const humanEdited = kernel.updateWork(workId, {
    livingSpec: 'Human canonical spec v2',
    actor: 'human:alice',
  })
  assert.equal(humanEdited.livingSpec, 'Human canonical spec v2')
  assert.equal(humanEdited.traits.specLockedByUser, true)
  assert.equal(humanEdited.traits.specLockedAt, '2026-12-21T09:00:15.000Z')

  // Human unlocks via traits.specLockedByUser: false -> agent can update livingSpec again
  const unlocked = kernel.updateWork(workId, {
    traits: { ...humanEdited.traits, specLockedByUser: false },
    actor: 'human',
  })
  assert.equal(unlocked.traits.specLockedByUser, false)
  assert.equal(unlocked.traits.specLockedAt, undefined)

  const agentUpdated = kernel.updateWork(workId, {
    livingSpec: 'Agent updated after human unlock',
    actor: 'mcp:worker',
  })
  assert.equal(agentUpdated.livingSpec, 'Agent updated after human unlock')
})

test('P1-1 & P2-4: MCP work_mutate(inherit) cannot overwrite human-locked empty livingSpec and non-humans cannot spoof specLockedByUser', async (t) => {
  const cleanup = createLifoCleanup(t)
  const clock = createTestClock('2026-12-21T09:30:00.000Z')
  const kernel = createWorkKernel({
    dataDir: ':memory:',
    clock,
    idGen: createSequentialIdGen(),
  })
  cleanup.add(() => kernel.close())

  // 1. Source work with non-empty livingSpec + heritage decision artifact
  const source = (
    await kernel.createWork({
      title: 'Legacy auth protocol',
      livingSpec: 'Legacy spec that must NOT overwrite locked empty target',
      acceptance: ['Verify legacy acceptance'],
      projectKey: 'metis',
      status: 'done',
      skipDedup: true,
    })
  ).work
  kernel.recordArtifact({
    workId: source.id,
    kind: 'decision',
    title: 'Keep stateless tokens',
    l1Summary: 'Prefer stateless tokens across hosts',
    content: 'Full ADR rationale',
  })

  // Target work with EMPTY livingSpec locked by human
  const target = (
    await kernel.createWork({
      title: 'Clean-slate auth redesign',
      livingSpec: '',
      projectKey: 'metis',
      status: 'active',
      skipDedup: true,
    })
  ).work
  const lockedEmpty = kernel.updateWork(target.id, {
    livingSpec: '',
    lockSpec: true,
    actor: 'human',
  })
  assert.equal(lockedEmpty.livingSpec, '')
  assert.equal(lockedEmpty.traits.specLockedByUser, true)

  // MCP orchestrator calls work_mutate(inherit) -> heritage artifact inherits, but locked empty livingSpec stays ''!
  const mcp = createWorkMcpServer(kernel, { role: 'orchestrator', boundWorkId: source.id })
  const inheritRes = (await mcp.callTool('work_mutate', {
    op: 'inherit',
    id: source.id,
    data: { toWorkId: target.id },
  })) as { inheritedArtifacts: readonly unknown[] }
  assert.equal(inheritRes.inheritedArtifacts.length, 1)

  const targetAfterMcpInherit = kernel.requireWork(target.id)
  assert.equal(
    targetAfterMcpInherit.livingSpec,
    '',
    'MCP work_mutate(inherit) must NOT overwrite a human-locked empty livingSpec',
  )
  assert.equal(targetAfterMcpInherit.traits.specLockedByUser, true)
  assert.deepEqual(targetAfterMcpInherit.traits.inheritedFrom, [source.id])

  // Direct human inheritHeritage IS still allowed to populate an empty locked spec
  const targetForHuman = (
    await kernel.createWork({
      title: 'Human-inherited redesign',
      livingSpec: '',
      projectKey: 'metis',
      status: 'active',
      skipDedup: true,
    })
  ).work
  kernel.updateWork(targetForHuman.id, { livingSpec: '', lockSpec: true, actor: 'human' })
  kernel.inheritHeritage(source.id, targetForHuman.id, { actor: 'human' })
  assert.equal(
    kernel.requireWork(targetForHuman.id).livingSpec,
    'Legacy spec that must NOT overwrite locked empty target',
  )

  // 2. P2-4: Non-human callers CANNOT spoof specLockedByUser = true or pass lockSpec
  const unlockedWork = (
    await kernel.createWork({
      title: 'Unlocked agent draft work',
      livingSpec: 'Agent draft v1',
      projectKey: 'metis',
      status: 'active',
      skipDedup: true,
    })
  ).work

  assert.throws(
    () =>
      kernel.updateWork(unlockedWork.id, {
        traits: { specLockedByUser: true },
        actor: 'mcp:worker',
      }),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
  )
  assert.throws(
    () =>
      kernel.updateWork(unlockedWork.id, {
        mergeTraits: { specLockedByUser: true },
        actor: 'executor:dsh',
      }),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
  )
  assert.throws(
    () =>
      kernel.updateWork(unlockedWork.id, {
        lockSpec: true,
        actor: 'mcp:worker',
      }),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
  )
  assert.throws(
    () =>
      kernel.updateWork(unlockedWork.id, {
        lockSpec: false,
        actor: 'mcp:worker',
      }),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
  )

  const stillUnlocked = kernel.requireWork(unlockedWork.id)
  assert.notEqual(stillUnlocked.traits.specLockedByUser, true)
})

test('P1-5: SQL-level coordinator run exclusion keeps real active runs visible in listRuns and MCP work_query(status) even with 65 newer coordinator scopes', async (t) => {
  const cleanup = createLifoCleanup(t)
  const clock = createTestClock('2026-12-21T11:30:00.000Z')
  const kernel = createWorkKernel({
    dataDir: ':memory:',
    clock,
    idGen: createSequentialIdGen(),
  })
  cleanup.add(() => kernel.close())

  const activeWork = (
    await kernel.createWork({
      title: 'Long-running worker task',
      projectKey: 'metis',
      status: 'active',
      skipDedup: true,
    })
  ).work

  // Create real active execute run FIRST (older started_at than the 65 coordinator scopes)
  const realRun = kernel.startRun({
    workId: activeWork.id,
    kind: 'execute',
    executorId: 'dsh',
    status: 'running',
    summary: 'Executing core task',
  })

  // Create 65 newer coordinator sessions (> old LIMIT 60 and > MCP LIMIT 20)
  for (let i = 1; i <= 65; i += 1) {
    clock.advanceMs(1_000)
    kernel.setCoordinatorSession(`workspace:scope-${String(i).padStart(2, '0')}`, `sess_coord_${i}`)
  }

  assert.equal(kernel.listCoordinatorSessions().length, 65)

  // Default listRuns excludes coordinator router runs inside SQL BEFORE LIMIT
  const listedActive = kernel.listRuns({
    statuses: ['queued', 'running', 'paused', 'parked'],
    limit: 30,
  })
  assert.equal(listedActive.length, 1)
  assert.equal(listedActive[0]?.id, realRun.id)
  assert.equal(listedActive.some((r) => isCoordinatorRun(r)), false)

  // MCP work_query(status) returns the real execute run and 0 coordinator runs
  const mcp = createWorkMcpServer(kernel, { role: 'worker' })
  const statusRes = (await mcp.callTool('work_query', { op: 'status' })) as {
    readonly activeRuns: readonly { readonly id: string; readonly kind: string; readonly workId: string | null }[]
  }
  assert.equal(statusRes.activeRuns.length, 1)
  assert.equal(statusRes.activeRuns[0]?.id, realRun.id)
  assert.equal(
    statusRes.activeRuns.some((r) => r.kind === 'router' && r.workId === null),
    false,
  )
})

test('session binding helpers bind, re-bind, unbind, and auto-clean on compost using subscriptions table', async (t) => {
  const cleanup = createLifoCleanup(t)
  const clock = createTestClock('2026-12-21T10:00:00.000Z')
  const kernel = createWorkKernel({
    dataDir: ':memory:',
    clock,
    idGen: createSequentialIdGen(),
  })
  cleanup.add(() => kernel.close())

  const w1 = (await kernel.createWork({ title: 'Work Alpha', status: 'active' })).work
  const w2 = (await kernel.createWork({ title: 'Work Beta', status: 'active' })).work

  // Missing workId throws ERR_NOT_FOUND
  assert.throws(
    () => kernel.bindSessionToWork('sess_1', 'wrk_missing' as WorkId),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_NOT_FOUND',
  )

  // Empty sessionId throws ERR_INVALID_INPUT
  assert.throws(
    () => kernel.bindSessionToWork('   ', w1.id),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
  )

  // Bind sess_1 and sess_2 to w1
  const b1 = kernel.bindSessionToWork('sess_1', w1.id)
  assert.equal(b1.sessionId, 'sess_1')
  assert.equal(b1.workId, w1.id)
  assert.equal(b1.mode, 'direct')
  assert.equal(b1.updatedAt, '2026-12-21T10:00:00.000Z')

  clock.advanceMs(1_000)
  kernel.bindSessionToWork('sess_2', w1.id)

  assert.deepEqual(kernel.getWorkSessions(w1.id).sort(), ['sess_1', 'sess_2'])
  assert.equal(kernel.listSessionBindings().length, 2)

  // Verify stored in existing subscriptions table with channel_id = 'metis_session'
  const rawSub = kernel.getSubscription(METIS_SESSION_CHANNEL_ID, 'sess_1')
  assert.ok(rawSub)
  assert.equal(rawSub.workId, w1.id)
  assert.equal(rawSub.active, true)

  // Re-bind sess_1 to w2 moves prior binding cleanly
  clock.advanceMs(1_000)
  const moved = kernel.bindSessionToWork('sess_1', w2.id)
  assert.equal(moved.workId, w2.id)
  assert.deepEqual(kernel.getWorkSessions(w1.id), ['sess_2'])
  assert.deepEqual(kernel.getWorkSessions(w2.id), ['sess_1'])
  assert.equal(kernel.listSessionBindings().length, 2)

  // Unbind sess_1 deactivates cleanly
  assert.equal(kernel.unbindSessionFromWork('sess_1'), true)
  assert.equal(kernel.unbindSessionFromWork('sess_1'), false)
  assert.deepEqual(kernel.getWorkSessions(w2.id), [])
  assert.deepEqual(kernel.getWorkSessions(w1.id), ['sess_2'])

  // Composting w1 automatically deactivates remaining bound session sess_2
  kernel.compostWork(w1.id, { reason: 'No longer needed' })
  assert.deepEqual(kernel.getWorkSessions(w1.id), [])
  assert.deepEqual(kernel.listSessionBindings(), [])
})

test('coordinator session helpers persist in runs(kind=router, status=parked) and rotate cleanly', (t) => {
  const cleanup = createLifoCleanup(t)
  const clock = createTestClock('2026-12-21T11:00:00.000Z')
  const kernel = createWorkKernel({
    dataDir: ':memory:',
    clock,
    idGen: createSequentialIdGen(),
  })
  cleanup.add(() => kernel.close())

  assert.equal(kernel.getCoordinatorSession('global'), null)
  assert.throws(
    () => kernel.setCoordinatorSession('invalid_scope', 'sess_g1'),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
  )
  assert.throws(
    () => kernel.setCoordinatorSession('workspace:   ', 'sess_g1'),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
  )

  const g1 = kernel.setCoordinatorSession('global', 'sess_global_1')
  assert.equal(g1.scopeKey, 'global')
  assert.equal(g1.sessionId, 'sess_global_1')
  assert.equal(g1.previousSessionId, null)
  assert.equal(g1.rotated, false)

  // Idempotent repeat without rotate keeps same run
  const g1Again = kernel.setCoordinatorSession('global', 'sess_global_1')
  assert.equal(g1Again.runId, g1.runId)
  assert.equal(g1Again.rotated, false)

  // Workspace-scoped coordinator
  clock.advanceMs(2_000)
  const ws1 = kernel.setCoordinatorSession('workspace:metis', 'sess_ws_1')
  assert.equal(ws1.scopeKey, 'workspace:metis')
  assert.equal(ws1.sessionId, 'sess_ws_1')

  // Rotate global coordinator to sess_global_2
  clock.advanceMs(3_000)
  const g2 = kernel.setCoordinatorSession('global', 'sess_global_2', { rotate: true })
  assert.equal(g2.sessionId, 'sess_global_2')
  assert.equal(g2.previousSessionId, 'sess_global_1')
  assert.equal(g2.rotated, true)
  assert.notEqual(g2.runId, g1.runId)

  // Old run is marked rotated with endedAt, new run is parked router run with workId = null
  const oldRun = kernel.getRun(g1.runId)
  assert.ok(oldRun)
  assert.equal(oldRun.status, 'rotated')
  assert.equal(oldRun.endedAt, '2026-12-21T11:00:05.000Z')
  assert.equal(isCoordinatorRun(oldRun), true)

  const activeRun = kernel.getRun(g2.runId)
  assert.ok(activeRun)
  assert.equal(activeRun.kind, 'router')
  assert.equal(activeRun.workId, null)
  assert.equal(activeRun.executorId, 'global')
  assert.equal(activeRun.status, 'parked')
  assert.equal(activeRun.summary, 'sess_global_2')
  assert.equal(isCoordinatorRun(activeRun), true)

  assert.equal(kernel.getCoordinatorSession('global')?.sessionId, 'sess_global_2')
  assert.equal(kernel.getCoordinatorSession('workspace:metis')?.sessionId, 'sess_ws_1')

  const all = kernel.listCoordinatorSessions()
  assert.equal(all.length, 2)
  assert.deepEqual(
    Object.fromEntries(all.map((item) => [item.scopeKey, item.sessionId])),
    { global: 'sess_global_2', 'workspace:metis': 'sess_ws_1' },
  )
})

test('capability pack registry persists atomically to packs.json, validates allowlist, and isolates :memory: kernels', (t) => {
  const cleanup = createLifoCleanup(t)
  const dataDir = createTempDir(cleanup, 'metis-packs-test-')
  const clock = createTestClock('2026-12-21T12:00:00.000Z')

  assert.deepEqual(
    BUILTIN_CAPABILITY_PACKS.map((p) => p.id),
    ['code_workspace', 'spaced_review', 'recurring_habits'],
  )

  // Reading defaults does not eagerly create packs.json
  const initial = listCapabilityPacks(dataDir)
  assert.equal(existsSync(join(dataDir, 'packs.json')), false)
  assert.equal(initial.find((p) => p.id === 'code_workspace')?.installed, true)
  assert.equal(initial.find((p) => p.id === 'spaced_review')?.installed, false)
  assert.equal(initial.find((p) => p.id === 'recurring_habits')?.installed, false)
  assert.deepEqual(initial.find((p) => p.id === 'code_workspace')?.slots, [
    'inspector.files',
    'inspector.diff',
    'dock.terminal',
    'work.workspace_mount',
  ])

  // Install spaced_review -> atomic write to packs.json
  const afterInstall = installCapabilityPack(dataDir, 'spaced_review', { clock })
  assert.equal(existsSync(join(dataDir, 'packs.json')), true)
  assert.equal(afterInstall.find((p) => p.id === 'spaced_review')?.installed, true)
  assert.equal(afterInstall.find((p) => p.id === 'code_workspace')?.installed, true)

  const diskJson = JSON.parse(readFileSync(join(dataDir, 'packs.json'), 'utf8')) as {
    version: number
    installed: string[]
    updatedAt: string
  }
  assert.equal(diskJson.version, 1)
  assert.deepEqual(diskJson.installed, ['code_workspace', 'spaced_review'])
  assert.equal(diskJson.updatedAt, '2026-12-21T12:00:00.000Z')

  // Uninstall code_workspace -> persisted cleanly
  clock.advanceMs(5_000)
  const afterUninstall = uninstallCapabilityPack(dataDir, 'code_workspace', { clock })
  assert.equal(afterUninstall.find((p) => p.id === 'code_workspace')?.installed, false)
  assert.equal(afterUninstall.find((p) => p.id === 'spaced_review')?.installed, true)

  // Strict allowlist validation rejects unknown pack IDs
  assert.throws(
    () => installCapabilityPack(dataDir, 'unknown_pack', { clock }),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
  )
  assert.throws(
    () => uninstallCapabilityPack(dataDir, '../evil', { clock }),
    (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
  )

  // Corrupt packs.json falls back cleanly to defaults without throwing
  writeFileSync(join(dataDir, 'packs.json'), '{not valid json', 'utf8')
  const recovered = listCapabilityPacks(dataDir)
  assert.equal(recovered.find((p) => p.id === 'code_workspace')?.installed, true)
  assert.equal(recovered.find((p) => p.id === 'spaced_review')?.installed, false)

  // In-memory standalone & per-kernel isolation
  resetInMemoryCapabilityPacks(':memory:')
  cleanup.add(() => resetInMemoryCapabilityPacks(':memory:'))
  installCapabilityPack(':memory:', 'recurring_habits', { clock })
  assert.equal(
    listCapabilityPacks(':memory:').find((p) => p.id === 'recurring_habits')?.installed,
    true,
  )

  const k1 = createWorkKernel({ dataDir: ':memory:', clock })
  const k2 = createWorkKernel({ dataDir: ':memory:', clock })
  cleanup.add(() => k1.close())
  cleanup.add(() => k2.close())
  k1.installCapabilityPack('spaced_review')
  assert.equal(k1.listCapabilityPacks().find((p) => p.id === 'spaced_review')?.installed, true)
  assert.equal(k2.listCapabilityPacks().find((p) => p.id === 'spaced_review')?.installed, false)
})
