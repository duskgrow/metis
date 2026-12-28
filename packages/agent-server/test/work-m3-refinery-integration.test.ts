import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { parseWorkArtifactL2Envelope } from '@metis/protocol'
import { createWorkKernel, WorkKernelError, type WorkId } from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { SessionEventBus } from '../src/session-event-bus.ts'
import { WorkArtifactBridge } from '../src/work-artifact-bridge.ts'
import { detectSharedContractDrift } from '../src/work-auto-deps.ts'
import { WorkHostEventBus } from '../src/work-event-bus.ts'
import { MetisWorkService, WorkHttpError } from '../src/work-http.ts'
import {
  MAX_AUTO_INTEGRATION_ATTEMPTS,
  WorkIntegrationQueue,
  type TriggerIntegrationRebaseInput,
} from '../src/work-integration-queue.ts'
import { WorkLeaseCoordinator } from '../src/work-leases.ts'
import {
  WorkLifecycleReactor,
  hasUnresolvedConflictMarkersInDiff,
  runDeterministicReviewPreGate,
} from '../src/work-reactor.ts'
import {
  WorkspaceGitService,
  collectMergeBaseDiff,
  commitScopedChanges,
  fastForwardTargetBranch,
  isValidGitBranchName,
} from '../src/workspace-git.ts'

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Metis Test',
      GIT_AUTHOR_EMAIL: 'metis-test@local',
      GIT_COMMITTER_NAME: 'Metis Test',
      GIT_COMMITTER_EMAIL: 'metis-test@local',
    },
  }).trim()
}

function createTempGitRepo(rootDir: string, name: string): string {
  const repoDir = join(rootDir, name)
  mkdirSync(repoDir, { recursive: true })
  git(repoDir, ['init', '-b', 'main'])
  git(repoDir, ['config', 'user.name', 'Metis Test'])
  git(repoDir, ['config', 'user.email', 'metis-test@local'])
  writeFileSync(join(repoDir, 'README.md'), '# Test Repo\n', 'utf8')
  writeFileSync(join(repoDir, 'shared.txt'), 'base-line\n', 'utf8')
  git(repoDir, ['add', '-A'])
  git(repoDir, ['commit', '-m', 'chore: initial commit'])
  return repoDir
}

describe('Work OS v2.1 M3: VCS-Agnostic Settlement, Merge-Base Diff & Single-Flight Refinery', () => {
  it('serializes two concurrent isolated git_worktrees onto main, detaches sessions before host cleanup, and removes worktrees/branches', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-m3-concurrent-'))
    t.after(() => safeRemoveTree(tempRoot))

    const metisHome = join(tempRoot, 'metis-home')
    const dataDir = join(metisHome, 'work')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')

    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir })
    t.after(() => kernel.close())

    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })
    const workA = (await kernel.createWork({ title: 'Feature A', workspaceMountId: mount.id, status: 'active', actor: 'human' })).work
    const workB = (await kernel.createWork({ title: 'Feature B', workspaceMountId: mount.id, status: 'active', actor: 'human' })).work

    const leaseA = (
      await leaseCoordinator.acquireLeaseForRun({
        kernel,
        workId: workA.id,
        mount,
        access: 'read_write',
        isolation: 'isolated',
        baseRef: 'main',
      })
    ).lease
    const leaseB = (
      await leaseCoordinator.acquireLeaseForRun({
        kernel,
        workId: workB.id,
        mount,
        access: 'read_write',
        isolation: 'isolated',
        baseRef: 'main',
      })
    ).lease

    // Work A edits & commits alpha.txt; Work B edits beta.txt (leaves uncommitted to test checkpoint squash)
    writeFileSync(join(leaseA.checkoutPath, 'alpha.txt'), 'hello from A\n', 'utf8')
    const ckA = await commitScopedChanges(leaseA.checkoutPath, {
      message: 'wip(work): checkpoint A',
    })
    assert.equal(ckA.committed, true)

    // Verify merge-base diff captures committed worktree changes (old `git diff HEAD` would be empty!)
    const mbDiffA = await collectMergeBaseDiff(leaseA.checkoutPath, 'main')
    assert.ok(mbDiffA !== null)
    assert.equal(mbDiffA.filesChanged, 1)
    assert.deepEqual(mbDiffA.changedPaths, ['alpha.txt'])
    assert.ok(mbDiffA.unifiedDiff.includes('hello from A'))

    writeFileSync(join(leaseB.checkoutPath, 'beta.txt'), 'hello from B\n', 'utf8')

    // Transition both to review
    kernel.transitionWork(workA.id, 'review', { reason: 'ready', actor: 'system:test' })
    kernel.transitionWork(workB.id, 'review', { reason: 'ready', actor: 'system:test' })

    const detachedPaths: string[] = []
    const queue = new WorkIntegrationQueue({
      leaseCoordinator,
      detachCheckoutSessions: async (checkoutPath, logicalRoot) => {
        // Must run BEFORE worktree directory is deleted!
        assert.equal(existsSync(checkoutPath), true, 'detachCheckoutSessions must run before removeWorktree')
        assert.equal(logicalRoot, mainRepo)
        detachedPaths.push(checkoutPath)
      },
    })

    // Fire BOTH landings concurrently on the same mountId -> queue must serialize them cleanly!
    const [resA, resB] = await Promise.all([
      queue.enqueueLanding(kernel, workA.id, { commitMessage: 'feat(work): add alpha' }),
      queue.enqueueLanding(kernel, workB.id, { commitMessage: 'feat(work): add beta' }),
    ])

    assert.equal(resA.integration.outcome, 'landed')
    assert.equal(resB.integration.outcome, 'landed')
    assert.equal(resA.work.status, 'done')
    assert.equal(resB.work.status, 'done')
    assert.equal(detachedPaths.length, 2)

    // Both files landed cleanly on main, and both worktrees + temporary branches were cleaned by host
    assert.equal(readFileSync(join(mainRepo, 'alpha.txt'), 'utf8'), 'hello from A\n')
    assert.equal(readFileSync(join(mainRepo, 'beta.txt'), 'utf8'), 'hello from B\n')
    assert.equal(existsSync(leaseA.checkoutPath), false)
    assert.equal(existsSync(leaseB.checkoutPath), false)
    const remainingBranches = git(mainRepo, ['branch', '--list'])
    assert.equal(remainingBranches.includes(leaseA.refName!), false)
    assert.equal(remainingBranches.includes(leaseB.refName!), false)
  })

  it('protects dirty human files on main (awaiting_landing with 0 bytes overwritten) and lands after retry', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-m3-dirty-overlap-'))
    t.after(() => safeRemoveTree(tempRoot))

    const metisHome = join(tempRoot, 'metis-home')
    const dataDir = join(metisHome, 'work')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')

    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir })
    t.after(() => kernel.close())

    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })
    const work = (await kernel.createWork({ title: 'Edit shared', workspaceMountId: mount.id, status: 'active', actor: 'human' })).work
    const lease = (
      await leaseCoordinator.acquireLeaseForRun({
        kernel,
        workId: work.id,
        mount,
        access: 'read_write',
        isolation: 'isolated',
        baseRef: 'main',
      })
    ).lease

    writeFileSync(join(lease.checkoutPath, 'shared.txt'), 'worktree-change\n', 'utf8')
    kernel.transitionWork(work.id, 'review', { reason: 'ready', actor: 'system:test' })

    // Human edits shared.txt in mainRepo without committing
    writeFileSync(join(mainRepo, 'shared.txt'), 'human-unsaved-edit\n', 'utf8')

    const queue = new WorkIntegrationQueue({ leaseCoordinator })
    const blocked = await queue.enqueueLanding(kernel, work.id, {
      commitMessage: 'feat(work): update shared',
    })

    assert.equal(blocked.integration.outcome, 'awaiting_landing')
    assert.deepEqual(blocked.integration.overlappingPaths, ['shared.txt'])
    assert.equal(blocked.work.status, 'review')
    // Human's dirty file MUST be 100% intact!
    assert.equal(readFileSync(join(mainRepo, 'shared.txt'), 'utf8'), 'human-unsaved-edit\n')
    assert.equal(existsSync(lease.checkoutPath), true)

    // Human stashes/reverts their local edit and clicks "重试合入主分支"
    git(mainRepo, ['checkout', '--', 'shared.txt'])
    const landed = await queue.enqueueLanding(kernel, work.id, {
      commitMessage: 'feat(work): update shared',
      skipAutoRebase: true,
    })
    assert.equal(landed.integration.outcome, 'landed')
    assert.equal(landed.work.status, 'done')
    assert.equal(readFileSync(join(mainRepo, 'shared.txt'), 'utf8'), 'worktree-change\n')
    assert.equal(existsSync(lease.checkoutPath), false)
  })

  it('wakes original orchestrator on merge conflict up to MAX_AUTO_INTEGRATION_ATTEMPTS=2, aborts rebase cleanly, then escalates to merge_conflict', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-m3-conflict-'))
    t.after(() => safeRemoveTree(tempRoot))

    const metisHome = join(tempRoot, 'metis-home')
    const dataDir = join(metisHome, 'work')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')

    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir })
    t.after(() => kernel.close())

    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })
    const work = (
      await kernel.createWork({
        title: 'Conflicting edit',
        workspaceMountId: mount.id,
        status: 'active',
        autonomy: 'observe',
        actor: 'human',
      })
    ).work
    const lease = (
      await leaseCoordinator.acquireLeaseForRun({
        kernel,
        workId: work.id,
        mount,
        access: 'read_write',
        isolation: 'isolated',
        baseRef: 'main',
      })
    ).lease

    // Diverge on the exact same line in shared.txt
    writeFileSync(join(lease.checkoutPath, 'shared.txt'), 'branch-version\n', 'utf8')
    writeFileSync(join(mainRepo, 'shared.txt'), 'main-advanced-version\n', 'utf8')
    git(mainRepo, ['add', 'shared.txt'])
    git(mainRepo, ['commit', '-m', 'feat: advance main'])

    const rebaseTriggers: TriggerIntegrationRebaseInput[] = []
    const queue = new WorkIntegrationQueue({
      leaseCoordinator,
      triggerRebaseTurn: async (input) => {
        rebaseTriggers.push(input)
        return true
      },
    })

    // Attempt 1 & Attempt 2 -> triggerRebaseTurn wakes orchestrator; worktree stays clean (rebase aborted!)
    for (let expectedAttempt = 1; expectedAttempt <= MAX_AUTO_INTEGRATION_ATTEMPTS; expectedAttempt += 1) {
      kernel.transitionWork(work.id, 'review', { reason: 'ready', actor: 'system:test' })
      const res = await queue.enqueueLanding(kernel, work.id)
      assert.equal(res.integration.outcome, 'rebase_triggered')
      assert.equal(res.integration.attempts, expectedAttempt)
      assert.deepEqual(res.integration.conflictPaths, ['shared.txt'])
      assert.equal(res.work.status, 'active')
      // Rebase must have been cleanly aborted — zero conflict markers left on disk
      assert.equal(readFileSync(join(lease.checkoutPath, 'shared.txt'), 'utf8').includes('<<<<<<<'), false)
    }

    assert.equal(rebaseTriggers.length, MAX_AUTO_INTEGRATION_ATTEMPTS)

    // Attempt 3 -> exceeds cap -> escalates to merge_conflict without waking agent again
    kernel.transitionWork(work.id, 'review', { reason: 'ready', actor: 'system:test' })
    const escalated = await queue.enqueueLanding(kernel, work.id)
    assert.equal(escalated.integration.outcome, 'merge_conflict')
    assert.equal(escalated.work.status, 'review')
    assert.equal(rebaseTriggers.length, MAX_AUTO_INTEGRATION_ATTEMPTS)
  })

  it('passes through non-Git folder and null mounts with zero git calls and detects 0-token shared contract drift + delivery_brief_v1 cohorts', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-m3-nongit-drift-'))
    t.after(() => safeRemoveTree(tempRoot))

    const metisHome = join(tempRoot, 'metis-home')
    const dataDir = join(metisHome, 'work')
    const plainFolder = join(tempRoot, 'plain-folder')
    mkdirSync(plainFolder, { recursive: true })
    writeFileSync(join(plainFolder, 'notes.md'), '# Notes\n', 'utf8')

    const leaseCoordinator = new WorkLeaseCoordinator()
    const kernel = createWorkKernel({ dataDir })
    t.after(() => kernel.close())

    // 1. Non-Git folder & null mounts -> 0-Op passthrough
    const folderMount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'folder', rootPath: plainFolder })
    const folderCaps = leaseCoordinator.detectCapabilities(folderMount.rootPath, folderMount.driver)
    assert.equal(folderCaps.supportsCheckpointCommit, false)
    assert.equal(folderCaps.supportsIsolatedIntegration, false)
    assert.equal(folderCaps.supportsMergeBaseDiff, false)

    const folderWork = (
      await kernel.createWork({
        title: 'Plain folder work',
        workspaceMountId: folderMount.id,
        status: 'review',
        actor: 'human',
      })
    ).work
    const nullWork = (
      await kernel.createWork({
        title: 'Zero workspace work',
        status: 'review',
        actor: 'human',
      })
    ).work

    const queue = new WorkIntegrationQueue({ leaseCoordinator })
    assert.equal((await queue.enqueueLanding(kernel, folderWork.id)).integration.outcome, 'passthrough')
    assert.equal((await queue.enqueueLanding(kernel, nullWork.id)).integration.outcome, 'passthrough')

    // 2. Shared contract drift detection + delivery_brief_v1 synthesis
    const repo = createTempGitRepo(tempRoot, 'drift-repo')
    const baseSha = git(repo, ['rev-parse', 'HEAD'])
    mkdirSync(join(repo, 'packages', 'protocol', 'src'), { recursive: true })
    writeFileSync(join(repo, 'packages', 'protocol', 'src', 'work.ts'), 'export const X = 1\n', 'utf8')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-m', 'feat(protocol): update contract'])

    const drift = await detectSharedContractDrift(repo, baseSha, 'main')
    assert.equal(drift.drifted, true)
    assert.deepEqual(drift.driftedPaths, ['packages/protocol/src/work.ts'])

    const bridge = new WorkArtifactBridge({
      getKernelIfOpen: () => kernel,
      getKernel: () => kernel,
      hasLedgerOnDisk: () => true,
    })
    const gitMount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: repo })
    const w = (
      await kernel.createWork({
        title: 'Harvest merge-base delivery brief',
        workspaceMountId: gitMount.id,
        status: 'active',
        actor: 'human',
      })
    ).work
    const run = kernel.startRun({ workId: w.id, kind: 'execute', executorId: 'test', status: 'running' })
    const harvested = await bridge.harvestRunCompletionArtifacts({
      kernel,
      workId: w.id,
      runId: run.id,
      checkoutPath: repo,
      isolationKind: 'git_worktree',
      baseRef: baseSha,
      toolProofs: [{ label: 'pnpm test', status: 'passed', summary: 'ok' }],
    })
    assert.ok(harvested.diffArtifact)
    assert.equal(harvested.diffArtifact.l2Detail.envelopeKind, 'delivery_brief_v1')
    const cohorts = harvested.diffArtifact.l2Detail.cohorts as Array<{ title: string; risk: string }>
    assert.equal(cohorts[0]?.title, 'packages/protocol')
    assert.equal(cohorts[0]?.risk, 'high')
  })

  it('M4 L0 0-Token Review Pre-Gate blocks missing outputs, real conflict markers, and failing proofs while passing clean artifacts', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-m4-pregate-'))
    t.after(() => safeRemoveTree(tempRoot))

    const kernel = createWorkKernel({ dataDir: join(tempRoot, 'work') })
    t.after(() => kernel.close())
    const work = (await kernel.createWork({ title: 'Pre-gate checks', status: 'review', actor: 'human' })).work

    // 1. Missing expected outputs blocked at L0
    const missingRes = runDeterministicReviewPreGate({
      kernel,
      work,
      missingOutputs: [{ title: 'ADR 0017', path: 'docs/decisions/0017.md' }],
      artifacts: [],
    })
    assert.equal(missingRes.passed, false)
    assert.equal(missingRes.code, 'missing_expected_outputs')

    // 2. Real 3-part conflict markers in added diff lines blocked, harmless mention allowed
    assert.equal(
      hasUnresolvedConflictMarkersInDiff('+const marker = "<<<<<<<"\n+console.log(marker)\n'),
      false,
    )
    assert.equal(
      hasUnresolvedConflictMarkersInDiff(
        '+<<<<<<< HEAD\n+ours()\n+=======\n+theirs()\n+>>>>>>> main\n',
      ),
      true,
    )
    const conflictDiff = kernel.recordArtifact({
      workId: work.id,
      kind: 'diff',
      title: 'Conflicted diff',
      content: '+++ b/foo.ts\n+<<<<<<< HEAD\n+a()\n+=======\n+b()\n+>>>>>>> main\n',
      l1Summary: 'diff with conflict',
      actor: 'system:test',
    })
    const conflictRes = runDeterministicReviewPreGate({
      kernel,
      work,
      missingOutputs: [],
      artifacts: [conflictDiff],
    })
    assert.equal(conflictRes.passed, false)
    assert.equal(conflictRes.code, 'unresolved_conflict_markers')

    // 3. Failing test proof blocked at L0; newer passing proof clears it
    const failProof = kernel.recordArtifact({
      workId: work.id,
      kind: 'proof',
      title: 'Tests failed',
      content: '1 failed',
      l1Summary: '验证完成：0 通过，1 失败',
      l2Detail: { passedCount: 0, failedCount: 1 },
      actor: 'system:test',
    })
    const failRes = runDeterministicReviewPreGate({
      kernel,
      work,
      missingOutputs: [],
      artifacts: [failProof],
    })
    assert.equal(failRes.passed, false)
    assert.equal(failRes.code, 'failing_test_proof')

    const verdictFailProof = kernel.recordArtifact({
      workId: work.id,
      kind: 'proof',
      title: 'Manual failed proof without counts',
      content: 'failed check',
      l1Summary: '手动证明失败',
      l2Detail: { verdict: 'failed' },
      actor: 'system:test',
    })
    const verdictFailRes = runDeterministicReviewPreGate({
      kernel,
      work,
      missingOutputs: [],
      artifacts: [verdictFailProof],
    })
    assert.equal(verdictFailRes.passed, false)
    assert.equal(verdictFailRes.code, 'failing_test_proof')

    const passProof = kernel.recordArtifact({
      workId: work.id,
      kind: 'proof',
      title: 'Tests passed',
      content: 'all passed',
      l1Summary: '验证通过：pnpm test',
      l2Detail: { passedCount: 2, failedCount: 0 },
      actor: 'system:test',
    })
    const passRes = runDeterministicReviewPreGate({
      kernel,
      work,
      missingOutputs: [],
      artifacts: [passProof, failProof],
    })
    assert.equal(passRes.passed, true)
  })

  it('Hardening: rejects all-invalid attributedPaths, ref injection, and target branch checked out in another linked worktree', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-m3-hardening-'))
    t.after(() => safeRemoveTree(tempRoot))
    const repoRoot = createTempGitRepo(tempRoot, 'repo')

    // 1. collectMergeBaseDiff must return null (NOT full-repo diff) when all attributedPaths are rejected
    writeFileSync(join(repoRoot, 'README.md'), '# dirty\n', 'utf8')
    const rejectedDiff = await collectMergeBaseDiff(repoRoot, 'HEAD', [
      '../outside.ts',
      '/etc/passwd',
    ])
    assert.equal(rejectedDiff, null)
    git(repoRoot, ['checkout', '--', 'README.md'])

    // 2. detectSharedContractDrift rejects leading-dash option injection refs safely
    const injectedDrift = await detectSharedContractDrift(
      repoRoot,
      '--output=/tmp/metis-should-never-exist',
      'HEAD',
    )
    assert.equal(injectedDrift.drifted, false)
    assert.deepEqual(injectedDrift.allChangedPaths, [])

    // 3. fastForwardTargetBranch refuses to advance a targetBranch currently checked out in another worktree
    const otherBranch = 'other-main-holder'
    git(repoRoot, ['checkout', '-b', otherBranch])
    const targetHolderDir = mkdtempSync(join(tmpdir(), 'metis-target-holder-'))
    t.after(() => {
      try {
        git(repoRoot, ['worktree', 'remove', '--force', targetHolderDir])
      } catch {
        // ignore
      }
      safeRemoveTree(targetHolderDir)
    })
    git(repoRoot, ['worktree', 'add', targetHolderDir, 'main'])

    // Create a descendant commit off main on a feature branch
    git(repoRoot, ['checkout', '-b', 'feat-ahead', 'main'])
    writeFileSync(join(repoRoot, 'ahead.txt'), 'ahead\n', 'utf8')
    git(repoRoot, ['add', 'ahead.txt'])
    git(repoRoot, ['commit', '-m', 'feat: ahead commit'])
    const aheadSha = git(repoRoot, ['rev-parse', 'HEAD'])
    // Move mainRepoRoot back to otherBranch so mainRepoRoot is NOT on `main`
    git(repoRoot, ['checkout', otherBranch])

    const blockedLand = await fastForwardTargetBranch(repoRoot, {
      targetBranch: 'main',
      sourceCommitSha: aheadSha,
      changedPaths: ['ahead.txt'],
    })
    assert.equal(blockedLand.landed, false)
    assert.equal(blockedLand.reason, 'main_dirty_overlap')
    assert.match(blockedLand.stderr ?? '', /another worktree/i)
  })

  it('C1 regression: default isolated dispatch (no explicit baseRef) resolves real targetBranch, harvests merge-base diff after checkpoint, and lands commits onto main', async (t) => {
    assert.equal(isValidGitBranchName('HEAD'), false)
    assert.equal(isValidGitBranchName('FETCH_HEAD'), false)
    assert.equal(isValidGitBranchName('MERGE_HEAD'), false)
    assert.equal(isValidGitBranchName('main'), true)

    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-c1-default-base-'))
    t.after(() => safeRemoveTree(tempRoot))
    const metisHome = join(tempRoot, 'metis-home')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')

    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    t.after(() => kernel.close())

    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })
    const work = (
      await kernel.createWork({
        title: 'Default isolated dispatch without explicit baseRef',
        workspaceMountId: mount.id,
        status: 'active',
        actor: 'human',
      })
    ).work

    // Omit baseRef completely (the default dispatch path!)
    const { lease } = await leaseCoordinator.acquireLeaseForRun({
      kernel,
      workId: work.id,
      mount,
      access: 'read_write',
      isolation: 'isolated',
    })
    assert.notEqual(lease.baseRef, 'HEAD')
    assert.equal(lease.metadata.targetBranch, 'main')
    assert.match(String(lease.metadata.baseCommitSha ?? ''), /^[0-9a-f]{40}$/i)

    // Edit file in isolated worktree, checkpoint commit it (making worktree clean), then harvest merge-base diff
    writeFileSync(join(lease.checkoutPath, 'default-dispatch.txt'), 'shipped cleanly\n', 'utf8')
    const ck = await commitScopedChanges(lease.checkoutPath, {
      message: `wip(work): checkpoint before review (${work.id})`,
    })
    assert.equal(ck.committed, true)

    const bridge = new WorkArtifactBridge({
      getKernelIfOpen: () => kernel,
      getKernel: () => kernel,
      hasLedgerOnDisk: () => true,
    })
    const run = kernel.startRun({
      workId: work.id,
      kind: 'execute',
      executorId: 'session:c1-test',
      status: 'running',
      leaseId: lease.id,
      stage: 'active',
    })
    const harvested = await bridge.harvestRunCompletionArtifacts({
      kernel,
      workId: work.id,
      runId: run.id,
      checkoutPath: lease.checkoutPath,
      isolationKind: 'git_worktree',
      baseRef: String(lease.metadata.targetBranch ?? lease.baseRef),
      stage: 'active',
      originRoleId: 'orchestrator',
      actor: 'system:test',
    })
    assert.ok(harvested.diffArtifact, 'merge-base diff must be harvested even after checkpoint commit')
    assert.equal(harvested.diffArtifact!.l2Detail.envelopeKind, 'delivery_brief_v1')

    kernel.transitionWork(work.id, 'review', { actor: 'system:test' })
    const queue = new WorkIntegrationQueue({ leaseCoordinator })
    const res = await queue.enqueueLanding(kernel, work.id, { actor: 'human' })
    assert.equal(res.integration.outcome, 'landed')
    assert.equal(res.integration.targetBranch, 'main')
    assert.equal(existsSync(join(mainRepo, 'default-dispatch.txt')), true)
    assert.equal(readFileSync(join(mainRepo, 'default-dispatch.txt'), 'utf8'), 'shipped cleanly\n')
    assert.equal(existsSync(lease.checkoutPath), false)
  })

  it('C2 regression: commitScopedChanges isolates temp GIT_INDEX_FILE so unrelated pre-staged human files are NEVER swept into in_place commit', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-c2-staged-iso-'))
    t.after(() => safeRemoveTree(tempRoot))
    const repoRoot = createTempGitRepo(tempRoot, 'repo')

    // Human has already staged an unrelated WIP file in `.git/index`
    writeFileSync(join(repoRoot, 'human-wip.txt'), 'human staged wip\n', 'utf8')
    git(repoRoot, ['add', 'human-wip.txt'])
    assert.equal(git(repoRoot, ['diff', '--cached', '--name-only']), 'human-wip.txt')

    // Work edits its own attributed file (and modifies README.md without staging)
    writeFileSync(join(repoRoot, 'work-feature.txt'), 'work attributed output\n', 'utf8')
    writeFileSync(join(repoRoot, 'other-unstaged.txt'), 'unrelated unstaged\n', 'utf8')

    const res = await commitScopedChanges(repoRoot, {
      message: 'feat(work): scoped in-place commit',
      paths: ['work-feature.txt'],
    })
    assert.equal(res.committed, true)
    assert.deepEqual(res.filesCommitted, ['work-feature.txt'])

    // Verify commit ONLY contains work-feature.txt (NOT human-wip.txt or other-unstaged.txt)
    const committedFiles = git(repoRoot, ['show', '--pretty=', '--name-only', 'HEAD'])
      .split(/\r?\n/)
      .filter(Boolean)
    assert.deepEqual(committedFiles, ['work-feature.txt'])

    // Verify human-wip.txt REMAINS staged in the user's real `.git/index` untouched!
    assert.equal(git(repoRoot, ['diff', '--cached', '--name-only']), 'human-wip.txt')
    // Verify work-feature.txt is clean in working tree & index
    const statusLines = git(repoRoot, ['status', '--porcelain']).split(/\r?\n/).filter(Boolean)
    assert.equal(
      statusLines.some((line) => line.includes('work-feature.txt')),
      false,
    )
    assert.equal(
      statusLines.some((line) => line.startsWith('A  human-wip.txt')),
      true,
    )
  })

  it('C3 regression: action land_integration enforces review status, conflict-freeze, and intentional friction gates', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-c3-land-gate-'))
    t.after(() => safeRemoveTree(tempRoot))
    const service = new MetisWorkService({
      dataDir: join(tempRoot, 'work'),
      cwd: tempRoot,
      autoReviewEnabled: false,
    })
    t.after(() => service.dispose())

    const activeWork = (
      await service.getKernel().createWork({
        title: 'Still active work',
        status: 'active',
        actor: 'human',
      })
    ).work

    await assert.rejects(
      () => service.performAction({ workId: activeWork.id, action: 'land_integration' }),
      (err: unknown) => err instanceof WorkKernelError && err.code === 'ERR_INVALID_INPUT',
    )

    const highRiskWork = (
      await service.getKernel().createWork({
        title: 'High risk irreversible production migration',
        status: 'review',
        traits: { risk: 'high', reversible: false },
        actor: 'human',
      })
    ).work

    await assert.rejects(
      () => service.performAction({ workId: highRiskWork.id, action: 'land_integration' }),
      (err: unknown) => err instanceof WorkHttpError && err.code === 'INTENTIONAL_FRICTION_REQUIRED',
    )

    const detail = service.getItem(highRiskWork.id)
    const checklist = detail.card.l1.actions.find((a) => a.primary)?.requiresChecklist ?? []
    assert.ok(checklist.length > 0)
    const allowed = await service.performAction({
      workId: highRiskWork.id,
      action: 'land_integration',
      checkedItems: [...checklist],
      frictionAck: { confirmed: true, checkedItems: [...checklist] },
    })
    assert.equal(allowed.ok, true)
    assert.equal(allowed.action, 'land_integration')
  })

  it('M3 regression: WorkIntegrationQueue fails closed on shared contract drift when verifyContractDrift is omitted or fails', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-m3-drift-failclosed-'))
    t.after(() => safeRemoveTree(tempRoot))
    const metisHome = join(tempRoot, 'metis-home')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')
    mkdirSync(join(mainRepo, 'packages', 'protocol'), { recursive: true })
    writeFileSync(join(mainRepo, 'packages', 'protocol', 'index.ts'), 'export const v = 1\n', 'utf8')
    git(mainRepo, ['add', '-A'])
    git(mainRepo, ['commit', '-m', 'chore: add protocol anchor'])

    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    t.after(() => kernel.close())

    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })
    const work = (
      await kernel.createWork({
        title: 'Feature with upstream contract drift',
        workspaceMountId: mount.id,
        status: 'active',
        autonomy: 'observe',
        actor: 'human',
      })
    ).work
    const { lease } = await leaseCoordinator.acquireLeaseForRun({
      kernel,
      workId: work.id,
      mount,
      access: 'read_write',
      isolation: 'isolated',
    })

    // Feature edits non-overlapping file
    writeFileSync(join(lease.checkoutPath, 'consumer.ts'), 'export const c = 1\n', 'utf8')
    git(lease.checkoutPath, ['add', 'consumer.ts'])
    git(lease.checkoutPath, ['commit', '-m', 'feat: add consumer'])

    // Upstream main modifies shared contract anchor `packages/protocol/index.ts`
    writeFileSync(join(mainRepo, 'packages', 'protocol', 'index.ts'), 'export const v = 2\n', 'utf8')
    git(mainRepo, ['add', 'packages/protocol/index.ts'])
    git(mainRepo, ['commit', '-m', 'feat: breaking protocol v2'])

    kernel.transitionWork(work.id, 'review', { actor: 'system:test' })

    const rebaseTurns: TriggerIntegrationRebaseInput[] = []
    // Intentionally omit verifyContractDrift -> MUST fail closed and bounce for re-verification!
    const queue = new WorkIntegrationQueue({
      leaseCoordinator,
      triggerRebaseTurn: async (input) => {
        rebaseTurns.push(input)
        return true
      },
    })
    const res = await queue.enqueueLanding(kernel, work.id, { actor: 'system:auto_pass' })
    assert.equal(res.integration.outcome, 'rebase_triggered')
    assert.equal(rebaseTurns.length, 1)
    assert.equal(rebaseTurns[0]!.reason, 'contract_drift_failed')
    assert.deepEqual(rebaseTurns[0]!.driftPaths, ['packages/protocol/index.ts'])
    // Main must NOT have received unverified consumer.ts
    assert.equal(existsSync(join(mainRepo, 'consumer.ts')), false)
  })

  it('M1 & M4 regressions: handleAuditRunCompleted preserves review_brief_v1 without duplicate fresh cards and L0 pre-gate rolls back on dispatch error', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-m1-m4-reactor-'))
    t.after(() => safeRemoveTree(tempRoot))
    const kernel = createWorkKernel({ dataDir: join(tempRoot, 'work') })
    t.after(() => kernel.close())

    const eventBus = new WorkHostEventBus()
    const sessionEventBus = new SessionEventBus()
    const leaseCoordinator = new WorkLeaseCoordinator()
    const artifactBridge = new WorkArtifactBridge({
      getKernelIfOpen: () => kernel,
      getKernel: () => kernel,
      hasLedgerOnDisk: () => true,
    })

    const sentFeedback: Array<{ sessionId: string; summary: string; findings: readonly string[] }> = []
    let failDispatch = true

    const reactor = new WorkLifecycleReactor({
      getKernelIfOpen: () => kernel,
      getKernel: () => kernel,
      hasLedgerOnDisk: () => true,
      eventBus,
      sessionEventBus,
      leaseCoordinator,
      artifactBridge,
      autoReviewEnabled: true,
      hostRuntime: {
        listSessions: async () => ({
          sessions: [
            {
              sessionId: 'sess-exec-1',
              title: 'Exec',
              cwd: tempRoot,
              state: 'idle',
              roleId: 'orchestrator',
              engineId: 'dsh',
              origin: 'user',
              createdAt: '2026-12-28T00:00:00.000Z',
              updatedAt: '2026-12-28T00:00:00.000Z',
            },
          ],
        }),
        getSessionEvents: async () => ({ events: [] }),
        sendSystemExecutionTurn: async (sid, input) => {
          if (failDispatch) throw new Error('simulated dispatch failure')
          sentFeedback.push({
            sessionId: sid,
            summary: input.reviewFeedback?.summary ?? '',
            findings: input.reviewFeedback?.findings ?? [],
          })
          return { ok: true }
        },
        createSession: async () => ({ sessionId: 'sess-unused' }),
        sendPrompt: async () => ({ ok: true }),
        cancelSession: async () => ({ ok: true }),
        archiveSession: async () => ({ ok: true }),
      },
    })
    t.after(() => reactor.dispose())

    // 1. M4: L0 pre-gate bounce failure must roll back to `review` + `awaiting_human` (never stranded in `active`)
    const workM4 = (
      await kernel.createWork({
        title: 'M4 pre-gate rollback work',
        status: 'review',
        autonomy: 'observe',
        expectedOutputs: [{ title: 'Required report', path: 'missing-report.md' }],
        actor: 'human',
      })
    ).work
    const execRun = kernel.startRun({
      workId: workM4.id,
      kind: 'execute',
      executorId: 'session:sess-exec-1',
      status: 'completed',
      stage: 'active',
    })
    kernel.bindSessionToWork('sess-exec-1', workM4.id, { runId: execRun.id, actor: 'human' })

    await reactor.evaluateWorkInReview(kernel, workM4.id, execRun.id)
    const afterRollback = kernel.requireWork(workM4.id)
    assert.equal(afterRollback.status, 'review', 'failed L0 bounce must roll back to review')
    assert.equal(Number(afterRollback.traits.autoReworkCount ?? 0), 0)
    assert.equal(reactor.computeLiveExecution(kernel, afterRollback).state, 'awaiting_human')

    // 2. M1: audit completion preserves review_brief_v1, supersedes duplicate reported card, and formats findings[] on rework
    failDispatch = false
    const workM1 = (
      await kernel.createWork({
        title: 'M1 review_brief_v1 preservation',
        status: 'review',
        autonomy: 'observe',
        actor: 'human',
      })
    ).work
    const m1ExecRun = kernel.startRun({
      workId: workM1.id,
      kind: 'execute',
      executorId: 'session:sess-exec-1',
      status: 'completed',
      stage: 'active',
    })
    kernel.bindSessionToWork('sess-exec-1', workM1.id, { runId: m1ExecRun.id, actor: 'human' })

    const auditRun = kernel.startRun({
      workId: workM1.id,
      kind: 'audit',
      executorId: 'audit:reviewer:sess-rev-1',
      status: 'running',
      stage: 'review',
    })
    const reportedBriefArt = kernel.recordArtifact({
      workId: workM1.id,
      runId: auditRun.id,
      kind: 'review',
      title: 'Structured Review Report',
      content: '# Full Markdown Review\nDetailed finding.',
      l1Summary: '发现 1 处严重边界缺陷',
      l2Detail: {
        envelopeKind: 'review_brief_v1',
        verdict: 'changes_requested',
        counts: { critical: 1, major: 0, minor: 0 },
        criteriaMatrix: [{ criterion: '边界安全', status: 'failed', evidence: 'missing guard' }],
        findings: [
          {
            severity: 'critical',
            title: 'Missing guard',
            location: 'src/foo.ts:12',
            scenario: 'Null input crashes handler',
            fix: 'Validate input early',
          },
        ],
      },
      stage: 'review',
      originRoleId: 'reviewer',
      actor: 'mcp:reviewer',
    })
    kernel.appendEvent({
      workId: workM1.id,
      runId: auditRun.id,
      actor: 'mcp:reviewer',
      type: 'signal.report_artifact',
      payload: {
        artifactId: reportedBriefArt.id,
        artifactKind: 'review',
        verdict: 'changes_requested',
        summary: '发现 1 处严重边界缺陷',
      },
    })

    // Invoke handleAuditRunCompleted via private method call to verify exact preservation + rework dispatch
    await (
      reactor as unknown as {
        handleAuditRunCompleted: (
          k: typeof kernel,
          w: typeof workM1,
          sid: string,
          run: typeof auditRun,
        ) => Promise<void>
      }
    ).handleAuditRunCompleted(kernel, workM1, 'sess-rev-1', auditRun)

    const freshReviews = kernel.listArtifacts({
      workId: workM1.id,
      kinds: ['review'],
      freshness: 'fresh',
    })
    assert.equal(freshReviews.length, 1, 'duplicate reported review card must be superseded')
    assert.equal(freshReviews[0]!.l2Detail.envelopeKind, 'review_brief_v1')
    const parsedEnvelope = parseWorkArtifactL2Envelope(freshReviews[0]!.l2Detail)
    assert.ok(parsedEnvelope && parsedEnvelope.envelopeKind === 'review_brief_v1')
    assert.equal(parsedEnvelope.criteriaMatrix.length, 1)
    assert.ok(Array.isArray(freshReviews[0]!.l2Detail.findings))
    assert.ok(freshReviews[0]!.l1Summary.length <= 100)
    assert.equal(sentFeedback.length, 1)
    assert.ok(
      sentFeedback[0]!.findings.some((line) => line.includes('[CRITICAL]') && line.includes('Missing guard')),
      'structured review_brief_v1 findings[] must be formatted into rework feedback',
    )
  })

  it('Round 2 C1 regression: after Attempt 1 conflicts and orchestrator rebases onto main & resolves, Attempt 2 lands cleanly without re-conflicting', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-r2-c1-rebase-heal-'))
    t.after(() => safeRemoveTree(tempRoot))
    const metisHome = join(tempRoot, 'metis-home')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')

    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    t.after(() => kernel.close())

    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })
    const work = (
      await kernel.createWork({
        title: 'Self-healing rebase landing work',
        workspaceMountId: mount.id,
        status: 'active',
        autonomy: 'observe',
        actor: 'human',
      })
    ).work

    const { lease } = await leaseCoordinator.acquireLeaseForRun({
      kernel,
      workId: work.id,
      mount,
      access: 'read_write',
      isolation: 'isolated',
    })

    // Feature edits shared.txt in isolated worktree (branched from commit A)
    writeFileSync(join(lease.checkoutPath, 'shared.txt'), 'feature-change\n', 'utf8')
    git(lease.checkoutPath, ['add', 'shared.txt'])
    git(lease.checkoutPath, ['commit', '-m', 'feat: update shared.txt'])

    // Upstream main lands conflicting commit B on shared.txt
    writeFileSync(join(mainRepo, 'shared.txt'), 'upstream-main-change\n', 'utf8')
    git(mainRepo, ['add', 'shared.txt'])
    git(mainRepo, ['commit', '-m', 'feat: upstream change on main'])

    kernel.transitionWork(work.id, 'review', { actor: 'system:test' })

    const queue = new WorkIntegrationQueue({
      leaseCoordinator,
      triggerRebaseTurn: async () => true,
    })

    // Attempt 1: conflicts -> aborts rebase cleanly and triggers orchestrator rebase
    const attempt1 = await queue.enqueueLanding(kernel, work.id, { actor: 'system:auto_pass' })
    assert.equal(attempt1.integration.outcome, 'rebase_triggered')
    assert.equal(kernel.requireWork(work.id).status, 'active')

    // Simulate orchestrator rebasing onto `main`, resolving conflict cleanly, and continuing rebase
    try {
      git(lease.checkoutPath, ['rebase', 'main'])
    } catch {
      writeFileSync(
        join(lease.checkoutPath, 'shared.txt'),
        'upstream-main-change\nfeature-change\n',
        'utf8',
      )
      git(lease.checkoutPath, ['add', 'shared.txt'])
      execFileSync('git', ['-c', 'core.editor=true', 'rebase', '--continue'], {
        cwd: lease.checkoutPath,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GIT_EDITOR: 'true',
          GIT_AUTHOR_NAME: 'Metis Test',
          GIT_AUTHOR_EMAIL: 'metis-test@local',
          GIT_COMMITTER_NAME: 'Metis Test',
          GIT_COMMITTER_EMAIL: 'metis-test@local',
        },
      })
    }

    // Re-enter review and attempt landing #2 -> MUST land cleanly onto `main`!
    kernel.transitionWork(work.id, 'review', { actor: 'system:test' })
    const attempt2 = await queue.enqueueLanding(kernel, work.id, { actor: 'system:auto_pass' })
    assert.equal(attempt2.integration.outcome, 'landed')
    assert.equal(attempt2.work.status, 'done')
    assert.equal(
      readFileSync(join(mainRepo, 'shared.txt'), 'utf8'),
      'upstream-main-change\nfeature-change\n',
    )
    assert.equal(existsSync(lease.checkoutPath), false)
  })

  it('Round 2 C2 & M2 regressions: Reactor preserves awaiting_landing/rebase_triggered without clobbering or spawning concurrent reviewer, and pre-creates running rebase Run', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-r2-c2-m2-'))
    t.after(() => safeRemoveTree(tempRoot))
    const metisHome = join(tempRoot, 'metis-home')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')

    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    t.after(() => kernel.close())

    const eventBus = new WorkHostEventBus()
    const sessionEventBus = new SessionEventBus()
    const artifactBridge = new WorkArtifactBridge({
      getKernelIfOpen: () => kernel,
      getKernel: () => kernel,
      hasLedgerOnDisk: () => true,
    })

    let createdReviewerSessions = 0
    const rebaseDispatches: Array<{ sessionId: string; targetBranch: string }> = []

    const reactor = new WorkLifecycleReactor({
      getKernelIfOpen: () => kernel,
      getKernel: () => kernel,
      hasLedgerOnDisk: () => true,
      eventBus,
      sessionEventBus,
      leaseCoordinator,
      artifactBridge,
      autoReviewEnabled: true,
      hostRuntime: {
        listSessions: async () => ({
          sessions: [
            {
              sessionId: 'sess-orch-r2',
              title: 'Orch',
              cwd: mainRepo,
              state: 'idle',
              roleId: 'orchestrator',
              engineId: 'dsh',
              origin: 'user',
              createdAt: '2026-12-28T00:00:00.000Z',
              updatedAt: '2026-12-28T00:00:00.000Z',
            },
          ],
        }),
        getSessionEvents: async () => ({ events: [] }),
        sendSystemExecutionTurn: async (sid, input) => {
          if (input.kind === 'integration_rebase') {
            rebaseDispatches.push({
              sessionId: sid,
              targetBranch: input.integrationRebase?.targetBranch ?? '',
            })
          }
          return { ok: true }
        },
        createSession: async () => {
          createdReviewerSessions += 1
          return { sessionId: `sess-rev-unwanted-${createdReviewerSessions}` }
        },
        sendPrompt: async () => ({ ok: true }),
        cancelSession: async () => ({ ok: true }),
        archiveSession: async () => ({ ok: true }),
      },
    })
    t.after(() => reactor.dispose())

    const queue = new WorkIntegrationQueue({
      leaseCoordinator,
      onLiveExecution: (wid, live) => reactor.updateLiveExecution(wid, live),
      triggerRebaseTurn: (input) => reactor.triggerIntegrationRebaseTurn(input),
    })
    reactor.setIntegrationQueue(queue)

    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })

    // Part A: Approved independent review hits main_dirty_overlap -> MUST preserve `awaiting_landing` (NOT overwrite to `awaiting_human`)!
    const workA = (
      await kernel.createWork({
        title: 'Approved review awaiting landing',
        workspaceMountId: mount.id,
        status: 'active',
        autonomy: 'observe',
        actor: 'human',
      })
    ).work
    const leaseA = (
      await leaseCoordinator.acquireLeaseForRun({
        kernel,
        workId: workA.id,
        mount,
        access: 'read_write',
        isolation: 'isolated',
      })
    ).lease
    writeFileSync(join(leaseA.checkoutPath, 'README.md'), '# from workA\n', 'utf8')
    git(leaseA.checkoutPath, ['add', 'README.md'])
    git(leaseA.checkoutPath, ['commit', '-m', 'feat: workA readme'])

    const execRunA = kernel.startRun({
      workId: workA.id,
      kind: 'execute',
      executorId: 'session:sess-orch-r2',
      status: 'completed',
      leaseId: leaseA.id,
      stage: 'active',
    })
    kernel.bindSessionToWork('sess-orch-r2', workA.id, { runId: execRunA.id, actor: 'human' })
    kernel.transitionWork(workA.id, 'review', { actor: 'system:test' })
    const snapshotKeyA = `${execRunA.id}:nodiff:${leaseA.refName ?? 'inplace'}`
    const auditRunA = kernel.startRun({
      workId: workA.id,
      kind: 'audit',
      executorId: 'audit:reviewer:sess-rev-a',
      status: 'completed',
      stage: 'review',
    })
    kernel.recordArtifact({
      workId: workA.id,
      runId: auditRunA.id,
      kind: 'review',
      title: 'Approved review',
      content: 'APPROVED',
      l1Summary: '审查通过',
      l2Detail: {
        verdict: 'approved',
        snapshotKey: snapshotKeyA,
        reviewedRunId: execRunA.id,
        reviewerSessionId: 'sess-rev-a',
      },
      stage: 'review',
      originRoleId: 'reviewer',
      actor: 'system:reviewer',
    })

    // Dirty README.md on main so Refinery returns `awaiting_landing`
    writeFileSync(join(mainRepo, 'README.md'), '# human dirty wip\n', 'utf8')
    await reactor.evaluateWorkInReview(kernel, workA.id, execRunA.id)
    assert.equal(
      reactor.computeLiveExecution(kernel, kernel.requireWork(workA.id)).state,
      'awaiting_landing',
      'evaluateWorkInReview must NOT overwrite awaiting_landing with awaiting_human',
    )
    assert.equal(createdReviewerSessions, 0)
    git(mainRepo, ['checkout', '--', 'README.md'])

    // Part B: `sizingTier === 'atomic'` work hits merge conflict -> MUST trigger rebase with pre-created running Run & NEVER spawn concurrent reviewer!
    const workB = (
      await kernel.createWork({
        title: 'Atomic conflict work',
        workspaceMountId: mount.id,
        status: 'active',
        sizingTier: 'atomic',
        autonomy: 'observe',
        actor: 'human',
      })
    ).work
    const leaseB = (
      await leaseCoordinator.acquireLeaseForRun({
        kernel,
        workId: workB.id,
        mount,
        access: 'read_write',
        isolation: 'isolated',
      })
    ).lease
    writeFileSync(join(leaseB.checkoutPath, 'shared.txt'), 'atomic-conflict-side\n', 'utf8')
    git(leaseB.checkoutPath, ['add', 'shared.txt'])
    git(leaseB.checkoutPath, ['commit', '-m', 'fix: atomic edit'])

    // Advance main with conflicting edit to shared.txt
    writeFileSync(join(mainRepo, 'shared.txt'), 'main-conflict-side\n', 'utf8')
    git(mainRepo, ['add', 'shared.txt'])
    git(mainRepo, ['commit', '-m', 'feat: main edit'])

    const execRunB = kernel.startRun({
      workId: workB.id,
      kind: 'execute',
      executorId: 'session:sess-orch-r2',
      status: 'completed',
      leaseId: leaseB.id,
      stage: 'active',
    })
    kernel.bindSessionToWork('sess-orch-r2', workB.id, { runId: execRunB.id, actor: 'human' })
    kernel.recordArtifact({
      workId: workB.id,
      runId: execRunB.id,
      kind: 'proof',
      title: 'Atomic unit test pass',
      content: '1 passed',
      l1Summary: '验证通过',
      l2Detail: { passedCount: 1, failedCount: 0 },
      stage: 'active',
      originRoleId: 'orchestrator',
      actor: 'system:test',
    })
    kernel.transitionWork(workB.id, 'review', { actor: 'system:test' })

    await reactor.evaluateWorkInReview(kernel, workB.id, execRunB.id)
    assert.equal(createdReviewerSessions, 0, 'atomic work handled by Refinery must NEVER spawn concurrent reviewer')
    assert.equal(rebaseDispatches.length, 1)
    assert.equal(rebaseDispatches[0]!.sessionId, 'sess-orch-r2')
    assert.equal(kernel.requireWork(workB.id).status, 'active')
    const runningRebaseRuns = kernel.listRuns({
      workId: workB.id,
      kind: 'execute',
      statuses: ['running'],
    })
    assert.equal(runningRebaseRuns.length, 1, 'triggerIntegrationRebaseTurn must pre-create & bind a running execute Run')
    const liveB = reactor.computeLiveExecution(kernel, kernel.requireWork(workB.id))
    assert.equal(liveB.state, 'running')
    assert.equal(liveB.runId, runningRebaseRuns[0]!.id)
    assert.equal(liveB.sessionId, 'sess-orch-r2')
  })

  it('Round 2 M1 regression: handles non-ASCII Chinese filenames cleanly in commitScopedChanges index sync and fastForwardTargetBranch dirty overlap', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-r2-m1-utf8-'))
    t.after(() => safeRemoveTree(tempRoot))
    const metisHome = join(tempRoot, 'metis-home')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')

    // 1. commitScopedChanges with Chinese path + unrelated pre-staged human file
    mkdirSync(join(mainRepo, 'docs'), { recursive: true })
    writeFileSync(join(mainRepo, 'human-wip.txt'), 'human staged wip\n', 'utf8')
    git(mainRepo, ['add', 'human-wip.txt'])
    const cnRelPath = 'docs/中文设计.md'
    writeFileSync(join(mainRepo, cnRelPath), '# 中文设计文档\n', 'utf8')

    const scopedRes = await commitScopedChanges(mainRepo, {
      message: 'docs(work): add chinese design doc',
      paths: [cnRelPath],
    })
    assert.equal(scopedRes.committed, true)
    assert.deepEqual(scopedRes.filesCommitted, [cnRelPath])

    // `.git/index` MUST be cleanly synced for docs/中文设计.md (no `D ` staged deletion!) while human-wip.txt stays staged
    const statusOut = git(mainRepo, ['-c', 'core.quotePath=false', 'status', '--porcelain'])
    assert.equal(
      statusOut.includes('中文设计.md'),
      false,
      `Chinese file must be clean in index & worktree, got:\n${statusOut}`,
    )
    assert.equal(statusOut.trim(), 'A  human-wip.txt')
    git(mainRepo, ['reset', 'HEAD', '--', 'human-wip.txt'])
    safeRemoveTree(join(mainRepo, 'human-wip.txt'))

    // 2. fastForwardTargetBranch dirty-overlap check on Chinese path via isolated worktree
    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    t.after(() => kernel.close())
    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })
    const work = (
      await kernel.createWork({
        title: 'Chinese path overlap test',
        workspaceMountId: mount.id,
        status: 'active',
        actor: 'human',
      })
    ).work
    const { lease } = await leaseCoordinator.acquireLeaseForRun({
      kernel,
      workId: work.id,
      mount,
      access: 'read_write',
      isolation: 'isolated',
    })
    writeFileSync(join(lease.checkoutPath, cnRelPath), '# 隔离分支更新\n', 'utf8')
    git(lease.checkoutPath, ['add', cnRelPath])
    git(lease.checkoutPath, ['commit', '-m', 'docs: update chinese doc in worktree'])

    // Dirty the exact same Chinese file on main
    writeFileSync(join(mainRepo, cnRelPath), '# 主仓未提交修改\n', 'utf8')
    kernel.transitionWork(work.id, 'review', { actor: 'system:test' })
    const queue = new WorkIntegrationQueue({ leaseCoordinator })
    const blocked = await queue.enqueueLanding(kernel, work.id, { actor: 'human' })
    assert.equal(blocked.integration.outcome, 'awaiting_landing')
    assert.deepEqual(blocked.integration.overlappingPaths, [cnRelPath])
    assert.equal(readFileSync(join(mainRepo, cnRelPath), 'utf8'), '# 主仓未提交修改\n')
  })

  it('Round 3 C1 & Minor 2 regressions: verifyContractDrift stays enforced across retries after unverified rebase, and atomic fast-track rejects stale pre-rework proofs', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-r3-c1-drift-retry-'))
    t.after(() => safeRemoveTree(tempRoot))
    const metisHome = join(tempRoot, 'metis-home')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')
    mkdirSync(join(mainRepo, 'packages', 'protocol'), { recursive: true })
    writeFileSync(join(mainRepo, 'packages', 'protocol', 'index.ts'), 'export const v = 1\n', 'utf8')
    git(mainRepo, ['add', '-A'])
    git(mainRepo, ['commit', '-m', 'chore: add protocol v1'])

    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    t.after(() => kernel.close())
    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })

    // --- Part A (Round 3 C1): Contract drift MUST NOT be bypassed on retry after unverified rebase ---
    const work = (
      await kernel.createWork({
        title: 'Contract drift retry enforcement',
        workspaceMountId: mount.id,
        status: 'active',
        autonomy: 'observe',
        actor: 'human',
      })
    ).work
    const { lease } = await leaseCoordinator.acquireLeaseForRun({
      kernel,
      workId: work.id,
      mount,
      access: 'read_write',
      isolation: 'isolated',
    })
    writeFileSync(join(lease.checkoutPath, 'consumer.ts'), 'export const c = 1\n', 'utf8')
    git(lease.checkoutPath, ['add', 'consumer.ts'])
    git(lease.checkoutPath, ['commit', '-m', 'feat: add consumer'])

    // Upstream main lands breaking protocol contract anchor change B
    writeFileSync(join(mainRepo, 'packages', 'protocol', 'index.ts'), 'export const v = 2\n', 'utf8')
    git(mainRepo, ['add', 'packages/protocol/index.ts'])
    git(mainRepo, ['commit', '-m', 'feat: protocol v2'])
    const mainShaB = git(mainRepo, ['rev-parse', 'HEAD'])

    kernel.transitionWork(work.id, 'review', { actor: 'system:test' })

    let verifyCalls = 0
    let allowVerifyPass = false
    const queue = new WorkIntegrationQueue({
      leaseCoordinator,
      verifyContractDrift: async (_checkoutPath, driftedPaths) => {
        verifyCalls += 1
        assert.deepEqual(driftedPaths, ['packages/protocol/index.ts'])
        return allowVerifyPass
          ? { ok: true, summary: 'typecheck ok' }
          : { ok: false, summary: 'TS2322 type mismatch against protocol v2' }
      },
      triggerRebaseTurn: async () => true,
    })

    // Attempt 1: rebase succeeds textually onto B, drift detected, verifyContractDrift FAILS -> bounces to active!
    const attempt1 = await queue.enqueueLanding(kernel, work.id, { actor: 'system:auto_pass' })
    assert.equal(attempt1.integration.outcome, 'rebase_triggered')
    assert.equal(verifyCalls, 1)
    assert.equal(existsSync(join(mainRepo, 'consumer.ts')), false)

    // Attempt 2 (retry / human land_integration) while verifyContractDrift STILL fails:
    // MUST STILL invoke verifyContractDrift (NOT skip because worktree is already rebased onto B!)
    kernel.transitionWork(work.id, 'review', { actor: 'system:test' })
    const attempt2 = await queue.enqueueLanding(kernel, work.id, {
      actor: 'human',
      skipAutoRebase: true,
    })
    assert.equal(attempt2.integration.outcome, 'merge_conflict')
    assert.equal(verifyCalls, 2, 'Attempt 2 MUST re-invoke verifyContractDrift instead of bypassing it')
    assert.equal(existsSync(join(mainRepo, 'consumer.ts')), false)

    // Attempt 3: once verifyContractDrift succeeds -> lands cleanly onto main & records verified target!
    allowVerifyPass = true
    const attempt3 = await queue.enqueueLanding(kernel, work.id, {
      actor: 'human',
      skipAutoRebase: true,
    })
    assert.equal(attempt3.integration.outcome, 'landed')
    assert.equal(verifyCalls, 3)
    assert.equal(existsSync(join(mainRepo, 'consumer.ts')), true)
    assert.notEqual(git(mainRepo, ['rev-parse', 'HEAD']), mainShaB)

    // --- Part B (Round 3 Minor 2): atomic fast-track rejects stale Run 1 proof after newer Run 2 ---
    const atomicWork = (
      await kernel.createWork({
        title: 'Atomic rework stale proof check',
        status: 'active',
        sizingTier: 'atomic',
        autonomy: 'observe',
        actor: 'human',
      })
    ).work
    const run1 = kernel.startRun({
      workId: atomicWork.id,
      kind: 'execute',
      executorId: 'session:sess-atomic',
      status: 'completed',
      stage: 'active',
    })
    kernel.recordArtifact({
      workId: atomicWork.id,
      runId: run1.id,
      kind: 'proof',
      title: 'Old Run 1 passing proof',
      content: 'passed',
      l1Summary: 'Run 1 验证通过',
      l2Detail: { passedCount: 1, failedCount: 0 },
      stage: 'active',
      originRoleId: 'orchestrator',
      actor: 'system:test',
    })
    // Wait 5ms so Run 2 has a strictly later startedAt timestamp than Run 1's proof
    await new Promise((r) => setTimeout(r, 5))
    const run2 = kernel.startRun({
      workId: atomicWork.id,
      kind: 'execute',
      executorId: 'session:sess-atomic',
      status: 'completed',
      stage: 'active',
    })
    assert.notEqual(run2.id, run1.id)
    kernel.transitionWork(atomicWork.id, 'review', { actor: 'system:test' })

    const reactor = new WorkLifecycleReactor({
      getKernelIfOpen: () => kernel,
      getKernel: () => kernel,
      hasLedgerOnDisk: () => true,
      eventBus: new WorkHostEventBus(),
      sessionEventBus: new SessionEventBus(),
      leaseCoordinator,
      artifactBridge: new WorkArtifactBridge({
        getKernelIfOpen: () => kernel,
        getKernel: () => kernel,
        hasLedgerOnDisk: () => true,
      }),
      autoReviewEnabled: false,
    })
    t.after(() => reactor.dispose())

    const fastTracked = await reactor.tryFastTrackAndParentRollup(kernel, atomicWork.id)
    assert.equal(fastTracked, false, 'atomic fast-track MUST reject stale pre-rework Run 1 proof')
    assert.equal(kernel.requireWork(atomicWork.id).status, 'review')
  })

  it('Round 4 regressions: long-path git_worktree delivery_brief_v1 keeps full untruncated paths & high-risk cohorts, and Refinery drift check closes TOCTOU race', async (t) => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'metis-r4-regressions-'))
    t.after(() => safeRemoveTree(tempRoot))
    const metisHome = join(tempRoot, 'metis-home')
    const kernel = createWorkKernel({ dataDir: join(metisHome, 'work') })
    t.after(() => kernel.close())
    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })

    // --- Part A (Round 4 Major #1): Long-path (>70 chars) delivery_brief_v1 after checkpoint commit ---
    const longRepo = createTempGitRepo(tempRoot, 'long-paths-repo')
    const baseSha = git(longRepo, ['rev-parse', 'HEAD'])
    const uiLongPath =
      'apps/desktop/renderer/components/nested/work-os/WorkArtifactBriefCardsDetailView.tsx'
    const protoLongPath =
      'packages/protocol/src/contracts/work-os/very-long-shared-contract-definition.ts'
    mkdirSync(join(longRepo, 'apps', 'desktop', 'renderer', 'components', 'nested', 'work-os'), {
      recursive: true,
    })
    mkdirSync(join(longRepo, 'packages', 'protocol', 'src', 'contracts', 'work-os'), {
      recursive: true,
    })
    const filler = Array.from({ length: 24 }, (_, idx) => `export const LINE_${idx} = ${idx}`).join(
      '\n',
    )
    writeFileSync(join(longRepo, uiLongPath), `${filler}\n`, 'utf8')
    writeFileSync(join(longRepo, protoLongPath), `${filler}\n`, 'utf8')
    git(longRepo, ['add', '-A'])
    // Stage 1 checkpoint commit leaves working tree clean (`git status --short` === '')
    git(longRepo, ['commit', '-m', 'wip(work): checkpoint long paths'])
    assert.equal(git(longRepo, ['status', '--short']), '')

    // Confirm raw `git diff --stat` indeed truncates these long paths with `.../`
    const rawStat = git(longRepo, ['diff', '--stat', baseSha])
    assert.match(rawStat, /\.\.\.\//, 'test fixture must exercise 80-col git diff --stat truncation')

    const longMount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: longRepo })
    const longWork = (
      await kernel.createWork({
        title: 'Long path brief harvest',
        workspaceMountId: longMount.id,
        status: 'active',
        actor: 'human',
      })
    ).work
    const longRun = kernel.startRun({
      workId: longWork.id,
      kind: 'execute',
      executorId: 'test',
      status: 'running',
    })
    const bridge = new WorkArtifactBridge({
      getKernelIfOpen: () => kernel,
      getKernel: () => kernel,
      hasLedgerOnDisk: () => true,
    })
    const harvested = await bridge.harvestRunCompletionArtifacts({
      kernel,
      workId: longWork.id,
      runId: longRun.id,
      checkoutPath: longRepo,
      isolationKind: 'git_worktree',
      baseRef: baseSha,
      toolProofs: [{ label: 'pnpm test', status: 'passed', summary: 'ok' }],
    })
    assert.ok(harvested.diffArtifact)
    assert.equal(harvested.diffArtifact.l2Detail.envelopeKind, 'delivery_brief_v1')
    const cohorts = harvested.diffArtifact.l2Detail.cohorts as Array<{
      title: string
      risk: string
      paths: string[]
    }>
    assert.ok(
      cohorts.every((c) => c.title !== '...' && c.paths.every((p) => !p.startsWith('.../'))),
      `cohorts must never contain truncated ".../" paths, got: ${JSON.stringify(cohorts)}`,
    )
    const desktopCohort = cohorts.find((c) => c.title === 'apps/desktop')
    const protoCohort = cohorts.find((c) => c.title === 'packages/protocol')
    assert.ok(desktopCohort, 'expected apps/desktop cohort')
    assert.deepEqual(desktopCohort.paths, [uiLongPath])
    assert.ok(protoCohort, 'expected packages/protocol cohort')
    assert.equal(protoCohort.risk, 'high')
    assert.deepEqual(protoCohort.paths, [protoLongPath])

    // --- Part B (Round 4 Major #2): Concurrent external commit during verifyContractDrift MUST NOT bypass drift gate ---
    const toctouRepo = createTempGitRepo(tempRoot, 'toctou-repo')
    mkdirSync(join(toctouRepo, 'packages', 'protocol', 'src'), { recursive: true })
    writeFileSync(join(toctouRepo, 'packages', 'protocol', 'index.ts'), 'export const v = 1\n', 'utf8')
    git(toctouRepo, ['add', '-A'])
    git(toctouRepo, ['commit', '-m', 'chore: protocol v1'])

    const toctouMount = leaseCoordinator.upsertLogicalMount(kernel, {
      driver: 'git',
      rootPath: toctouRepo,
    })
    const toctouWork = (
      await kernel.createWork({
        title: 'Refinery TOCTOU drift gate',
        workspaceMountId: toctouMount.id,
        status: 'active',
        autonomy: 'observe',
        actor: 'human',
      })
    ).work
    const { lease } = await leaseCoordinator.acquireLeaseForRun({
      kernel,
      workId: toctouWork.id,
      mount: toctouMount,
      access: 'read_write',
      isolation: 'isolated',
    })
    writeFileSync(join(lease.checkoutPath, 'feature.ts'), 'export const f = 1\n', 'utf8')
    git(lease.checkoutPath, ['add', 'feature.ts'])
    git(lease.checkoutPath, ['commit', '-m', 'feat: add feature'])

    // Upstream main advances to B (modifies packages/protocol/index.ts)
    writeFileSync(join(toctouRepo, 'packages', 'protocol', 'index.ts'), 'export const v = 2\n', 'utf8')
    git(toctouRepo, ['add', 'packages/protocol/index.ts'])
    git(toctouRepo, ['commit', '-m', 'feat: protocol v2'])
    const mainShaB = git(toctouRepo, ['rev-parse', 'HEAD'])

    kernel.transitionWork(toctouWork.id, 'review', { actor: 'system:test' })

    const seenDrifts: Array<readonly string[]> = []
    let mainShaC = ''
    const queue = new WorkIntegrationQueue({
      leaseCoordinator,
      verifyContractDrift: async (_checkoutPath, driftedPaths) => {
        seenDrifts.push([...driftedPaths])
        if (seenDrifts.length === 1) {
          // Simulate an external process advancing `main` to C with another shared contract change
          // DURING async verifyContractDrift(W_on_B)!
          writeFileSync(
            join(toctouRepo, 'packages', 'protocol', 'src', 'schema-v3.ts'),
            'export const SCHEMA_V3 = 3\n',
            'utf8',
          )
          git(toctouRepo, ['add', 'packages/protocol/src/schema-v3.ts'])
          git(toctouRepo, ['commit', '-m', 'feat: protocol schema v3 during verify'])
          mainShaC = git(toctouRepo, ['rev-parse', 'HEAD'])
        }
        return { ok: true, summary: 'typecheck passed' }
      },
    })

    // Attempt 1: verifyContractDrift verified W_on_B (against B), then fast-forward fails because main moved to C.
    const attempt1 = await queue.enqueueLanding(kernel, toctouWork.id, {
      actor: 'human',
      skipAutoRebase: true,
    })
    assert.equal(attempt1.integration.outcome, 'merge_conflict')
    assert.equal(seenDrifts.length, 1)
    assert.deepEqual(seenDrifts[0], ['packages/protocol/index.ts'])
    assert.notEqual(mainShaC, '')
    assert.notEqual(mainShaC, mainShaB)
    // CRITICAL: persisted verifiedContractTargetSha MUST be B (actually verified), NEVER unverified C!
    assert.equal(kernel.requireWork(toctouWork.id).traits.verifiedContractTargetSha, mainShaB)
    assert.equal(existsSync(join(toctouRepo, 'feature.ts')), false)

    // Attempt 2: rebases onto C; drift radar compares B..C -> MUST detect schema-v3.ts and re-verify!
    const attempt2 = await queue.enqueueLanding(kernel, toctouWork.id, {
      actor: 'human',
      skipAutoRebase: true,
    })
    assert.equal(attempt2.integration.outcome, 'landed')
    assert.equal(seenDrifts.length, 2, 'Retry MUST re-run verifyContractDrift for concurrent commit C')
    assert.deepEqual(seenDrifts[1], ['packages/protocol/src/schema-v3.ts'])
    assert.equal(existsSync(join(toctouRepo, 'feature.ts')), true)
    assert.equal(existsSync(join(toctouRepo, 'packages', 'protocol', 'src', 'schema-v3.ts')), true)
  })
})
