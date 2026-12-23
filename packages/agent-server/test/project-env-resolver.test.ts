import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { deflateSync } from 'node:zlib'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { EnvSettingsStore } from '../src/env-settings.ts'
import {
  ProjectEnvResolver,
  decodeDirenvWatches,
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
})
