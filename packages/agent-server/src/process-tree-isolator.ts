import {
  execFile,
  spawn,
  type ChildProcess,
  type ExecFileOptions,
} from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir as osHomedir, totalmem as osTotalmem, uptime as osUptime } from 'node:os'
import { posix, resolve as resolvePath } from 'node:path'
import {
  MAX_TERMINAL_TASKS_MAX,
  MIN_TERMINAL_MEMORY_LIMIT_BYTES,
  MIN_TERMINAL_TASKS_MAX,
  type MetisEnvSettings,
  type MetisTerminalIsolationMode,
  type MetisTerminalIsolationSettings,
} from '@metis/protocol'

const KiB = 1024
const MiB = 1024 * KiB
const GiB = 1024 * MiB
const TiB = 1024 * GiB

export const DEFAULT_TERMINAL_SLICE_NAME = 'metis-terminal.slice'
export const DEFAULT_TASK_TASKS_MAX = 4_096
export const DEFAULT_SLICE_TASKS_MAX = 16_384
export const DEFAULT_HELPER_TIMEOUT_MS = 1_500

const SYSTEMD_SLICE_NAME_RE =
  /^[A-Za-z0-9_][A-Za-z0-9_.]*(?:-[A-Za-z0-9_][A-Za-z0-9_.]*)*\.slice$/
const MAX_SLICE_NAME_LENGTH = 128

const HUMAN_BYTE_SIZE_RE =
  /^(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)?$/i

const FALLBACK_SYSTEM_BIN_DIRS = ['/run/current-system/sw/bin', '/usr/bin', '/bin'] as const

export const SHIELDED_SYSTEMD_RUN_ENV_KEYS = [
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'LD_LIBRARY_PATH',
  'LD_PRELOAD',
  'LD_AUDIT',
  'SYSTEMD_OFFLINE',
  'SYSTEMD_LOG_LEVEL',
  'SYSTEMD_LOG_TARGET',
  'SYSTEMD_BUS_TIMEOUT',
] as const

export type ProcessIsolationBackendKind = 'systemd-user-scope' | 'direct-process-group'

export interface TerminalResourceQuotas {
  readonly effectiveHostMemoryBytes: number
  readonly sliceName: string
  readonly taskMemoryMaxBytes: number
  readonly taskMemoryHighBytes: number
  readonly taskMemorySwapMaxBytes: number
  readonly taskTasksMax: number
  readonly sliceMemoryMaxBytes: number
  readonly sliceMemoryHighBytes: number
  readonly sliceMemorySwapMaxBytes: number
  readonly sliceTasksMax: number
}

export interface ProcessTreeSpawnPlan {
  readonly executable: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly detached: boolean
  readonly backend: ProcessIsolationBackendKind
  readonly unitName?: string
  readonly scopeCgroupPath?: string
  readonly memoryMaxBytes?: number
  readonly memorySwapMaxBytes?: number
}

export interface IsolatedTaskTerminationDiagnosis {
  readonly oomKilled: boolean
  readonly memoryMaxBytes?: number
  readonly memorySwapMaxBytes?: number
  readonly unitName?: string
  readonly diagnosticLine?: string
}

export interface ProcessTreeIsolator {
  prepareSpawn(input: {
    readonly taskId: string
    readonly executable: string
    readonly argv: readonly string[]
    readonly cwd: string
    readonly childEnv: NodeJS.ProcessEnv
  }): Promise<ProcessTreeSpawnPlan>

  terminateTree(input: {
    readonly plan: ProcessTreeSpawnPlan
    readonly child: ChildProcess
    readonly pid: number | null
    readonly signal: 'SIGTERM' | 'SIGKILL'
  }): void

  diagnoseAndCleanupExit(input: {
    readonly plan: ProcessTreeSpawnPlan
    readonly exitCode: number | null
    readonly signal: NodeJS.Signals | null
    readonly killedIntentionally: boolean
  }): Promise<IsolatedTaskTerminationDiagnosis>

  cleanupTaskResources(plan: ProcessTreeSpawnPlan): Promise<void>
  reapOrphanScopesOnStartup?(): Promise<number>
  dispose(): Promise<void>
}

export interface TerminalResourceQuotaOverrides extends Partial<MetisTerminalIsolationSettings> {
  readonly sliceName?: string
}

export interface ParsedTerminalEnvOverrides extends TerminalResourceQuotaOverrides {
  readonly isolationMode?: MetisTerminalIsolationMode
}

export interface IsolatorLogger {
  warn?(message: string): void
}

export interface HelperExecResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut?: boolean
}

export type ExecFileHelperFn = (
  file: string,
  args: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly timeoutMs: number
    readonly unref?: boolean
  },
) => {
  readonly child?: ChildProcess
  readonly promise: Promise<HelperExecResult>
}

export interface DirectProcessGroupIsolatorOptions {
  readonly platform?: NodeJS.Platform
  readonly spawnImpl?: typeof spawn
  readonly processKillImpl?: (pid: number, signal?: NodeJS.Signals | number) => boolean | void
}

export interface SystemdUserScopeIsolatorOptions {
  readonly platform?: NodeJS.Platform
  readonly baseHostEnv?: NodeJS.ProcessEnv
  readonly envSettingsStore?: { getSettings(): MetisEnvSettings }
  readonly resourceOverrides?: Partial<MetisTerminalIsolationSettings>
  readonly logger?: IsolatorLogger
  readonly fallback?: ProcessTreeIsolator
  readonly spawnImpl?: typeof spawn
  readonly processKillImpl?: (pid: number, signal?: NodeJS.Signals | number) => boolean | void
  readonly execFileHelper?: ExecFileHelperFn
  readonly totalmemImpl?: () => number
  readonly getuidImpl?: () => number
  readonly readFileSyncImpl?: (path: string, encoding: BufferEncoding) => string
  readonly writeFileSyncImpl?: (path: string, data: string) => void
  readonly existsSyncImpl?: (path: string) => boolean
  readonly isExecutableFileImpl?: (path: string) => boolean
  readonly randomIdImpl?: () => string
  readonly cgroupRoot?: string
  readonly procSelfCgroupPath?: string
  readonly procUptimePath?: string
  readonly uptimeImpl?: () => number
  readonly bootedAtMonotonicUs?: number
  readonly helperTimeoutMs?: number
  /** Owning METIS_HOME state root used to tag transient scopes and isolate orphan reaping across parallel instances. */
  readonly metisHome?: string
  /** Optional override for the canonical default `~/.metis` path (for deterministic unit tests). */
  readonly defaultMetisHome?: string
}

interface ProbeSuccessState {
  readonly supported: true
  readonly systemdRunPath: string
  readonly systemctlPath: string
  readonly envBinPath?: string
  readonly userManagerCgroupDir: string
  readonly sliceName: string
  readonly sliceCgroupDir: string
  readonly hasCgroupKill: boolean
  readonly effectiveHostMemoryBytes: number
}

interface ProbeUnsupportedState {
  readonly supported: false
  readonly reason: string
}

type ProbeState = ProbeSuccessState | ProbeUnsupportedState

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.floor(value)))
}

function roundToMiB(bytes: number): number {
  return Math.max(MiB, Math.round(bytes / MiB) * MiB)
}

function clampToMiB(value: number, min: number, max: number): number {
  const safeMax = Math.max(MIN_TERMINAL_MEMORY_LIMIT_BYTES, Math.floor(max))
  const safeMin = Math.min(Math.max(MIN_TERMINAL_MEMORY_LIMIT_BYTES, Math.floor(min)), safeMax)
  const rounded = roundToMiB(value)
  return Math.max(safeMin, Math.min(safeMax, rounded))
}

function defaultIsExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK)
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function defaultExecFileHelper(
  file: string,
  args: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly timeoutMs: number
    readonly unref?: boolean
  },
): { readonly child: ChildProcess; readonly promise: Promise<HelperExecResult> } {
  let child!: ChildProcess
  const promise = new Promise<HelperExecResult>((resolvePromise) => {
    const execOptions: ExecFileOptions = {
      encoding: 'utf8',
      timeout: options.timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      ...(options.env ? { env: options.env } : {}),
    }
    child = execFile(file, [...args], execOptions, (err, stdout, stderr) => {
      const stdoutText = typeof stdout === 'string' ? stdout : String(stdout ?? '')
      const stderrText = typeof stderr === 'string' ? stderr : String(stderr ?? '')
      if (!err) {
        resolvePromise({
          exitCode: 0,
          stdout: stdoutText,
          stderr: stderrText,
          timedOut: false,
        })
        return
      }
      const execErr = err as NodeJS.ErrnoException & {
        readonly killed?: boolean
        readonly signal?: NodeJS.Signals | null
        readonly code?: number | string
      }
      const exitCode = typeof execErr.code === 'number' ? execErr.code : null
      const timedOut = execErr.killed === true
      resolvePromise({
        exitCode,
        stdout: stdoutText,
        stderr: stderrText,
        timedOut,
      })
    })
    if (options.unref) {
      child.unref?.()
    }
  })
  return { child, promise }
}

/**
 * Parse a human-readable byte size string using binary (1024-base) systemd units
 * (`B`, `K`/`KB`/`KiB`, `M`/`MB`/`MiB`, `G`/`GB`/`GiB`, `T`/`TB`/`TiB`).
 * Throws an `Error` on malformed, negative, or non-safe-integer values.
 */
export function parseHumanByteSize(raw: string): number {
  if (typeof raw !== 'string') {
    throw new Error('Byte size must be a string')
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new Error('Byte size must not be empty')
  }
  const match = HUMAN_BYTE_SIZE_RE.exec(trimmed)
  if (!match) {
    throw new Error(`Invalid byte size "${raw}"`)
  }
  const numStr = match[1]!
  const unit = (match[2] ?? '').toLowerCase()

  if ((unit === '' || unit === 'b') && numStr.includes('.')) {
    throw new Error(`Invalid byte size "${raw}": raw bytes must be an integer`)
  }

  const value = Number(numStr)
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid byte size "${raw}"`)
  }

  let multiplier = 1
  if (unit === 'k' || unit === 'kb' || unit === 'kib') {
    multiplier = KiB
  } else if (unit === 'm' || unit === 'mb' || unit === 'mib') {
    multiplier = MiB
  } else if (unit === 'g' || unit === 'gb' || unit === 'gib') {
    multiplier = GiB
  } else if (unit === 't' || unit === 'tb' || unit === 'tib') {
    multiplier = TiB
  }

  const bytes = Math.round(value * multiplier)
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(`Byte size "${raw}" exceeds safe integer range`)
  }
  return bytes
}

/** Format byte count cleanly for human-readable diagnostic messages (e.g. `6.1 GiB`, `96 MiB`, `0 B`). */
export function formatHumanByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const formatUnit = (val: number, suffix: string): string => {
    const rounded = Math.round(val * 10) / 10
    return Number.isInteger(rounded) ? `${rounded} ${suffix}` : `${rounded.toFixed(1)} ${suffix}`
  }
  if (bytes >= TiB) return formatUnit(bytes / TiB, 'TiB')
  if (bytes >= GiB) return formatUnit(bytes / GiB, 'GiB')
  if (bytes >= MiB) return formatUnit(bytes / MiB, 'MiB')
  if (bytes >= KiB) return formatUnit(bytes / KiB, 'KiB')
  return `${Math.round(bytes)} B`
}

/**
 * Validate a systemd slice unit name per `systemd.slice(5)`.
 * Rejects empty/malformed segments (`foo--bar.slice`, `foo-.slice`), `..`, and names > 128 chars.
 */
export function isValidSystemdSliceName(name: string): boolean {
  if (typeof name !== 'string') return false
  if (name.length === 0 || name.length > MAX_SLICE_NAME_LENGTH) return false
  if (name.includes('..')) return false
  return SYSTEMD_SLICE_NAME_RE.test(name)
}

/**
 * Derive the relative cgroup v2 directory path for a systemd slice per `systemd.slice(5)`.
 * Example: `metis-terminal.slice` -> `metis.slice/metis-terminal.slice`.
 */
export function resolveSystemdSliceRelativeCgroupPath(sliceName: string): string {
  if (!isValidSystemdSliceName(sliceName)) {
    throw new Error(`Invalid systemd slice name: "${sliceName}"`)
  }
  const stem = sliceName.slice(0, -'.slice'.length)
  const segments = stem.split('-')
  const dirs: string[] = []
  let acc = ''
  for (const segment of segments) {
    acc = acc ? `${acc}-${segment}` : segment
    dirs.push(`${acc}.slice`)
  }
  return dirs.join('/')
}

/**
 * Parse host-controlled `METIS_TERMINAL_*` environment variables into typed overrides.
 * Invalid values emit a warning and are ignored rather than crashing startup.
 */
export function parseTerminalIsolationEnvOverrides(
  env: NodeJS.ProcessEnv,
  logger?: IsolatorLogger,
): ParsedTerminalEnvOverrides {
  let isolationMode: MetisTerminalIsolationMode | undefined
  let sliceName: string | undefined
  let taskMemoryMaxBytes: number | undefined
  let taskMemoryHighBytes: number | undefined
  let taskMemorySwapMaxBytes: number | undefined
  let taskTasksMax: number | undefined
  let sliceMemoryMaxBytes: number | undefined
  let sliceMemoryHighBytes: number | undefined
  let sliceMemorySwapMaxBytes: number | undefined
  let sliceTasksMax: number | undefined

  const rawMode = env.METIS_TERMINAL_ISOLATION?.trim()
  if (rawMode) {
    const normalized = rawMode.toLowerCase()
    if (normalized === 'auto' || normalized === 'off') {
      isolationMode = normalized
    } else {
      logger?.warn?.(
        `[metis-terminal] ignoring invalid METIS_TERMINAL_ISOLATION="${rawMode}" (expected "auto" or "off")`,
      )
    }
  }

  const rawSliceName = env.METIS_TERMINAL_SLICE_NAME?.trim()
  if (rawSliceName) {
    if (isValidSystemdSliceName(rawSliceName)) {
      sliceName = rawSliceName
    } else {
      logger?.warn?.(
        `[metis-terminal] ignoring invalid METIS_TERMINAL_SLICE_NAME="${rawSliceName}"`,
      )
    }
  }

  const parseMemoryLimitEnv = (key: string): number | undefined => {
    const raw = env[key]?.trim()
    if (!raw) return undefined
    try {
      const parsed = parseHumanByteSize(raw)
      if (parsed < MIN_TERMINAL_MEMORY_LIMIT_BYTES) {
        logger?.warn?.(
          `[metis-terminal] ignoring ${key}="${raw}": value ${parsed} B is below minimum ${MIN_TERMINAL_MEMORY_LIMIT_BYTES} B (64 MiB)`,
        )
        return undefined
      }
      return parsed
    } catch (err) {
      logger?.warn?.(
        `[metis-terminal] ignoring invalid ${key}="${raw}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      return undefined
    }
  }

  const parseSwapLimitEnv = (key: string): number | undefined => {
    const raw = env[key]?.trim()
    if (!raw) return undefined
    try {
      return parseHumanByteSize(raw)
    } catch (err) {
      logger?.warn?.(
        `[metis-terminal] ignoring invalid ${key}="${raw}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      return undefined
    }
  }

  const parseTasksMaxEnv = (key: string): number | undefined => {
    const raw = env[key]?.trim()
    if (!raw) return undefined
    if (!/^\d+$/.test(raw)) {
      logger?.warn?.(
        `[metis-terminal] ignoring invalid ${key}="${raw}": expected a positive integer`,
      )
      return undefined
    }
    const parsed = Number.parseInt(raw, 10)
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < MIN_TERMINAL_TASKS_MAX ||
      parsed > MAX_TERMINAL_TASKS_MAX
    ) {
      logger?.warn?.(
        `[metis-terminal] ignoring out-of-range ${key}="${raw}" (expected [${MIN_TERMINAL_TASKS_MAX}, ${MAX_TERMINAL_TASKS_MAX}])`,
      )
      return undefined
    }
    return parsed
  }

  taskMemoryMaxBytes = parseMemoryLimitEnv('METIS_TERMINAL_TASK_MEMORY_MAX')
  taskMemoryHighBytes = parseMemoryLimitEnv('METIS_TERMINAL_TASK_MEMORY_HIGH')
  taskMemorySwapMaxBytes = parseSwapLimitEnv('METIS_TERMINAL_TASK_SWAP_MAX')
  taskTasksMax = parseTasksMaxEnv('METIS_TERMINAL_TASK_PIDS_MAX')
  sliceMemoryMaxBytes = parseMemoryLimitEnv('METIS_TERMINAL_SLICE_MEMORY_MAX')
  sliceMemoryHighBytes = parseMemoryLimitEnv('METIS_TERMINAL_SLICE_MEMORY_HIGH')
  sliceMemorySwapMaxBytes = parseSwapLimitEnv('METIS_TERMINAL_SLICE_SWAP_MAX')
  sliceTasksMax = parseTasksMaxEnv('METIS_TERMINAL_SLICE_PIDS_MAX')

  return {
    ...(isolationMode !== undefined ? { isolationMode } : {}),
    ...(sliceName !== undefined ? { sliceName } : {}),
    ...(taskMemoryMaxBytes !== undefined ? { taskMemoryMaxBytes } : {}),
    ...(taskMemoryHighBytes !== undefined ? { taskMemoryHighBytes } : {}),
    ...(taskMemorySwapMaxBytes !== undefined ? { taskMemorySwapMaxBytes } : {}),
    ...(taskTasksMax !== undefined ? { taskTasksMax } : {}),
    ...(sliceMemoryMaxBytes !== undefined ? { sliceMemoryMaxBytes } : {}),
    ...(sliceMemoryHighBytes !== undefined ? { sliceMemoryHighBytes } : {}),
    ...(sliceMemorySwapMaxBytes !== undefined ? { sliceMemorySwapMaxBytes } : {}),
    ...(sliceTasksMax !== undefined ? { sliceTasksMax } : {}),
  }
}

/**
 * Resolve effective host physical memory for user-manager terminal scopes.
 *
 * IMPORTANT: When `userManagerCgroupDir` (`user@<uid>.service`) is supplied,
 * walks strictly upward from `user@<uid>.service` to `cgroupRoot` reading
 * ancestor `memory.max` limits — NEVER from `/proc/self/cgroup` leaf scope.
 */
export function resolveEffectiveHostMemoryBytes(
  deps: {
    readonly totalmemImpl?: () => number
    readonly readFileSyncImpl?: (path: string, encoding: BufferEncoding) => string
    readonly userManagerCgroupDir?: string
    readonly cgroupRoot?: string
  } = {},
): number {
  const totalmemFn = deps.totalmemImpl ?? osTotalmem
  const readFile = deps.readFileSyncImpl ?? readFileSync
  const cgroupRoot = posix.normalize(deps.cgroupRoot ?? '/sys/fs/cgroup').replace(/\/+$/, '') || '/'

  let effective = Math.max(MIN_TERMINAL_MEMORY_LIMIT_BYTES, Math.floor(totalmemFn()))
  if (!deps.userManagerCgroupDir) {
    return effective
  }

  let cursor = posix.normalize(deps.userManagerCgroupDir).replace(/\/+$/, '') || '/'
  const visited = new Set<string>()

  while (!visited.has(cursor)) {
    visited.add(cursor)
    if (cursor !== cgroupRoot && !cursor.startsWith(`${cgroupRoot}/`)) {
      break
    }
    try {
      const raw = readFile(posix.join(cursor, 'memory.max'), 'utf8').trim()
      if (raw.length > 0 && raw !== 'max' && /^\d+$/.test(raw)) {
        const parsed = Number.parseInt(raw, 10)
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          effective = Math.min(effective, parsed)
        }
      }
    } catch {
      // Missing or unreadable memory.max at this ancestor level; continue upward.
    }
    if (cursor === cgroupRoot) break
    const parent = posix.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }

  return Math.max(MIN_TERMINAL_MEMORY_LIMIT_BYTES, effective)
}

function resolveMemoryHighBytes(
  maxBytes: number,
  swapMaxBytes: number,
  overrideHigh: number | undefined,
): number {
  const minHigh = Math.min(MIN_TERMINAL_MEMORY_LIMIT_BYTES, maxBytes)
  if (overrideHigh !== undefined) {
    return clampInt(overrideHigh, minHigh, maxBytes)
  }
  // When swap is disabled (`MemorySwapMax = 0`), Linux cgroup v2 `memory.high < memory.max`
  // traps unswappable anonymous allocations in multi-second penalty sleeps instead of
  // fast local cgroup OOM. Align default `MemoryHigh` with `MemoryMax` when swap is 0,
  // and keep the 90% soft reclaim watermark when swap is enabled.
  if (swapMaxBytes === 0) {
    return maxBytes
  }
  const defaultHigh = Math.min(
    maxBytes - (maxBytes > MIN_TERMINAL_MEMORY_LIMIT_BYTES ? MiB : 0),
    roundToMiB(maxBytes * 0.9),
  )
  return clampInt(defaultHigh, minHigh, maxBytes)
}

/**
 * Compute dynamic two-level (`slice` + per-task `scope`) resource quotas from
 * `effectiveHostMemoryBytes` and optional host overrides.
 *
 * Guarantees:
 * - Default `MemorySwapMax === 0` at both slice and task scope levels.
 * - `MIN_MEM <= taskMemoryHighBytes <= taskMemoryMaxBytes <= sliceMemoryMaxBytes`.
 * - Explicit larger `taskMemoryMaxBytes` automatically lifts default `sliceMemoryMaxBytes`
 *   when `sliceMemoryMaxBytes` was not explicitly pinned.
 */
export function computeTerminalResourceQuotas(
  effectiveHostMemoryBytes: number,
  overrides: TerminalResourceQuotaOverrides = {},
): TerminalResourceQuotas {
  const effectiveMem = Math.max(
    MIN_TERMINAL_MEMORY_LIMIT_BYTES,
    Math.floor(effectiveHostMemoryBytes),
  )
  const sliceName =
    overrides.sliceName && isValidSystemdSliceName(overrides.sliceName)
      ? overrides.sliceName
      : DEFAULT_TERMINAL_SLICE_NAME

  const hostHeadroom =
    effectiveMem >= 4 * GiB ? 2 * GiB : Math.round(effectiveMem * 0.3)

  const defaultSliceMax = clampToMiB(
    effectiveMem * 0.7,
    Math.min(1024 * MiB, Math.round(effectiveMem * 0.7)),
    Math.max(512 * MiB, effectiveMem - hostHeadroom),
  )

  const hasExplicitSliceMax = overrides.sliceMemoryMaxBytes !== undefined
  const hasExplicitTaskMax = overrides.taskMemoryMaxBytes !== undefined

  const rawTaskMax = hasExplicitTaskMax
    ? Math.max(MIN_TERMINAL_MEMORY_LIMIT_BYTES, Math.floor(overrides.taskMemoryMaxBytes!))
    : clampToMiB(
        effectiveMem * 0.4,
        Math.min(1024 * MiB, defaultSliceMax),
        16 * GiB,
      )

  let sliceMemoryMaxBytes: number
  if (hasExplicitSliceMax) {
    sliceMemoryMaxBytes = Math.max(
      MIN_TERMINAL_MEMORY_LIMIT_BYTES,
      Math.floor(overrides.sliceMemoryMaxBytes!),
    )
  } else if (hasExplicitTaskMax) {
    sliceMemoryMaxBytes = Math.max(defaultSliceMax, rawTaskMax)
  } else {
    sliceMemoryMaxBytes = defaultSliceMax
  }

  const taskMemoryMaxBytes = Math.max(
    MIN_TERMINAL_MEMORY_LIMIT_BYTES,
    Math.min(rawTaskMax, sliceMemoryMaxBytes),
  )

  const hasExplicitSliceSwap = overrides.sliceMemorySwapMaxBytes !== undefined
  const rawTaskSwap = Math.max(0, Math.floor(overrides.taskMemorySwapMaxBytes ?? 0))
  const sliceMemorySwapMaxBytes = hasExplicitSliceSwap
    ? Math.max(0, Math.floor(overrides.sliceMemorySwapMaxBytes!))
    : overrides.taskMemorySwapMaxBytes !== undefined
      ? rawTaskSwap
      : 0
  const taskMemorySwapMaxBytes = Math.min(rawTaskSwap, sliceMemorySwapMaxBytes)

  const sliceMemoryHighBytes = resolveMemoryHighBytes(
    sliceMemoryMaxBytes,
    sliceMemorySwapMaxBytes,
    overrides.sliceMemoryHighBytes,
  )
  const taskMemoryHighBytes = resolveMemoryHighBytes(
    taskMemoryMaxBytes,
    taskMemorySwapMaxBytes,
    overrides.taskMemoryHighBytes,
  )

  const hasExplicitSliceTasks = overrides.sliceTasksMax !== undefined
  const rawTaskTasks = clampInt(
    overrides.taskTasksMax ?? DEFAULT_TASK_TASKS_MAX,
    MIN_TERMINAL_TASKS_MAX,
    MAX_TERMINAL_TASKS_MAX,
  )
  const sliceTasksMax = hasExplicitSliceTasks
    ? clampInt(
        overrides.sliceTasksMax!,
        MIN_TERMINAL_TASKS_MAX,
        MAX_TERMINAL_TASKS_MAX,
      )
    : overrides.taskTasksMax !== undefined
      ? Math.max(DEFAULT_SLICE_TASKS_MAX, rawTaskTasks)
      : DEFAULT_SLICE_TASKS_MAX
  const taskTasksMax = Math.min(sliceTasksMax, rawTaskTasks)

  return {
    effectiveHostMemoryBytes: effectiveMem,
    sliceName,
    taskMemoryMaxBytes,
    taskMemoryHighBytes,
    taskMemorySwapMaxBytes,
    taskTasksMax,
    sliceMemoryMaxBytes,
    sliceMemoryHighBytes,
    sliceMemorySwapMaxBytes,
    sliceTasksMax,
  }
}

/**
 * Cross-platform fallback isolator using POSIX process groups (`detached: true`,
 * `-pid` signaling) and Windows `taskkill /PID /T /F`.
 */
export class DirectProcessGroupIsolator implements ProcessTreeIsolator {
  private readonly platform: NodeJS.Platform
  private readonly spawnImpl: typeof spawn
  private readonly processKillImpl: (pid: number, signal?: NodeJS.Signals | number) => boolean | void

  constructor(options: DirectProcessGroupIsolatorOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.spawnImpl = options.spawnImpl ?? spawn
    this.processKillImpl = options.processKillImpl ?? process.kill.bind(process)
  }

  async prepareSpawn(input: {
    readonly taskId: string
    readonly executable: string
    readonly argv: readonly string[]
    readonly cwd: string
    readonly childEnv: NodeJS.ProcessEnv
  }): Promise<ProcessTreeSpawnPlan> {
    return {
      executable: input.executable,
      argv: [...input.argv],
      cwd: input.cwd,
      env: input.childEnv,
      detached: this.platform !== 'win32',
      backend: 'direct-process-group',
    }
  }

  terminateTree(input: {
    readonly plan: ProcessTreeSpawnPlan
    readonly child: ChildProcess
    readonly pid: number | null
    readonly signal: 'SIGTERM' | 'SIGKILL'
  }): void {
    const { child, pid, signal } = input
    if (pid === null) {
      try {
        child.kill(signal)
      } catch {
        // Ignore already-exited child.
      }
      return
    }

    if (this.platform === 'win32') {
      try {
        const killer = this.spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        })
        killer.unref?.()
        killer.on('error', () => {
          try {
            child.kill()
          } catch {
            // Ignore already-exited child.
          }
        })
      } catch {
        try {
          child.kill()
        } catch {
          // Ignore already-exited child.
        }
      }
      return
    }

    try {
      this.processKillImpl(-pid, signal)
      return
    } catch {
      // Process group may have already exited or not be a group leader; fallback to direct pid.
    }
    try {
      this.processKillImpl(pid, signal)
    } catch {
      // Process already exited.
    }
  }

  async diagnoseAndCleanupExit(): Promise<IsolatedTaskTerminationDiagnosis> {
    return { oomKilled: false }
  }

  async cleanupTaskResources(): Promise<void> {
    // Direct process group has no external cgroup/unit state to clean up.
  }

  async dispose(): Promise<void> {
    // Nothing to release.
  }
}

function parseCgroupV2SelfRelPath(procCgroupContent: string): string | undefined {
  for (const rawLine of procCgroupContent.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('0::')) {
      return line.slice(3).trim().replace(/^\/+/, '')
    }
  }
  return undefined
}

function parseMemoryEventsOomTriggered(content: string): boolean {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const key = parts[0]
    const count = Number.parseInt(parts[1]!, 10)
    if ((key === 'oom_kill' || key === 'oom_group_kill') && Number.isFinite(count) && count > 0) {
      return true
    }
  }
  return false
}

/**
 * Linux systemd user transient `.scope` + cgroup v2 isolator.
 *
 * Lazily probes user cgroup v2 `memory`+`pids` delegation on first `prepareSpawn`
 * (single-flight, zero constructor overhead), isolates each task under
 * `<sliceName>/metis-term-<taskId>.scope` with `OOMPolicy=kill` and default
 * `MemorySwapMax=0`, terminates process trees atomically via `cgroup.kill`,
 * diagnoses local cgroup OOMs without race conditions, and silently falls back
 * to `DirectProcessGroupIsolator` on unsupported platforms/environments.
 */
export class SystemdUserScopeIsolator implements ProcessTreeIsolator {
  private readonly platform: NodeJS.Platform
  private readonly baseHostEnv: NodeJS.ProcessEnv
  private readonly envSettingsStore?: { getSettings(): MetisEnvSettings }
  private readonly resourceOverrides?: Partial<MetisTerminalIsolationSettings>
  private readonly parsedEnvOverrides: ParsedTerminalEnvOverrides
  private readonly logger?: IsolatorLogger
  private readonly fallback: ProcessTreeIsolator
  private readonly execFileHelper: ExecFileHelperFn
  private readonly totalmemImpl: () => number
  private readonly getuidImpl: () => number
  private readonly readFileSyncImpl: (path: string, encoding: BufferEncoding) => string
  private readonly writeFileSyncImpl: (path: string, data: string) => void
  private readonly existsSyncImpl: (path: string) => boolean
  private readonly isExecutableFileImpl: (path: string) => boolean
  private readonly randomIdImpl: () => string
  private readonly cgroupRoot: string
  private readonly procSelfCgroupPath: string
  private readonly procUptimePath: string
  private readonly uptimeImpl: () => number
  private readonly bootedAtMonotonicUs: number
  private readonly helperTimeoutMs: number
  private readonly ownerTag?: string
  private readonly allowLegacyUntaggedReap: boolean

  private readonly activeHelperProcs = new Set<ChildProcess>()
  private readonly trackedUnitNames = new Set<string>()
  private probePromise?: Promise<ProbeState>
  private cachedProbe?: ProbeState
  private sliceSyncPromise?: Promise<void>
  private lastAppliedSliceSignature?: string
  private disposed = false

  constructor(options: SystemdUserScopeIsolatorOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.baseHostEnv = options.baseHostEnv ?? process.env
    this.envSettingsStore = options.envSettingsStore
    this.resourceOverrides = options.resourceOverrides
    this.logger = options.logger
    this.parsedEnvOverrides = parseTerminalIsolationEnvOverrides(this.baseHostEnv, this.logger)
    this.fallback =
      options.fallback ??
      new DirectProcessGroupIsolator({
        platform: this.platform,
        ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
        ...(options.processKillImpl ? { processKillImpl: options.processKillImpl } : {}),
      })
    this.execFileHelper = options.execFileHelper ?? defaultExecFileHelper
    this.totalmemImpl = options.totalmemImpl ?? osTotalmem
    this.getuidImpl =
      options.getuidImpl ??
      (() => (typeof process.getuid === 'function' ? process.getuid() : -1))
    this.readFileSyncImpl = options.readFileSyncImpl ?? readFileSync
    this.writeFileSyncImpl = options.writeFileSyncImpl ?? writeFileSync
    this.existsSyncImpl = options.existsSyncImpl ?? existsSync
    this.isExecutableFileImpl = options.isExecutableFileImpl ?? defaultIsExecutableFile
    this.randomIdImpl = options.randomIdImpl ?? randomUUID
    this.cgroupRoot =
      posix.normalize(options.cgroupRoot ?? '/sys/fs/cgroup').replace(/\/+$/, '') || '/'
    this.procSelfCgroupPath = options.procSelfCgroupPath ?? '/proc/self/cgroup'
    this.procUptimePath = options.procUptimePath ?? '/proc/uptime'
    this.uptimeImpl = options.uptimeImpl ?? osUptime
    this.bootedAtMonotonicUs =
      options.bootedAtMonotonicUs !== undefined && Number.isFinite(options.bootedAtMonotonicUs)
        ? Math.max(0, Math.trunc(options.bootedAtMonotonicUs))
        : this.readCurrentMonotonicUs()
    this.helperTimeoutMs = Math.max(100, options.helperTimeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS)
    const trimmedMetisHome = options.metisHome?.trim()
    if (trimmedMetisHome) {
      const resolvedHome = resolvePath(trimmedMetisHome)
      this.ownerTag = createHash('sha256').update(resolvedHome).digest('hex').slice(0, 12)
      const canonicalDefaultHome = resolvePath(
        options.defaultMetisHome?.trim() || posix.join(osHomedir(), '.metis'),
      )
      this.allowLegacyUntaggedReap = resolvedHome === canonicalDefaultHome
    } else {
      this.ownerTag = undefined
      this.allowLegacyUntaggedReap = true
    }
  }

  private readCurrentMonotonicUs(): number {
    if (this.platform === 'linux') {
      try {
        const raw = this.readFileSyncImpl(this.procUptimePath, 'utf8')
        const firstToken = raw.trim().split(/\s+/)[0]
        const uptimeSec = firstToken ? Number(firstToken) : Number.NaN
        if (Number.isFinite(uptimeSec) && uptimeSec >= 0) {
          return Math.round(uptimeSec * 1_000_000)
        }
      } catch {
        // Fall back to os.uptime().
      }
    }
    const fallbackSec = this.uptimeImpl()
    return Number.isFinite(fallbackSec) && fallbackSec >= 0
      ? Math.round(fallbackSec * 1_000_000)
      : 0
  }

  private resolveEffectiveOverrides(): {
    readonly isolationMode: MetisTerminalIsolationMode
    readonly overrides: TerminalResourceQuotaOverrides
  } {
    let storeTerminal: MetisTerminalIsolationSettings | undefined
    if (this.envSettingsStore) {
      try {
        storeTerminal = this.envSettingsStore.getSettings().terminal
      } catch {
        // Ignore store read failures; fallback to env/defaults.
      }
    }

    const merged: TerminalResourceQuotaOverrides = {
      ...(storeTerminal ?? {}),
      ...this.parsedEnvOverrides,
      ...(this.resourceOverrides ?? {}),
    }
    const isolationMode: MetisTerminalIsolationMode = merged.isolationMode ?? 'auto'
    return {
      isolationMode,
      overrides: merged,
    }
  }

  private resolveHostBinary(binaryName: string): string | undefined {
    const rawPath = this.baseHostEnv.PATH ?? ''
    const pathDirs = rawPath
      .split(posix.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && posix.isAbsolute(entry))

    const seen = new Set<string>()
    const candidates: string[] = []
    for (const dir of [...pathDirs, ...FALLBACK_SYSTEM_BIN_DIRS]) {
      const normalizedDir = posix.normalize(dir)
      if (seen.has(normalizedDir)) continue
      seen.add(normalizedDir)
      candidates.push(posix.join(normalizedDir, binaryName))
    }

    for (const candidate of candidates) {
      if (this.isExecutableFileImpl(candidate)) {
        return candidate
      }
    }
    return undefined
  }

  private async runHelper(
    file: string,
    args: readonly string[],
    options: { readonly timeoutMs?: number; readonly unref?: boolean } = {},
  ): Promise<HelperExecResult> {
    if (this.disposed) {
      return { exitCode: null, stdout: '', stderr: 'disposed', timedOut: false }
    }
    let child: ChildProcess | undefined
    let promise: Promise<HelperExecResult>
    try {
      const invoked = this.execFileHelper(file, args, {
        env: this.baseHostEnv,
        timeoutMs: options.timeoutMs ?? this.helperTimeoutMs,
        unref: options.unref ?? false,
      })
      child = invoked.child
      promise = invoked.promise
    } catch (err) {
      return {
        exitCode: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
      }
    }
    if (child && typeof child.kill === 'function') {
      this.activeHelperProcs.add(child)
    }
    try {
      return await promise
    } catch (err) {
      return {
        exitCode: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
      }
    } finally {
      if (child && typeof child.kill === 'function') {
        this.activeHelperProcs.delete(child)
      }
    }
  }

  private discoverUserManagerCgroupDir(): string | undefined {
    let procCgroup: string
    try {
      procCgroup = this.readFileSyncImpl(this.procSelfCgroupPath, 'utf8')
    } catch {
      return undefined
    }
    const relPath = parseCgroupV2SelfRelPath(procCgroup)
    if (relPath === undefined) {
      return undefined
    }

    const uid = this.getuidImpl()
    if (!Number.isInteger(uid) || uid < 0) {
      return undefined
    }
    const targetUnit = `user@${uid}.service`

    const selfDir = relPath
      ? posix.normalize(posix.join(this.cgroupRoot, relPath)).replace(/\/+$/, '')
      : this.cgroupRoot
    let cursor = selfDir
    const visited = new Set<string>()
    while (!visited.has(cursor)) {
      visited.add(cursor)
      if (posix.basename(cursor) === targetUnit) {
        return cursor
      }
      if (cursor === this.cgroupRoot || !cursor.startsWith(`${this.cgroupRoot}/`)) {
        break
      }
      const parent = posix.dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }

    const fallbackCandidate = posix.join(
      this.cgroupRoot,
      'user.slice',
      `user-${uid}.slice`,
      targetUnit,
    )
    if (this.existsSyncImpl(fallbackCandidate)) {
      return fallbackCandidate
    }
    return undefined
  }

  private buildSliceSignature(quotas: TerminalResourceQuotas): string {
    return [
      quotas.sliceName,
      quotas.sliceMemoryHighBytes,
      quotas.sliceMemoryMaxBytes,
      quotas.sliceMemorySwapMaxBytes,
      quotas.sliceTasksMax,
    ].join('|')
  }

  private async applySliceProperties(
    systemctlPath: string,
    quotas: TerminalResourceQuotas,
  ): Promise<boolean> {
    const res = await this.runHelper(systemctlPath, [
      '--user',
      'set-property',
      '--runtime',
      quotas.sliceName,
      `MemoryHigh=${quotas.sliceMemoryHighBytes}`,
      `MemoryMax=${quotas.sliceMemoryMaxBytes}`,
      `MemorySwapMax=${quotas.sliceMemorySwapMaxBytes}`,
      `TasksMax=${quotas.sliceTasksMax}`,
    ])
    return res.exitCode === 0
  }

  private async ensureCapabilityProbe(
    initialOverrides: TerminalResourceQuotaOverrides,
  ): Promise<ProbeState> {
    if (this.cachedProbe) {
      return this.cachedProbe
    }
    if (!this.probePromise) {
      this.probePromise = this.runCapabilityProbe(initialOverrides)
        .catch(
          (): ProbeState => ({
            supported: false,
            reason: 'probe_error',
          }),
        )
        .then((state) => {
          this.cachedProbe = state
          return state
        })
    }
    return this.probePromise
  }

  private async runCapabilityProbe(
    initialOverrides: TerminalResourceQuotaOverrides,
  ): Promise<ProbeState> {
    // 1. Fast non-Linux short-circuit (0 I/O).
    if (this.platform !== 'linux') {
      return { supported: false, reason: 'unsupported_platform' }
    }

    // 2. Cgroup v2 & user@<uid>.service memory + pids controller delegation check.
    const userManagerCgroupDir = this.discoverUserManagerCgroupDir()
    if (!userManagerCgroupDir) {
      return { supported: false, reason: 'missing_cgroup_v2_user_manager' }
    }

    let controllersRaw: string
    try {
      controllersRaw = this.readFileSyncImpl(
        posix.join(userManagerCgroupDir, 'cgroup.controllers'),
        'utf8',
      )
    } catch {
      return { supported: false, reason: 'unreadable_cgroup_controllers' }
    }
    const controllers = new Set(controllersRaw.trim().split(/\s+/).filter(Boolean))
    if (!controllers.has('memory') || !controllers.has('pids')) {
      return { supported: false, reason: 'missing_memory_or_pids_delegation' }
    }
    const hasCgroupKill = this.existsSyncImpl(posix.join(userManagerCgroupDir, 'cgroup.kill'))

    // 3. Lock absolute host binary paths immune to project .envrc PATH mutations.
    const systemdRunPath = this.resolveHostBinary('systemd-run')
    const systemctlPath = this.resolveHostBinary('systemctl')
    if (!systemdRunPath || !systemctlPath) {
      return { supported: false, reason: 'missing_systemd_binaries' }
    }
    const envBinPath = this.resolveHostBinary('env')

    const sliceName =
      initialOverrides.sliceName && isValidSystemdSliceName(initialOverrides.sliceName)
        ? initialOverrides.sliceName
        : DEFAULT_TERMINAL_SLICE_NAME

    // 4. Lightweight NixOS-compatible live probe (POSIX `/bin/sh -c :`, never `/bin/true`).
    const probeId = this.randomIdImpl().replace(/[^A-Za-z0-9-]/g, '') || 'probe'
    const probeUnit = `metis-term-probe-${probeId}`
    const probeRes = await this.runHelper(systemdRunPath, [
      '--user',
      '--scope',
      '--quiet',
      '--collect',
      `--unit=${probeUnit}`,
      `--slice=${sliceName}`,
      '-p',
      'MemoryMax=67108864',
      '-p',
      'MemorySwapMax=0',
      '-p',
      'TasksMax=64',
      '-p',
      'OOMPolicy=kill',
      '--',
      '/bin/sh',
      '-c',
      ':',
    ])
    if (probeRes.exitCode !== 0) {
      return { supported: false, reason: 'probe_failed' }
    }

    // 5. Lock authoritative hierarchical slice cgroup path (`metis.slice/metis-terminal.slice`).
    const fallbackSliceCgroupDir = posix.join(
      userManagerCgroupDir,
      resolveSystemdSliceRelativeCgroupPath(sliceName),
    )
    let sliceCgroupDir = fallbackSliceCgroupDir
    const showRes = await this.runHelper(systemctlPath, [
      '--user',
      'show',
      '--value',
      '-p',
      'ControlGroup',
      sliceName,
    ])
    const controlGroup = showRes.exitCode === 0 ? showRes.stdout.trim() : ''
    if (controlGroup.startsWith('/')) {
      const stripped = controlGroup.replace(/^\/+/, '')
      if (stripped.length > 0 && !stripped.includes('..')) {
        sliceCgroupDir = posix.normalize(posix.join(this.cgroupRoot, stripped)).replace(/\/+$/, '')
      }
    }

    // 6. Compute host-scoped effective memory (from user@<uid>.service upward, NEVER leaf scope)
    //    and synchronously apply slice limits before any business task starts.
    const effectiveHostMemoryBytes = resolveEffectiveHostMemoryBytes({
      totalmemImpl: this.totalmemImpl,
      readFileSyncImpl: this.readFileSyncImpl,
      userManagerCgroupDir,
      cgroupRoot: this.cgroupRoot,
    })
    const initialQuotas = computeTerminalResourceQuotas(effectiveHostMemoryBytes, {
      ...initialOverrides,
      sliceName,
    })
    const sliceApplied = await this.applySliceProperties(systemctlPath, initialQuotas)
    if (!sliceApplied) {
      this.logger?.warn?.(
        `[metis-terminal] failed to configure runtime resource properties on ${sliceName}; falling back to direct process group isolation`,
      )
      return { supported: false, reason: 'slice_property_failed' }
    }
    this.lastAppliedSliceSignature = this.buildSliceSignature(initialQuotas)

    return {
      supported: true,
      systemdRunPath,
      systemctlPath,
      ...(envBinPath ? { envBinPath } : {}),
      userManagerCgroupDir,
      sliceName,
      sliceCgroupDir,
      hasCgroupKill,
      effectiveHostMemoryBytes,
    }
  }

  private async ensureSliceQuotasSynced(
    probe: ProbeSuccessState,
    quotas: TerminalResourceQuotas,
  ): Promise<void> {
    const desiredSignature = this.buildSliceSignature(quotas)
    if (desiredSignature === this.lastAppliedSliceSignature) {
      return
    }
    while (this.sliceSyncPromise) {
      await this.sliceSyncPromise
      if (this.buildSliceSignature(quotas) === this.lastAppliedSliceSignature) {
        return
      }
    }
    const syncRun = (async () => {
      const ok = await this.applySliceProperties(probe.systemctlPath, quotas)
      if (ok) {
        this.lastAppliedSliceSignature = desiredSignature
      } else {
        this.logger?.warn?.(
          `[metis-terminal] failed to refresh runtime properties on ${quotas.sliceName}`,
        )
      }
    })()
    this.sliceSyncPromise = syncRun
    try {
      await syncRun
    } finally {
      if (this.sliceSyncPromise === syncRun) {
        this.sliceSyncPromise = undefined
      }
    }
  }

  async prepareSpawn(input: {
    readonly taskId: string
    readonly executable: string
    readonly argv: readonly string[]
    readonly cwd: string
    readonly childEnv: NodeJS.ProcessEnv
  }): Promise<ProcessTreeSpawnPlan> {
    const { isolationMode, overrides } = this.resolveEffectiveOverrides()
    if (isolationMode === 'off') {
      return this.fallback.prepareSpawn(input)
    }

    const probe = await this.ensureCapabilityProbe(overrides)
    if (!probe.supported) {
      return this.fallback.prepareSpawn(input)
    }

    const quotas = computeTerminalResourceQuotas(probe.effectiveHostMemoryBytes, {
      ...overrides,
      sliceName: probe.sliceName,
    })
    await this.ensureSliceQuotasSynced(probe, quotas)

    // Shield systemd-run from project .envrc / input.env mutations to bus or dynamic-linker keys.
    const diffKeys: string[] = []
    for (const key of SHIELDED_SYSTEMD_RUN_ENV_KEYS) {
      if (input.childEnv[key] !== this.baseHostEnv[key]) {
        diffKeys.push(key)
      }
    }

    let outerEnv: NodeJS.ProcessEnv = input.childEnv
    let innerCommandArgv: string[]

    if (diffKeys.length === 0) {
      innerCommandArgv = [input.executable, ...input.argv]
    } else {
      if (!probe.envBinPath || input.executable.includes('=')) {
        this.logger?.warn?.(
          `[metis-terminal] shielded env keys differ (${diffKeys.join(', ')}) and cannot safely wrap executable "${input.executable}" via env; falling back to direct process group for task ${input.taskId}`,
        )
        return this.fallback.prepareSpawn(input)
      }

      outerEnv = { ...input.childEnv }
      const unsetFlags: string[] = []
      const setAssignments: string[] = []
      for (const key of diffKeys) {
        const hostVal = this.baseHostEnv[key]
        const childVal = input.childEnv[key]
        if (hostVal !== undefined) {
          outerEnv[key] = hostVal
        } else {
          delete outerEnv[key]
        }
        if (childVal !== undefined) {
          setAssignments.push(`${key}=${childVal}`)
        } else {
          unsetFlags.push('-u', key)
        }
      }
      // Strict GNU/POSIX env ordering: options (`-u`) BEFORE `--`, `NAME=VALUE` AFTER `--` before executable.
      innerCommandArgv = [
        probe.envBinPath,
        ...unsetFlags,
        '--',
        ...setAssignments,
        input.executable,
        ...input.argv,
      ]
    }

    const safeTaskId = input.taskId.replace(/[^A-Za-z0-9_-]/g, '')
    const unitName = `metis-term-${safeTaskId}.scope`
    const scopeCgroupPath = posix.join(probe.sliceCgroupDir, unitName)
    this.trackedUnitNames.add(unitName)

    // Intentionally omit `--collect` (default CollectMode=inactive): normal exits unload automatically,
    // while `Result=oom-kill` stays pinned as a failed unit stub until diagnosed & reset-failed.
    const scopeArgs: string[] = [
      '--user',
      '--scope',
      '--quiet',
      `--unit=${unitName}`,
      `--slice=${quotas.sliceName}`,
      ...(this.ownerTag
        ? [`--description=Metis terminal task ${safeTaskId} [metis-home:${this.ownerTag}]`]
        : []),
      '-p',
      `MemoryHigh=${quotas.taskMemoryHighBytes}`,
      '-p',
      `MemoryMax=${quotas.taskMemoryMaxBytes}`,
      '-p',
      `MemorySwapMax=${quotas.taskMemorySwapMaxBytes}`,
      '-p',
      `TasksMax=${quotas.taskTasksMax}`,
      '-p',
      'OOMPolicy=kill',
      '--',
      ...innerCommandArgv,
    ]

    return {
      executable: probe.systemdRunPath,
      argv: scopeArgs,
      cwd: input.cwd,
      env: outerEnv,
      detached: true,
      backend: 'systemd-user-scope',
      unitName,
      scopeCgroupPath,
      memoryMaxBytes: quotas.taskMemoryMaxBytes,
      memorySwapMaxBytes: quotas.taskMemorySwapMaxBytes,
    }
  }

  terminateTree(input: {
    readonly plan: ProcessTreeSpawnPlan
    readonly child: ChildProcess
    readonly pid: number | null
    readonly signal: 'SIGTERM' | 'SIGKILL'
  }): void {
    this.fallback.terminateTree(input)

    const { plan, signal } = input
    if (plan.backend !== 'systemd-user-scope' || !plan.unitName) {
      return
    }
    const probe = this.cachedProbe
    if (!probe || !probe.supported) {
      return
    }

    if (signal === 'SIGTERM') {
      void this.runHelper(
        probe.systemctlPath,
        ['--user', 'kill', '--kill-who=all', '-s', 'SIGTERM', plan.unitName],
        { unref: true },
      )
      return
    }

    // SIGKILL phase: prefer zero-fork kernel `cgroup.kill = '1'` direct write.
    let killedViaCgroupfs = false
    if (probe.hasCgroupKill && plan.scopeCgroupPath) {
      try {
        this.writeFileSyncImpl(posix.join(plan.scopeCgroupPath, 'cgroup.kill'), '1')
        killedViaCgroupfs = true
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT' && !this.existsSyncImpl(plan.scopeCgroupPath)) {
          killedViaCgroupfs = true
        }
      }
    }

    if (!killedViaCgroupfs) {
      void this.runHelper(
        probe.systemctlPath,
        ['--user', 'kill', '--kill-who=all', '-s', 'SIGKILL', plan.unitName],
        { unref: true },
      )
    }
  }

  async diagnoseAndCleanupExit(input: {
    readonly plan: ProcessTreeSpawnPlan
    readonly exitCode: number | null
    readonly signal: NodeJS.Signals | null
    readonly killedIntentionally: boolean
  }): Promise<IsolatedTaskTerminationDiagnosis> {
    const { plan, exitCode, signal, killedIntentionally } = input

    if (plan.backend !== 'systemd-user-scope' || !plan.unitName) {
      return { oomKilled: false }
    }

    const probe = this.cachedProbe
    if (!probe || !probe.supported) {
      return { oomKilled: false }
    }

    // Intentional kill/timeout path: atomically tear down any SIGTERM-immune
    // setsid() grandchildren still alive inside the scope, and clear any failed
    // stub if a kernel OOM raced inside the kill grace window.
    if (killedIntentionally) {
      if (plan.scopeCgroupPath && this.existsSyncImpl(plan.scopeCgroupPath)) {
        if (probe.hasCgroupKill) {
          try {
            this.writeFileSyncImpl(posix.join(plan.scopeCgroupPath, 'cgroup.kill'), '1')
          } catch {
            // Best-effort cgroup.kill; proceed to systemctl stop.
          }
        }
        await this.runHelper(probe.systemctlPath, ['--user', 'stop', plan.unitName])
        await this.runHelper(probe.systemctlPath, ['--user', 'reset-failed', plan.unitName])
      } else if (signal === 'SIGKILL' || exitCode === 137) {
        const showRes = await this.runHelper(probe.systemctlPath, [
          '--user',
          'show',
          '--value',
          '-p',
          'Result',
          plan.unitName,
        ])
        const resultValue = showRes.exitCode === 0 ? showRes.stdout.trim() : ''
        if (resultValue.length > 0 && resultValue !== 'success') {
          await this.runHelper(probe.systemctlPath, ['--user', 'reset-failed', plan.unitName])
        }
      }
      return { oomKilled: false }
    }

    // Zero-overhead fast path for normal / non-SIGKILL exits.
    if (signal !== 'SIGKILL' && exitCode !== 137) {
      return { oomKilled: false }
    }

    let oomKilled = false
    let needsUnitReset = false

    // Source 1: fast cgroupfs `memory.events` check (< 0.2 ms when directory is still present).
    if (plan.scopeCgroupPath) {
      try {
        const eventsText = this.readFileSyncImpl(
          posix.join(plan.scopeCgroupPath, 'memory.events'),
          'utf8',
        )
        if (parseMemoryEventsOomTriggered(eventsText)) {
          oomKilled = true
          needsUnitReset = true
        }
      } catch {
        // Scope cgroup directory may already be torn down; fall through to Source 2.
      }
    }

    // Source 2: authoritative systemd failed-unit stub (`Result=oom-kill`, race-free without `--collect`).
    if (!oomKilled) {
      const showRes = await this.runHelper(probe.systemctlPath, [
        '--user',
        'show',
        '--value',
        '-p',
        'Result',
        plan.unitName,
      ])
      const resultValue = showRes.exitCode === 0 ? showRes.stdout.trim() : ''
      if (resultValue === 'oom-kill') {
        oomKilled = true
        needsUnitReset = true
      } else if (resultValue.length > 0 && resultValue !== 'success') {
        needsUnitReset = true
      }
    }

    if (needsUnitReset) {
      try {
        await this.runHelper(probe.systemctlPath, ['--user', 'stop', plan.unitName])
      } catch {
        // Best-effort transition settle.
      }
      try {
        await this.runHelper(probe.systemctlPath, ['--user', 'reset-failed', plan.unitName])
      } catch {
        // Best-effort failed stub cleanup.
      }
    }
    this.trackedUnitNames.delete(plan.unitName)

    if (!oomKilled) {
      return { oomKilled: false }
    }

    const memoryMaxLabel =
      plan.memoryMaxBytes !== undefined ? formatHumanByteSize(plan.memoryMaxBytes) : 'unknown'
    const swapMaxLabel =
      plan.memorySwapMaxBytes !== undefined
        ? formatHumanByteSize(plan.memorySwapMaxBytes)
        : '0 B'
    const diagnosticLine =
      `[metis-terminal] Process tree terminated by cgroup OOM killer ` +
      `(unit=${plan.unitName}, MemoryMax=${memoryMaxLabel}, MemorySwapMax=${swapMaxLabel}). ` +
      `Reduce command memory footprint or adjust host METIS_TERMINAL_TASK_MEMORY_MAX / host/env-settings.json.`

    return {
      oomKilled: true,
      ...(plan.memoryMaxBytes !== undefined ? { memoryMaxBytes: plan.memoryMaxBytes } : {}),
      ...(plan.memorySwapMaxBytes !== undefined
        ? { memorySwapMaxBytes: plan.memorySwapMaxBytes }
        : {}),
      unitName: plan.unitName,
      diagnosticLine,
    }
  }

  async cleanupTaskResources(plan: ProcessTreeSpawnPlan): Promise<void> {
    if (plan.backend !== 'systemd-user-scope' || !plan.unitName) {
      return
    }
    const probe = this.cachedProbe
    if (!probe || !probe.supported) {
      return
    }

    let shouldCleanupUnit = false
    if (plan.scopeCgroupPath) {
      if (this.existsSyncImpl(plan.scopeCgroupPath)) {
        shouldCleanupUnit = true
        if (probe.hasCgroupKill) {
          try {
            this.writeFileSyncImpl(posix.join(plan.scopeCgroupPath, 'cgroup.kill'), '1')
          } catch {
            // Best-effort cgroup.kill; proceed to systemctl stop.
          }
        }
      }
    } else {
      const showRes = await this.runHelper(probe.systemctlPath, [
        '--user',
        'show',
        '--value',
        '-p',
        'ActiveState',
        plan.unitName,
      ])
      const activeState = showRes.exitCode === 0 ? showRes.stdout.trim() : ''
      if (
        activeState === 'active' ||
        activeState === 'activating' ||
        activeState === 'deactivating' ||
        activeState === 'failed'
      ) {
        shouldCleanupUnit = true
      }
    }

    if (!shouldCleanupUnit) {
      return
    }

    try {
      await this.runHelper(probe.systemctlPath, ['--user', 'stop', plan.unitName])
    } catch {
      // Best-effort scope stop.
    }
    try {
      await this.runHelper(probe.systemctlPath, ['--user', 'reset-failed', plan.unitName])
    } catch {
      // Best-effort failed stub cleanup.
    } finally {
      this.trackedUnitNames.delete(plan.unitName)
    }
  }

  private readOwnAncestorScopeUnits(): Set<string> {
    const owned = new Set<string>()
    try {
      const content = this.readFileSyncImpl(this.procSelfCgroupPath, 'utf8')
      const rel = parseCgroupV2SelfRelPath(content)
      if (!rel) return owned
      for (const seg of rel.split('/')) {
        if (/^metis-term-[A-Za-z0-9_-]+\.scope$/.test(seg)) {
          owned.add(seg)
        }
      }
    } catch {
      // Best-effort self-cgroup inspection.
    }
    return owned
  }

  /**
   * Reap orphan `metis-term-*.scope` units left over from a previous crashed server run.
   * Strictly scoped to this instance's resolved slice, owning `METIS_HOME` tag, and units
   * started before this isolator booted — never touches own ancestor scopes, parallel
   * `METIS_HOME` instances, parallel test slices, or newer/tracked units (Invariant I7).
   */
  async reapOrphanScopesOnStartup(): Promise<number> {
    if (this.disposed || this.platform !== 'linux') {
      return 0
    }
    const { isolationMode, overrides } = this.resolveEffectiveOverrides()
    if (isolationMode === 'off') {
      return 0
    }
    const probe = await this.ensureCapabilityProbe(overrides)
    if (!probe.supported) {
      return 0
    }

    const listRes = await this.runHelper(
      probe.systemctlPath,
      [
        '--user',
        'list-units',
        '--all',
        '--type=scope',
        '--plain',
        '--no-legend',
        'metis-term-*.scope',
      ],
      { timeoutMs: DEFAULT_HELPER_TIMEOUT_MS },
    )
    if (listRes.exitCode !== 0 || !listRes.stdout.trim()) {
      return 0
    }

    const selfScopeUnits = this.readOwnAncestorScopeUnits()
    const unitRe = /^metis-term-[A-Za-z0-9_-]+\.scope$/
    const candidates = new Set<string>()
    for (const rawLine of listRes.stdout.split(/\r?\n/)) {
      const unitName = rawLine.trim().split(/\s+/)[0]
      if (!unitName || !unitRe.test(unitName)) continue
      if (unitName.startsWith('metis-term-probe-')) continue
      if (this.trackedUnitNames.has(unitName)) continue
      if (selfScopeUnits.has(unitName)) continue
      candidates.add(unitName)
    }

    const ownerTagRe = /\[metis-home:([0-9a-f]{12})\]/
    let reaped = 0
    for (const unitName of candidates) {
      if (this.disposed || this.trackedUnitNames.has(unitName) || selfScopeUnits.has(unitName)) {
        continue
      }
      const showRes = await this.runHelper(
        probe.systemctlPath,
        [
          '--user',
          'show',
          '-p',
          'Slice',
          '-p',
          'Description',
          '-p',
          'ActiveEnterTimestampMonotonic',
          '-p',
          'ActiveState',
          unitName,
        ],
        { timeoutMs: DEFAULT_HELPER_TIMEOUT_MS },
      )
      if (showRes.exitCode !== 0) {
        continue
      }

      let slice = ''
      let description = ''
      let activeState = ''
      let enterMonotonicUs = Number.NaN
      for (const line of showRes.stdout.split(/\r?\n/)) {
        const eqIdx = line.indexOf('=')
        if (eqIdx <= 0) continue
        const key = line.slice(0, eqIdx).trim()
        const val = line.slice(eqIdx + 1).trim()
        if (key === 'Slice') slice = val
        else if (key === 'Description') description = val
        else if (key === 'ActiveState') activeState = val
        else if (key === 'ActiveEnterTimestampMonotonic') {
          enterMonotonicUs = Number(val)
        }
      }

      // Strict slice isolation (Invariant I7).
      if (slice !== probe.sliceName) {
        continue
      }
      // Strict METIS_HOME instance ownership isolation (prevents dev/smoke/parallel instances
      // from reaping another server's live scopes or nested ancestor scopes).
      const tagMatch = ownerTagRe.exec(description)
      if (tagMatch) {
        if (this.ownerTag && tagMatch[1] !== this.ownerTag) {
          continue
        }
      } else if (!this.allowLegacyUntaggedReap) {
        continue
      }
      if (this.trackedUnitNames.has(unitName)) {
        continue
      }

      const isFailed = activeState === 'failed'
      const isLive =
        activeState === 'active' ||
        activeState === 'activating' ||
        activeState === 'deactivating' ||
        activeState === 'reloading'
      if (!isFailed && !isLive) {
        continue
      }

      const startedBeforeBoot = isFailed
        ? enterMonotonicUs === 0 ||
          (Number.isFinite(enterMonotonicUs) && enterMonotonicUs < this.bootedAtMonotonicUs)
        : Number.isFinite(enterMonotonicUs) &&
          enterMonotonicUs > 0 &&
          enterMonotonicUs < this.bootedAtMonotonicUs
      if (!startedBeforeBoot) {
        continue
      }

      if (isLive) {
        try {
          await this.runHelper(probe.systemctlPath, ['--user', 'stop', unitName], {
            timeoutMs: DEFAULT_HELPER_TIMEOUT_MS,
          })
        } catch {
          // Best-effort stop.
        }
      }
      try {
        await this.runHelper(probe.systemctlPath, ['--user', 'reset-failed', unitName], {
          timeoutMs: DEFAULT_HELPER_TIMEOUT_MS,
        })
      } catch {
        // Best-effort failed stub cleanup.
      }
      reaped += 1
    }

    return reaped
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const proc of [...this.activeHelperProcs]) {
      try {
        proc.kill('SIGKILL')
      } catch {
        // Ignore already-exited helper.
      }
    }
    this.activeHelperProcs.clear()
    await this.fallback.dispose()
  }
}
