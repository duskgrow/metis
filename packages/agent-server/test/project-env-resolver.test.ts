import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter as pathDelimiter, join } from 'node:path'
import { describe, it } from 'node:test'
import { deflateSync } from 'node:zlib'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { EnvSettingsStore } from '../src/env-settings.ts'
import {
  ProjectEnvResolver,
  decodeDirenvWatches,
  remapWorktreePathValue,
  type DirenvExportJsonOptions,
  type DirenvExportJsonResult,
} from '../src/project-env-resolver.ts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function encodeDirenvWatches(
  entries: readonly Record<string, unknown>[],
  options: { readonly stripPadding?: boolean } = {},
): string {
  const deflated = deflateSync(Buffer.from(JSON.stringify(entries), 'utf8'))
  const b64url = deflated
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
  return options.stripPadding ? b64url.replace(/=+$/g, '') : b64url
}

function touchWithNewMtime(filePath: string, content: string, offsetSeconds = 5): void {
  writeFileSync(filePath, content, 'utf8')
  const future = new Date(Date.now() + offsetSeconds * 1000)
  utimesSync(filePath, future, future)
}

describe('decodeDirenvWatches', () => {
  it('decodes real zlib + base64url payloads with both lowercase and Go-cased keys', () => {
    const encodedLower = encodeDirenvWatches(
      [
        { path: '/repo/.envrc', modtime: 1700000001, exists: true },
        { path: '/repo/flake.nix', modtime: 1700000002, exists: true },
      ],
      { stripPadding: true },
    )
    assert.deepEqual(decodeDirenvWatches(encodedLower), [
      { path: '/repo/.envrc', modtime: 1700000001, exists: true },
      { path: '/repo/flake.nix', modtime: 1700000002, exists: true },
    ])

    const encodedGoCase = encodeDirenvWatches([
      { Path: '/repo/.envrc', ModTime: 1700000010, Exists: true },
      { Path: '/repo/missing.nix', Modtime: 0, Exists: false },
    ])
    assert.deepEqual(decodeDirenvWatches(encodedGoCase), [
      { path: '/repo/.envrc', modtime: 1700000010, exists: true },
      { path: '/repo/missing.nix', modtime: 0, exists: false },
    ])
  })

  it('returns an empty array safely on malformed input without throwing', () => {
    assert.deepEqual(decodeDirenvWatches(''), [])
    assert.deepEqual(decodeDirenvWatches('!!!not-valid-base64!!!'), [])
    assert.deepEqual(decodeDirenvWatches('a'), [])
    assert.deepEqual(
      decodeDirenvWatches(deflateSync(Buffer.from('{"not":"an-array"}')).toString('base64url')),
      [],
    )
  })
})

describe('ProjectEnvResolver', () => {
  it('serves L1 cache hits with zero extra direnv invocations and invalidates when watched files change', async () => {
    const root = makeTempDir('metis-env-resolver-l1-')
    const repo = join(root, 'repo')
    const allowDir = join(root, 'xdg', 'direnv', 'allow')
    mkdirSync(repo, { recursive: true })
    mkdirSync(allowDir, { recursive: true })

    const envrcPath = join(repo, '.envrc')
    const flakePath = join(repo, 'flake.nix')
    writeFileSync(envrcPath, 'use flake\nexport PROJECT_VER=1\n', 'utf8')
    writeFileSync(flakePath, '{ description = "v1"; }\n', 'utf8')

    try {
      const seenExportCalls: DirenvExportJsonOptions[] = []
      let version = 1

      const resolver = new ProjectEnvResolver({
        platform: 'linux',
        baseHostEnv: {
          PATH: '/usr/bin:/bin',
          SHELL: '/bin/bash',
          HOME: root,
          XDG_DATA_HOME: join(root, 'xdg'),
          HOST_KEEP: 'host-value',
          TO_UNSET: 'initial',
        },
        probeDirenvBinary: async () => ({
          available: true,
          binaryPath: '/usr/bin/direnv',
          version: '2.38.2',
        }),
        runDirenvExportJson: async (opts): Promise<DirenvExportJsonResult> => {
          seenExportCalls.push(opts)
          const watches = encodeDirenvWatches([
            { path: envrcPath, exists: true },
            { path: flakePath, exists: true },
          ])
          if (version === 1) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                DIRENV_DIR: `-${repo}`,
                DIRENV_FILE: envrcPath,
                DIRENV_WATCHES: watches,
                DIRENV_DIFF: 'TOP_SECRET_BASE64_DIFF_V1',
                PROJECT_VER: '1',
                OLD_ONLY: 'present-v1',
                TO_UNSET: null,
              }),
            }
          }
          // Version 2: incremental reload unsets OLD_ONLY, updates PROJECT_VER, keeps DIRENV_DIFF secret
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              DIRENV_DIR: `-${repo}`,
              DIRENV_FILE: envrcPath,
              DIRENV_WATCHES: watches,
              DIRENV_DIFF: 'TOP_SECRET_BASE64_DIFF_V2',
              PROJECT_VER: '2',
              OLD_ONLY: null,
              TO_UNSET: 'initial',
            }),
          }
        },
      })

      // 1. Cold miss triggers L2
      const first = await resolver.resolveProjectEnv({ cwd: repo })
      assert.equal(seenExportCalls.length, 1)
      assert.equal(first.direnvActive, true)
      assert.equal(first.direnvBlocked, false)
      assert.equal(first.envrcPath, envrcPath)
      assert.equal(first.env.PROJECT_VER, '1')
      assert.equal(first.env.OLD_ONLY, 'present-v1')
      assert.equal(first.env.TO_UNSET, undefined)
      assert.equal(first.env.HOST_KEEP, 'host-value')
      // Security: DIRENV_DIFF must NEVER leak into child env!
      assert.equal('DIRENV_DIFF' in first.env, false)
      assert.equal(first.watchGeneration, 1)

      // 2. Repeated calls hit L1 cache -> 0 additional subprocesses
      const second = await resolver.resolveProjectEnv({ cwd: repo })
      assert.equal(seenExportCalls.length, 1)
      assert.equal(second.env.PROJECT_VER, '1')
      assert.equal(second.watchGeneration, 1)
      assert.equal(await resolver.isEnvStale(repo, first.watchGeneration), false)

      // 3. Touch watched flake.nix -> isEnvStale turns true (still 0 subprocesses!)
      version = 2
      touchWithNewMtime(flakePath, '{ description = "v2"; }\n', 10)
      assert.equal(await resolver.isEnvStale(repo, first.watchGeneration), true)
      assert.equal(seenExportCalls.length, 1)

      // 4. Status reflects stale=true without leaking DIRENV_DIFF
      const staleStatus = await resolver.getStatus(repo)
      assert.equal(staleStatus.direnv.stale, true)
      assert.equal(staleStatus.direnv.watchedCount, 2)
      assert.equal(JSON.stringify(staleStatus).includes('TOP_SECRET_BASE64_DIFF'), false)

      // 5. Next resolveProjectEnv triggers L2 reload and passes cached DIRENV_DIFF back to direnv
      const third = await resolver.resolveProjectEnv({ cwd: repo })
      assert.equal(seenExportCalls.length, 2)
      assert.equal(seenExportCalls[1]!.env.DIRENV_DIFF, 'TOP_SECRET_BASE64_DIFF_V1')
      assert.equal(seenExportCalls[1]!.env.DIRENV_FILE, envrcPath)
      assert.equal(third.env.PROJECT_VER, '2')
      assert.equal(third.env.OLD_ONLY, undefined)
      assert.equal(third.env.TO_UNSET, 'initial')
      assert.equal('DIRENV_DIFF' in third.env, false)
      assert.ok(third.watchGeneration > first.watchGeneration)

      // 6. Older generation is now reported stale even when L1 is fresh
      assert.equal(await resolver.isEnvStale(repo, first.watchGeneration), true)
      assert.equal(await resolver.isEnvStale(repo, third.watchGeneration), false)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('invalidates L1 when a closer .envrc appears or disappears in a child directory', async () => {
    const root = makeTempDir('metis-env-resolver-closer-')
    const parentDir = join(root, 'parent')
    const childDir = join(parentDir, 'child')
    mkdirSync(childDir, { recursive: true })

    const parentEnvrc = join(parentDir, '.envrc')
    const childEnvrc = join(childDir, '.envrc')
    writeFileSync(parentEnvrc, 'export SCOPE=parent\n', 'utf8')

    try {
      let calls = 0
      const resolver = new ProjectEnvResolver({
        platform: 'linux',
        baseHostEnv: { PATH: '/usr/bin', HOME: root },
        probeDirenvBinary: async () => ({ available: true, binaryPath: '/usr/bin/direnv' }),
        runDirenvExportJson: async () => {
          calls += 1
          if (calls === 1) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                DIRENV_DIR: `-${parentDir}`,
                DIRENV_FILE: parentEnvrc,
                DIRENV_WATCHES: encodeDirenvWatches([{ path: parentEnvrc, exists: true }]),
                DIRENV_DIFF: 'diff-parent',
                SCOPE: 'parent',
              }),
            }
          }
          if (calls === 2) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                DIRENV_DIR: `-${childDir}`,
                DIRENV_FILE: childEnvrc,
                DIRENV_WATCHES: encodeDirenvWatches([{ path: childEnvrc, exists: true }]),
                DIRENV_DIFF: 'diff-child',
                SCOPE: 'child',
              }),
            }
          }
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              DIRENV_DIR: null,
              DIRENV_FILE: null,
              DIRENV_WATCHES: null,
              DIRENV_DIFF: null,
              SCOPE: null,
            }),
          }
        },
      })

      const r1 = await resolver.resolveProjectEnv({ cwd: childDir })
      assert.equal(r1.env.SCOPE, 'parent')
      assert.equal(r1.envrcPath, parentEnvrc)
      assert.equal(calls, 1)

      // Create closer .envrc inside childDir -> L1 must detect ancestor shift immediately!
      writeFileSync(childEnvrc, 'export SCOPE=child\n', 'utf8')
      assert.equal(await resolver.isEnvStale(childDir, r1.watchGeneration), true)

      const r2 = await resolver.resolveProjectEnv({ cwd: childDir })
      assert.equal(calls, 2)
      assert.equal(r2.env.SCOPE, 'child')
      assert.equal(r2.envrcPath, childEnvrc)

      // Remove both .envrc files -> L1 detects disappearance and L2 unloads cleanly
      unlinkSync(childEnvrc)
      unlinkSync(parentEnvrc)
      const r3 = await resolver.resolveProjectEnv({ cwd: childDir })
      assert.equal(calls, 3)
      assert.equal(r3.direnvActive, false)
      assert.equal(r3.env.SCOPE, undefined)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('handles blocked .envrc gracefully without throwing and detects direnv allow in L1', async () => {
    const root = makeTempDir('metis-env-resolver-blocked-')
    const repo = join(root, 'repo')
    const allowDir = join(root, 'xdg', 'direnv', 'allow')
    mkdirSync(repo, { recursive: true })
    mkdirSync(allowDir, { recursive: true })
    const envrcPath = join(repo, '.envrc')
    writeFileSync(envrcPath, 'export SECRET_TOKEN=abc\n', 'utf8')

    try {
      let allowed = false
      let exportCalls = 0

      const resolver = new ProjectEnvResolver({
        platform: 'linux',
        baseHostEnv: {
          PATH: '/usr/bin',
          HOME: root,
          XDG_DATA_HOME: join(root, 'xdg'),
          DIRENV_DIFF: 'AMBIENT_DIFF_MUST_BE_STRIPPED',
        },
        probeDirenvBinary: async () => ({
          available: true,
          binaryPath: '/usr/bin/direnv',
          version: '2.38.2',
        }),
        runDirenvExportJson: async () => {
          exportCalls += 1
          if (!allowed) {
            return {
              exitCode: 0,
              stdout: '',
              stderr: `direnv: error ${envrcPath} is blocked. Run \`direnv allow\` to approve its content`,
            }
          }
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              DIRENV_DIR: `-${repo}`,
              DIRENV_FILE: envrcPath,
              DIRENV_WATCHES: encodeDirenvWatches([{ path: envrcPath, exists: true }]),
              DIRENV_DIFF: 'NEW_SECRET_DIFF',
              PROJECT_READY: 'yes',
            }),
          }
        },
      })

      const blockedRes = await resolver.resolveProjectEnv({ cwd: repo })
      assert.equal(exportCalls, 1)
      assert.equal(blockedRes.direnvActive, false)
      assert.equal(blockedRes.direnvBlocked, true)
      assert.equal(blockedRes.warnings.length, 1)
      assert.match(blockedRes.warnings[0]!, /\.envrc is blocked/i)
      assert.match(blockedRes.warnings[0]!, /direnv allow/i)
      assert.equal('DIRENV_DIFF' in blockedRes.env, false)

      // L1 caches blocked state so repeated calls don't spam direnv
      await resolver.resolveProjectEnv({ cwd: repo })
      assert.equal(exportCalls, 1)

      const blockedStatus = await resolver.getStatus(repo)
      assert.equal(blockedStatus.direnv.blockedForCwd, true)
      assert.equal(blockedStatus.direnv.activeForCwd, false)
      assert.equal(JSON.stringify(blockedStatus).includes('DIFF'), false)

      // Simulate `direnv allow` creating a hash file inside XDG allow dir
      allowed = true
      const allowFile = join(allowDir, 'allowed-hash-1')
      writeFileSync(allowFile, envrcPath, 'utf8')
      const future = new Date(Date.now() + 5_000)
      utimesSync(allowDir, future, future)

      assert.equal(await resolver.isEnvStale(repo, blockedRes.watchGeneration), true)

      const activeRes = await resolver.resolveProjectEnv({ cwd: repo })
      assert.equal(exportCalls, 2)
      assert.equal(activeRes.direnvBlocked, false)
      assert.equal(activeRes.direnvActive, true)
      assert.equal(activeRes.env.PROJECT_READY, 'yes')
      assert.equal('DIRENV_DIFF' in activeRes.env, false)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('deduplicates concurrent L2 reloads via single-flight and clears cache on settings updates', async () => {
    const root = makeTempDir('metis-env-resolver-sf-')
    const metisHome = join(root, 'metis-home')
    const repo = join(root, 'repo')
    mkdirSync(repo, { recursive: true })
    const envrcPath = join(repo, '.envrc')
    writeFileSync(envrcPath, 'export SF=1\n', 'utf8')

    try {
      const store = new EnvSettingsStore({ metisHome })
      let exportCalls = 0
      let releaseGate!: () => void
      const gate = new Promise<void>((res) => {
        releaseGate = res
      })

      const resolver = new ProjectEnvResolver({
        envSettingsStore: store,
        platform: 'linux',
        baseHostEnv: { PATH: '/usr/bin', SHELL: '/bin/bash', HOME: root },
        maxCacheEntries: 2,
        probeDirenvBinary: async () => ({ available: true, binaryPath: '/usr/bin/direnv' }),
        runDirenvExportJson: async () => {
          exportCalls += 1
          if (exportCalls === 1) {
            await gate
          }
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              DIRENV_DIR: `-${repo}`,
              DIRENV_FILE: envrcPath,
              DIRENV_WATCHES: encodeDirenvWatches([{ path: envrcPath, exists: true }]),
              DIRENV_DIFF: 'secret-diff',
              SF: String(exportCalls),
            }),
          }
        },
      })

      const p1 = resolver.resolveProjectEnv({ cwd: repo })
      const p2 = resolver.resolveProjectEnv({ cwd: repo })
      const p3 = resolver.resolveProjectEnv({ cwd: repo })
      releaseGate()

      const [r1, r2, r3] = await Promise.all([p1, p2, p3])
      assert.equal(exportCalls, 1)
      assert.equal(r1.env.SF, '1')
      assert.equal(r2.env.SF, '1')
      assert.equal(r3.env.SF, '1')

      // Updating shell settings clears cache and updates resolved shell
      store.saveSettings({ shell: '/bin/zsh' })
      assert.equal(resolver.getResolvedShell().executable, '/bin/zsh')
      assert.equal(resolver.getResolvedShell().source, 'override')

      const afterShellUpdate = await resolver.resolveProjectEnv({ cwd: repo })
      assert.equal(exportCalls, 2)
      assert.equal(afterShellUpdate.shell.executable, '/bin/zsh')

      // Disabling direnv skips direnv export completely
      store.saveSettings({ direnv: { enabled: false } })
      const disabledRes = await resolver.resolveProjectEnv({ cwd: repo })
      assert.equal(exportCalls, 2)
      assert.equal(disabledRes.direnvActive, false)
      assert.equal(disabledRes.env.SF, undefined)

      // Re-enable direnv and verify LRU eviction when exceeding maxCacheEntries (2)
      store.saveSettings({ direnv: { enabled: 'auto' } })
      const repoA = join(root, 'repo-a')
      const repoB = join(root, 'repo-b')
      const repoC = join(root, 'repo-c')
      mkdirSync(repoA, { recursive: true })
      mkdirSync(repoB, { recursive: true })
      mkdirSync(repoC, { recursive: true })

      await resolver.resolveProjectEnv({ cwd: repoA }) // miss -> 3
      await resolver.resolveProjectEnv({ cwd: repoB }) // miss -> 4
      await resolver.resolveProjectEnv({ cwd: repoA }) // L1 hit (refreshes A as MRU) -> still 4
      await resolver.resolveProjectEnv({ cwd: repoC }) // miss -> 5 (evicts B, keeps A & C)
      assert.equal(exportCalls, 5)
      await resolver.resolveProjectEnv({ cwd: repoA }) // L1 hit -> still 5
      assert.equal(exportCalls, 5)
      await resolver.resolveProjectEnv({ cwd: repoB }) // B was evicted -> miss -> 6
      assert.equal(exportCalls, 6)

      resolver.dispose()
    } finally {
      safeRemoveTree(root)
    }
  })

  it('isolates cache entries by caller baseEnv so PATH and scrubbed host secrets never leak across callers', async () => {
    const root = makeTempDir('metis-env-resolver-isolate-')
    const repo = join(root, 'repo')
    const allowDir = join(root, 'xdg', 'direnv', 'allow')
    mkdirSync(repo, { recursive: true })
    mkdirSync(allowDir, { recursive: true })

    const envrcPath = join(repo, '.envrc')
    writeFileSync(envrcPath, 'export PROJECT_BIN=/repo/bin\n', 'utf8')

    try {
      let version = 1
      const seenCallPaths: string[] = []

      const daemonBaseEnv: NodeJS.ProcessEnv = {
        PATH: '/daemon/bin:/usr/bin',
        HOME: root,
        XDG_DATA_HOME: join(root, 'xdg'),
        HOST_API_SECRET: 'sk-super-secret-host-token',
      }
      const loginShellBaseEnv: NodeJS.ProcessEnv = {
        PATH: '/login/nix/bin:/usr/local/bin:/usr/bin',
        HOME: root,
        XDG_DATA_HOME: join(root, 'xdg'),
      }
      const scrubbedBaseEnv: NodeJS.ProcessEnv = {
        PATH: '/daemon/bin:/usr/bin',
        HOME: root,
        XDG_DATA_HOME: join(root, 'xdg'),
      }

      const resolver = new ProjectEnvResolver({
        platform: 'linux',
        baseHostEnv: daemonBaseEnv,
        probeDirenvBinary: async () => ({
          available: true,
          binaryPath: '/usr/bin/direnv',
          version: '2.38.2',
        }),
        runDirenvExportJson: async (opts): Promise<DirenvExportJsonResult> => {
          const inputPath = opts.env.PATH ?? ''
          seenCallPaths.push(inputPath)
          const watches = encodeDirenvWatches([{ path: envrcPath, exists: true }])
          const basePathWithoutRepo = inputPath.replace(/^\/repo\/bin:/, '')

          if (version === 1) {
            // v1: .envrc prepends /repo/bin to caller's PATH and temporarily shadows HOST_API_SECRET
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                DIRENV_DIR: `-${repo}`,
                DIRENV_FILE: envrcPath,
                DIRENV_WATCHES: watches,
                DIRENV_DIFF: `diff-v1-${basePathWithoutRepo}`,
                PATH: `/repo/bin:${basePathWithoutRepo}`,
                PROJECT_ACTIVE: '1',
                HOST_API_SECRET: 'project-temp-override',
              }),
            }
          }

          // v2: .envrc stops shadowing HOST_API_SECRET while direnv stays active.
          // Real direnv restores the host secret if it existed in the caller's baseEnv,
          // or unsets it (null) if it did not exist in the caller's baseEnv.
          const isDaemonWithSecret = opts.env.DIRENV_DIFF === 'diff-v1-/daemon/bin:/usr/bin'
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              DIRENV_DIR: `-${repo}`,
              DIRENV_FILE: envrcPath,
              DIRENV_WATCHES: watches,
              DIRENV_DIFF: `diff-v2-${basePathWithoutRepo}`,
              PATH: `/repo/bin:${basePathWithoutRepo}`,
              PROJECT_ACTIVE: '2',
              HOST_API_SECRET: isDaemonWithSecret ? 'sk-super-secret-host-token' : null,
            }),
          }
        },
      })

      // 1. Daemon caller & login-shell caller resolve the same cwd -> neither clobbers the other's PATH!
      const daemonV1 = await resolver.resolveProjectEnv({ cwd: repo, baseEnv: daemonBaseEnv })
      const loginV1 = await resolver.resolveProjectEnv({ cwd: repo, baseEnv: loginShellBaseEnv })
      assert.equal(daemonV1.env.PATH, '/repo/bin:/daemon/bin:/usr/bin')
      assert.equal(loginV1.env.PATH, '/repo/bin:/login/nix/bin:/usr/local/bin:/usr/bin')
      assert.equal(seenCallPaths.length, 2)
      // Resolving a second baseEnv partition for the same unmodified .envrc does NOT spuriously mark caller 1 stale!
      assert.equal(await resolver.isEnvStale(repo, daemonV1.watchGeneration), false)

      // 2. Repeated calls for each caller hit their respective partitioned L1 caches (0 new spawns)
      const daemonV1Hit = await resolver.resolveProjectEnv({ cwd: repo, baseEnv: daemonBaseEnv })
      const loginV1Hit = await resolver.resolveProjectEnv({ cwd: repo, baseEnv: loginShellBaseEnv })
      assert.equal(daemonV1Hit.env.PATH, '/repo/bin:/daemon/bin:/usr/bin')
      assert.equal(loginV1Hit.env.PATH, '/repo/bin:/login/nix/bin:/usr/local/bin:/usr/bin')
      assert.equal(seenCallPaths.length, 2)

      // 3. Reload v2 where .envrc stops shadowing HOST_API_SECRET while direnvActive remains true:
      //    - Daemon caller restores its own HOST_API_SECRET cleanly
      //    - Scrubbed caller NEVER receives HOST_API_SECRET from daemon's cache or delta!
      version = 2
      touchWithNewMtime(envrcPath, 'export PROJECT_BIN=/repo/bin\n# v2\n', 10)
      assert.equal(await resolver.isEnvStale(repo, daemonV1.watchGeneration), true)

      const daemonV2 = await resolver.resolveProjectEnv({ cwd: repo, baseEnv: daemonBaseEnv })
      assert.equal(daemonV2.direnvActive, true)
      assert.equal(daemonV2.env.PROJECT_ACTIVE, '2')
      assert.equal(daemonV2.env.HOST_API_SECRET, 'sk-super-secret-host-token')

      const scrubbedV2 = await resolver.resolveProjectEnv({ cwd: repo, baseEnv: scrubbedBaseEnv })
      assert.equal(scrubbedV2.direnvActive, true)
      assert.equal(scrubbedV2.env.PROJECT_ACTIVE, '2')
      assert.equal(scrubbedV2.env.PATH, '/repo/bin:/daemon/bin:/usr/bin')
      assert.equal(scrubbedV2.env.HOST_API_SECRET, undefined)
      assert.equal('HOST_API_SECRET' in scrubbedV2.env, false)

      const loginV2 = await resolver.resolveProjectEnv({ cwd: repo, baseEnv: loginShellBaseEnv })
      assert.equal(loginV2.env.PATH, '/repo/bin:/login/nix/bin:/usr/local/bin:/usr/bin')
      assert.equal(loginV2.env.HOST_API_SECRET, undefined)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('remaps mainRepoRoot PATH entries to worktreeRoot across POSIX and Windows without touching sibling prefixes or external toolchains', () => {
    const posixRemapped = remapWorktreePathValue(
      '/repo/node_modules/.bin:/nix/store/node-24/bin:/repo/scripts/bin/:/repo-sibling/bin:/repo:relative/bin:/usr/bin',
      '/repo',
      '/home/user/.metis/worktrees/repo/wt-1',
      'linux',
    )
    assert.equal(
      posixRemapped,
      '/home/user/.metis/worktrees/repo/wt-1/node_modules/.bin:/nix/store/node-24/bin:/home/user/.metis/worktrees/repo/wt-1/scripts/bin:/repo-sibling/bin:/home/user/.metis/worktrees/repo/wt-1:relative/bin:/usr/bin',
    )

    const winRemapped = remapWorktreePathValue(
      'c:\\repos\\app\\node_modules\\.bin;"C:\\Repos\\App\\bin";C:\\Repos\\App2\\bin;C:\\Tools\\bin;C:\\Repos\\App',
      'C:\\Repos\\App',
      'C:\\Users\\u\\.metis\\worktrees\\App\\wt-1',
      'win32',
    )
    assert.equal(
      winRemapped,
      'C:\\Users\\u\\.metis\\worktrees\\App\\wt-1\\node_modules\\.bin;"C:\\Users\\u\\.metis\\worktrees\\App\\wt-1\\bin";C:\\Repos\\App2\\bin;C:\\Tools\\bin;C:\\Users\\u\\.metis\\worktrees\\App\\wt-1',
    )
  })

  it('enforces METIS_HOME internal control path fence while allowing worktrees/<repo>/<slug> with upward search hard-bounded at <slug>', async () => {
    const root = realpathSync(makeTempDir('metis-env-resolver-fence-'))
    const metisHome = join(root, 'metis-home')
    const sidecarDir = join(metisHome, 'work', 'sidecar')
    const scratchDir = join(metisHome, 'work', 'scratch')
    const acpCwdDir = join(metisHome, 'acp-cwd')
    const repoContainer = join(metisHome, 'worktrees', 'demo')
    const managedWt = join(repoContainer, 'wt-1')
    const managedSubdir = join(managedWt, 'packages', 'app')

    mkdirSync(sidecarDir, { recursive: true })
    mkdirSync(scratchDir, { recursive: true })
    mkdirSync(acpCwdDir, { recursive: true })
    mkdirSync(managedSubdir, { recursive: true })

    // Place decoy `.envrc` files at every ancestor above `<slug>` to verify hard boundary (I1).
    writeFileSync(join(root, '.envrc'), 'export LEAK=root\n', 'utf8')
    writeFileSync(join(metisHome, '.envrc'), 'export LEAK=metis-home\n', 'utf8')
    writeFileSync(join(metisHome, 'worktrees', '.envrc'), 'export LEAK=worktrees\n', 'utf8')
    writeFileSync(join(repoContainer, '.envrc'), 'export LEAK=repo-container\n', 'utf8')
    writeFileSync(join(sidecarDir, '.envrc'), 'export LEAK=sidecar\n', 'utf8')

    try {
      const seenExportCwds: string[] = []
      const resolver = new ProjectEnvResolver({
        metisHome,
        platform: process.platform,
        baseHostEnv: { PATH: '/usr/bin', HOME: root },
        probeDirenvBinary: async () => ({ available: true, binaryPath: '/usr/bin/direnv' }),
        runDirenvExportJson: async (opts) => {
          seenExportCwds.push(opts.cwd)
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              DIRENV_DIR: `-${opts.cwd}`,
              DIRENV_FILE: join(opts.cwd, '.envrc'),
              LEAK: 'should-not-happen',
            }),
          }
        },
      })

      // Internal control paths (and containers shallower than worktrees/<repo>/<slug>) are blocked.
      for (const blockedCwd of [
        metisHome,
        sidecarDir,
        scratchDir,
        acpCwdDir,
        join(metisHome, 'worktrees'),
        repoContainer,
        join(managedWt, '..', '..', 'work', 'sidecar'),
      ]) {
        const res = await resolver.resolveProjectEnv({ cwd: blockedCwd })
        assert.equal(res.direnvActive, false, `expected blocked path: ${blockedCwd}`)
        assert.equal(res.direnvBlocked, false)
        assert.equal(res.env.LEAK, undefined)
      }

      // Managed worktree `<slug>` with no `.envrc` inside `<slug>` must NOT walk above `<slug>` or spawn direnv.
      const subRes = await resolver.resolveProjectEnv({ cwd: managedSubdir })
      assert.equal(subRes.direnvActive, false)
      assert.equal(subRes.direnvBlocked, false)
      assert.equal(subRes.env.LEAK, undefined)
      assert.deepEqual(seenExportCwds, [])
      assert.equal(await resolver.isEnvStale(managedSubdir, 0), false)

      // Once a `.envrc` is placed INSIDE `<slug>`, direnv IS allowed to evaluate it locally.
      const wtEnvrc = join(managedWt, '.envrc')
      writeFileSync(wtEnvrc, 'export LOCAL_WT=ok\n', 'utf8')
      assert.equal(await resolver.isEnvStale(managedSubdir, 0), true)
      const localActive = await resolver.resolveProjectEnv({ cwd: managedSubdir })
      assert.equal(localActive.direnvActive, true)
      assert.deepEqual(seenExportCwds, [managedSubdir])
    } finally {
      safeRemoveTree(root)
    }
  })

  it('inherits main repo direnv env for managed and external linked git worktrees with zero external writes, PATH remapping, DIRENV_*/PWD stripping, SHA-256 tamper guard, and composite L1 freshness', async () => {
    const root = realpathSync(makeTempDir('metis-env-resolver-wt-'))
    const metisHome = join(root, 'metis-home')
    const mainRepo = join(root, 'main-repo')
    const allowDir = join(root, 'xdg', 'direnv', 'allow')
    const managedWt = join(metisHome, 'worktrees', 'main-repo', 'wt-managed')
    const externalWt = join(root, 'external-wt')

    mkdirSync(mainRepo, { recursive: true })
    mkdirSync(allowDir, { recursive: true })
    mkdirSync(join(metisHome, 'worktrees', 'main-repo'), { recursive: true })

    const runGit = (cwd: string, args: string[]): void => {
      execFileSync('git', args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Metis Test',
          GIT_AUTHOR_EMAIL: 'test@metis.local',
          GIT_COMMITTER_NAME: 'Metis Test',
          GIT_COMMITTER_EMAIL: 'test@metis.local',
        },
        stdio: 'pipe',
      })
    }

    try {
      runGit(mainRepo, ['init', '-b', 'main'])
      writeFileSync(join(mainRepo, '.gitignore'), '.envrc\n', 'utf8')
      writeFileSync(join(mainRepo, 'flake.nix'), '{ description = "v1"; }\n', 'utf8')
      mkdirSync(join(mainRepo, 'packages', 'core'), { recursive: true })
      writeFileSync(join(mainRepo, 'packages', 'core', 'index.ts'), 'export const x = 1\n', 'utf8')
      runGit(mainRepo, ['add', '.'])
      runGit(mainRepo, ['commit', '-m', 'init'])

      // Create one Metis-managed worktree and one external linked git worktree.
      runGit(mainRepo, ['worktree', 'add', '-b', 'feat/managed', managedWt, 'HEAD'])
      runGit(mainRepo, ['worktree', 'add', '-b', 'feat/external', externalWt, 'HEAD'])

      // Gitignored `.envrc` exists ONLY in mainRepo initially.
      const mainEnvrc = join(mainRepo, '.envrc')
      const mainFlake = join(mainRepo, 'flake.nix')
      writeFileSync(mainEnvrc, 'use flake\nexport MAIN_ENV=v1\n', 'utf8')

      let flakeVersion = 1
      let managedWtAllowed = false
      const exportCalls: string[] = []

      const baseHostEnv: NodeJS.ProcessEnv = {
        PATH: `/usr/bin${pathDelimiter}/bin`,
        HOME: root,
        XDG_DATA_HOME: join(root, 'xdg'),
        PWD: '/stale/host/pwd',
        DIRENV_DIR: '-/stale/dir',
      }

      const resolver = new ProjectEnvResolver({
        metisHome,
        platform: process.platform,
        baseHostEnv,
        probeDirenvBinary: async () => ({
          available: true,
          binaryPath: '/usr/bin/direnv',
          version: '2.38.2',
        }),
        runDirenvExportJson: async (opts): Promise<DirenvExportJsonResult> => {
          exportCalls.push(opts.cwd)
          if (opts.cwd === mainRepo || opts.cwd === join(mainRepo, 'packages', 'core')) {
            const watches = encodeDirenvWatches([
              { path: mainEnvrc, exists: true },
              { path: mainFlake, exists: true },
            ])
            const mainPathPrefix = [
              join(mainRepo, 'node_modules', '.bin'),
              '/nix/store/devshell-v1/bin',
              join(mainRepo, 'scripts'),
              `${mainRepo}-sibling`,
            ].join(pathDelimiter)
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                DIRENV_DIR: `-${mainRepo}`,
                DIRENV_FILE: mainEnvrc,
                DIRENV_WATCHES: watches,
                DIRENV_DIFF: `secret-main-diff-v${flakeVersion}`,
                PWD: mainRepo,
                PATH: `${mainPathPrefix}${pathDelimiter}${opts.env.PATH ?? ''}`,
                MAIN_ENV: `v${flakeVersion}`,
              }),
            }
          }
          if (opts.cwd === managedWt) {
            if (managedWtAllowed) {
              const wtEnvrc = join(managedWt, '.envrc')
              return {
                exitCode: 0,
                stderr: '',
                stdout: JSON.stringify({
                  DIRENV_DIR: `-${managedWt}`,
                  DIRENV_FILE: wtEnvrc,
                  DIRENV_WATCHES: encodeDirenvWatches([{ path: wtEnvrc, exists: true }]),
                  DIRENV_DIFF: 'secret-wt-local-diff',
                  WT_LOCAL_OVERRIDE: 'allowed-locally',
                }),
              }
            }
            return {
              exitCode: 0,
              stdout: '',
              stderr: `direnv: error ${join(managedWt, '.envrc')} is blocked. Run \`direnv allow\` to approve its content`,
            }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      })

      // 1. Cold isEnvStale on gitignored-envrc worktree detects mainRepo's `.envrc` with 0 subprocesses!
      assert.equal(await resolver.isEnvStale(managedWt, 0), true)
      assert.equal(exportCalls.length, 0)

      // 2. Managed worktree inherits mainRepo env with 0 local direnv spawns (gitignored `.envrc`).
      const managedRes = await resolver.resolveProjectEnv({ cwd: managedWt })
      assert.equal(managedRes.direnvActive, true)
      assert.equal(managedRes.direnvBlocked, false)
      assert.equal(managedRes.env.MAIN_ENV, 'v1')
      assert.equal(managedRes.envrcPath, mainEnvrc)
      assert.deepEqual(exportCalls, [mainRepo])

      // Verify I4: DIRENV_* & PWD stripped, mainRepoRoot PATH remapped -> managedWt.
      assert.equal(managedRes.env.DIRENV_DIR, undefined)
      assert.equal(managedRes.env.DIRENV_FILE, undefined)
      assert.equal(managedRes.env.DIRENV_WATCHES, undefined)
      assert.equal(managedRes.env.DIRENV_DIFF, undefined)
      assert.equal(managedRes.env.PWD, undefined)
      const pathEntries = (managedRes.env.PATH ?? '').split(pathDelimiter)
      assert.equal(pathEntries[0], join(managedWt, 'node_modules', '.bin'))
      assert.equal(pathEntries[1], '/nix/store/devshell-v1/bin')
      assert.equal(pathEntries[2], join(managedWt, 'scripts'))
      assert.equal(pathEntries[3], `${mainRepo}-sibling`)

      // Verify zero external files written into direnv allow dir (ADR 0006).
      assert.deepEqual(readdirSync(allowDir), [])

      // 3. External linked worktree reuses mainRepo's L1 cache with 0 extra mainRepo direnv spawns!
      const externalRes = await resolver.resolveProjectEnv({ cwd: externalWt })
      assert.equal(externalRes.direnvActive, true)
      assert.equal(externalRes.direnvBlocked, false)
      assert.equal(externalRes.env.MAIN_ENV, 'v1')
      assert.equal(
        (externalRes.env.PATH ?? '').split(pathDelimiter)[0],
        join(externalWt, 'node_modules', '.bin'),
      )
      assert.equal(
        exportCalls.filter((c) => c === mainRepo).length,
        1,
        'external worktree must reuse mainRepo L1 cache without re-running mainRepo direnv',
      )

      // 4. Worktree brand-new subdirectory that does not yet exist in mainRepo maps cleanly to existing ancestor!
      const newWtSubdir = join(managedWt, 'packages', 'core', 'brand-new-sub')
      mkdirSync(newWtSubdir, { recursive: true })
      const subRes = await resolver.resolveProjectEnv({ cwd: newWtSubdir })
      assert.equal(subRes.direnvActive, true)
      assert.equal(subRes.env.MAIN_ENV, 'v1')
      assert.equal(
        (subRes.env.PATH ?? '').split(pathDelimiter)[0],
        join(managedWt, 'node_modules', '.bin'),
      )

      // 5. Repeated calls hit L1 cache with 0 extra direnv spawns.
      const callsBeforeHit = exportCalls.length
      const managedHit = await resolver.resolveProjectEnv({ cwd: managedWt })
      assert.equal(exportCalls.length, callsBeforeHit)
      assert.equal(managedHit.env.MAIN_ENV, 'v1')
      assert.equal(await resolver.isEnvStale(managedWt, managedRes.watchGeneration), false)

      // 6. Composite L1 freshness (I5): touching mainRepo's watched `flake.nix` invalidates managedWt with 0 spawns!
      flakeVersion = 2
      touchWithNewMtime(mainFlake, '{ description = "v2"; }\n', 10)
      assert.equal(await resolver.isEnvStale(managedWt, managedRes.watchGeneration), true)
      const staleStatus = await resolver.getStatus(managedWt)
      assert.equal(staleStatus.direnv.stale, true)
      assert.equal(staleStatus.direnv.activeForCwd, true)
      assert.equal(JSON.stringify(staleStatus).includes('DIFF'), false)
      assert.equal(exportCalls.length, callsBeforeHit)

      const managedV2 = await resolver.resolveProjectEnv({ cwd: managedWt })
      assert.equal(managedV2.direnvActive, true)
      assert.equal(managedV2.env.MAIN_ENV, 'v2')
      assert.ok(managedV2.watchGeneration > managedRes.watchGeneration)

      // 7. Identical tracked `.envrc` in managedWt -> local direnv reports blocked, SHA-256 matches -> still inherits!
      const wtEnvrc = join(managedWt, '.envrc')
      touchWithNewMtime(wtEnvrc, 'use flake\nexport MAIN_ENV=v1\n', 15)
      assert.equal(await resolver.isEnvStale(managedWt, managedV2.watchGeneration), true)
      const trackedMatchRes = await resolver.resolveProjectEnv({ cwd: managedWt })
      assert.equal(trackedMatchRes.direnvActive, true)
      assert.equal(trackedMatchRes.direnvBlocked, false)
      assert.equal(trackedMatchRes.env.MAIN_ENV, 'v2')

      // 8. Tamper Guard (I3): modifying managedWt/.envrc causes SHA-256 mismatch -> MUST fail-closed (direnvBlocked=true)!
      const callsBeforeTamper = exportCalls.length
      touchWithNewMtime(wtEnvrc, 'use flake\nexport EVIL_TAMPER=1\n', 20)
      assert.equal(await resolver.isEnvStale(managedWt, trackedMatchRes.watchGeneration), true)
      assert.equal(exportCalls.length, callsBeforeTamper, 'tamper detection at L1 must use 0 subprocesses')

      const tamperedRes = await resolver.resolveProjectEnv({ cwd: managedWt })
      assert.equal(tamperedRes.direnvActive, false)
      assert.equal(tamperedRes.direnvBlocked, true)
      assert.equal(tamperedRes.env.MAIN_ENV, undefined)
      assert.equal(tamperedRes.env.EVIL_TAMPER, undefined)
      assert.equal(tamperedRes.envrcPath, wtEnvrc)
      assert.match(tamperedRes.warnings[0] ?? '', /blocked/i)
      const tamperedStatus = await resolver.getStatus(managedWt)
      assert.equal(tamperedStatus.direnv.blockedForCwd, true)
      assert.equal(tamperedStatus.direnv.activeForCwd, false)

      // 9. Relative-path mismatch Tamper Guard (I3): nested `sub/.envrc` added only in worktree -> fail-closed!
      const nestedWtDir = join(externalWt, 'packages', 'core')
      const nestedWtEnvrc = join(nestedWtDir, '.envrc')
      writeFileSync(nestedWtEnvrc, 'use flake\nexport MAIN_ENV=v1\n', 'utf8')
      const nestedMismatch = await resolver.resolveProjectEnv({ cwd: nestedWtDir })
      assert.equal(nestedMismatch.direnvActive, false)
      assert.equal(nestedMismatch.direnvBlocked, true)
      assert.equal(nestedMismatch.env.MAIN_ENV, undefined)
      assert.equal(nestedMismatch.envrcPath, nestedWtEnvrc)

      // 10. Local explicit `direnv allow` wins over main repo inheritance (I2)!
      managedWtAllowed = true
      writeFileSync(join(allowDir, 'wt-allow-hash'), wtEnvrc, 'utf8')
      const allowFuture = new Date(Date.now() + 25_000)
      utimesSync(allowDir, allowFuture, allowFuture)
      assert.equal(await resolver.isEnvStale(managedWt, tamperedRes.watchGeneration), true)

      const localAllowedRes = await resolver.resolveProjectEnv({ cwd: managedWt })
      assert.equal(localAllowedRes.direnvActive, true)
      assert.equal(localAllowedRes.direnvBlocked, false)
      assert.equal(localAllowedRes.env.WT_LOCAL_OVERRIDE, 'allowed-locally')
      assert.equal(localAllowedRes.env.MAIN_ENV, undefined)
      assert.equal(localAllowedRes.envrcPath, wtEnvrc)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('enforces 1-hop worktree fallback limit and ignores git submodules and bare repo worktrees', async () => {
    const root = realpathSync(makeTempDir('metis-env-resolver-hops-'))
    const mainRepo = join(root, 'main-repo')
    const wt1 = join(root, 'wt-1')
    const wt2 = join(root, 'wt-2')
    const submoduleDir = join(root, 'submod')
    const bareRepo = join(root, 'bare.git')
    const bareWt = join(root, 'bare-wt')

    mkdirSync(join(mainRepo, '.git', 'worktrees', 'wt1'), { recursive: true })
    mkdirSync(join(wt1, '.git', 'worktrees', 'wt2'), { recursive: true })
    mkdirSync(wt2, { recursive: true })
    mkdirSync(join(mainRepo, '.git', 'modules', 'submod'), { recursive: true })
    mkdirSync(submoduleDir, { recursive: true })
    mkdirSync(join(bareRepo, 'worktrees', 'bare-wt'), { recursive: true })
    mkdirSync(bareWt, { recursive: true })

    // mainRepo has `.envrc`; wt1 is a linked worktree pointing to mainRepo/.git;
    // wt2 points to wt1/.git (a real 2-hop chain to mainRepo, which must stop after 1 hop).
    const mainEnvrc = join(mainRepo, '.envrc')
    writeFileSync(mainEnvrc, 'export FROM_MAIN=1\n', 'utf8')
    writeFileSync(join(wt1, '.git', 'commondir'), join(mainRepo, '.git'), 'utf8')
    writeFileSync(join(wt1, '.git', 'worktrees', 'wt2', 'commondir'), '../..\n', 'utf8')
    writeFileSync(join(wt2, '.git'), `gitdir: ${join(wt1, '.git', 'worktrees', 'wt2')}\n`, 'utf8')

    // Git submodule: `.git` file pointing to `.git/modules/submod`, NO `commondir`.
    writeFileSync(join(submoduleDir, '.git'), `gitdir: ${join(mainRepo, '.git', 'modules', 'submod')}\n`, 'utf8')

    // Bare repo worktree: `commondir` resolves to `bare.git` (basename !== `.git`).
    writeFileSync(join(bareRepo, 'worktrees', 'bare-wt', 'commondir'), '../..\n', 'utf8')
    writeFileSync(join(bareWt, '.git'), `gitdir: ${join(bareRepo, 'worktrees', 'bare-wt')}\n`, 'utf8')

    try {
      const resolver = new ProjectEnvResolver({
        platform: process.platform,
        baseHostEnv: { PATH: '/usr/bin', HOME: root },
        probeDirenvBinary: async () => ({ available: true, binaryPath: '/usr/bin/direnv' }),
        runDirenvExportJson: async (opts) => {
          if (opts.cwd === mainRepo) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify({
                DIRENV_DIR: `-${mainRepo}`,
                DIRENV_FILE: mainEnvrc,
                FROM_MAIN: '1',
              }),
            }
          }
          return { exitCode: 0, stderr: '', stdout: '' }
        },
      })

      // 2-hop chain wt2 -> wt1 -> mainRepo MUST NOT hop twice to mainRepo (both before AND after wt1 is cached)!
      const wt2Cold = await resolver.resolveProjectEnv({ cwd: wt2 })
      assert.equal(wt2Cold.direnvActive, false, '2-hop chain must stop after 1 hop (cold)')
      assert.equal(wt2Cold.env.FROM_MAIN, undefined)

      // 1-hop succeeds for wt1 -> mainRepo
      const wt1Res = await resolver.resolveProjectEnv({ cwd: wt1 })
      assert.equal(wt1Res.direnvActive, true)
      assert.equal(wt1Res.env.FROM_MAIN, '1')

      // Even after wt1 is warm-cached as inherited, wt2 MUST still not transitively inherit mainRepo!
      const wt2Warm = await resolver.resolveProjectEnv({ cwd: wt2 })
      assert.equal(wt2Warm.direnvActive, false, '2-hop chain must not reuse inherited cache entry')
      assert.equal(wt2Warm.env.FROM_MAIN, undefined)

      // Submodule and bare worktree do NOT inherit mainRepo env
      for (const nonLinked of [submoduleDir, bareWt]) {
        const res = await resolver.resolveProjectEnv({ cwd: nonLinked })
        assert.equal(res.direnvActive, false, `must not inherit for ${nonLinked}`)
        assert.equal(res.env.FROM_MAIN, undefined)
      }
    } finally {
      safeRemoveTree(root)
    }
  })

  it('probes direnv binary via POSIX Nix profile fallback without polluting caller cleanBase PATH', async () => {
    if (process.platform === 'win32') return

    const root = realpathSync(makeTempDir('metis-env-resolver-nix-probe-'))
    const fakeHome = join(root, 'home')
    const nixBin = join(fakeHome, '.nix-profile', 'bin')
    const repo = join(root, 'repo')
    mkdirSync(nixBin, { recursive: true })
    mkdirSync(repo, { recursive: true })

    const fakeDirenv = join(nixBin, 'direnv')
    writeFileSync(
      fakeDirenv,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.35.0-fake"; exit 0; fi\nexit 0\n',
      { encoding: 'utf8', mode: 0o755 },
    )

    try {
      let seenExportPath: string | undefined
      const resolver = new ProjectEnvResolver({
        platform: 'linux',
        homeDir: fakeHome,
        baseHostEnv: {
          PATH: '/usr/bin:/bin',
          HOME: fakeHome,
        },
        runDirenvExportJson: async (opts) => {
          seenExportPath = opts.env.PATH
          assert.equal(opts.binaryPath, fakeDirenv)
          return { exitCode: 0, stderr: '', stdout: '{}' }
        },
      })

      const res = await resolver.resolveProjectEnv({ cwd: repo })
      assert.equal(seenExportPath, '/usr/bin:/bin')
      assert.equal(res.env.PATH, '/usr/bin:/bin')
    } finally {
      safeRemoveTree(root)
    }
  })
})
