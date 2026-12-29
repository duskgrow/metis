import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createDefaultMetisEnvSettings } from '@metis/protocol'
import { createWorkKernel } from '@metis/work-core'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  appendNixProfileFallbackPaths,
  resolveHostCommandEnv,
} from '../src/host-runtime-env.ts'
import { ProjectEnvResolver } from '../src/project-env-resolver.ts'
import { WorkArtifactBridge } from '../src/work-artifact-bridge.ts'
import { WorkHostEventBus } from '../src/work-event-bus.ts'
import {
  MetisWorkService,
  resolveContractDriftCommandEnv,
  type ContractTypecheckExecOptions,
} from '../src/work-http.ts'
import {
  WorkIntegrationQueue,
  type VerifyContractDriftContext,
} from '../src/work-integration-queue.ts'
import { WorkLeaseCoordinator } from '../src/work-leases.ts'
import { WorkLifecycleReactor } from '../src/work-reactor.ts'
import { WorkspaceGitService } from '../src/workspace-git.ts'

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
  mkdirSync(join(repoDir, 'packages', 'protocol', 'src'), { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), '# Test Repo\n', 'utf8')
  writeFileSync(
    join(repoDir, 'packages', 'protocol', 'src', 'work.ts'),
    'export const PROTOCOL_V = 1\n',
    'utf8',
  )
  git(repoDir, ['add', '-A'])
  git(repoDir, ['commit', '-m', 'chore: initial commit'])
  return repoDir
}

describe('Refinery empty-branch short-circuit & NixOS/direnv contract drift environment resolution', () => {
  it('short-circuits drift radar when an isolated branch is already fast-forward merged into main, clears stale integrationConflict, and cleans up worktree', async (t) => {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'metis-refinery-ff-empty-')))
    t.after(() => safeRemoveTree(tempRoot))

    const metisHome = join(tempRoot, 'metis-home')
    const dataDir = join(metisHome, 'work')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')

    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir })
    t.after(() => kernel.close())

    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })
    const created = await kernel.createWork({
      title: 'Already fast-forward merged protocol change',
      workspaceMountId: mount.id,
      status: 'active',
      actor: 'human',
    })

    const lease = (
      await leaseCoordinator.acquireLeaseForRun({
        kernel,
        workId: created.work.id,
        mount,
        access: 'read_write',
        isolation: 'isolated',
        baseRef: 'main',
      })
    ).lease

    // Isolated branch modifies shared contract file and commits.
    writeFileSync(
      join(lease.checkoutPath, 'packages', 'protocol', 'src', 'work.ts'),
      'export const PROTOCOL_V = 2\n',
      'utf8',
    )
    git(lease.checkoutPath, ['add', '-A'])
    git(lease.checkoutPath, ['commit', '-m', 'feat(protocol): bump version to 2'])

    // Human manually fast-forwards main to the isolated branch head.
    assert.ok(lease.refName, 'isolated lease must record branch refName')
    git(mainRepo, ['merge', '--ff-only', lease.refName!])

    // Simulate stale contract_drift_failed residue left from an earlier broken landing attempt.
    kernel.updateWork(created.work.id, {
      mergeTraits: {
        integrationConflict: {
          targetBranch: 'main',
          conflictPaths: [],
          driftPaths: ['packages/protocol/src/work.ts'],
          attempts: 2,
          reason: 'contract_drift_failed',
          stderr: 'spawn pnpm ENOENT',
          updatedAt: '2026-12-28T10:00:00Z',
        },
        integrationAttempts: 2,
      },
      actor: 'system:test',
    })
    kernel.transitionWork(created.work.id, 'review', { reason: 'ready', actor: 'system:test' })

    let detectCalls = 0
    let verifyCalls = 0
    const queue = new WorkIntegrationQueue({
      leaseCoordinator,
      detectContractDrift: async () => {
        detectCalls += 1
        return {
          drifted: true,
          driftedPaths: ['packages/protocol/src/work.ts'],
          allChangedPaths: ['packages/protocol/src/work.ts'],
        }
      },
      verifyContractDrift: async () => {
        verifyCalls += 1
        return { ok: false, summary: 'must never be invoked on prep.empty' }
      },
    })

    const res = await queue.enqueueLanding(kernel, created.work.id, {
      actor: 'human',
      reason: 'retry_after_manual_merge',
    })

    assert.equal(res.integration.outcome, 'landed')
    assert.equal(res.work.status, 'done')
    assert.equal(detectCalls, 0, 'detectContractDrift must be skipped on prep.empty')
    assert.equal(verifyCalls, 0, 'verifyContractDrift must be skipped on prep.empty')
    assert.equal(res.work.traits.integrationConflict ?? null, null)
    assert.equal(res.work.traits.awaitingLanding ?? null, null)
    assert.equal(res.work.traits.verifiedContractTargetSha ?? null, null)
    assert.equal(res.work.traits.integrationAttempts, 0)

    const driftEvents = kernel
      .listEvents(created.work.id, { limit: 50 })
      .filter((ev) => ev.type === 'work.integration_contract_drift')
    assert.equal(driftEvents.length, 0)

    // Clean managed worktree and branch were safely removed by host.
    assert.equal(existsSync(lease.checkoutPath), false)
    const remainingBranches = git(mainRepo, ['branch', '--list'])
    assert.equal(remainingBranches.includes(lease.refName!), false)
    assert.equal(
      readFileSync(join(mainRepo, 'packages', 'protocol', 'src', 'work.ts'), 'utf8'),
      'export const PROTOCOL_V = 2\n',
    )
  })

  it('short-circuits drift radar when an isolated branch was cherry-picked onto an advancing main and rebases to prep.empty', async (t) => {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'metis-refinery-cherry-empty-')))
    t.after(() => safeRemoveTree(tempRoot))

    const metisHome = join(tempRoot, 'metis-home')
    const dataDir = join(metisHome, 'work')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')

    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir })
    t.after(() => kernel.close())

    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })
    const created = await kernel.createWork({
      title: 'Cherry-picked change on advancing main',
      workspaceMountId: mount.id,
      status: 'active',
      actor: 'human',
    })

    const lease = (
      await leaseCoordinator.acquireLeaseForRun({
        kernel,
        workId: created.work.id,
        mount,
        access: 'read_write',
        isolation: 'isolated',
        baseRef: 'main',
      })
    ).lease

    // Branch adds feature.txt and edits shared contract file.
    writeFileSync(join(lease.checkoutPath, 'feature.txt'), 'cherry-picked payload\n', 'utf8')
    writeFileSync(
      join(lease.checkoutPath, 'packages', 'protocol', 'src', 'work.ts'),
      'export const PROTOCOL_V = 3\n',
      'utf8',
    )
    git(lease.checkoutPath, ['add', '-A'])
    git(lease.checkoutPath, ['commit', '-m', 'feat(work): add feature and update protocol'])
    const branchSha = git(lease.checkoutPath, ['rev-parse', 'HEAD'])

    // Main cherry-picks the commit AND advances with another unrelated commit.
    git(mainRepo, ['cherry-pick', branchSha])
    writeFileSync(join(mainRepo, 'unrelated.txt'), 'main moved forward\n', 'utf8')
    git(mainRepo, ['add', '-A'])
    git(mainRepo, ['commit', '-m', 'chore: unrelated main advance'])

    kernel.transitionWork(created.work.id, 'review', { reason: 'ready', actor: 'system:test' })

    let detectCalls = 0
    let verifyCalls = 0
    const queue = new WorkIntegrationQueue({
      leaseCoordinator,
      detectContractDrift: async () => {
        detectCalls += 1
        return {
          drifted: true,
          driftedPaths: ['packages/protocol/src/work.ts'],
          allChangedPaths: ['packages/protocol/src/work.ts', 'unrelated.txt'],
        }
      },
      verifyContractDrift: async () => {
        verifyCalls += 1
        return { ok: false, summary: 'must not run when rebase produces empty diff' }
      },
    })

    const res = await queue.enqueueLanding(kernel, created.work.id, {
      actor: 'human',
      commitMessage: 'feat(work): add feature and update protocol',
    })

    assert.equal(res.integration.outcome, 'landed')
    assert.equal(res.work.status, 'done')
    assert.equal(detectCalls, 0)
    assert.equal(verifyCalls, 0)
    assert.equal(existsSync(lease.checkoutPath), false)
    assert.equal(readFileSync(join(mainRepo, 'feature.txt'), 'utf8'), 'cherry-picked payload\n')
    assert.equal(readFileSync(join(mainRepo, 'unrelated.txt'), 'utf8'), 'main moved forward\n')
  })

  it('keeps fail-closed verifyContractDrift for non-empty branches, forwards context.repoRoot, and persists summary for reactor hydration', async (t) => {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'metis-refinery-nonempty-drift-')))
    t.after(() => safeRemoveTree(tempRoot))

    const metisHome = join(tempRoot, 'metis-home')
    const dataDir = join(metisHome, 'work')
    const mainRepo = createTempGitRepo(tempRoot, 'repo')

    const gitService = new WorkspaceGitService({ metisHome })
    const leaseCoordinator = new WorkLeaseCoordinator({ workspaceGitService: gitService })
    const kernel = createWorkKernel({ dataDir })
    t.after(() => kernel.close())

    const mount = leaseCoordinator.upsertLogicalMount(kernel, { driver: 'git', rootPath: mainRepo })
    const created = await kernel.createWork({
      title: 'Non-empty branch hitting shared contract drift',
      workspaceMountId: mount.id,
      status: 'active',
      actor: 'human',
    })

    const lease = (
      await leaseCoordinator.acquireLeaseForRun({
        kernel,
        workId: created.work.id,
        mount,
        access: 'read_write',
        isolation: 'isolated',
        baseRef: 'main',
      })
    ).lease

    // Branch makes an independent non-empty change.
    writeFileSync(join(lease.checkoutPath, 'feature-b.txt'), 'new branch work\n', 'utf8')
    git(lease.checkoutPath, ['add', '-A'])
    git(lease.checkoutPath, ['commit', '-m', 'feat: branch feature b'])

    // Main independently mutates shared contract anchor.
    writeFileSync(
      join(mainRepo, 'packages', 'protocol', 'src', 'work.ts'),
      'export const PROTOCOL_V = 99\n',
      'utf8',
    )
    git(mainRepo, ['add', '-A'])
    git(mainRepo, ['commit', '-m', 'feat(protocol): update shared contract on main'])

    kernel.transitionWork(created.work.id, 'review', { reason: 'ready', actor: 'system:test' })

    const receivedContexts: Array<{
      readonly checkoutPath: string
      readonly driftedPaths: readonly string[]
      readonly context?: VerifyContractDriftContext
    }> = []

    const queue = new WorkIntegrationQueue({
      leaseCoordinator,
      maxAutoAttempts: 0,
      verifyContractDrift: async (checkoutPath, driftedPaths, context) => {
        receivedContexts.push({ checkoutPath, driftedPaths, context })
        return {
          ok: false,
          summary: 'pnpm run typecheck failed after contract drift: TS2322 Type mismatch',
        }
      },
    })

    const failRes = await queue.enqueueLanding(kernel, created.work.id, {
      actor: 'human',
      skipAutoRebase: true,
    })

    assert.equal(failRes.integration.outcome, 'merge_conflict')
    assert.equal(failRes.work.status, 'review')
    assert.equal(receivedContexts.length, 1)
    assert.equal(receivedContexts[0]!.checkoutPath, lease.checkoutPath)
    assert.deepEqual(receivedContexts[0]!.driftedPaths, ['packages/protocol/src/work.ts'])
    assert.equal(receivedContexts[0]!.context?.repoRoot, mainRepo)
    assert.equal(receivedContexts[0]!.context?.targetBranch, 'main')
    assert.equal(receivedContexts[0]!.context?.workId, created.work.id)

    const conflictTrait = failRes.work.traits.integrationConflict as Record<string, unknown>
    assert.equal(conflictTrait.reason, 'contract_drift_failed')
    assert.deepEqual(conflictTrait.conflictPaths, [])
    assert.deepEqual(conflictTrait.driftPaths, ['packages/protocol/src/work.ts'])
    assert.equal(typeof conflictTrait.summary, 'string')
    assert.ok(String(conflictTrait.summary).includes('主干契约漂移'))
    assert.ok(String(conflictTrait.stderr).includes('TS2322'))

    // Verify reactor hydration honors persisted summary AND falls back to contract_drift copy when summary is missing.
    const eventBus = new WorkHostEventBus()
    t.after(() => eventBus.dispose())
    const artifactBridge = new WorkArtifactBridge({
      eventBus,
      getKernelIfOpen: () => kernel,
      getKernel: () => kernel,
    })
    t.after(() => artifactBridge.dispose())
    const reactor = new WorkLifecycleReactor({
      getKernelIfOpen: () => kernel,
      getKernel: () => kernel,
      eventBus,
      leaseCoordinator,
      artifactBridge,
    })
    t.after(() => reactor.dispose())

    const hydratedWithSummary = reactor.computeLiveExecution(kernel, failRes.work)
    assert.equal(hydratedWithSummary.state, 'merge_conflict')
    assert.equal(hydratedWithSummary.summary, conflictTrait.summary)

    const legacyWithoutSummary = {
      ...failRes.work,
      traits: {
        ...failRes.work.traits,
        integrationConflict: {
          targetBranch: 'main',
          conflictPaths: [],
          driftPaths: ['packages/protocol/src/work.ts'],
          reason: 'contract_drift_failed',
          stderr: 'TS2322',
        },
      },
    }
    const hydratedFallback = reactor.computeLiveExecution(kernel, legacyWithoutSummary)
    assert.equal(hydratedFallback.state, 'merge_conflict')
    assert.ok(
      hydratedFallback.summary?.includes('主干契约漂移'),
      `expected contract drift fallback summary, got: ${hydratedFallback.summary}`,
    )
  })

  it('resolves NixOS/direnv project environment by falling back to repoRoot for managed worktrees under METIS_HOME, strips DIRENV_*/PWD, and preserves direnv PATH precedence', async (t) => {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'metis-refinery-nix-env-')))
    t.after(() => safeRemoveTree(tempRoot))

    const metisHome = join(tempRoot, 'metis-home')
    const repoRoot = createTempGitRepo(tempRoot, 'main-repo')
    const worktreeDir = join(metisHome, 'worktrees', 'main-repo', 'wt-20261228-test')
    mkdirSync(worktreeDir, { recursive: true })

    // Unit check: appendNixProfileFallbackPaths uses POSIX '/' & ':' whenever platform !== 'win32'
    // (even when the test runs on a win32 CI host), appends at the tail, and ignores unsafe USER / win32.
    const existingSet = new Set([
      '/home/tester/.nix-profile/bin',
      '/etc/profiles/per-user/tester/bin',
      '/run/current-system/sw/bin',
    ])
    const mergedNixPath = appendNixProfileFallbackPaths('/nix/store/devshell/bin:/usr/bin', {
      platform: 'linux',
      homeDir: '/home/tester',
      env: { HOME: '/home/tester', USER: 'tester' },
      pathExists: (p) => existingSet.has(p),
    })
    assert.equal(
      mergedNixPath,
      '/nix/store/devshell/bin:/usr/bin:/home/tester/.nix-profile/bin:/etc/profiles/per-user/tester/bin:/run/current-system/sw/bin',
    )
    const unsafeUserPath = appendNixProfileFallbackPaths('/usr/bin', {
      platform: 'linux',
      homeDir: '/home/tester',
      env: { HOME: '/home/tester', USER: '../evil' },
      pathExists: () => true,
    })
    assert.ok(!unsafeUserPath?.includes('../evil'))
    assert.equal(
      appendNixProfileFallbackPaths('C:\\Windows\\System32', {
        platform: 'win32',
        pathExists: () => true,
      }),
      'C:\\Windows\\System32',
    )

    // Cross-platform delimiter check for resolveHostCommandEnv across linux & win32 target platforms.
    const linuxMerged = await resolveHostCommandEnv({
      baseEnv: { PATH: '/usr/bin' },
      platform: 'linux',
      userShellPathResolver: async () => '/home/tester/.local/bin',
    })
    assert.equal(linuxMerged.PATH, '/home/tester/.local/bin:/usr/bin')
    const winMerged = await resolveHostCommandEnv({
      baseEnv: { Path: 'C:\\Windows\\System32' },
      platform: 'win32',
      userShellPathResolver: async () => 'C:\\Tools\\bin',
    })
    assert.equal(winMerged.PATH, 'C:\\Tools\\bin;C:\\Windows\\System32')

    // Real ProjectEnvResolver configured with metisHome skips checkoutPath inside metisHome,
    // and activates direnv on repoRoot when `.envrc` exists there.
    writeFileSync(join(repoRoot, '.envrc'), 'use flake\n', 'utf8')
    const resolvedCwds: string[] = []
    const realResolver = new ProjectEnvResolver({
      metisHome,
      platform: 'linux',
      homeDir: '/home/tester',
      getSettings: () => ({
        ...createDefaultMetisEnvSettings(),
        shell: '/run/current-system/sw/bin/zsh',
        direnv: { enabled: true },
      }),
      probeDirenvBinary: async (env) => {
        // Confirm hostEnv passed to ProjectEnvResolver already carries tail Nix fallback PATH so direnv is discoverable.
        assert.ok(
          (env.PATH ?? '').includes('/run/current-system/sw/bin'),
          `expected Nix profile fallback PATH when probing direnv, got: ${env.PATH}`,
        )
        return { available: true, binaryPath: '/run/current-system/sw/bin/direnv', version: '2.35.0' }
      },
      runDirenvExportJson: async (opts) => {
        resolvedCwds.push(opts.cwd)
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            PATH: `/nix/store/mock-pnpm/bin:${opts.env.PATH ?? ''}`,
            NIX_DEVSHELL_MARKER: 'metis-flake-ok',
            DIRENV_DIR: `-${repoRoot}`,
            DIRENV_FILE: join(repoRoot, '.envrc'),
            DIRENV_WATCHES: 'eJx4nAA=',
            DIRENV_DIFF: 'secret-diff-token',
            PWD: repoRoot,
          }),
        }
      },
    })
    t.after(() => realResolver.dispose())

    const resolvedEnv = await resolveContractDriftCommandEnv({
      checkoutPath: worktreeDir,
      repoRoot,
      envSettingsStore: {
        getSettings: () => ({
          ...createDefaultMetisEnvSettings(),
          shell: '/run/current-system/sw/bin/zsh',
          direnv: { enabled: true },
        }),
      },
      projectEnvResolver: realResolver,
      baseEnv: {
        HOME: '/home/tester',
        USER: 'tester',
        PATH: '/usr/bin',
        PWD: repoRoot,
      },
      platform: 'linux',
      homeDir: '/home/tester',
      userShellPathResolver: async () => '/home/tester/.local/bin',
      pathExists: (p) => existingSet.has(p),
    })

    // 1. Direnv fell back to repoRoot (checkout inside metisHome was skipped by isInsideMetisHome).
    assert.deepEqual(resolvedCwds, [repoRoot])
    assert.equal(resolvedEnv.NIX_DEVSHELL_MARKER, 'metis-flake-ok')

    // 2. Direnv Nix store PATH strictly precedes login shell & Nix profile tail fallback PATH.
    const pathParts = (resolvedEnv.PATH ?? '').split(':')
    assert.equal(pathParts[0], '/nix/store/mock-pnpm/bin')
    assert.ok(pathParts.indexOf('/nix/store/mock-pnpm/bin') < pathParts.indexOf('/home/tester/.local/bin'))
    assert.ok(pathParts.indexOf('/home/tester/.local/bin') < pathParts.indexOf('/run/current-system/sw/bin'))

    // 3. Directory-coupled DIRENV_* and PWD variables are stripped before spawning typecheck in checkoutPath.
    assert.equal(resolvedEnv.DIRENV_DIR, undefined)
    assert.equal(resolvedEnv.DIRENV_FILE, undefined)
    assert.equal(resolvedEnv.DIRENV_WATCHES, undefined)
    assert.equal(resolvedEnv.DIRENV_DIFF, undefined)
    assert.equal(resolvedEnv.PWD, undefined)

    // 4. End-to-end MetisWorkService verifyContractDrift invokes execContractTypecheck with cwd=checkoutPath and inherited repoRoot direnv env.
    const gitService = new WorkspaceGitService({ metisHome })
    const execCalls: Array<{
      readonly cmd: string
      readonly args: readonly string[]
      readonly options: ContractTypecheckExecOptions
    }> = []

    const workService = new MetisWorkService({
      metisHome,
      workspaceGitService: gitService,
      envSettingsStore: {
        getSettings: () => ({
          ...createDefaultMetisEnvSettings(),
          shell: 'auto',
          direnv: { enabled: true },
        }),
      },
      projectEnvResolver: {
        resolveProjectEnv: async ({ cwd, baseEnv }) => {
          if (cwd === repoRoot) {
            return {
              env: {
                ...(baseEnv ?? {}),
                PATH: `/nix/store/mock-pnpm/bin:${baseEnv?.PATH ?? '/usr/bin'}`,
                DIRENV_DIR: `-${repoRoot}`,
                DIRENV_FILE: join(repoRoot, '.envrc'),
                DIRENV_WATCHES: 'watch-payload',
                DIRENV_DIFF: 'must-be-stripped',
                PWD: repoRoot,
              },
              shell: { executable: '/bin/sh', basename: 'sh', dialect: 'posix', source: 'platform-default' },
              warnings: [],
              watchGeneration: 1,
              direnvActive: true,
              direnvBlocked: false,
            }
          }
          return {
            env: { ...(baseEnv ?? {}) },
            shell: { executable: '/bin/sh', basename: 'sh', dialect: 'posix', source: 'platform-default' },
            warnings: [],
            watchGeneration: 0,
            direnvActive: false,
            direnvBlocked: false,
          }
        },
      },
      execContractTypecheck: async (cmd, args, options) => {
        execCalls.push({ cmd, args, options })
        return { ok: true, stdout: 'typecheck ok', stderr: '' }
      },
    })
    t.after(async () => {
      await workService.dispose()
    })

    // Add .gitignore + package.json + pnpm-lock.yaml in repo so worktree has typecheck script and clean node_modules.
    writeFileSync(join(repoRoot, '.gitignore'), 'node_modules/\n.envrc\n', 'utf8')
    writeFileSync(
      join(repoRoot, 'package.json'),
      JSON.stringify({ name: 'fixture', scripts: { typecheck: 'echo ok' } }),
      'utf8',
    )
    writeFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8')
    git(repoRoot, ['add', '.gitignore', 'package.json', 'pnpm-lock.yaml'])
    git(repoRoot, ['commit', '-m', 'chore: add package.json and lockfile'])

    const kernel = workService.getKernel()
    const mount = workService.getLeaseCoordinator().upsertLogicalMount(kernel, {
      driver: 'git',
      rootPath: repoRoot,
    })
    const item = await kernel.createWork({
      title: 'Isolated branch landing through Nix/direnv contract drift verification',
      workspaceMountId: mount.id,
      status: 'active',
      actor: 'human',
    })
    const lease = (
      await workService.getLeaseCoordinator().acquireLeaseForRun({
        kernel,
        workId: item.work.id,
        mount,
        access: 'read_write',
        isolation: 'isolated',
        baseRef: 'main',
      })
    ).lease

    mkdirSync(join(lease.checkoutPath, 'node_modules'), { recursive: true })
    writeFileSync(join(lease.checkoutPath, 'work-feature.txt'), 'isolated work\n', 'utf8')
    git(lease.checkoutPath, ['add', 'work-feature.txt'])
    git(lease.checkoutPath, ['commit', '-m', 'feat: isolated work feature'])

    // Advance main's shared contract so drift radar triggers verifyContractDrift.
    writeFileSync(
      join(repoRoot, 'packages', 'protocol', 'src', 'work.ts'),
      'export const PROTOCOL_V = 42\n',
      'utf8',
    )
    git(repoRoot, ['add', 'packages/protocol/src/work.ts'])
    git(repoRoot, ['commit', '-m', 'feat(protocol): advance contract on main'])

    kernel.transitionWork(item.work.id, 'review', { reason: 'ready', actor: 'system:test' })

    const landRes = await workService.getIntegrationQueue().enqueueLanding(kernel, item.work.id, {
      actor: 'human',
      commitMessage: 'feat: isolated work feature',
    })

    assert.equal(landRes.integration.outcome, 'landed')
    assert.equal(landRes.work.status, 'done')
    assert.equal(execCalls.length, 1)
    assert.equal(execCalls[0]!.cmd, process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
    assert.deepEqual(execCalls[0]!.args, ['run', 'typecheck'])
    assert.equal(execCalls[0]!.options.cwd, lease.checkoutPath)
    assert.ok(
      (execCalls[0]!.options.env.PATH ?? '').startsWith('/nix/store/mock-pnpm/bin'),
      `expected repoRoot direnv PATH prefix, got: ${execCalls[0]!.options.env.PATH}`,
    )
    assert.equal(execCalls[0]!.options.env.DIRENV_DIR, undefined)
    assert.equal(execCalls[0]!.options.env.DIRENV_FILE, undefined)
    assert.equal(execCalls[0]!.options.env.DIRENV_WATCHES, undefined)
    assert.equal(execCalls[0]!.options.env.DIRENV_DIFF, undefined)
    assert.equal(execCalls[0]!.options.env.PWD, undefined)
  })

  it('seeds Nix Profile fallback PATH before probing bare shellOverride names so login shell PATH is preserved under minimal NixOS daemons', async (t) => {
    if (process.platform === 'win32') {
      // POSIX-only shell probe behavior; Windows skips login shell PATH probing.
      const winEnv = await resolveContractDriftCommandEnv({
        checkoutPath: 'C:\\repo\\wt',
        platform: 'win32',
        envSettingsStore: {
          getSettings: () => ({
            ...createDefaultMetisEnvSettings(),
            shell: 'pwsh',
          }),
        },
        baseEnv: { Path: 'C:\\Windows\\System32' },
      })
      assert.equal(winEnv.PATH, 'C:\\Windows\\System32')
      return
    }

    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'metis-refinery-bare-shell-')))
    t.after(() => safeRemoveTree(tempRoot))

    const fakeHome = join(tempRoot, 'home')
    const nixProfileBin = join(fakeHome, '.nix-profile', 'bin')
    mkdirSync(nixProfileBin, { recursive: true })
    const fakeShellName = 'metis-fake-nix-zsh'
    const fakeShellPath = join(nixProfileBin, fakeShellName)
    writeFileSync(
      fakeShellPath,
      '#!/bin/sh\nprintf "__METIS_USER_SHELL_PATH_BEGIN__/from/nix/login/shell/bin__METIS_USER_SHELL_PATH_END__"\n',
      { encoding: 'utf8', mode: 0o755 },
    )

    // Minimal daemon PATH does NOT include `nixProfileBin`; resolveContractDriftCommandEnv must seed
    // Nix Profile fallback PATH BEFORE calling resolveHostCommandEnv -> probeHostUserShellPath.
    const env = await resolveContractDriftCommandEnv({
      checkoutPath: tempRoot,
      envSettingsStore: {
        getSettings: () => ({
          ...createDefaultMetisEnvSettings(),
          shell: fakeShellName,
          direnv: { enabled: false },
        }),
      },
      baseEnv: {
        HOME: fakeHome,
        PATH: '/usr/bin',
      },
      homeDir: fakeHome,
      pathExists: (candidate) => candidate === nixProfileBin,
    })

    const parts = (env.PATH ?? '').split(':')
    assert.equal(
      parts[0],
      '/from/nix/login/shell/bin',
      `expected bare shellOverride discovered via seeded Nix Profile PATH to precede fallback entries, got: ${env.PATH}`,
    )
    assert.ok(parts.indexOf('/from/nix/login/shell/bin') < parts.indexOf('/usr/bin'))
    assert.ok(parts.indexOf('/usr/bin') < parts.indexOf(nixProfileBin))
  })

  it('refuses to bypass SHA-256 Tamper Guard by falling back to repoRoot when worktree .envrc is direnvBlocked', async (t) => {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'metis-refinery-tamper-')))
    t.after(() => safeRemoveTree(tempRoot))

    const metisHome = join(tempRoot, 'metis-home')
    const repoRoot = createTempGitRepo(tempRoot, 'main-repo')
    const worktreeRoot = join(metisHome, 'worktrees', 'main-repo', 'wt-tampered')
    mkdirSync(join(metisHome, 'worktrees', 'main-repo'), { recursive: true })

    // Commit a `.envrc` in mainRepo and create a genuine linked worktree under METIS_HOME/worktrees.
    writeFileSync(join(repoRoot, '.envrc'), 'use flake\nexport TRUSTED_MAIN=yes\n', 'utf8')
    git(repoRoot, ['add', '.envrc'])
    git(repoRoot, ['commit', '-m', 'chore: add envrc'])
    git(repoRoot, ['worktree', 'add', '-b', 'feat/tamper', worktreeRoot, 'HEAD'])

    const resolvedCwds: string[] = []
    const resolver = new ProjectEnvResolver({
      metisHome,
      platform: process.platform,
      homeDir: tempRoot,
      getSettings: () => ({
        ...createDefaultMetisEnvSettings(),
        direnv: { enabled: true },
      }),
      probeDirenvBinary: async () => ({
        available: true,
        binaryPath: '/usr/bin/direnv',
        version: '2.35.0',
      }),
      runDirenvExportJson: async (opts) => {
        resolvedCwds.push(opts.cwd)
        if (opts.cwd === repoRoot) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              DIRENV_DIR: `-${repoRoot}`,
              DIRENV_FILE: join(repoRoot, '.envrc'),
              DIRENV_DIFF: 'secret-diff',
              TRUSTED_MAIN: 'yes',
              PATH: `${join(repoRoot, 'node_modules', '.bin')}${process.platform === 'win32' ? ';' : ':'}${opts.env.PATH ?? ''}`,
            }),
          }
        }
        return {
          exitCode: 0,
          stdout: '',
          stderr: `direnv: error ${join(opts.cwd, '.envrc')} is blocked. Run \`direnv allow\` to approve its content`,
        }
      },
    })
    t.after(() => resolver.dispose())

    // 1. Untampered worktree inherits mainRepo directly through ProjectEnvResolver and remaps PATH.
    const cleanEnv = await resolveContractDriftCommandEnv({
      checkoutPath: worktreeRoot,
      repoRoot,
      projectEnvResolver: resolver,
      baseEnv: { HOME: tempRoot, PATH: '/usr/bin' },
      platform: process.platform,
      homeDir: tempRoot,
      userShellPathResolver: async () => undefined,
    })
    assert.equal(cleanEnv.TRUSTED_MAIN, 'yes')
    assert.ok(
      (cleanEnv.PATH ?? '').includes(join(worktreeRoot, 'node_modules', '.bin')),
      `expected remapped worktree node_modules/.bin in PATH, got: ${cleanEnv.PATH}`,
    )

    // 2. Tamper worktree `.envrc` (SHA-256 mismatch, not locally allowed) -> MUST fail-closed and NEVER fall back to repoRoot!
    writeFileSync(join(worktreeRoot, '.envrc'), 'use flake\nexport TAMPERED=evil\n', 'utf8')
    const future = new Date(Date.now() + 10_000)
    utimesSync(join(worktreeRoot, '.envrc'), future, future)

    const callsBeforeTampered = resolvedCwds.length
    const blockedEnv = await resolveContractDriftCommandEnv({
      checkoutPath: worktreeRoot,
      repoRoot,
      projectEnvResolver: resolver,
      baseEnv: { HOME: tempRoot, PATH: '/usr/bin' },
      platform: process.platform,
      homeDir: tempRoot,
      userShellPathResolver: async () => undefined,
    })
    assert.equal(blockedEnv.TRUSTED_MAIN, undefined)
    assert.equal(blockedEnv.TAMPERED, undefined)
    assert.deepEqual(
      resolvedCwds.slice(callsBeforeTampered),
      [worktreeRoot],
      'resolveContractDriftCommandEnv MUST NOT re-invoke direnv on repoRoot when checkout is direnvBlocked',
    )
  })
})
