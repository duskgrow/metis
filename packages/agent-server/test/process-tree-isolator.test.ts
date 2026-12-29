import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { describe, it } from 'node:test'
import { createDefaultMetisEnvSettings, type MetisEnvSettings } from '@metis/protocol'
import {
  DEFAULT_TERMINAL_SLICE_NAME,
  DirectProcessGroupIsolator,
  SHIELDED_SYSTEMD_RUN_ENV_KEYS,
  SystemdUserScopeIsolator,
  computeTerminalResourceQuotas,
  formatHumanByteSize,
  isValidSystemdSliceName,
  parseHumanByteSize,
  parseTerminalIsolationEnvOverrides,
  resolveEffectiveHostMemoryBytes,
  resolveSystemdSliceRelativeCgroupPath,
  type ExecFileHelperFn,
  type HelperExecResult,
} from '../src/process-tree-isolator.ts'

const KiB = 1024
const MiB = 1024 * KiB
const GiB = 1024 * MiB

interface RecordedHelperCall {
  readonly file: string
  readonly args: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly timeoutMs: number
  readonly unref?: boolean
}

function createFakeChildProcess(): ChildProcess & { readonly killedSignals: string[] } {
  const killedSignals: string[] = []
  return {
    killedSignals,
    kill(signal?: NodeJS.Signals | number) {
      killedSignals.push(String(signal ?? 'SIGTERM'))
      return true
    },
    unref() {
      return this
    },
  } as unknown as ChildProcess & { readonly killedSignals: string[] }
}

describe('process-tree-isolator utilities & dynamic quota engine', () => {
  it('parses human byte sizes with 1024-base systemd units and rejects invalid values', () => {
    assert.equal(parseHumanByteSize('0'), 0)
    assert.equal(parseHumanByteSize('0 B'), 0)
    assert.equal(parseHumanByteSize('6442450944'), 6442450944)
    assert.equal(parseHumanByteSize('512KiB'), 512 * KiB)
    assert.equal(parseHumanByteSize('512MiB'), 512 * MiB)
    assert.equal(parseHumanByteSize('6G'), 6 * GiB)
    assert.equal(parseHumanByteSize('1.5g'), Math.round(1.5 * GiB))
    assert.equal(parseHumanByteSize('2 TB'), 2 * 1024 * GiB)

    assert.equal(formatHumanByteSize(0), '0 B')
    assert.equal(formatHumanByteSize(96 * MiB), '96 MiB')
    assert.equal(formatHumanByteSize(Math.round(6.1 * GiB)), '6.1 GiB')

    for (const invalid of ['', '   ', '-1G', '1.5B', '1.5', 'abc', '10PB', 'NaN']) {
      assert.throws(() => parseHumanByteSize(invalid), /byte size/i)
    }
  })

  it('validates systemd slice names and derives hierarchical cgroup v2 relative paths', () => {
    assert.equal(isValidSystemdSliceName('metis-terminal.slice'), true)
    assert.equal(isValidSystemdSliceName('metis.slice'), true)
    assert.equal(isValidSystemdSliceName('metis-terminal-test-1234-ab.slice'), true)

    assert.equal(isValidSystemdSliceName('foo--bar.slice'), false)
    assert.equal(isValidSystemdSliceName('foo-.slice'), false)
    assert.equal(isValidSystemdSliceName('-foo.slice'), false)
    assert.equal(isValidSystemdSliceName('foo..bar.slice'), false)
    assert.equal(isValidSystemdSliceName('metis-terminal.scope'), false)
    assert.equal(isValidSystemdSliceName(`${'a'.repeat(123)}.slice`), false)

    assert.equal(resolveSystemdSliceRelativeCgroupPath('metis.slice'), 'metis.slice')
    assert.equal(
      resolveSystemdSliceRelativeCgroupPath('metis-terminal.slice'),
      'metis.slice/metis-terminal.slice',
    )
    assert.equal(
      resolveSystemdSliceRelativeCgroupPath('metis-terminal-test.slice'),
      'metis.slice/metis-terminal.slice/metis-terminal-test.slice',
    )
  })

  it('computes dynamic quotas across 2/4/8/15.3/64 GiB hosts with 0 Swap default and bidirectional clamping', () => {
    // 2 GiB host (default Swap=0 aligns MemoryHigh with MemoryMax to avoid cgroup v2 penalty sleep stalls)
    const q2 = computeTerminalResourceQuotas(2 * GiB)
    assert.equal(q2.sliceName, DEFAULT_TERMINAL_SLICE_NAME)
    assert.equal(q2.taskMemorySwapMaxBytes, 0)
    assert.equal(q2.sliceMemorySwapMaxBytes, 0)
    assert.equal(q2.taskMemoryMaxBytes, 1024 * MiB)
    assert.ok(q2.sliceMemoryMaxBytes >= q2.taskMemoryMaxBytes)
    assert.ok(q2.sliceMemoryMaxBytes <= Math.round(2 * GiB * 0.7) + MiB)
    assert.equal(q2.taskMemoryHighBytes, q2.taskMemoryMaxBytes)

    // When non-zero swap is explicitly configured, default MemoryHigh applies the 90% reclaim watermark
    const q2Swap = computeTerminalResourceQuotas(2 * GiB, { taskMemorySwapMaxBytes: 512 * MiB })
    assert.equal(q2Swap.taskMemorySwapMaxBytes, 512 * MiB)
    assert.equal(q2Swap.sliceMemorySwapMaxBytes, 512 * MiB)
    assert.ok(q2Swap.taskMemoryHighBytes < q2Swap.taskMemoryMaxBytes)
    assert.ok(q2Swap.sliceMemoryHighBytes < q2Swap.sliceMemoryMaxBytes)

    // 4 GiB host (2 GiB headroom caps slice to 2 GiB)
    const q4 = computeTerminalResourceQuotas(4 * GiB)
    assert.equal(q4.sliceMemoryMaxBytes, 2 * GiB)
    assert.ok(q4.taskMemoryMaxBytes <= q4.sliceMemoryMaxBytes)
    assert.equal(q4.taskMemoryMaxBytes, Math.round((4 * GiB * 0.4) / MiB) * MiB)

    // 8 GiB host (~3.2 GiB task, ~5.6 GiB slice)
    const q8 = computeTerminalResourceQuotas(8 * GiB)
    assert.equal(q8.taskMemoryMaxBytes, Math.round((8 * GiB * 0.4) / MiB) * MiB)
    assert.equal(q8.sliceMemoryMaxBytes, Math.round((8 * GiB * 0.7) / MiB) * MiB)
    assert.equal(q8.taskTasksMax, 4_096)
    assert.equal(q8.sliceTasksMax, 16_384)

    // 15.3 GiB host (~6.1 GiB task, ~10.7 GiB slice)
    const mem153 = Math.round(15.3 * GiB)
    const q153 = computeTerminalResourceQuotas(mem153)
    assert.ok(q153.taskMemoryMaxBytes >= 6.0 * GiB && q153.taskMemoryMaxBytes <= 6.2 * GiB)
    assert.ok(q153.sliceMemoryMaxBytes >= 10.6 * GiB && q153.sliceMemoryMaxBytes <= 10.8 * GiB)
    assert.equal(q153.taskMemorySwapMaxBytes, 0)
    assert.equal(q153.sliceMemorySwapMaxBytes, 0)

    // 64 GiB host (task caps at 16 GiB)
    const q64 = computeTerminalResourceQuotas(64 * GiB)
    assert.equal(q64.taskMemoryMaxBytes, 16 * GiB)
    assert.ok(q64.sliceMemoryMaxBytes >= 44 * GiB && q64.sliceMemoryMaxBytes <= 45 * GiB)

    // Raising task max above default slice max lifts slice max automatically when slice max is not pinned
    const raisedTask = computeTerminalResourceQuotas(mem153, {
      taskMemoryMaxBytes: 12 * GiB,
    })
    assert.equal(raisedTask.taskMemoryMaxBytes, 12 * GiB)
    assert.equal(raisedTask.sliceMemoryMaxBytes, 12 * GiB)

    // Explicitly pinning smaller slice max unconditionally clamps task max down
    const pinnedSmallSlice = computeTerminalResourceQuotas(mem153, {
      sliceMemoryMaxBytes: 2 * GiB,
    })
    assert.equal(pinnedSmallSlice.sliceMemoryMaxBytes, 2 * GiB)
    assert.equal(pinnedSmallSlice.taskMemoryMaxBytes, 2 * GiB)

    // Explicit MemoryHigh > MemoryMax gets clamped to MemoryMax
    const highClamped = computeTerminalResourceQuotas(mem153, {
      taskMemoryMaxBytes: 1 * GiB,
      taskMemoryHighBytes: 4 * GiB,
    })
    assert.equal(highClamped.taskMemoryHighBytes, 1 * GiB)
  })

  it('resolves effective host memory strictly from user@<uid>.service upward, ignoring leaf task scopes', () => {
    const files: Record<string, string> = {
      '/sys/fs/cgroup/memory.max': 'max\n',
      '/sys/fs/cgroup/user.slice/memory.max': `${8 * GiB}\n`,
      '/sys/fs/cgroup/user.slice/user-1000.slice/memory.max': 'max\n',
      '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/memory.max': 'max\n',
      // Leaf scope limit (e.g. worker running tests inside a 512 MiB scope) must NEVER be read
      '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/metis.slice/metis-terminal.slice/metis-term-abc.scope/memory.max': `${512 * MiB}\n`,
    }
    const readFileSyncImpl = (p: string): string => {
      if (p in files) return files[p]!
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
    }

    const effective = resolveEffectiveHostMemoryBytes({
      totalmemImpl: () => 32 * GiB,
      readFileSyncImpl,
      userManagerCgroupDir: '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service',
    })
    assert.equal(effective, 8 * GiB)
  })

  it('parses METIS_TERMINAL_* env overrides and warns while ignoring malformed or <64MiB values', () => {
    const warnings: string[] = []
    const parsed = parseTerminalIsolationEnvOverrides(
      {
        METIS_TERMINAL_ISOLATION: 'auto',
        METIS_TERMINAL_SLICE_NAME: 'metis-custom.slice',
        METIS_TERMINAL_TASK_MEMORY_MAX: '6G',
        METIS_TERMINAL_TASK_MEMORY_HIGH: '32MiB', // invalid: < 64 MiB -> ignored with warn
        METIS_TERMINAL_TASK_SWAP_MAX: '0',
        METIS_TERMINAL_TASK_PIDS_MAX: '2048',
        METIS_TERMINAL_SLICE_MEMORY_MAX: 'bogus', // invalid -> ignored with warn
        METIS_TERMINAL_SLICE_PIDS_MAX: '8', // invalid: < 16 -> ignored with warn
      },
      { warn: (m) => warnings.push(m) },
    )

    assert.equal(parsed.isolationMode, 'auto')
    assert.equal(parsed.sliceName, 'metis-custom.slice')
    assert.equal(parsed.taskMemoryMaxBytes, 6 * GiB)
    assert.equal(parsed.taskMemoryHighBytes, undefined)
    assert.equal(parsed.taskMemorySwapMaxBytes, 0)
    assert.equal(parsed.taskTasksMax, 2048)
    assert.equal(parsed.sliceMemoryMaxBytes, undefined)
    assert.equal(parsed.sliceTasksMax, undefined)
    assert.equal(warnings.length, 3)

    const badSliceWarnings: string[] = []
    const badSlice = parseTerminalIsolationEnvOverrides(
      { METIS_TERMINAL_SLICE_NAME: 'foo--bar.slice' },
      { warn: (m) => badSliceWarnings.push(m) },
    )
    assert.equal(badSlice.sliceName, undefined)
    assert.equal(badSliceWarnings.length, 1)
  })
})

describe('SystemdUserScopeIsolator probe, fallback, wrapping, kill, and OOM diagnosis', () => {
  function createLinuxMockFixture(options: {
    readonly platform?: NodeJS.Platform
    readonly procSelfCgroup?: string
    readonly controllers?: string
    readonly hasCgroupKill?: boolean
    readonly existingPaths?: ReadonlySet<string>
    readonly executableBins?: ReadonlySet<string>
    readonly baseHostEnv?: NodeJS.ProcessEnv
    readonly envSettingsStore?: { getSettings(): MetisEnvSettings }
    readonly resourceOverrides?: Parameters<typeof SystemdUserScopeIsolator>[0]['resourceOverrides']
    readonly helperHandler?: (call: RecordedHelperCall) => HelperExecResult | Promise<HelperExecResult>
    readonly totalmemBytes?: number
    readonly memoryMaxFiles?: Readonly<Record<string, string>>
    readonly memoryEventsFiles?: Readonly<Record<string, string>>
    readonly writeFileSyncImpl?: (path: string, data: string) => void
  } = {}) {
    const helperCalls: RecordedHelperCall[] = []
    const writtenFiles: Array<{ readonly path: string; readonly data: string }> = []
    const processKills: Array<{ readonly pid: number; readonly signal: string }> = []
    const warnings: string[] = []

    const userMgr = '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service'
    const existing = new Set<string>(options.existingPaths ?? [userMgr])
    if (options.hasCgroupKill ?? true) {
      existing.add(`${userMgr}/cgroup.kill`)
    }
    const execBins =
      options.executableBins ??
      new Set(['/run/current-system/sw/bin/systemd-run', '/run/current-system/sw/bin/systemctl', '/usr/bin/env'])

    const files: Record<string, string> = {
      '/proc/self/cgroup':
        options.procSelfCgroup ??
        '0::/user.slice/user-1000.slice/user@1000.service/app.slice/metis-server.service\n',
      [`${userMgr}/cgroup.controllers`]: options.controllers ?? 'cpu io memory pids\n',
      ...(options.memoryMaxFiles ?? {}),
      ...(options.memoryEventsFiles ?? {}),
    }

    const execFileHelper: ExecFileHelperFn = (file, args, opts) => {
      const call: RecordedHelperCall = {
        file,
        args: [...args],
        ...(opts.env ? { env: opts.env } : {}),
        timeoutMs: opts.timeoutMs,
        ...(opts.unref !== undefined ? { unref: opts.unref } : {}),
      }
      helperCalls.push(call)
      const child = createFakeChildProcess()
      const result = options.helperHandler
        ? options.helperHandler(call)
        : (() => {
            if (file.endsWith('systemctl') && args.includes('ControlGroup')) {
              return {
                exitCode: 0,
                stdout: '/user.slice/user-1000.slice/user@1000.service/metis.slice/metis-terminal.slice\n',
                stderr: '',
              }
            }
            return { exitCode: 0, stdout: '', stderr: '' }
          })()
      return { child, promise: Promise.resolve(result) }
    }

    const isolator = new SystemdUserScopeIsolator({
      platform: options.platform ?? 'linux',
      baseHostEnv: options.baseHostEnv ?? {
        PATH: '/run/current-system/sw/bin:/usr/bin:/bin',
        XDG_RUNTIME_DIR: '/run/user/1000',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        LD_PRELOAD: '/host/preload.so',
      },
      ...(options.envSettingsStore ? { envSettingsStore: options.envSettingsStore } : {}),
      ...(options.resourceOverrides ? { resourceOverrides: options.resourceOverrides } : {}),
      logger: { warn: (m) => warnings.push(m) },
      execFileHelper,
      totalmemImpl: () => options.totalmemBytes ?? 16 * GiB,
      getuidImpl: () => 1000,
      readFileSyncImpl: (p) => {
        if (p in files) return files[p]!
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' })
      },
      writeFileSyncImpl:
        options.writeFileSyncImpl ??
        ((p, data) => {
          writtenFiles.push({ path: p, data })
        }),
      existsSyncImpl: (p) => existing.has(p),
      isExecutableFileImpl: (p) => execBins.has(p),
      processKillImpl: (pid, signal) => {
        processKills.push({ pid, signal: String(signal ?? 'SIGTERM') })
        return true
      },
      randomIdImpl: () => 'probe-uuid-1234',
    })

    return { isolator, helperCalls, writtenFiles, processKills, warnings, files, existing }
  }

  it('silently falls back to DirectProcessGroupIsolator on non-Linux, cgroup v1, missing controllers, missing binaries, or failed probe', async () => {
    // 1. darwin / win32 (0 helper calls)
    for (const platform of ['darwin', 'win32'] as const) {
      const { isolator, helperCalls } = createLinuxMockFixture({ platform })
      const plan = await isolator.prepareSpawn({
        taskId: 't-1',
        executable: '/bin/sh',
        argv: ['-c', 'echo hi'],
        cwd: '/tmp',
        childEnv: { PATH: '/usr/bin' },
      })
      assert.equal(plan.backend, 'direct-process-group')
      assert.equal(plan.executable, '/bin/sh')
      assert.equal(plan.detached, platform !== 'win32')
      assert.equal(helperCalls.length, 0)
    }

    // 2. cgroup v1 (no 0:: line)
    {
      const { isolator, helperCalls } = createLinuxMockFixture({
        procSelfCgroup: '1:name=systemd:/user.slice/user-1000.slice\n',
      })
      const plan = await isolator.prepareSpawn({
        taskId: 't-v1',
        executable: '/bin/sh',
        argv: ['-c', 'echo hi'],
        cwd: '/tmp',
        childEnv: {},
      })
      assert.equal(plan.backend, 'direct-process-group')
      assert.equal(helperCalls.length, 0)
    }

    // 3. cgroup v2 missing memory controller
    {
      const { isolator, helperCalls } = createLinuxMockFixture({
        controllers: 'cpu pids\n',
      })
      const plan = await isolator.prepareSpawn({
        taskId: 't-nomem',
        executable: '/bin/sh',
        argv: ['-c', 'echo hi'],
        cwd: '/tmp',
        childEnv: {},
      })
      assert.equal(plan.backend, 'direct-process-group')
      assert.equal(helperCalls.length, 0)
    }

    // 4. missing systemd-run binary
    {
      const { isolator, helperCalls } = createLinuxMockFixture({
        executableBins: new Set(['/usr/bin/systemctl']),
      })
      const plan = await isolator.prepareSpawn({
        taskId: 't-nobin',
        executable: '/bin/sh',
        argv: ['-c', 'echo hi'],
        cwd: '/tmp',
        childEnv: {},
      })
      assert.equal(plan.backend, 'direct-process-group')
      assert.equal(helperCalls.length, 0)
    }

    // 5. probe command fails / times out
    {
      const { isolator, helperCalls } = createLinuxMockFixture({
        helperHandler: () => ({ exitCode: 1, stdout: '', stderr: 'Failed to connect to bus', timedOut: false }),
      })
      const plan = await isolator.prepareSpawn({
        taskId: 't-probefail',
        executable: '/bin/sh',
        argv: ['-c', 'echo hi'],
        cwd: '/tmp',
        childEnv: {},
      })
      assert.equal(plan.backend, 'direct-process-group')
      assert.equal(helperCalls.length, 1)
      // Verify NixOS-compatible `/bin/sh -c :` probe command
      assert.deepEqual(helperCalls[0]!.args.slice(-4), ['--', '/bin/sh', '-c', ':'])
    }

    // 6. isolationMode: 'off' bypasses probe completely
    {
      const { isolator, helperCalls } = createLinuxMockFixture({
        resourceOverrides: { isolationMode: 'off' },
      })
      const plan = await isolator.prepareSpawn({
        taskId: 't-off',
        executable: '/bin/sh',
        argv: ['-c', 'echo hi'],
        cwd: '/tmp',
        childEnv: {},
      })
      assert.equal(plan.backend, 'direct-process-group')
      assert.equal(helperCalls.length, 0)
    }
  })

  it('wraps commands in transient scope without --collect, honors 3-tier override precedence, and shields systemd-run env keys', async () => {
    let storeSettings: MetisEnvSettings = {
      ...createDefaultMetisEnvSettings(),
      terminal: {
        taskMemoryMaxBytes: 2 * GiB,
        sliceMemoryMaxBytes: 4 * GiB,
      },
    }
    const envSettingsStore = { getSettings: () => storeSettings }

    const { isolator, helperCalls } = createLinuxMockFixture({
      envSettingsStore,
      baseHostEnv: {
        PATH: '/run/current-system/sw/bin:/usr/bin:/bin',
        XDG_RUNTIME_DIR: '/run/user/1000',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        LD_PRELOAD: '/host/preload.so',
        METIS_TERMINAL_TASK_MEMORY_MAX: '3G', // overrides store's 2G
      },
      resourceOverrides: {
        taskTasksMax: 1024, // highest tier
      },
    })

    // Fire two concurrent prepareSpawn calls -> single-flight probe runs ONCE, no wildcard reset-failed
    const [plan1, plan2] = await Promise.all([
      isolator.prepareSpawn({
        taskId: 'task-aaaa',
        executable: '/bin/sh',
        argv: ['-c', 'echo hello'],
        cwd: '/workspace',
        childEnv: {
          PATH: '/project/bin:/usr/bin',
          XDG_RUNTIME_DIR: '/tmp/fake', // modified -> must be shielded!
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
          LD_LIBRARY_PATH: '/nix/store/bad', // added -> must be shielded!
          // LD_PRELOAD intentionally omitted -> must be unset via `-u LD_PRELOAD` inside scope!
          CUSTOM_VAR: 'keep-me',
        },
      }),
      isolator.prepareSpawn({
        taskId: 'task-bbbb',
        executable: '/bin/sh',
        argv: ['-c', 'echo second'],
        cwd: '/workspace',
        childEnv: {
          PATH: '/run/current-system/sw/bin:/usr/bin:/bin',
          XDG_RUNTIME_DIR: '/run/user/1000',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
          LD_PRELOAD: '/host/preload.so',
        },
      }),
    ])

    // Single-flight probe: 1 systemd-run probe + 1 systemctl show ControlGroup + 1 systemctl set-property
    assert.equal(helperCalls.length, 3)
    assert.ok(helperCalls.every((c) => !c.args.includes('reset-failed')))

    assert.equal(plan1.backend, 'systemd-user-scope')
    assert.equal(plan1.executable, '/run/current-system/sw/bin/systemd-run')
    assert.equal(plan1.unitName, 'metis-term-task-aaaa.scope')
    assert.equal(
      plan1.scopeCgroupPath,
      '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/metis.slice/metis-terminal.slice/metis-term-task-aaaa.scope',
    )
    assert.equal(plan1.memoryMaxBytes, 3 * GiB)
    assert.equal(plan1.memorySwapMaxBytes, 0)

    // Verify required flags and deliberate omission of `--collect`
    assert.equal(plan1.argv.includes('--user'), true)
    assert.equal(plan1.argv.includes('--scope'), true)
    assert.equal(plan1.argv.includes('--quiet'), true)
    assert.equal(plan1.argv.includes('--collect'), false)
    assert.equal(plan1.argv.includes('OOMPolicy=kill'), true)
    assert.equal(plan1.argv.includes(`MemoryMax=${3 * GiB}`), true)
    assert.equal(plan1.argv.includes('MemorySwapMax=0'), true)
    assert.equal(plan1.argv.includes('TasksMax=1024'), true)

    // Verify outer systemd-run env is shielded back to host values for all SHIELDED_SYSTEMD_RUN_ENV_KEYS
    assert.equal(plan1.env.XDG_RUNTIME_DIR, '/run/user/1000')
    assert.equal(plan1.env.LD_LIBRARY_PATH, undefined)
    assert.equal(plan1.env.LD_PRELOAD, '/host/preload.so')
    assert.equal(plan1.env.CUSTOM_VAR, 'keep-me')
    assert.equal(SHIELDED_SYSTEMD_RUN_ENV_KEYS.length, 9)

    // Verify strict GNU/POSIX `env` ordering: `-u` BEFORE `--`, `K=V` AFTER `--` before executable
    const sepIdx = plan1.argv.indexOf('--')
    assert.ok(sepIdx >= 0)
    const inner = plan1.argv.slice(sepIdx + 1)
    assert.deepEqual(inner, [
      '/usr/bin/env',
      '-u',
      'LD_PRELOAD',
      '--',
      'XDG_RUNTIME_DIR=/tmp/fake',
      'LD_LIBRARY_PATH=/nix/store/bad',
      '/bin/sh',
      '-c',
      'echo hello',
    ])

    // Unmodified shielded keys skip `env` wrapper completely
    const sepIdx2 = plan2.argv.indexOf('--')
    assert.deepEqual(plan2.argv.slice(sepIdx2 + 1), ['/bin/sh', '-c', 'echo second'])

    // Hot-updating envSettingsStore slice quota triggers a runtime `systemctl set-property` refresh
    storeSettings = {
      ...createDefaultMetisEnvSettings(),
      terminal: {
        sliceMemoryMaxBytes: 5 * GiB,
      },
    }
    await isolator.prepareSpawn({
      taskId: 'task-cccc',
      executable: '/bin/sh',
      argv: ['-c', 'echo third'],
      cwd: '/workspace',
      childEnv: {
        XDG_RUNTIME_DIR: '/run/user/1000',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        LD_PRELOAD: '/host/preload.so',
      },
    })
    assert.equal(helperCalls.length, 4)
    assert.equal(helperCalls[3]!.args[1], 'set-property')
    assert.ok(helperCalls[3]!.args.includes(`MemoryMax=${5 * GiB}`))

    // If executable contains '=' while shielded env differs, safely falls back to direct process group
    const eqFallbackPlan = await isolator.prepareSpawn({
      taskId: 'task-eq',
      executable: '/weird/bin=sh',
      argv: ['-c', 'echo eq'],
      cwd: '/workspace',
      childEnv: {
        XDG_RUNTIME_DIR: '/tmp/other',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        LD_PRELOAD: '/host/preload.so',
      },
    })
    assert.equal(eqFallbackPlan.backend, 'direct-process-group')

    // Missing `env` binary with differing shielded keys falls back cleanly; empty ControlGroup uses derived slice path
    const { isolator: noEnvIsolator, warnings: noEnvWarnings } = createLinuxMockFixture({
      executableBins: new Set([
        '/run/current-system/sw/bin/systemd-run',
        '/run/current-system/sw/bin/systemctl',
      ]),
      helperHandler: () => ({ exitCode: 0, stdout: '', stderr: '' }),
    })
    const derivedPathPlan = await noEnvIsolator.prepareSpawn({
      taskId: 'task-derived',
      executable: '/bin/sh',
      argv: ['-c', 'echo ok'],
      cwd: '/workspace',
      childEnv: {
        XDG_RUNTIME_DIR: '/run/user/1000',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        LD_PRELOAD: '/host/preload.so',
      },
    })
    assert.equal(derivedPathPlan.backend, 'systemd-user-scope')
    assert.equal(
      derivedPathPlan.scopeCgroupPath,
      '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/metis.slice/metis-terminal.slice/metis-term-task-derived.scope',
    )
    const noEnvFallbackPlan = await noEnvIsolator.prepareSpawn({
      taskId: 'task-noenv',
      executable: '/bin/sh',
      argv: ['-c', 'echo ok'],
      cwd: '/workspace',
      childEnv: {
        XDG_RUNTIME_DIR: '/tmp/diff',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        LD_PRELOAD: '/host/preload.so',
      },
    })
    assert.equal(noEnvFallbackPlan.backend, 'direct-process-group')
    assert.ok(noEnvWarnings.some((w) => w.includes('shielded env keys differ')))

    // Relative PATH entries ('.', 'bin') MUST be ignored when resolving host systemd binaries
    const { isolator: relPathIsolator, helperCalls: relHelperCalls } = createLinuxMockFixture({
      baseHostEnv: {
        PATH: '.:bin:./local/bin',
      },
      executableBins: new Set(['./systemd-run', 'bin/systemd-run', './systemctl', 'bin/systemctl']),
    })
    const relPathPlan = await relPathIsolator.prepareSpawn({
      taskId: 'task-relpath',
      executable: '/bin/sh',
      argv: ['-c', 'echo hi'],
      cwd: '/untrusted',
      childEnv: {},
    })
    assert.equal(relPathPlan.backend, 'direct-process-group')
    assert.equal(relHelperCalls.length, 0)

    // Throwing / rejecting execFileHelper falls back cleanly without unhandled promise rejection
    const throwingHelperIsolator = new SystemdUserScopeIsolator({
      platform: 'linux',
      baseHostEnv: { PATH: '/usr/bin' },
      readFileSyncImpl: (p) =>
        p === '/proc/self/cgroup'
          ? '0::/user.slice/user-1000.slice/user@1000.service/app.slice/metis-server.service\n'
          : 'cpu memory pids\n',
      existsSyncImpl: () => true,
      isExecutableFileImpl: () => true,
      getuidImpl: () => 1000,
      execFileHelper: () => {
        throw new Error('simulated spawn failure')
      },
    })
    const throwFallbackPlan = await throwingHelperIsolator.prepareSpawn({
      taskId: 'task-throw-helper',
      executable: '/bin/sh',
      argv: ['-c', 'echo hi'],
      cwd: '/tmp',
      childEnv: {},
    })
    assert.equal(throwFallbackPlan.backend, 'direct-process-group')
  })

  it('uses cgroup.kill fast path on SIGKILL, falls back to systemctl kill when unavailable, and diagnoses OOM without race', async () => {
    const scopeDir =
      '/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/metis.slice/metis-terminal.slice/metis-term-oom1.scope'

    // 1. cgroup.kill fast path + Source 1 memory.events OOM diagnosis
    {
      const { isolator, helperCalls, writtenFiles, processKills, existing } = createLinuxMockFixture({
        hasCgroupKill: true,
        memoryEventsFiles: {
          [`${scopeDir}/memory.events`]: 'low 0\nhigh 12\nmax 5\noom 1\noom_kill 1\noom_group_kill 1\n',
        },
      })
      const plan = await isolator.prepareSpawn({
        taskId: 'oom1',
        executable: '/bin/sh',
        argv: ['-c', 'node oom.js'],
        cwd: '/tmp',
        childEnv: {
          XDG_RUNTIME_DIR: '/run/user/1000',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
          LD_PRELOAD: '/host/preload.so',
        },
      })
      helperCalls.length = 0

      // SIGTERM -> sends -pid + systemctl kill -s SIGTERM
      const fakeChild = createFakeChildProcess()
      isolator.terminateTree({ plan, child: fakeChild, pid: 4242, signal: 'SIGTERM' })
      assert.deepEqual(processKills, [{ pid: -4242, signal: 'SIGTERM' }])
      assert.equal(helperCalls.length, 1)
      assert.deepEqual(helperCalls[0]!.args, [
        '--user',
        'kill',
        '--kill-who=all',
        '-s',
        'SIGTERM',
        'metis-term-oom1.scope',
      ])

      // SIGKILL -> direct cgroup.kill write, ZERO extra systemctl kill calls!
      helperCalls.length = 0
      isolator.terminateTree({ plan, child: fakeChild, pid: 4242, signal: 'SIGKILL' })
      assert.deepEqual(writtenFiles, [{ path: `${scopeDir}/cgroup.kill`, data: '1' }])
      assert.equal(helperCalls.length, 0)

      // Intentional kill (SIGTERM, scope already torn down) MUST NOT report OOM and makes 0 helper calls
      const intentional = await isolator.diagnoseAndCleanupExit({
        plan,
        exitCode: null,
        signal: 'SIGTERM',
        killedIntentionally: true,
      })
      assert.deepEqual(intentional, { oomKilled: false })
      assert.equal(helperCalls.length, 0)

      // Intentional kill while a SIGTERM-immune setsid() grandchild keeps scopeCgroupPath alive:
      // must immediately write cgroup.kill = '1' + await stop + reset-failed and return oomKilled: false
      writtenFiles.length = 0
      existing.add(plan.scopeCgroupPath!)
      const intentionalWithSurvivor = await isolator.diagnoseAndCleanupExit({
        plan,
        exitCode: null,
        signal: 'SIGTERM',
        killedIntentionally: true,
      })
      assert.deepEqual(intentionalWithSurvivor, { oomKilled: false })
      assert.deepEqual(writtenFiles, [{ path: `${scopeDir}/cgroup.kill`, data: '1' }])
      assert.equal(helperCalls.length, 2)
      assert.deepEqual(helperCalls[0]!.args, ['--user', 'stop', 'metis-term-oom1.scope'])
      assert.deepEqual(helperCalls[1]!.args, ['--user', 'reset-failed', 'metis-term-oom1.scope'])
      existing.delete(plan.scopeCgroupPath!)
      helperCalls.length = 0
      writtenFiles.length = 0

      // Unintentional SIGKILL hits Source 1 (`memory.events`) -> oomKilled: true, awaits stop then reset-failed
      const oomDiag = await isolator.diagnoseAndCleanupExit({
        plan,
        exitCode: null,
        signal: 'SIGKILL',
        killedIntentionally: false,
      })
      assert.equal(oomDiag.oomKilled, true)
      assert.equal(oomDiag.memoryMaxBytes, plan.memoryMaxBytes)
      assert.equal(oomDiag.unitName, 'metis-term-oom1.scope')
      assert.match(
        oomDiag.diagnosticLine ?? '',
        /^\[metis-terminal\] Process tree terminated by cgroup OOM killer \(unit=metis-term-oom1\.scope, MemoryMax=.+, MemorySwapMax=0 B\)\./,
      )
      assert.equal(helperCalls.length, 2)
      assert.deepEqual(helperCalls[0]!.args, ['--user', 'stop', 'metis-term-oom1.scope'])
      assert.deepEqual(helperCalls[1]!.args, ['--user', 'reset-failed', 'metis-term-oom1.scope'])
    }

    // 2. Source 2 fallback (`memory.events` ENOENT -> `systemctl show -p Result` returns `oom-kill`)
    //    AND fallback to `systemctl kill -s SIGKILL` when `cgroup.kill` write fails while dir exists
    {
      const { isolator, helperCalls, existing } = createLinuxMockFixture({
        hasCgroupKill: true,
        writeFileSyncImpl: () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
        },
        helperHandler: (call) => {
          if (call.file.endsWith('systemctl') && call.args.includes('ControlGroup')) {
            return {
              exitCode: 0,
              stdout: '/user.slice/user-1000.slice/user@1000.service/metis.slice/metis-terminal.slice\n',
              stderr: '',
            }
          }
          if (call.file.endsWith('systemctl') && call.args.includes('Result')) {
            return { exitCode: 0, stdout: 'oom-kill\n', stderr: '' }
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      })
      const plan = await isolator.prepareSpawn({
        taskId: 'oom2',
        executable: '/bin/sh',
        argv: ['-c', 'node oom.js'],
        cwd: '/tmp',
        childEnv: {
          XDG_RUNTIME_DIR: '/run/user/1000',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
          LD_PRELOAD: '/host/preload.so',
        },
      })
      existing.add(plan.scopeCgroupPath!)
      helperCalls.length = 0

      // Failed cgroup.kill write -> falls back to systemctl kill -s SIGKILL
      isolator.terminateTree({
        plan,
        child: createFakeChildProcess(),
        pid: 5151,
        signal: 'SIGKILL',
      })
      assert.equal(helperCalls.length, 1)
      assert.deepEqual(helperCalls[0]!.args, [
        '--user',
        'kill',
        '--kill-who=all',
        '-s',
        'SIGKILL',
        'metis-term-oom2.scope',
      ])

      // Grace-period OOM race during intentional kill (`killedIntentionally: true`, `SIGKILL`, dir gone, Result=oom-kill):
      // clears failed stub via reset-failed without misreporting oomKilled
      existing.delete(plan.scopeCgroupPath!)
      helperCalls.length = 0
      const intentionalGraceOom = await isolator.diagnoseAndCleanupExit({
        plan,
        exitCode: null,
        signal: 'SIGKILL',
        killedIntentionally: true,
      })
      assert.deepEqual(intentionalGraceOom, { oomKilled: false })
      assert.equal(helperCalls.length, 2)
      assert.deepEqual(helperCalls[0]!.args, [
        '--user',
        'show',
        '--value',
        '-p',
        'Result',
        'metis-term-oom2.scope',
      ])
      assert.deepEqual(helperCalls[1]!.args, ['--user', 'reset-failed', 'metis-term-oom2.scope'])

      // Unintentional exit code 137 with missing memory.events -> Source 2 detects `oom-kill`
      helperCalls.length = 0
      const diag = await isolator.diagnoseAndCleanupExit({
        plan,
        exitCode: 137,
        signal: null,
        killedIntentionally: false,
      })
      assert.equal(diag.oomKilled, true)
      assert.equal(helperCalls.length, 3)
      assert.deepEqual(helperCalls[0]!.args, [
        '--user',
        'show',
        '--value',
        '-p',
        'Result',
        'metis-term-oom2.scope',
      ])
      assert.deepEqual(helperCalls[1]!.args, ['--user', 'stop', 'metis-term-oom2.scope'])
      assert.deepEqual(helperCalls[2]!.args, ['--user', 'reset-failed', 'metis-term-oom2.scope'])

      // cleanupTaskResources cleans surviving scope directory cleanly
      existing.add(plan.scopeCgroupPath!)
      helperCalls.length = 0
      await isolator.cleanupTaskResources(plan)
      assert.equal(helperCalls.length, 2)
      assert.deepEqual(helperCalls[0]!.args, ['--user', 'stop', 'metis-term-oom2.scope'])
      assert.deepEqual(helperCalls[1]!.args, ['--user', 'reset-failed', 'metis-term-oom2.scope'])

      // When scope directory is already torn down, cleanupTaskResources is a zero-fork no-op
      existing.delete(plan.scopeCgroupPath!)
      helperCalls.length = 0
      await isolator.cleanupTaskResources(plan)
      assert.equal(helperCalls.length, 0)
    }
  })

  it('aborts in-flight helper processes cleanly on dispose()', async () => {
    const spawnedHelpers: Array<ChildProcess & { readonly killedSignals: string[] }> = []
    let releaseProbe!: (res: HelperExecResult) => void

    const isolator = new SystemdUserScopeIsolator({
      platform: 'linux',
      baseHostEnv: { PATH: '/usr/bin' },
      readFileSyncImpl: (p) => {
        if (p === '/proc/self/cgroup') {
          return '0::/user.slice/user-1000.slice/user@1000.service/app.slice/metis-server.service\n'
        }
        return 'cpu memory pids\n'
      },
      existsSyncImpl: () => true,
      isExecutableFileImpl: () => true,
      getuidImpl: () => 1000,
      execFileHelper: () => {
        const child = createFakeChildProcess()
        spawnedHelpers.push(child)
        const promise = new Promise<HelperExecResult>((res) => {
          releaseProbe = res
        })
        return { child, promise }
      },
    })

    const pendingPlan = isolator.prepareSpawn({
      taskId: 't-dispose',
      executable: '/bin/sh',
      argv: ['-c', 'echo hi'],
      cwd: '/tmp',
      childEnv: {},
    })

    // Allow microtask to start the probe helper
    await Promise.resolve()
    assert.equal(spawnedHelpers.length, 1)

    await isolator.dispose()
    assert.deepEqual(spawnedHelpers[0]!.killedSignals, ['SIGKILL'])

    releaseProbe({ exitCode: null, stdout: '', stderr: 'killed' })
    const plan = await pendingPlan
    assert.equal(plan.backend, 'direct-process-group')
  })

  it('DirectProcessGroupIsolator signals -pid and falls back to pid on POSIX', () => {
    const calls: Array<{ pid: number; signal: string }> = []
    const isolator = new DirectProcessGroupIsolator({
      platform: 'linux',
      processKillImpl: (pid, signal) => {
        calls.push({ pid, signal: String(signal) })
        if (pid < 0) {
          throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' })
        }
        return true
      },
    })
    isolator.terminateTree({
      plan: {
        executable: '/bin/sh',
        argv: ['-c', 'sleep 1'],
        cwd: '/tmp',
        env: {},
        detached: true,
        backend: 'direct-process-group',
      },
      child: createFakeChildProcess(),
      pid: 9999,
      signal: 'SIGTERM',
    })
    assert.deepEqual(calls, [
      { pid: -9999, signal: 'SIGTERM' },
      { pid: 9999, signal: 'SIGTERM' },
    ])
  })

  it('reapOrphanScopesOnStartup reaps only pre-boot units in our slice and skips test slices & newer/tracked scopes', async () => {
    const helperCalls: RecordedHelperCall[] = []
    const bootedAtMonotonicUs = 500_000_000 // 500s

    const execFileHelper: ExecFileHelperFn = (file, args, options) => {
      helperCalls.push({
        file,
        args,
        env: options.env,
        timeoutMs: options.timeoutMs,
        unref: options.unref,
      })
      if (args.includes('list-units')) {
        return {
          promise: Promise.resolve({
            exitCode: 0,
            stdout: [
              'metis-term-old-active.scope loaded active running [systemd-run] sleep 999',
              'metis-term-old-failed.scope loaded failed failed [systemd-run] oom-job',
              'metis-term-test-slice.scope loaded active running [systemd-run] test-job',
              'metis-term-newer.scope loaded active running [systemd-run] new-job',
              'metis-term-tracked.scope loaded active running [systemd-run] my-job',
              'metis-term-probe-abc.scope loaded active running [systemd-run] true',
            ].join('\n'),
            stderr: '',
          }),
        }
      }
      if (args.includes('show')) {
        const unitName = args[args.length - 1]
        if (unitName === 'metis-term-old-active.scope') {
          return {
            promise: Promise.resolve({
              exitCode: 0,
              stdout:
                'Slice=metis-terminal.slice\nActiveEnterTimestampMonotonic=100000000\nActiveState=active\n',
              stderr: '',
            }),
          }
        }
        if (unitName === 'metis-term-old-failed.scope') {
          return {
            promise: Promise.resolve({
              exitCode: 0,
              stdout:
                'Slice=metis-terminal.slice\nActiveEnterTimestampMonotonic=0\nActiveState=failed\n',
              stderr: '',
            }),
          }
        }
        if (unitName === 'metis-term-test-slice.scope') {
          return {
            promise: Promise.resolve({
              exitCode: 0,
              stdout:
                'Slice=metis-terminal-test-9999.slice\nActiveEnterTimestampMonotonic=100000000\nActiveState=active\n',
              stderr: '',
            }),
          }
        }
        if (unitName === 'metis-term-newer.scope') {
          return {
            promise: Promise.resolve({
              exitCode: 0,
              stdout:
                'Slice=metis-terminal.slice\nActiveEnterTimestampMonotonic=600000000\nActiveState=active\n',
              stderr: '',
            }),
          }
        }
      }
      return {
        promise: Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
      }
    }

    const isolator = new SystemdUserScopeIsolator({
      platform: 'linux',
      baseHostEnv: { PATH: '/usr/bin' },
      bootedAtMonotonicUs,
      readFileSyncImpl: (p) => {
        if (p === '/proc/self/cgroup') {
          return '0::/user.slice/user-1000.slice/user@1000.service/app.slice/metis-server.service\n'
        }
        if (p.endsWith('cgroup.controllers') || p.endsWith('cgroup.subtree_control')) {
          return 'cpu memory pids\n'
        }
        return ''
      },
      existsSyncImpl: () => true,
      isExecutableFileImpl: () => true,
      getuidImpl: () => 1000,
      execFileHelper,
    })

    // Register a tracked task belonging to THIS running instance so it is skipped.
    const ownPlan = await isolator.prepareSpawn({
      taskId: 'tracked',
      executable: '/bin/sh',
      argv: ['-c', 'echo own'],
      cwd: '/tmp',
      childEnv: {},
    })
    assert.equal(ownPlan.unitName, 'metis-term-tracked.scope')

    const reaped = await isolator.reapOrphanScopesOnStartup()
    assert.equal(reaped, 2)

    const stoppedUnits = helperCalls
      .filter((c) => c.args.includes('stop'))
      .map((c) => c.args[c.args.length - 1])
    const resetUnits = helperCalls
      .filter((c) => c.args.includes('reset-failed'))
      .map((c) => c.args[c.args.length - 1])

    assert.deepEqual(stoppedUnits, ['metis-term-old-active.scope'])
    assert.deepEqual(resetUnits, ['metis-term-old-active.scope', 'metis-term-old-failed.scope'])
    assert.equal(
      helperCalls.some((c) => c.args.includes('metis-term-test-slice.scope') && c.args.includes('stop')),
      false,
      'must never stop scopes from parallel test slices',
    )
    assert.equal(
      helperCalls.some((c) => c.args.includes('metis-term-newer.scope') && c.args.includes('stop')),
      false,
      'must never stop scopes started after current boot',
    )
    assert.equal(
      helperCalls.some((c) => c.args.includes('metis-term-tracked.scope') && c.args.includes('show')),
      false,
      'must never inspect or stop own tracked scopes',
    )
    await isolator.dispose()
  })

  it('reapOrphanScopesOnStartup isolates METIS_HOME instances and never kills own ancestor cgroup scope', async () => {
    const helperCalls: RecordedHelperCall[] = []
    const bootedAtMonotonicUs = 500_000_000
    const isolatedHome = '/tmp/metis-smoke-isolated-home'
    const defaultHome = '/home/alice/.metis'

    // First create isolator to capture the exact owner tag embedded in prepareSpawn --description
    let ownTag = ''
    const execFileHelper: ExecFileHelperFn = (file, args, options) => {
      helperCalls.push({
        file,
        args,
        env: options.env,
        timeoutMs: options.timeoutMs,
        unref: options.unref,
      })
      if (args.includes('list-units')) {
        return {
          promise: Promise.resolve({
            exitCode: 0,
            stdout: [
              'metis-term-self-ancestor.scope loaded active running [systemd-run] smoke',
              'metis-term-own-orphan.scope loaded active running [systemd-run] old-smoke',
              'metis-term-other-home.scope loaded active running [systemd-run] prod-task',
              'metis-term-legacy-untagged.scope loaded active running [systemd-run] legacy-prod',
            ].join('\n'),
            stderr: '',
          }),
        }
      }
      if (args.includes('show')) {
        const unitName = args[args.length - 1]
        if (unitName === 'metis-term-own-orphan.scope') {
          return {
            promise: Promise.resolve({
              exitCode: 0,
              stdout: `Slice=metis-terminal.slice\nDescription=Metis terminal task own-orphan [metis-home:${ownTag}]\nActiveEnterTimestampMonotonic=100000000\nActiveState=active\n`,
              stderr: '',
            }),
          }
        }
        if (unitName === 'metis-term-other-home.scope') {
          return {
            promise: Promise.resolve({
              exitCode: 0,
              stdout:
                'Slice=metis-terminal.slice\nDescription=Metis terminal task prod [metis-home:deadbeef0000]\nActiveEnterTimestampMonotonic=100000000\nActiveState=active\n',
              stderr: '',
            }),
          }
        }
        if (unitName === 'metis-term-legacy-untagged.scope') {
          return {
            promise: Promise.resolve({
              exitCode: 0,
              stdout:
                'Slice=metis-terminal.slice\nDescription=[systemd-run] sleep 999\nActiveEnterTimestampMonotonic=100000000\nActiveState=active\n',
              stderr: '',
            }),
          }
        }
      }
      return {
        promise: Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
      }
    }

    const isolator = new SystemdUserScopeIsolator({
      platform: 'linux',
      baseHostEnv: { PATH: '/usr/bin' },
      bootedAtMonotonicUs,
      metisHome: isolatedHome,
      defaultMetisHome: defaultHome,
      readFileSyncImpl: (p) => {
        if (p === '/proc/self/cgroup') {
          return '0::/user.slice/user-1000.slice/user@1000.service/metis-terminal.slice/metis-term-self-ancestor.scope\n'
        }
        if (p.endsWith('cgroup.controllers') || p.endsWith('cgroup.subtree_control')) {
          return 'cpu memory pids\n'
        }
        return ''
      },
      existsSyncImpl: () => true,
      isExecutableFileImpl: () => true,
      getuidImpl: () => 1000,
      execFileHelper,
    })

    const plan = await isolator.prepareSpawn({
      taskId: 'tag-check',
      executable: '/bin/sh',
      argv: ['-c', 'true'],
      cwd: '/tmp',
      childEnv: {},
    })
    const descArg = plan.argv.find((a) => a.startsWith('--description='))
    assert.ok(descArg)
    const match = /\[metis-home:([0-9a-f]{12})\]/.exec(descArg)
    assert.ok(match)
    ownTag = match[1]!

    const reaped = await isolator.reapOrphanScopesOnStartup()
    assert.equal(reaped, 1)

    const stoppedUnits = helperCalls
      .filter((c) => c.args.includes('stop'))
      .map((c) => c.args[c.args.length - 1])
    assert.deepEqual(stoppedUnits, ['metis-term-own-orphan.scope'])
    assert.equal(
      helperCalls.some(
        (c) => c.args.includes('metis-term-self-ancestor.scope') && c.args.includes('show'),
      ),
      false,
      'must never inspect or kill own ancestor scope from /proc/self/cgroup',
    )
    await isolator.dispose()
  })
})
