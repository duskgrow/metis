import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import {
  createWorkKernel,
  createWorkMcpServer,
  deriveWorkLiveExecution,
  detectOversizedCardSignals,
  FolderWorkspaceDriver,
  getWorkMcpToolsByteSize,
  GitMountDriver,
  NullWorkspaceDriver,
  SCHEMA_V1_SQL,
  SCHEMA_V3_SQL,
  SCHEMA_VERSION,
  validateDecompositionProposal,
  WorkKernelError,
  type ExecutionLease,
  type LeaseId,
  type ProcessRunner,
} from '../src/index.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

describe('Work OS v2 M1: Schema v4, ExecutionLeases, Binary CAS, Bidirectional Guards, Cards & MCP Signals', () => {
  it('migrates a real v3 DB to v4 while preserving artifacts + FTS5 trigram search and enabling review/media kinds', (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const dbPath = join(dataDir, 'ledger.sqlite')

    // 1. Seed a genuine Schema v3 database with works, runs, edges, and indexed artifacts
    const v3 = new DatabaseSync(dbPath)
    v3.exec('PRAGMA foreign_keys = ON;')
    v3.exec('PRAGMA journal_mode = WAL;')
    v3.exec(SCHEMA_V1_SQL)
    v3.exec(SCHEMA_V3_SQL)
    v3.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (1, ?)').run(
      '2026-12-01T00:00:00.000Z',
    )
    v3.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (3, ?)').run(
      '2026-12-15T00:00:00.000Z',
    )
    v3.prepare(
      `INSERT INTO works (id, title, summary, living_spec, status, created_at, updated_at)
       VALUES ('wrk_v3_keep', 'Legacy v3 orchestration task', 'Survives v3->v4', 'Spec text', 'active', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')`,
    ).run()
    v3.prepare(
      `INSERT INTO runs (id, work_id, kind, executor_id, status, summary, started_at)
       VALUES ('run_v3_keep', 'wrk_v3_keep', 'execute', 'dsh', 'completed', 'Done in v3', '2026-12-15T01:00:00.000Z')`,
    ).run()
    v3.prepare(
      `INSERT INTO artifacts (id, work_id, run_id, kind, title, content_hash, l1_summary, l2_detail_json, created_at)
       VALUES ('art_v3_keep', 'wrk_v3_keep', 'run_v3_keep', 'spec', 'Pre-migration Nebula Spec', '${'b'.repeat(64)}', 'Nebula consensus blueprint', '{"version":3}', '2026-12-15T01:05:00.000Z')`,
    ).run()
    // Verify v3 DB rejects 'review' kind before migration
    assert.throws(() => {
      v3.prepare(
        `INSERT INTO artifacts (id, work_id, kind, title, content_hash, created_at)
         VALUES ('art_bad', 'wrk_v3_keep', 'review', 'Rejected in v3', '${'c'.repeat(64)}', '2026-12-15T01:06:00.000Z')`,
      ).run()
    }, /CHECK constraint failed/i)
    v3.close()

    // 2. Open with WorkKernel -> atomic v3 -> v4 upgrade
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock('2026-12-27T00:00:00.000Z'),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    assert.equal(SCHEMA_VERSION, 5)
    assert.equal(kernel.getSchemaVersion(), 5)
    const versions = kernel.store
      .all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version ASC')
      .map((r) => Number(r.version))
    assert.deepEqual(versions, [1, 3, 4, 5])

    // 3. Pre-migration rows survived intact with safe defaults for new v4 columns
    const work = kernel.getWork('wrk_v3_keep')
    assert.ok(work)
    assert.deepEqual(work.expectedOutputs, [])
    assert.equal(work.sizingTier, null)

    const run = kernel.getRun('run_v3_keep')
    assert.ok(run)
    assert.equal(run.leaseId, null)
    assert.equal(run.stopReason, null)
    assert.equal(run.stage, null)

    const preArt = kernel.getArtifact('art_v3_keep')
    assert.ok(preArt)
    assert.equal(preArt.title, 'Pre-migration Nebula Spec')
    assert.equal(preArt.stage, null)
    assert.equal(preArt.mimeType, null)

    // 4. FTS5 trigram index was rebuilt and finds pre-migration artifact cleanly!
    const ftsBefore = kernel.repo.searchArtifacts('Nebula consensus')
    assert.equal(ftsBefore.length, 1)
    assert.equal(ftsBefore[0]?.artifact.id, 'art_v3_keep')
    assert.equal(ftsBefore[0]?.matchedVia, 'fts5')

    // 5. New v4 artifact kinds ('review' and 'media') and additive metadata work + index in FTS5
    const reviewArt = kernel.recordArtifact({
      workId: 'wrk_v3_keep',
      runId: 'run_v3_keep',
      kind: 'review',
      title: 'Adversarial Quorum Review Report',
      l1Summary: 'Quorum review passed with 0 blockers',
      content: '# Review\nAll invariants hold.',
      stage: 'review',
      originRoleId: 'reviewer',
      mimeType: 'text/markdown',
      sourceRef: 'session:sess_rev_1',
    })
    assert.equal(reviewArt.kind, 'review')
    assert.equal(reviewArt.stage, 'review')
    assert.equal(reviewArt.originRoleId, 'reviewer')
    assert.equal(reviewArt.mimeType, 'text/markdown')
    assert.equal(reviewArt.encoding, 'utf8')
    assert.equal(reviewArt.sourceRef, 'session:sess_rev_1')
    assert.ok((reviewArt.byteLength ?? 0) > 0)

    const ftsAfter = kernel.repo.searchArtifacts('Quorum review')
    assert.equal(ftsAfter.length, 1)
    assert.equal(ftsAfter[0]?.artifact.id, reviewArt.id)
    assert.equal(ftsAfter[0]?.matchedVia, 'fts5')
  })

  it('stores and reads binary PNG payloads byte-for-byte via readCasBlobBinary without UTF-8 corruption', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock('2026-12-27T01:00:00.000Z'),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const work = (await kernel.createWork({ title: 'Multimodal PNG screenshot artifact' })).work
    // Real PNG signature + non-UTF-8 arbitrary bytes (0xff, 0xfe, 0x80, 0x00)
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0xff, 0xfe, 0x80, 0x99, 0x00, 0xab, 0xcd, 0xef,
    ])

    const mediaArt = kernel.recordArtifact({
      workId: work.id,
      kind: 'media',
      title: 'Desktop dark mode verification screenshot',
      content: pngBytes,
      l1Summary: 'Verified dark mode layout at 1280x800',
      stage: 'review',
      originRoleId: 'worker',
      mimeType: 'image/png',
      sourceRef: 'file://artifacts/dark.png',
    })
    assert.equal(mediaArt.kind, 'media')
    assert.equal(mediaArt.mimeType, 'image/png')
    assert.equal(mediaArt.byteLength, pngBytes.byteLength)
    assert.equal(mediaArt.encoding, 'binary')

    // Full binary read matches exact byte sequence
    const fullBin = kernel.readArtifactBinary(mediaArt.id)
    assert.ok(fullBin)
    assert.equal(fullBin.truncated, false)
    assert.equal(fullBin.byteLength, pngBytes.byteLength)
    assert.deepEqual(fullBin.bytes, pngBytes)

    // Byte-capped binary read returns exact prefix + total original byteLength
    const slicedBin = kernel.store.readCasBlobBinary(mediaArt.contentHash, { maxBytes: 8 })
    assert.ok(slicedBin)
    assert.equal(slicedBin.truncated, true)
    assert.equal(slicedBin.byteLength, pngBytes.byteLength)
    assert.deepEqual(slicedBin.bytes, pngBytes.subarray(0, 8))

    // In-memory store also isolates returned Uint8Array copies from mutation
    const memKernel = createWorkKernel({
      dataDir: ':memory:',
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => memKernel.close())
    const memWork = (await memKernel.createWork({ title: 'In-memory binary isolation' })).work
    const memArt = memKernel.recordArtifact({
      workId: memWork.id,
      kind: 'media',
      title: 'In-memory PNG',
      content: pngBytes,
      mimeType: 'image/png',
    })
    const copy1 = memKernel.readArtifactBinary(memArt.id)!
    copy1.bytes[0] = 0x00
    const copy2 = memKernel.readArtifactBinary(memArt.id)!
    assert.equal(copy2.bytes[0], 0x89)
  })

  it('supports ExecutionLease CRUD (1:N), WorkspacePort capabilities, and VCS-agnostic GitLeaseHooks', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const folderDir = createTempDir(cleanup, 'metis-m1-folder-')
    const gitDir = createTempDir(cleanup, 'metis-m1-git-')
    const clock = createTestClock('2026-12-27T02:00:00.000Z')
    const idGen = createSequentialIdGen()

    mkdirSync(join(gitDir, '.git', 'refs', 'heads'), { recursive: true })
    writeFileSync(join(gitDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    writeFileSync(
      join(gitDir, '.git', 'refs', 'heads', 'main'),
      '1111111111111111111111111111111111111111\n',
      'utf8',
    )

    const mockRunner: ProcessRunner = {
      async exec(bin, args) {
        if (bin === 'git' && args.includes('--abbrev-ref')) {
          return { exitCode: 0, stdout: 'main\n', stderr: '' }
        }
        if (bin === 'git' && args.includes('HEAD')) {
          return { exitCode: 0, stdout: '1111111111111111111111111111111111111111\n', stderr: '' }
        }
        return { exitCode: 1, stdout: '', stderr: 'unsupported' }
      },
    }

    const releasedLeaseIds: LeaseId[] = []
    const gitWithHooks = new GitMountDriver({
      clock,
      idGen,
      runner: mockRunner,
      leaseHooks: {
        async acquireLease(opts): Promise<ExecutionLease> {
          return {
            id: idGen.next('lse') as LeaseId,
            mountId: opts.mountId,
            workId: opts.workId,
            runId: opts.runId ?? null,
            checkoutPath: join(gitDir, '.worktrees', opts.workId),
            isolationKind: 'git_worktree',
            access: opts.access ?? 'read_write',
            status: 'active',
            baseRef: opts.baseRef ?? 'main',
            refName: opts.refName ?? `work/${opts.workId}`,
            metadata: { hookManaged: true },
            createdAt: clock.nowIso(),
            releasedAt: null,
          }
        },
        async releaseLease(lease) {
          releasedLeaseIds.push(lease.id)
        },
      },
    })

    // 1. Capabilities across Null / Folder / Git drivers
    const nullDriver = new NullWorkspaceDriver({ clock, idGen })
    const folderDriver = new FolderWorkspaceDriver({ clock, idGen })
    assert.equal(nullDriver.getCapabilities('').supportsIsolatedCheckout, false)
    assert.equal(nullDriver.getCapabilities('').isolationKind, 'none')
    assert.equal(folderDriver.getCapabilities(folderDir).supportsIsolatedCheckout, false)
    assert.equal(folderDriver.getCapabilities(folderDir).isolationKind, 'none')
    assert.equal(gitWithHooks.getCapabilities(gitDir).supportsIsolatedCheckout, true)
    assert.equal(gitWithHooks.getCapabilities(gitDir).isolationKind, 'git_worktree')

    // Folder driver rejects isolated checkout lease requests cleanly
    await assert.rejects(
      () =>
        folderDriver.acquireLease({
          mountId: 'mnt_1',
          rootPath: folderDir,
          workId: 'wrk_1',
          isolation: 'isolated',
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_OP_UNSUPPORTED',
    )

    // 2. Kernel ExecutionLease CRUD + 1:N write/read leases on same mount
    const kernel = createWorkKernel({
      dataDir,
      clock,
      idGen,
      runner: mockRunner,
      workspaceDrivers: { git: gitWithHooks },
    })
    cleanup.add(() => kernel.close())

    const caps = await kernel.getWorkspaceCapabilities('git', gitDir)
    assert.equal(caps.supportsIsolatedCheckout, true)
    assert.equal(caps.isolationKind, 'git_worktree')

    const work = (
      await kernel.createWork({
        title: 'Implement VCS-agnostic execution leases',
        expectedOutputs: [{ kind: 'code_change', title: 'Lease CRUD', path: 'src/ledger/repo.ts' }],
        sizingTier: 'atomic',
        status: 'active',
      })
    ).work
    assert.equal(work.sizingTier, 'atomic')
    assert.equal(work.expectedOutputs.length, 1)
    assert.equal(work.expectedOutputs[0]?.title, 'Lease CRUD')

    const mounted = await kernel.mountWorkspace(work.id, { driver: 'git', rootPath: gitDir })
    const run = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'worker-1',
      status: 'running',
      stage: 'active',
    })

    const acquiredFromDriver = await gitWithHooks.acquireLease({
      mountId: mounted.mount.id,
      rootPath: mounted.mount.rootPath,
      workId: work.id,
      runId: run.id,
      isolation: 'isolated',
    })
    assert.equal(acquiredFromDriver.isolationKind, 'git_worktree')

    const writeLease = kernel.createLease({
      mountId: mounted.mount.id,
      workId: work.id,
      runId: run.id,
      checkoutPath: acquiredFromDriver.checkoutPath,
      isolationKind: 'git_worktree',
      access: 'read_write',
      baseRef: 'main',
      refName: `work/${work.id}`,
      metadata: { branchCreated: true },
    })
    const readLease = kernel.createLease({
      mountId: mounted.mount.id,
      workId: work.id,
      checkoutPath: mounted.mount.rootPath,
      isolationKind: 'none',
      access: 'read_only',
    })

    const updatedRun = kernel.updateRun(run.id, {
      leaseId: writeLease.id,
      stopReason: 'ready_for_review',
      stage: 'review',
    })
    assert.equal(updatedRun.leaseId, writeLease.id)
    assert.equal(updatedRun.stopReason, 'ready_for_review')
    assert.equal(updatedRun.stage, 'review')

    assert.equal(kernel.findActiveWriteLeaseForWork(work.id)?.id, writeLease.id)
    assert.equal(kernel.listLeases({ workId: work.id, status: 'active' }).length, 2)
    assert.equal(kernel.listLeases({ mountId: mounted.mount.id, access: 'read_only' }).length, 1)

    // Mark readLease orphaned
    const orphaned = kernel.markLeaseOrphaned(readLease.id, { reason: 'checkout missing on disk' })
    assert.equal(orphaned.status, 'orphaned')
    assert.equal(orphaned.metadata.orphanReason, 'checkout missing on disk')

    // Release writeLease -> clears active write lease lookup and delegates driver hook
    clock.advanceMs(5_000)
    const released = kernel.releaseLease(writeLease.id, { metadata: { pruned: true } })
    await gitWithHooks.releaseLease(released)
    assert.equal(released.status, 'released')
    assert.equal(released.releasedAt, '2026-12-27T02:00:05.000Z')
    assert.equal(released.metadata.pruned, true)
    assert.equal(kernel.findActiveWriteLeaseForWork(work.id), null)
    assert.deepEqual(releasedLeaseIds, [writeLease.id])
  })

  it('enforces non-human maxAutoDepth=1 & maxAutoChildrenPerParent=5, bidirectional decomposition validator, and fast-track child creation', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const root = (await kernel.createWork({ title: 'Work OS v2 Redesign Initiative' })).work

    // 1. Non-human actor can create depth 1 child, but depth 2 is blocked by maxAutoDepth = 1
    const agentL1 = (
      await kernel.createWork({
        title: 'Milestone 1 Kernel Schema Migration',
        parentId: root.id,
        actor: 'agent:planner',
        skipDedup: true,
      })
    ).work

    await assert.rejects(
      () =>
        kernel.createWork({
          title: 'Nested sub-milestone blocked for agent',
          parentId: agentL1.id,
          actor: 'agent:planner',
          skipDedup: true,
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_MAX_DEPTH',
    )

    // Human can still create depth 2 & depth 3 (maxDepth = 3 preserved!)
    const humanL2 = (
      await kernel.createWork({
        title: 'Human approved depth 2 work',
        parentId: agentL1.id,
        actor: 'human',
        skipDedup: true,
      })
    ).work
    const humanL3 = (
      await kernel.createWork({
        title: 'Human approved depth 3 work',
        parentId: humanL2.id,
        actor: 'human',
        skipDedup: true,
      })
    ).work
    assert.equal(kernel.repo.getDepth(humanL3.id), 3)

    // 2. Non-human maxAutoChildrenPerParent = 5 (5 allowed, 6th rejected; human can still add 6th)
    const autoHub = (await kernel.createWork({ title: 'Agent Fan-out Parent Hub' })).work
    for (let i = 1; i <= 5; i += 1) {
      await kernel.createWork({
        title: `Auto child deliverable ${i}`,
        parentId: autoHub.id,
        actor: 'agent:planner',
        skipDedup: true,
      })
    }
    await assert.rejects(
      () =>
        kernel.createWork({
          title: 'Sixth auto child exceeds maxAutoChildrenPerParent',
          parentId: autoHub.id,
          actor: 'agent:planner',
          skipDedup: true,
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORK_MAX_CHILDREN',
    )
    const humanSixth = await kernel.createWork({
      title: 'Human sixth child within maxActiveChildren=8',
      parentId: autoHub.id,
      actor: 'human',
      skipDedup: true,
    })
    assert.equal(humanSixth.outcome, 'created')

    // 3. Bidirectional validateDecompositionProposal
    const planParent = (await kernel.createWork({ title: 'Deliver Macro/Micro Workbench' })).work

    // Rejects micro-action, missing boundaryReason, missing expectedOutputs, and cycles
    const badProposal = validateDecompositionProposal(kernel.repo, {
      parentId: planParent.id,
      actor: 'agent:planner',
      children: [
        {
          tempId: 'a',
          title: 'run tests',
          dependsOn: ['b'],
        },
        {
          tempId: 'b',
          title: 'Build schema migration layer',
          boundaryReason: 'invalid_reason',
          dependsOn: ['a'],
        },
      ],
    })
    assert.equal(badProposal.valid, false)
    const badCodes = new Set(badProposal.errors.map((e) => e.code))
    assert.ok(badCodes.has('ERR_FORK_NOT_ATOMIC_WORK'))
    assert.ok(badCodes.has('ERR_DECOMP_MISSING_BOUNDARY_REASON'))
    assert.ok(badCodes.has('ERR_DECOMP_MISSING_EXPECTED_OUTPUTS'))
    assert.ok(badCodes.has('ERR_DECOMP_CYCLE'))

    // Valid proposal with oversized single-card signals emits WARN_OVERSIZED_SINGLE_CARD
    const oversizedSignals = detectOversizedCardSignals({
      crossesSubsystems: true,
      parallelizableSlices: 3,
      estimatedFiles: 15,
    })
    assert.deepEqual(oversizedSignals, [
      'crosses_subsystems',
      'parallelizable_slices',
      'estimated_files_exceeded',
    ])

    const goodWithWarning = kernel.validateDecompositionProposal({
      parentId: planParent.id,
      actor: 'agent:planner',
      children: [
        {
          tempId: 'slice-1',
          title: 'Implement schema v4 ledger and execution leases',
          boundaryReason: 'independent_deliverable',
          expectedOutputs: [{ kind: 'code_change', title: 'Schema v4 migration + tests' }],
          crossesSubsystems: true,
          parallelizableSlices: 2,
          estimatedFiles: 12,
        },
      ],
    })
    assert.equal(goodWithWarning.valid, true)
    assert.equal(goodWithWarning.warnings.length, 1)
    assert.equal(goodWithWarning.warnings[0]?.code, 'WARN_OVERSIZED_SINGLE_CARD')
    assert.equal(goodWithWarning.oversizedSignals.length, 3)

    // 4. Fast-track child creation (skipShaping: true -> 'ready' when unblocked, 'blocked' when blockedByIds active)
    const fastReady = (
      await kernel.createWork({
        title: 'Fast-tracked ready slice',
        parentId: planParent.id,
        skipShaping: true,
        edgeSource: 'planner',
        skipDedup: true,
      })
    ).work
    assert.equal(fastReady.status, 'ready')

    const fastBlocked = (
      await kernel.createWork({
        title: 'Fast-tracked dependent slice',
        parentId: planParent.id,
        blockedByIds: [fastReady.id],
        skipShaping: true,
        edgeSource: 'planner',
        skipDedup: true,
      })
    ).work
    assert.equal(fastBlocked.status, 'blocked')
    const depEdges = kernel.listEdges(fastBlocked.id, { direction: 'in', kind: 'blocks' })
    assert.equal(depEdges.length, 1)
    assert.equal(depEdges[0]?.fromId, fastReady.id)
    assert.equal(depEdges[0]?.source, 'planner')
  })

  it('migrates active downstream blocks edges on supersedeWork while skipping terminal, duplicate, and cyclic targets', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const oldWork = (await kernel.createWork({ title: 'Old Auth Service v1', status: 'active' })).work
    const newWork = (await kernel.createWork({ title: 'New Auth Service v2', status: 'ready' })).work
    const activeTarget = (await kernel.createWork({ title: 'Downstream Billing Integration', status: 'ready' })).work
    const dupTarget = (await kernel.createWork({ title: 'Downstream Already Blocked By New', status: 'ready' })).work
    const cyclicTarget = (await kernel.createWork({ title: 'Upstream Prerequisite Of New', status: 'ready' })).work
    const doneTarget = (await kernel.createWork({ title: 'Already Completed Consumer', status: 'done' })).work

    // oldWork blocks activeTarget, dupTarget, cyclicTarget, doneTarget
    kernel.addEdge({ fromId: oldWork.id, toId: activeTarget.id, kind: 'blocks', reason: 'needs auth' })
    kernel.addEdge({ fromId: oldWork.id, toId: dupTarget.id, kind: 'blocks', reason: 'needs auth' })
    kernel.addEdge({ fromId: oldWork.id, toId: cyclicTarget.id, kind: 'blocks', reason: 'legacy link' })
    kernel.addEdge({ fromId: oldWork.id, toId: doneTarget.id, kind: 'blocks', reason: 'historic link' })

    // newWork already blocks dupTarget (duplicate case)
    kernel.addEdge({ fromId: newWork.id, toId: dupTarget.id, kind: 'blocks', reason: 'existing link' })
    // cyclicTarget blocks newWork -> migrating newWork -> cyclicTarget would create a cycle!
    kernel.addEdge({ fromId: cyclicTarget.id, toId: newWork.id, kind: 'blocks', reason: 'prereq' })

    const res = kernel.supersedeWork(oldWork.id, newWork.id, { reason: 'Auth v2 replaces v1' })
    assert.equal(res.migratedEdges.length, 1)
    assert.equal(res.migratedEdges[0]?.fromId, newWork.id)
    assert.equal(res.migratedEdges[0]?.toId, activeTarget.id)
    assert.equal(res.migratedEdges[0]?.source, 'supersede')

    // activeTarget is now blocked by newWork (and no longer by oldWork)
    const activeIn = kernel.listEdges(activeTarget.id, { direction: 'in', kind: 'blocks' })
    assert.deepEqual(
      activeIn.map((e) => e.fromId),
      [newWork.id],
    )
    assert.equal(kernel.requireWork(activeTarget.id).status, 'blocked')

    // dupTarget only has single edge from newWork (old edge cleaned up)
    const dupIn = kernel.listEdges(dupTarget.id, { direction: 'in', kind: 'blocks' })
    assert.deepEqual(
      dupIn.map((e) => e.fromId),
      [newWork.id],
    )

    // cyclicTarget was NOT added as downstream of newWork (no cycle!)
    assert.equal(
      kernel.listEdges(newWork.id, { direction: 'out', kind: 'blocks' }).some((e) => e.toId === cyclicTarget.id),
      false,
    )

    // doneTarget (terminal) was NOT migrated onto newWork
    assert.equal(
      kernel.listEdges(newWork.id, { direction: 'out', kind: 'blocks' }).some((e) => e.toId === doneTarget.id),
      false,
    )

    // Event payload records migration details
    const supEvents = kernel.listEvents({ workId: oldWork.id, type: 'work.superseded' })
    assert.equal(supEvents.length, 1)
    assert.deepEqual(supEvents[0]?.payload.migratedBlockTargetIds, [activeTarget.id])
    assert.deepEqual(supEvents[0]?.payload.skippedDuplicateTargetIds, [dupTarget.id])
    assert.deepEqual(supEvents[0]?.payload.skippedCycleTargetIds, [cyclicTarget.id])
  })

  it('produces quiet Chinese-ready GlassBox cards (0 noise on fresh shaping/ready) + artifactRef titles + deriveWorkLiveExecution', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock('2026-12-27T03:00:00.000Z'),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // 1. Fresh shaping work -> zero noisy blindspots & clean Chinese fallback deltaLine / badge
    const shaping = (
      await kernel.createWork({
        title: '探索新工作台交互布局',
        status: 'shaping',
        projectKey: 'desktop',
        skipDedup: true,
      })
    ).work
    const shapingCard = kernel.buildWorkCard(shaping.id)
    assert.deepEqual(shapingCard.l2.seamfulBlindspots, [])
    assert.equal(shapingCard.l1.badge, 'desktop · 待澄清')
    assert.equal(shapingCard.l1.deltaLine, '尚未产生执行记录或产物')

    // 2. Fresh ready work -> also zero noisy blindspots
    const ready = (
      await kernel.createWork({
        title: '实现自适应租约回收器',
        status: 'ready',
        skipDedup: true,
      })
    ).work
    const readyCard = kernel.buildWorkCard(ready.id)
    assert.deepEqual(readyCard.l2.seamfulBlindspots, [])
    assert.equal(readyCard.l1.badge, '任务 · 待执行')

    // 3. Review work without acceptance or proof -> emits Chinese natural blindspots & full artifactRef metadata
    const review = (
      await kernel.createWork({
        title: '重构任务抽屉交互',
        status: 'review',
        skipDedup: true,
      })
    ).work
    const reviewArt = kernel.recordArtifact({
      workId: review.id,
      kind: 'review',
      title: '对抗审查报告 v1',
      stage: 'review',
      originRoleId: 'reviewer',
      mimeType: 'text/markdown',
    })
    const reviewCard = kernel.buildWorkCard(review.id)
    assert.equal(reviewCard.l2.seamfulBlindspots.length, 2)
    assert.ok(reviewCard.l2.seamfulBlindspots.includes('尚未补充明确的验收标准'))
    assert.ok(reviewCard.l2.seamfulBlindspots.includes('尚未附带自动化验证产物'))
    assert.equal(reviewCard.l3.artifactRefs.length, 1)
    assert.equal(reviewCard.l3.artifactRefs[0]?.artifactId, reviewArt.id)
    assert.equal(reviewCard.l3.artifactRefs[0]?.title, '对抗审查报告 v1')
    assert.equal(reviewCard.l3.artifactRefs[0]?.stage, 'review')
    assert.equal(reviewCard.l3.artifactRefs[0]?.originRoleId, 'reviewer')
    assert.equal(reviewCard.l3.artifactRefs[0]?.mimeType, 'text/markdown')
    assert.equal(reviewCard.l1.deltaLine, '1 份产物 · 0 次执行')

    // 4. Orthogonal deriveWorkLiveExecution checks
    const liveDiscussing = deriveWorkLiveExecution({
      work: shaping,
      latestRun: kernel.startRun({
        workId: shaping.id,
        kind: 'execute',
        executorId: 'planner',
        status: 'running',
        stage: 'shaping',
      }),
      roleId: 'planner',
    })
    assert.equal(liveDiscussing.state, 'discussing')

    const liveAuditing = deriveWorkLiveExecution({
      work: review,
      latestRun: kernel.startRun({
        workId: review.id,
        kind: 'audit',
        executorId: 'reviewer',
        status: 'running',
        stage: 'review',
      }),
      roleId: 'reviewer',
    })
    assert.equal(liveAuditing.state, 'auditing')

    const liveAwaiting = deriveWorkLiveExecution({
      work: review,
      latestRun: null,
    })
    assert.equal(liveAwaiting.state, 'awaiting_human')

    const liveWaitingApproval = deriveWorkLiveExecution({
      work: ready,
      hasPendingApproval: true,
    })
    assert.equal(liveWaitingApproval.state, 'waiting_human')

    const liveNeedsInput = deriveWorkLiveExecution({
      work: ready,
      latestRun: kernel.startRun({
        workId: ready.id,
        kind: 'execute',
        executorId: 'worker',
        status: 'parked',
        stopReason: 'needs_input',
        summary: '请确认隔离策略',
      }),
    })
    assert.equal(liveNeedsInput.state, 'needs_input')
    assert.equal(liveNeedsInput.stopReason, 'needs_input')
  })

  it('enforces role-scoped V2 work_signal ops in readOnly roles with monotonic byte budgets <= 2350 B', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock('2026-12-27T04:00:00.000Z'),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // Verify monotonic 5-role MCP schema byte budget lock
    const explorerBytes = getWorkMcpToolsByteSize('explorer')
    const reviewerBytes = getWorkMcpToolsByteSize('reviewer')
    const workerBytes = getWorkMcpToolsByteSize('worker')
    const plannerBytes = getWorkMcpToolsByteSize('planner')
    const execBytes = getWorkMcpToolsByteSize('execute')
    const askBytes = getWorkMcpToolsByteSize('ask')
    assert.equal(askBytes, explorerBytes)
    assert.ok(explorerBytes < reviewerBytes)
    assert.ok(reviewerBytes < workerBytes)
    assert.ok(workerBytes < plannerBytes)
    assert.ok(plannerBytes <= 1850, `planner MCP schema must stay <= 1850 B, got ${plannerBytes}`)
    assert.ok(execBytes <= 2350, `execute MCP schema must stay <= 2350 B, got ${execBytes}`)

    const work = (await kernel.createWork({ title: 'Read-only signal target work', status: 'shaping' })).work
    const plannerServer = createWorkMcpServer(kernel, {
      role: 'planner',
      boundWorkId: work.id,
      actor: 'planner-1',
    })
    const workerServer = createWorkMcpServer(kernel, {
      role: 'worker',
      boundWorkId: work.id,
      actor: 'worker-1',
    })
    const auditServer = createWorkMcpServer(kernel, {
      role: 'audit',
      boundWorkId: work.id,
      actor: 'reviewer-1',
    })
    assert.equal(plannerServer.isReadOnlyRole, true)
    assert.equal(workerServer.isReadOnlyRole, true)
    assert.equal(auditServer.isReadOnlyRole, true)

    // 1. planner: stage_ready, needs_input, propose_split, update_spec succeed without work_mutate
    const stageReady = (await plannerServer.callTool('work_signal', {
      op: 'stage_ready',
      summary: 'Spec clarified and ready for execution',
      targetStage: 'ready',
    })) as { event: { type: string; payload: Record<string, unknown> } }
    assert.equal(stageReady.event.type, 'signal.stage_ready')
    assert.equal(stageReady.event.payload.targetStage, 'plan_review')

    const needsInput = (await plannerServer.callTool('work_signal', {
      op: 'needs_input',
      summary: 'Should we keep backward-compat route alias?',
      payload: { options: ['Keep', 'Remove'] },
    })) as { event: { type: string } }
    assert.equal(needsInput.event.type, 'signal.needs_input')

    const proposeSplit = (await plannerServer.callTool('work_signal', {
      op: 'propose_split',
      summary: 'Proposed 2 independent milestone slices',
      children: [
        {
          tempId: 'c1',
          title: 'Deliver backend lease storage',
          boundaryReason: 'independent_deliverable',
          expectedOutputs: [{ title: 'Schema v4 migration' }],
        },
      ],
    })) as { event: { type: string }; validation?: { valid: boolean } }
    assert.equal(proposeSplit.event.type, 'signal.propose_split')
    assert.equal(proposeSplit.validation?.valid, true)

    const updatedSpec = (await plannerServer.callTool('work_signal', {
      op: 'update_spec',
      summary: 'Finalized shaping living spec',
      livingSpec: '## Plan\nDeliver lease storage cleanly.',
      acceptance: ['All tests pass'],
    })) as { work: { livingSpec: string; acceptance: readonly string[] }; event: { type: string } }
    assert.equal(updatedSpec.event.type, 'signal.update_spec')
    assert.equal(updatedSpec.work.livingSpec, '## Plan\nDeliver lease storage cleanly.')
    assert.deepEqual(updatedSpec.work.acceptance, ['All tests pass'])

    // 2. worker: report_blocker succeeds, while report_artifact(review) is denied
    const reportBlocker = (await workerServer.callTool('work_signal', {
      op: 'report_blocker',
      summary: 'Waiting for upstream schema lock',
      payload: { kind: 'upstream_work' },
    })) as { event: { type: string } }
    assert.equal(reportBlocker.event.type, 'signal.report_blocker')

    // 3. audit/reviewer: report_artifact(review) persists CAS artifact + signal; propose_split is denied
    const reportArtifact = (await auditServer.callTool('work_signal', {
      op: 'report_artifact',
      summary: 'Independent review completed',
      artifactKind: 'review',
      title: 'M1 Review',
      verdict: 'approved',
    })) as { event: { type: string; payload: Record<string, unknown> }; artifact?: { id: string; kind: string } }
    assert.equal(reportArtifact.event.type, 'signal.report_artifact')
    assert.equal(reportArtifact.event.payload.verdict, 'approved')
    assert.equal(reportArtifact.artifact?.kind, 'review')

    await assert.rejects(
      () =>
        auditServer.callTool('work_signal', {
          op: 'propose_split',
          summary: 'Reviewer cannot propose split',
          children: [{ title: 'Blocked', boundaryReason: 'independent_deliverable' }],
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORBIDDEN_IN_ASK_MODE',
    )

    // Work status itself remained strictly untouched by readOnly roles
    assert.equal(kernel.requireWork(work.id).status, 'shaping')

    // Existing mutating signals (review_rating, ack_read) and work_mutate remain blocked in readOnly role
    await assert.rejects(
      () =>
        auditServer.callTool('work_signal', {
          op: 'review_rating',
          workId: work.id,
          payload: { rating: 'good' },
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORBIDDEN_IN_ASK_MODE',
    )
    await assert.rejects(
      () => auditServer.callTool('work_mutate', { op: 'transition', id: work.id, data: { status: 'done' } }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_FORBIDDEN_IN_ASK_MODE',
    )
  })
})
