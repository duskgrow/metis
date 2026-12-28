import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { describe, it } from 'node:test'
import {
  assertPathWithinRoot,
  createWorkKernel,
  GitMountDriver,
  type ProcessRunner,
  WorkKernelError,
} from '../src/index.ts'
import {
  createLifoCleanup,
  createSequentialIdGen,
  createTempDir,
  createTestClock,
} from './helpers.ts'

describe('Graph solver, cross-project blocks, parent rollup & delayed workspace mounting', () => {
  it('supports zero-workspace shaping/learning flow and delayed folder/git mount & unmount', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const folderDir = createTempDir(cleanup, 'metis-folder-ws-')
    const gitDir = createTempDir(cleanup, 'metis-git-ws-')

    writeFileSync(join(folderDir, 'notes.md'), '# Architecture notes\n', 'utf8')
    mkdirSync(join(gitDir, '.git', 'refs', 'heads'), { recursive: true })
    writeFileSync(join(gitDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    writeFileSync(
      join(gitDir, '.git', 'refs', 'heads', 'main'),
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n',
      'utf8',
    )

    const mockRunner: ProcessRunner = {
      async exec(bin, args) {
        if (bin === 'git' && args.includes('--abbrev-ref')) {
          return { exitCode: 0, stdout: 'feature/work-os\n', stderr: '' }
        }
        if (bin === 'git' && args.includes('HEAD')) {
          return { exitCode: 0, stdout: '1234567890abcdef1234567890abcdef12345678\n', stderr: '' }
        }
        return { exitCode: 1, stdout: '', stderr: 'unsupported' }
      },
    }

    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
      runner: mockRunner,
    })
    cleanup.add(() => kernel.close())

    // 1. Start in pure zero-workspace shaping mode
    const shaping = (
      await kernel.createWork({
        title: 'Design cross-project work ledger',
        livingSpec: 'Explore SQLite WAL + zero external deps',
        status: 'shaping',
        projectKey: 'metis',
      })
    ).work
    assert.equal(shaping.workspaceMountId, null)

    // 2. Delayed mount of plain folder workspace
    const folderMount = await kernel.mountWorkspace(shaping.id, {
      driver: 'folder',
      rootPath: folderDir,
    })
    assert.equal(folderMount.work.workspaceMountId, folderMount.mount.id)
    assert.equal(folderMount.mount.driver, 'folder')
    assert.deepEqual(readdirSync(folderDir), ['notes.md'])

    // 3. Delayed mount switch to thin Git metadata mount (zero repo pollution!)
    const gitMount = await kernel.mountWorkspace(shaping.id, {
      driver: 'git',
      rootPath: gitDir,
    })
    assert.equal(gitMount.mount.driver, 'git')
    assert.equal(gitMount.handle.baseSnapId, '1234567890abcdef1234567890abcdef12345678')
    assert.equal(gitMount.mount.config.branch, 'feature/work-os')
    assert.deepEqual(readdirSync(gitDir), ['.git'])

    // Rejects mounting non-git folder as git driver
    await assert.rejects(
      () => kernel.mountWorkspace(shaping.id, { driver: 'git', rootPath: folderDir }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_INVALID',
    )

    // Path safety assertion rejects escape outside workspace root
    assert.throws(
      () => assertPathWithinRoot(folderDir, '../outside.txt'),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_PATH_ESCAPE',
    )

    // 4. Unmount cleanly returns workspaceMountId to null
    const unmounted = kernel.unmountWorkspace(shaping.id)
    assert.equal(unmounted.work.workspaceMountId, null)
    assert.equal(unmounted.previousMountId, gitMount.mount.id)
  })

  it('solves cross-project blocks, ranks priority deterministically, and auto-unlocks on done', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const infraWork = (
      await kernel.createWork({
        title: 'Publish shared protocol schema',
        status: 'ready',
        projectKey: 'infra',
      })
    ).work

    const standaloneWork = (
      await kernel.createWork({
        title: 'Write onboarding tutorial',
        status: 'ready',
        projectKey: 'docs',
      })
    ).work

    const desktopWork = (
      await kernel.createWork({
        title: 'Render GlassBox cards in Desktop',
        status: 'ready',
        projectKey: 'desktop',
      })
    ).work

    const mobileWork = (
      await kernel.createWork({
        title: 'Sync digest cards to Mobile',
        status: 'blocked',
        projectKey: 'mobile',
      })
    ).work

    // Cross-project blocks: infraWork -> desktopWork -> mobileWork
    kernel.addEdge({ fromId: infraWork.id, toId: desktopWork.id, kind: 'blocks' })
    kernel.addEdge({ fromId: desktopWork.id, toId: mobileWork.id, kind: 'blocks' })

    // desktopWork was auto-blocked when non-terminal blocker was added
    assert.equal(kernel.requireWork(desktopWork.id).status, 'blocked')

    // Ready frontier includes infraWork & standaloneWork (NOT desktop/mobile),
    // with infraWork ranked FIRST because it transitively unblocks 2 downstream works!
    const frontier1 = kernel.getReadyFrontier()
    assert.deepEqual(
      frontier1.map((e) => e.work.id),
      [infraWork.id, standaloneWork.id],
    )
    assert.equal(frontier1[0]?.downstreamBlocksCount, 2)
    assert.equal(frontier1[0]?.computedScore, 3) // 1 * (1 + 2) * 1
    assert.equal(frontier1[1]?.downstreamBlocksCount, 0)
    assert.equal(frontier1[1]?.computedScore, 1) // 1 * (1 + 0) * 1

    // Completing infraWork automatically unlocks desktopWork, while mobileWork stays blocked
    const tr1 = kernel.transitionWork(infraWork.id, 'done')
    assert.deepEqual(
      tr1.unlockedWorks.map((w) => w.id),
      [desktopWork.id],
    )
    assert.equal(kernel.requireWork(desktopWork.id).status, 'ready')
    assert.equal(kernel.requireWork(mobileWork.id).status, 'blocked')

    // Completing desktopWork unlocks mobileWork
    const tr2 = kernel.transitionWork(desktopWork.id, 'done')
    assert.deepEqual(
      tr2.unlockedWorks.map((w) => w.id),
      [mobileWork.id],
    )
    assert.equal(kernel.requireWork(mobileWork.id).status, 'ready')
  })

  it('prevents cycles on parent_of and blocks edges and computes 0-token parent progress rollup', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    const root = (await kernel.createWork({ title: 'Epic Work OS Release' })).work
    const c1 = (await kernel.createWork({ title: 'Deliver ledger schema', parentId: root.id, status: 'done' })).work
    const c2 = (await kernel.createWork({ title: 'Deliver fork guards', parentId: root.id, status: 'done' })).work
    const c3 = (await kernel.createWork({ title: 'Deliver CLI commands', parentId: root.id, status: 'active' })).work
    const c4 = (await kernel.createWork({ title: 'Abandoned prototype idea', parentId: root.id, status: 'composted' })).work

    // Cycle detection on parent_of: c1 -> root must fail
    assert.throws(
      () => kernel.addEdge({ fromId: c1.id, toId: root.id, kind: 'parent_of' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CYCLE_DETECTED',
    )

    // Cycle detection on blocks: c1 -> c2 -> c3, then c3 -> c1 must fail
    kernel.addEdge({ fromId: c1.id, toId: c2.id, kind: 'blocks' })
    kernel.addEdge({ fromId: c2.id, toId: c3.id, kind: 'blocks' })
    assert.throws(
      () => kernel.addEdge({ fromId: c3.id, toId: c1.id, kind: 'blocks' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CYCLE_DETECTED',
    )

    // Self-loop rejected
    assert.throws(
      () => kernel.addEdge({ fromId: c4.id, toId: c4.id, kind: 'relates_to' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    // 0-token parent progress rollup excludes composted/superseded from denominator
    const prog1 = kernel.getParentProgress(root.id)
    assert.equal(prog1.total, 4)
    assert.equal(prog1.done, 2)
    assert.equal(prog1.active, 1)
    assert.equal(prog1.composted, 1)
    assert.equal(prog1.completionRatio, 0.6667)
    assert.equal(prog1.allChildrenTerminal, false)

    kernel.transitionWork(c3.id, 'done')
    const prog2 = kernel.getParentProgress(root.id)
    assert.equal(prog2.done, 3)
    assert.equal(prog2.completionRatio, 1)
    assert.equal(prog2.allChildrenTerminal, true)
  })

  it('blocks git diff argument injection and .git/HEAD path traversal (P0 #1)', async (t) => {
    const cleanup = createLifoCleanup(t)
    const gitDir = createTempDir(cleanup, 'metis-git-sec-')
    const outsideDir = createTempDir(cleanup, 'metis-outside-')
    writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET_VALUE\n', 'utf8')
    mkdirSync(join(gitDir, '.git', 'refs', 'heads'), { recursive: true })
    writeFileSync(join(gitDir, '.git', 'config'), '[core]\n\tbare = false\n', 'utf8')
    writeFileSync(join(gitDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    writeFileSync(
      join(gitDir, '.git', 'refs', 'heads', 'main'),
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n',
      'utf8',
    )

    const recordedCalls: Array<{ bin: string; args: readonly string[] }> = []
    const mockRunner: ProcessRunner = {
      async exec(bin, args) {
        recordedCalls.push({ bin, args })
        if (bin === 'git' && args[0] === 'diff') {
          return { exitCode: 0, stdout: 'diff --git a/a b/a\n', stderr: '' }
        }
        // Fail rev-parse to force readGitHeadFallback path
        return { exitCode: 128, stdout: '', stderr: 'not a git binary' }
      },
    }

    const driver = new GitMountDriver({
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
      runner: mockRunner,
    })

    const handle = await driver.acquire({
      mountId: 'mnt_0001',
      rootPath: gitDir,
      workId: 'wrk_0001',
    })
    assert.equal(handle.baseSnapId, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')

    // Valid revspecs succeed and MUST pass `--end-of-options` + `--` terminator
    recordedCalls.length = 0
    const validDiff = await driver.diff(handle, 'HEAD~1', 'feature/work-os')
    assert.equal(validDiff.unifiedDiff, 'diff --git a/a b/a\n')
    assert.equal(recordedCalls.length, 1)
    assert.deepEqual(recordedCalls[0]?.args, [
      'diff',
      '--unified=3',
      '--end-of-options',
      'HEAD~1',
      'feature/work-os',
      '--',
    ])

    // Argument injection / malformed revspecs MUST be rejected BEFORE spawning git
    recordedCalls.length = 0
    for (const badSpec of [
      '',
      '--output=/tmp/pwned',
      '--ext-diff',
      '-p',
      'HEAD --output=/tmp/pwned',
      'HEAD\x00evil',
      'HEAD\n--output=/tmp/pwn',
      'HEAD..main',
      '../etc/passwd',
      'HEAD:secret.txt',
      'HEAD@{0}',
    ]) {
      await assert.rejects(
        () => driver.diff(handle, badSpec, 'HEAD'),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
      )
      await assert.rejects(
        () => driver.diff(handle, 'HEAD', badSpec),
        (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
      )
    }
    assert.equal(recordedCalls.length, 0)

    // .git/HEAD path traversal attacks in readGitHeadFallback MUST throw ERR_WORKSPACE_PATH_ESCAPE
    const traversalPayloads = [
      'ref: refs/heads/../../../../etc/passwd\n',
      'ref: refs/heads/../../config\n',
      'ref: /etc/passwd\n',
      'ref: config\n',
    ]
    for (const payload of traversalPayloads) {
      writeFileSync(join(gitDir, '.git', 'HEAD'), payload, 'utf8')
      await assert.rejects(
        () =>
          driver.acquire({
            mountId: 'mnt_0001',
            rootPath: gitDir,
            workId: 'wrk_0001',
          }),
        (err: unknown) =>
          err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_PATH_ESCAPE',
      )
    }

    // Symlink inside .git/refs/heads pointing outside gitDir MUST also be rejected
    symlinkSync(join(outsideDir, 'secret.txt'), join(gitDir, '.git', 'refs', 'heads', 'evil-link'))
    writeFileSync(join(gitDir, '.git', 'HEAD'), 'ref: refs/heads/evil-link\n', 'utf8')
    await assert.rejects(
      () =>
        driver.acquire({
          mountId: 'mnt_0001',
          rootPath: gitDir,
          workId: 'wrk_0001',
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_PATH_ESCAPE',
    )
  })

  it('blocks symlink path-traversal bypasses for non-existent and dangling targets (P0 #2)', (t) => {
    const cleanup = createLifoCleanup(t)
    const rootDir = createTempDir(cleanup, 'metis-root-')
    const outsideDir = createTempDir(cleanup, 'metis-outside-')
    mkdirSync(join(rootDir, 'inside-sub'), { recursive: true })

    // Symlink pointing outside root -> non-existent nested target MUST fail
    symlinkSync(outsideDir, join(rootDir, 'escape-link'))
    assert.throws(
      () => assertPathWithinRoot(rootDir, 'escape-link/nonexistent-dir/pwn.txt'),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_PATH_ESCAPE',
    )

    // Dangling symlink pointing to a non-existent path outside root MUST fail
    symlinkSync(join(outsideDir, 'does-not-exist-yet'), join(rootDir, 'dangling-escape'))
    assert.throws(
      () => assertPathWithinRoot(rootDir, 'dangling-escape/new-file.txt'),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_PATH_ESCAPE',
    )

    // Symlink loop inside root MUST fail cleanly without hanging
    symlinkSync(join(rootDir, 'loop-b'), join(rootDir, 'loop-a'))
    symlinkSync(join(rootDir, 'loop-a'), join(rootDir, 'loop-b'))
    assert.throws(
      () => assertPathWithinRoot(rootDir, 'loop-a/file.txt'),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_PATH_ESCAPE',
    )

    // Sibling prefix collision (/tmp/metis-root-XXX vs /tmp/metis-root-XXX-evil/file) MUST fail
    assert.throws(
      () => assertPathWithinRoot(rootDir, `${rootDir}-evil/file.txt`),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_WORKSPACE_PATH_ESCAPE',
    )

    // Valid non-existent nested path inside root succeeds
    const safeNested = assertPathWithinRoot(rootDir, 'a/b/c/new-file.txt')
    assert.ok(safeNested.endsWith(join('a', 'b', 'c', 'new-file.txt')))

    // Internal symlink pointing inside root succeeds
    symlinkSync(join(rootDir, 'inside-sub'), join(rootDir, 'safe-link'))
    const safeViaLink = assertPathWithinRoot(rootDir, 'safe-link/brand-new.txt')
    assert.ok(safeViaLink.endsWith(join('inside-sub', 'brand-new.txt')))

    // Filesystem root '/' is handled cleanly without broken '//' prefix check
    if (process.platform !== 'win32') {
      assert.equal(assertPathWithinRoot('/', 'tmp/nonexistent-check'), '/tmp/nonexistent-check')
    }
  })

  it('atomically syncs projectKey & strips stale traits.workspaces on mount/unmount and guards active read_write leases with ERR_CONFLICT', async (t) => {
    const cleanup = createLifoCleanup(t)
    const dataDir = createTempDir(cleanup)
    const alphaDir = createTempDir(cleanup, 'metis-alpha-')
    const betaDir = createTempDir(cleanup, 'metis-beta-')

    const kernel = createWorkKernel({
      dataDir,
      clock: createTestClock(),
      idGen: createSequentialIdGen(),
    })
    cleanup.add(() => kernel.close())

    // 1. Unbound work with stale traits.workspaces
    const created = (
      await kernel.createWork({
        title: 'Delayed mount sync test',
        status: 'shaping',
        projectKey: null,
        traits: { workspaces: ['stale-ws'], keepFlag: true },
      })
    ).work
    assert.equal(created.workspaceMountId, null)
    assert.equal(created.projectKey, null)
    const revBeforeMount = created.revision

    // 2. Mount alphaDir without explicit projectKey -> derives basename, strips stale traits.workspaces in single revision
    const mountedAlpha = await kernel.mountWorkspace(created.id, {
      driver: 'folder',
      rootPath: alphaDir,
      actor: 'human',
    })
    assert.equal(mountedAlpha.work.workspaceMountId, mountedAlpha.mount.id)
    assert.equal(mountedAlpha.work.projectKey, basename(alphaDir))
    assert.equal(mountedAlpha.work.revision, revBeforeMount + 1)
    assert.equal('workspaces' in mountedAlpha.work.traits, false)
    assert.equal(mountedAlpha.work.traits.keepFlag, true)

    const mountEvents = kernel.listEvents({ workId: created.id, types: ['workspace.mounted'] })
    assert.equal(mountEvents.length, 1)
    assert.equal(mountEvents[0]?.payload.projectKey, basename(alphaDir))
    assert.equal(mountEvents[0]?.payload.previousProjectKey, null)

    // 3. Explicit projectKey override (custom workspace display name != folder basename)
    const mountedCustom = await kernel.mountWorkspace(created.id, {
      driver: 'folder',
      rootPath: alphaDir,
      projectKey: 'Metis Studio',
      actor: 'human',
    })
    assert.equal(mountedCustom.work.projectKey, 'Metis Studio')
    assert.equal(mountedCustom.work.revision, mountedAlpha.work.revision + 1)

    // 4. Active read_only lease (e.g. planner/explorer in shaping) allows free switch & unmount
    const roLease = kernel.createLease({
      mountId: mountedAlpha.mount.id,
      workId: created.id,
      checkoutPath: alphaDir,
      isolationKind: 'none',
      access: 'read_only',
    })
    const switchedUnderRo = await kernel.mountWorkspace(created.id, {
      driver: 'folder',
      rootPath: betaDir,
      actor: 'human',
    })
    assert.equal(switchedUnderRo.work.workspaceMountId, switchedUnderRo.mount.id)
    assert.equal(switchedUnderRo.work.projectKey, basename(betaDir))
    kernel.releaseLease(roLease.id)

    // 5. Active read_write lease blocks unmount and cross-workspace mount switch with ERR_CONFLICT
    const rwLease = kernel.createLease({
      mountId: switchedUnderRo.mount.id,
      workId: created.id,
      checkoutPath: betaDir,
      isolationKind: 'none',
      access: 'read_write',
    })

    assert.throws(
      () => kernel.unmountWorkspace(created.id, { actor: 'human' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
    )
    await assert.rejects(
      () =>
        kernel.mountWorkspace(created.id, {
          driver: 'folder',
          rootPath: alphaDir,
          actor: 'human',
        }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_CONFLICT',
    )
    // Verify state unchanged after rejected conflict
    const afterConflict = kernel.requireWork(created.id)
    assert.equal(afterConflict.workspaceMountId, switchedUnderRo.mount.id)
    assert.equal(afterConflict.projectKey, basename(betaDir))

    // Idempotent re-mount to the SAME mount is allowed even with an active write lease (e.g. projectKey repair)
    const idempotentRemount = await kernel.mountWorkspace(created.id, {
      driver: 'folder',
      rootPath: betaDir,
      projectKey: 'Beta Display',
      actor: 'human',
    })
    assert.equal(idempotentRemount.work.workspaceMountId, switchedUnderRo.mount.id)
    assert.equal(idempotentRemount.work.projectKey, 'Beta Display')

    // 6. Release write lease -> unmount atomically clears workspaceMountId, projectKey & traits.workspaces
    kernel.releaseLease(rwLease.id)
    kernel.updateWork(created.id, {
      traits: { ...idempotentRemount.work.traits, workspaces: ['Beta Display'] },
    })
    const beforeUnmount = kernel.requireWork(created.id)
    const unmounted = kernel.unmountWorkspace(created.id, { actor: 'human' })
    assert.equal(unmounted.work.workspaceMountId, null)
    assert.equal(unmounted.work.projectKey, null)
    assert.equal('workspaces' in unmounted.work.traits, false)
    assert.equal(unmounted.work.traits.keepFlag, true)
    assert.equal(unmounted.work.revision, beforeUnmount.revision + 1)
    assert.equal(unmounted.previousMountId, switchedUnderRo.mount.id)

    const unmountEvents = kernel.listEvents({ workId: created.id, types: ['workspace.unmounted'] })
    assert.equal(unmountEvents.length, 1)
    assert.equal(unmountEvents[0]?.payload.previousMountId, switchedUnderRo.mount.id)
    assert.equal(unmountEvents[0]?.payload.previousProjectKey, 'Beta Display')
  })
})
