import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  buildShellExecArgv,
  resolveMetisTerminalTmpDir,
  resolveUserShell,
  type ResolvedUserShell,
} from '@metis/dsh-adapter'
import type { MetisEnvSettings, MetisTerminalIsolationSettings } from '@metis/protocol'
import { expandHostCwd } from './host-runtime-env.ts'
import {
  SystemdUserScopeIsolator,
  type IsolatedTaskTerminationDiagnosis,
  type ProcessTreeIsolator,
  type ProcessTreeSpawnPlan,
} from './process-tree-isolator.ts'
import type { ProjectEnvResolution } from './project-env-resolver.ts'

export const MAX_RING_BUFFER_BYTES = 256 * 1024 // 256 KiB
export const MAX_TASK_LOG_BYTES = 16 * 1024 * 1024 // 16 MiB disk log cap per task
export const MAX_INLINE_OUTPUT_BYTES = 8 * 1024 // 8 KiB
export const MAX_INLINE_JSON_BYTES = 9 * 1024 // Strict <= 9.0 KiB serialized JSON cap
export const MAX_ECHO_COMMAND_CHARS = 1024
export const STREAM_THROTTLE_MS = 50
export const MAX_TASKS_PER_SESSION = 32
export const MAX_RUNNING_TASKS_PER_SESSION = 16
export const DEFAULT_WAIT_MS = 15_000
export const MAX_OUTPUT_WAIT_MS = 30_000
export const DEFAULT_FOREGROUND_TIMEOUT_MS = 120_000
export const MAX_TIMEOUT_MS = 600_000
export const DEFAULT_KILL_GRACE_MS = 2_000

const SAFE_TASK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const PWSH_ENCODING_PREAMBLE =
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); '

export type MetisTerminalTaskStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'killed'
  | 'timed_out'

export type MetisTerminalServiceErrorCode =
  | 'INVALID_INPUT'
  | 'TASK_NOT_FOUND'
  | 'TOO_MANY_RUNNING_TASKS'
  | 'TASK_NOT_RUNNING'
  | 'DISPOSED'

export class MetisTerminalServiceError extends Error {
  readonly code: MetisTerminalServiceErrorCode

  constructor(code: MetisTerminalServiceErrorCode, message: string) {
    super(message)
    this.name = 'MetisTerminalServiceError'
    this.code = code
  }
}

export interface MetisTerminalEnvResolverLike {
  resolveProjectEnv(options: {
    readonly cwd: string
    readonly baseEnv?: NodeJS.ProcessEnv
  }): Promise<ProjectEnvResolution>
  isEnvStale(cwd: string, sinceGeneration: number): Promise<boolean>
}

export interface MetisTerminalOutputChunkEvent {
  readonly sessionId: string
  readonly taskId: string
  readonly command: string
  readonly cwd: string
  readonly chunk: string
  readonly outputTail: string
  readonly totalBytes: number
  readonly running: boolean
  readonly exitCode: number | null
  readonly signal: string | null
  readonly envStale: boolean
  readonly oomKilled?: boolean
  readonly memoryMaxBytes?: number
}

export interface MetisRunCommandInput {
  readonly sessionId: string
  readonly command: string
  readonly cwd: string
  readonly background?: boolean
  readonly waitMs?: number
  readonly timeoutMs?: number
  readonly env?: Readonly<Record<string, string>>
  readonly shell?: string
  /**
   * Direct `shell: false` execution override (used by `skill_run`).
   * Spawns `executable` with literal `argv` directly without shell interpolation
   * while preserving cgroup v2 isolation, direnv resolution, and ring-buffer streaming.
   */
  readonly directExec?: {
    readonly executable: string
    readonly argv: readonly string[]
  }
}

export interface MetisRunCommandResult {
  readonly taskId: string
  readonly status: MetisTerminalTaskStatus
  readonly command: string
  readonly cwd: string
  readonly exitCode: number | null
  readonly signal: string | null
  readonly output: string
  readonly totalBytes: number
  readonly truncated: boolean
  readonly nextOffset: number
  readonly envStale: boolean
  readonly warnings: readonly string[]
  readonly oomKilled?: boolean
  readonly memoryMaxBytes?: number
}

export interface MetisTaskOutputInput {
  readonly sessionId: string
  readonly taskId: string
  readonly offset?: number
  readonly limitBytes?: number
  readonly tail?: boolean
  readonly waitMs?: number
}

export interface MetisTaskOutputResult {
  readonly taskId: string
  readonly status: MetisTerminalTaskStatus
  readonly command: string
  readonly cwd: string
  readonly exitCode: number | null
  readonly signal: string | null
  readonly output: string
  readonly offset: number
  readonly nextOffset: number
  readonly totalBytes: number
  readonly truncated: boolean
  readonly hasMore: boolean
  readonly envStale: boolean
  readonly oomKilled?: boolean
  readonly memoryMaxBytes?: number
}

export interface MetisTaskListInput {
  readonly sessionId: string
  readonly includeCompleted?: boolean
}

export interface MetisTaskSummary {
  readonly taskId: string
  readonly status: MetisTerminalTaskStatus
  readonly command: string
  readonly cwd: string
  readonly pid: number | null
  readonly startedAt: number
  readonly endedAt: number | null
  readonly exitCode: number | null
  readonly signal: string | null
  readonly totalBytes: number
  readonly background: boolean
  readonly envStale: boolean
  readonly oomKilled?: boolean
  readonly memoryMaxBytes?: number
}

export interface MetisTaskListResult {
  readonly tasks: readonly MetisTaskSummary[]
}

export interface MetisTaskControlInput {
  readonly sessionId: string
  readonly taskId: string
  readonly action: 'kill' | 'send_input'
  readonly input?: string
}

export interface MetisTaskControlResult {
  readonly taskId: string
  readonly action: 'kill' | 'send_input'
  readonly ok: boolean
  readonly status: MetisTerminalTaskStatus
  readonly exitCode: number | null
  readonly signal: string | null
}

export interface MetisTerminalServiceOptions {
  readonly metisHome?: string
  readonly tmpDir?: string
  readonly envResolver?: MetisTerminalEnvResolverLike
  readonly envSettingsStore?: { getSettings(): MetisEnvSettings }
  readonly isolator?: ProcessTreeIsolator
  readonly spawnImpl?: typeof spawn
  readonly resourceOverrides?: Partial<MetisTerminalIsolationSettings>
  readonly platform?: NodeJS.Platform
  readonly baseHostEnv?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly streamThrottleMs?: number
  readonly killGraceMs?: number
  readonly maxRingBufferBytes?: number
  readonly maxTaskLogBytes?: number
  readonly maxInlineOutputBytes?: number
  readonly maxInlineJsonBytes?: number
  readonly maxTasksPerSession?: number
  readonly maxRunningTasksPerSession?: number
  readonly onOutputChunk?: (event: MetisTerminalOutputChunkEvent) => void
  readonly logger?: {
    warn?(message: string): void
  }
}

interface OutputWaiter {
  readonly check: () => boolean
  readonly resolve: () => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface ManagedTask {
  readonly taskId: string
  readonly sessionId: string
  readonly command: string
  readonly cwd: string
  readonly background: boolean
  readonly startedAt: number
  readonly envGeneration: number
  readonly warnings: readonly string[]
  readonly logFilePath: string
  readonly spawnPlan: ProcessTreeSpawnPlan
  readonly child: ChildProcess
  readonly pid: number | null
  readonly stdoutDecoder: StringDecoder
  readonly stderrDecoder: StringDecoder
  readonly ringChunks: Buffer[]
  ringBytes: number
  ringStartOffset: number
  totalBytes: number
  status: MetisTerminalTaskStatus
  exitCode: number | null
  signal: string | null
  endedAt: number | null
  killReason?: 'killed' | 'timed_out'
  killInitiated: boolean
  finalizing: boolean
  cleanedUp: boolean
  oomKilled?: boolean
  memoryMaxBytes?: number
  lastEnvStale: boolean
  pendingStreamChunk: string
  streamTimer?: ReturnType<typeof setTimeout>
  timeoutTimer?: ReturnType<typeof setTimeout>
  sigkillTimer?: ReturnType<typeof setTimeout>
  logCreated: boolean
  logStream?: WriteStream
  logBytesWritten: number
  logCapped: boolean
  logErrored: boolean
  logClosed: boolean
  logClosePromise?: Promise<void>
  pendingLogWrites: number
  readonly logFlushResolvers: Array<() => void>
  readonly waiters: Set<OutputWaiter>
  readonly exitPromise: Promise<void>
  resolveExit: () => void
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.max(min, Math.min(max, Math.floor(value)))
}

function truncateEchoCommand(command: string): string {
  if (command.length <= MAX_ECHO_COMMAND_CHARS) return command
  let cut = MAX_ECHO_COMMAND_CHARS - 3
  if (cut > 0) {
    const code = command.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      cut -= 1
    }
  }
  return `${command.slice(0, cut)}...`
}

function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
  if (buf.length === 0) return buf
  let leadIdx = buf.length - 1
  let scanned = 0
  while (leadIdx > 0 && scanned < 3 && (buf[leadIdx]! & 0xc0) === 0x80) {
    leadIdx -= 1
    scanned += 1
  }
  const lead = buf[leadIdx]!
  let expectedLen = 1
  if ((lead & 0x80) === 0x00) {
    expectedLen = 1
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLen = 2
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLen = 3
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLen = 4
  } else {
    return buf
  }
  const available = buf.length - leadIdx
  if (available < expectedLen) {
    return buf.subarray(0, leadIdx)
  }
  return buf
}

function trimIncompleteUtf8Head(buf: Buffer): { readonly slice: Buffer; readonly skipped: number } {
  let start = 0
  while (start < buf.length && start < 3 && (buf[start]! & 0xc0) === 0x80) {
    start += 1
  }
  return {
    slice: start > 0 ? buf.subarray(start) : buf,
    skipped: start,
  }
}

function buildModelSafeEnv(
  baseEnv: NodeJS.ProcessEnv,
  shell: ResolvedUserShell,
  callEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv }
  delete out.DIRENV_DIFF

  out.NO_COLOR = '1'
  out.PAGER = 'cat'
  out.GIT_PAGER = 'cat'
  out.GIT_TERMINAL_PROMPT = '0'
  if (shell.dialect === 'posix' || shell.dialect === 'fish') {
    out.TERM = 'dumb'
  }

  if (callEnv) {
    for (const [key, value] of Object.entries(callEnv)) {
      if (key === 'DIRENV_DIFF') continue
      if (typeof value === 'string') {
        out[key] = value
      }
    }
  }
  return out
}

function taskEndsWithNewline(task: ManagedTask): boolean {
  if (task.totalBytes === 0) return true
  const lastChunk = task.ringChunks[task.ringChunks.length - 1]
  if (!lastChunk || lastChunk.length === 0) return true
  return lastChunk[lastChunk.length - 1] === 0x0a
}

function buildOomMetadataFields(
  task: ManagedTask,
): { readonly oomKilled?: boolean; readonly memoryMaxBytes?: number } {
  if (!task.oomKilled) return {}
  return {
    oomKilled: true,
    ...(task.memoryMaxBytes !== undefined ? { memoryMaxBytes: task.memoryMaxBytes } : {}),
  }
}

function readRangeFromRing(
  task: ManagedTask,
  startOffset: number,
  endOffset: number,
): Buffer {
  const clampedStart = Math.max(task.ringStartOffset, startOffset)
  const clampedEnd = Math.min(task.totalBytes, endOffset)
  if (clampedEnd <= clampedStart || task.ringChunks.length === 0) {
    return Buffer.alloc(0)
  }

  const slices: Buffer[] = []
  let cursor = task.ringStartOffset
  for (const chunk of task.ringChunks) {
    const chunkStart = cursor
    const chunkEnd = cursor + chunk.length
    cursor = chunkEnd
    if (chunkEnd <= clampedStart) continue
    if (chunkStart >= clampedEnd) break
    const localStart = Math.max(0, clampedStart - chunkStart)
    const localEnd = Math.min(chunk.length, clampedEnd - chunkStart)
    if (localEnd > localStart) {
      slices.push(chunk.subarray(localStart, localEnd))
    }
  }
  return slices.length === 1 ? slices[0]! : Buffer.concat(slices)
}

interface DecodedBudgetSlice {
  readonly text: string
  readonly usedBytes: number
  readonly bytesConsumed: number
  readonly skippedHead: number
  readonly trimmedTail: number
  readonly shrunk: boolean
}

function fitBufferToJsonBudget<T>(options: {
  readonly rawBuffer: Buffer
  readonly mode: 'tail' | 'head'
  readonly hasMoreBefore: boolean
  readonly hasMoreAfter: boolean
  readonly maxJsonBytes: number
  readonly build: (slice: DecodedBudgetSlice) => T
}): T {
  const { rawBuffer, mode, hasMoreBefore, hasMoreAfter, maxJsonBytes, build } = options

  if (mode === 'tail') {
    const tailBase = hasMoreAfter ? trimIncompleteUtf8Tail(rawBuffer) : rawBuffer
    const trimmedTail = rawBuffer.length - tailBase.length

    const decodeTailSlice = (byteLimit: number): DecodedBudgetSlice => {
      if (byteLimit <= 0 || tailBase.length === 0) {
        return {
          text: '',
          usedBytes: 0,
          bytesConsumed: 0,
          skippedHead: 0,
          trimmedTail,
          shrunk: tailBase.length > 0 || trimmedTail > 0,
        }
      }
      const sliceShrunk = byteLimit < tailBase.length
      const sliced = sliceShrunk ? tailBase.subarray(tailBase.length - byteLimit) : tailBase
      const { slice: cleanSlice, skipped: skippedHead } =
        sliceShrunk || hasMoreBefore
          ? trimIncompleteUtf8Head(sliced)
          : { slice: sliced, skipped: 0 }
      return {
        text: cleanSlice.toString('utf8'),
        usedBytes: cleanSlice.length,
        bytesConsumed: cleanSlice.length,
        skippedHead,
        trimmedTail,
        shrunk: sliceShrunk || skippedHead > 0 || trimmedTail > 0,
      }
    }

    const initial = decodeTailSlice(tailBase.length)
    const initialResult = build(initial)
    if (Buffer.byteLength(JSON.stringify(initialResult), 'utf8') <= maxJsonBytes) {
      return initialResult
    }

    let lo = 0
    let hi = Math.max(0, tailBase.length - 1)
    let best = build({ ...decodeTailSlice(0), shrunk: tailBase.length > 0 || trimmedTail > 0 })

    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2)
      const decoded = decodeTailSlice(mid)
      const candidate = build({ ...decoded, shrunk: true })
      const size = Buffer.byteLength(JSON.stringify(candidate), 'utf8')
      if (size <= maxJsonBytes) {
        best = candidate
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    return best
  }

  const { slice: headBase, skipped: skippedHead } = hasMoreBefore
    ? trimIncompleteUtf8Head(rawBuffer)
    : { slice: rawBuffer, skipped: 0 }

  const decodeHeadSlice = (byteLimit: number): DecodedBudgetSlice => {
    if (byteLimit <= 0 || headBase.length === 0) {
      return {
        text: '',
        usedBytes: 0,
        bytesConsumed: skippedHead,
        skippedHead,
        trimmedTail: 0,
        shrunk: headBase.length > 0,
      }
    }
    const sliceShrunk = byteLimit < headBase.length
    const sliced = sliceShrunk ? headBase.subarray(0, byteLimit) : headBase
    const trimmed = sliceShrunk || hasMoreAfter ? trimIncompleteUtf8Tail(sliced) : sliced
    const trimmedTail = sliced.length - trimmed.length
    return {
      text: trimmed.toString('utf8'),
      usedBytes: trimmed.length,
      bytesConsumed: skippedHead + trimmed.length,
      skippedHead,
      trimmedTail,
      shrunk: sliceShrunk || trimmedTail > 0,
    }
  }

  const initial = decodeHeadSlice(headBase.length)
  const initialResult = build(initial)
  if (Buffer.byteLength(JSON.stringify(initialResult), 'utf8') <= maxJsonBytes) {
    return initialResult
  }

  // Binary search the maximum byte slice whose JSON serialization fits within `maxJsonBytes`.
  let lo = 0
  let hi = Math.max(0, headBase.length - 1)
  let best = build({ ...decodeHeadSlice(0), shrunk: headBase.length > 0 })

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const decoded = decodeHeadSlice(mid)
    const candidate = build({ ...decoded, shrunk: true })
    const size = Buffer.byteLength(JSON.stringify(candidate), 'utf8')
    if (size <= maxJsonBytes) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

/**
 * Host-side unified terminal execution service for Metis:
 * - Dynamic project environment & user shell integration via `ProjectEnvResolver`
 * - Process-group isolation (`detached: true`, `-pid` SIGTERM -> SIGKILL escalation)
 * - 256 KiB in-memory ring buffer + lazy full log persistence under `<METIS_HOME>/tmp/terminal`
 * - 50 ms throttled live output streaming callback with guaranteed final flush
 * - Strict `<= 9.0 KiB` inline JSON output cap and per-session task ownership isolation
 */
export class MetisTerminalService {
  readonly tmpDir: string
  private readonly envResolver?: MetisTerminalEnvResolverLike
  private readonly platform: NodeJS.Platform
  private readonly baseHostEnv: NodeJS.ProcessEnv
  private readonly now: () => number
  private readonly streamThrottleMs: number
  private readonly killGraceMs: number
  private readonly maxRingBufferBytes: number
  private readonly maxTaskLogBytes: number
  private readonly maxInlineOutputBytes: number
  private readonly maxInlineJsonBytes: number
  private readonly maxTasksPerSession: number
  private readonly maxRunningTasksPerSession: number
  private readonly onOutputChunk?: (event: MetisTerminalOutputChunkEvent) => void
  private readonly logger?: { warn?(message: string): void }
  private readonly spawnImpl: typeof spawn
  private readonly isolator: ProcessTreeIsolator

  private readonly tasks = new Map<string, ManagedTask>()
  private readonly sessionTaskOrder = new Map<string, string[]>()
  private readonly pendingSpawnsBySession = new Map<string, number>()
  private readonly sessionCleanupGeneration = new Map<string, number>()
  private disposed = false

  constructor(options: MetisTerminalServiceOptions = {}) {
    this.tmpDir = options.tmpDir
      ? resolve(options.tmpDir)
      : resolveMetisTerminalTmpDir(options.metisHome)
    this.envResolver = options.envResolver
    this.platform = options.platform ?? process.platform
    this.baseHostEnv = options.baseHostEnv ?? process.env
    this.now = options.now ?? (() => Date.now())
    this.streamThrottleMs = Math.max(1, options.streamThrottleMs ?? STREAM_THROTTLE_MS)
    this.killGraceMs = Math.max(50, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS)
    this.maxRingBufferBytes = Math.max(1024, options.maxRingBufferBytes ?? MAX_RING_BUFFER_BYTES)
    this.maxTaskLogBytes = Math.max(1024, options.maxTaskLogBytes ?? MAX_TASK_LOG_BYTES)
    this.maxInlineOutputBytes = clampInt(
      options.maxInlineOutputBytes ?? MAX_INLINE_OUTPUT_BYTES,
      256,
      MAX_INLINE_OUTPUT_BYTES,
    )
    this.maxInlineJsonBytes = Math.max(
      1024,
      Math.min(MAX_INLINE_JSON_BYTES, options.maxInlineJsonBytes ?? MAX_INLINE_JSON_BYTES),
    )
    this.maxTasksPerSession = Math.max(1, options.maxTasksPerSession ?? MAX_TASKS_PER_SESSION)
    this.maxRunningTasksPerSession = Math.max(
      1,
      Math.min(
        this.maxTasksPerSession,
        options.maxRunningTasksPerSession ?? MAX_RUNNING_TASKS_PER_SESSION,
      ),
    )
    this.onOutputChunk = options.onOutputChunk
    this.logger = options.logger
    this.spawnImpl = options.spawnImpl ?? spawn
    this.isolator =
      options.isolator ??
      new SystemdUserScopeIsolator({
        platform: this.platform,
        baseHostEnv: this.baseHostEnv,
        ...(options.metisHome ? { metisHome: options.metisHome } : {}),
        ...(options.envSettingsStore ? { envSettingsStore: options.envSettingsStore } : {}),
        ...(options.resourceOverrides ? { resourceOverrides: options.resourceOverrides } : {}),
        ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
        ...(this.logger ? { logger: this.logger } : {}),
      })
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new MetisTerminalServiceError('DISPOSED', 'MetisTerminalService has been disposed')
    }
  }

  private countRunningTasks(sessionId: string): number {
    const order = this.sessionTaskOrder.get(sessionId)
    if (!order) return 0
    let runningCount = 0
    for (const id of order) {
      const existing = this.tasks.get(id)
      if (existing?.status === 'running') {
        runningCount += 1
      }
    }
    return runningCount
  }

  private resolveSafeLogPath(taskId: string): string {
    if (!SAFE_TASK_ID_RE.test(taskId)) {
      throw new MetisTerminalServiceError('INVALID_INPUT', `Invalid taskId: ${taskId}`)
    }
    return join(this.tmpDir, `${taskId}.log`)
  }

  private getOwnedTask(sessionId: string, taskId: string): ManagedTask {
    if (!sessionId || !taskId) {
      throw new MetisTerminalServiceError('INVALID_INPUT', 'sessionId and taskId are required')
    }
    const task = this.tasks.get(taskId)
    if (!task || task.sessionId !== sessionId) {
      throw new MetisTerminalServiceError(
        'TASK_NOT_FOUND',
        `Task "${taskId}" not found in session "${sessionId}"`,
      )
    }
    return task
  }

  private async checkTaskEnvStale(task: ManagedTask): Promise<boolean> {
    if (task.status !== 'running' || !this.envResolver) {
      task.lastEnvStale = false
      return false
    }
    try {
      const stale = await this.envResolver.isEnvStale(task.cwd, task.envGeneration)
      task.lastEnvStale = stale
      return stale
    } catch {
      return false
    }
  }

  private evictCompletedTasksIfNeeded(sessionId: string): void {
    const order = this.sessionTaskOrder.get(sessionId)
    if (!order) return

    const runningCount = this.countRunningTasks(sessionId)
    if (runningCount >= this.maxRunningTasksPerSession) {
      throw new MetisTerminalServiceError(
        'TOO_MANY_RUNNING_TASKS',
        `Session "${sessionId}" reached maximum of ${this.maxRunningTasksPerSession} concurrent running tasks`,
      )
    }

    while (order.length >= this.maxTasksPerSession) {
      const evictIdx = order.findIndex((id) => {
        const candidate = this.tasks.get(id)
        return candidate !== undefined && candidate.status !== 'running'
      })
      if (evictIdx === -1) {
        throw new MetisTerminalServiceError(
          'TOO_MANY_RUNNING_TASKS',
          `Session "${sessionId}" has no completed tasks available to evict`,
        )
      }
      const [evictedId] = order.splice(evictIdx, 1)
      if (evictedId) {
        const evicted = this.tasks.get(evictedId)
        this.tasks.delete(evictedId)
        if (evicted) {
          void this.isolator.cleanupTaskResources(evicted.spawnPlan).catch(() => {})
          void this.removeTaskLogFile(evicted)
        }
      }
    }
  }

  private resolveLogFlushWaiters(task: ManagedTask): void {
    while (task.logFlushResolvers.length > 0) {
      const resolveWaiter = task.logFlushResolvers.shift()
      resolveWaiter?.()
    }
  }

  private flushTaskLog(task: ManagedTask): Promise<void> {
    if (task.logClosePromise) {
      return task.logClosePromise
    }
    if (task.pendingLogWrites <= 0 || task.logErrored || task.logClosed) {
      return Promise.resolve()
    }
    return new Promise<void>((resolveWaiter) => {
      task.logFlushResolvers.push(resolveWaiter)
    })
  }

  private closeTaskLogStream(task: ManagedTask): Promise<void> {
    if (task.logClosePromise) {
      return task.logClosePromise
    }
    task.logClosed = true
    const stream = task.logStream
    if (!stream) {
      this.resolveLogFlushWaiters(task)
      task.logClosePromise = Promise.resolve()
      return task.logClosePromise
    }
    task.logClosePromise = new Promise<void>((resolveClose) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        task.pendingLogWrites = 0
        this.resolveLogFlushWaiters(task)
        resolveClose()
      }
      if (stream.closed || stream.destroyed) {
        done()
        return
      }
      stream.once('close', done)
      stream.once('error', done)
      try {
        stream.end()
      } catch {
        done()
      }
    })
    return task.logClosePromise
  }

  private async removeTaskLogFile(task: ManagedTask): Promise<void> {
    try {
      await this.closeTaskLogStream(task)
    } catch {
      // Ignore pending write/close errors on cleanup.
    }
    if (!task.logCreated) return
    try {
      await unlink(task.logFilePath)
    } catch {
      // Best-effort log file removal.
    }
  }

  private appendRingBytes(task: ManagedTask, chunk: Buffer): void {
    if (chunk.length === 0) return
    task.ringChunks.push(chunk)
    task.ringBytes += chunk.length
    task.totalBytes += chunk.length

    while (task.ringBytes > this.maxRingBufferBytes && task.ringChunks.length > 0) {
      const excess = task.ringBytes - this.maxRingBufferBytes
      const first = task.ringChunks[0]!
      if (first.length <= excess) {
        task.ringChunks.shift()
        task.ringBytes -= first.length
        task.ringStartOffset += first.length
      } else {
        task.ringChunks[0] = first.subarray(excess)
        task.ringBytes -= excess
        task.ringStartOffset += excess
      }
    }
  }

  private enqueueLogAppend(task: ManagedTask, chunk: Buffer): void {
    if (chunk.length === 0 || task.logCapped || task.logErrored || task.logClosed) return
    const remaining = this.maxTaskLogBytes - task.logBytesWritten
    if (remaining <= 0) {
      task.logCapped = true
      void this.closeTaskLogStream(task)
      return
    }
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk

    if (!task.logStream) {
      try {
        mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 })
      } catch (err) {
        task.logErrored = true
        this.logger?.warn?.(
          `[metis-terminal-service] failed to create terminal log dir ${this.tmpDir}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
        return
      }
      const stream = createWriteStream(task.logFilePath, { flags: 'a', mode: 0o600 })
      stream.on('error', (err) => {
        task.logErrored = true
        task.pendingLogWrites = 0
        this.resolveLogFlushWaiters(task)
        this.logger?.warn?.(
          `[metis-terminal-service] failed to persist output log for ${task.taskId}: ${err.message}`,
        )
      })
      task.logStream = stream
      task.logCreated = true
    }

    task.logBytesWritten += slice.length
    task.pendingLogWrites += 1
    task.logStream.write(slice, (err) => {
      task.pendingLogWrites = Math.max(0, task.pendingLogWrites - 1)
      if (err) {
        task.logErrored = true
      }
      if (task.pendingLogWrites === 0) {
        this.resolveLogFlushWaiters(task)
      }
    })

    if (task.logBytesWritten >= this.maxTaskLogBytes) {
      task.logCapped = true
      void this.closeTaskLogStream(task)
    }
  }

  private notifyWaiters(task: ManagedTask): void {
    for (const waiter of [...task.waiters]) {
      if (waiter.check()) {
        clearTimeout(waiter.timer)
        task.waiters.delete(waiter)
        waiter.resolve()
      }
    }
  }

  private buildStreamOutputTail(task: ManagedTask): string {
    const start = Math.max(task.ringStartOffset, task.totalBytes - this.maxInlineOutputBytes)
    const tailBuf = readRangeFromRing(task, start, task.totalBytes)
    const tailSafe = task.status === 'running' ? trimIncompleteUtf8Tail(tailBuf) : tailBuf
    const { slice } = start > 0 ? trimIncompleteUtf8Head(tailSafe) : { slice: tailSafe }
    return slice.toString('utf8')
  }

  private emitStreamChunk(task: ManagedTask, force: boolean): void {
    if (!this.onOutputChunk) {
      task.pendingStreamChunk = ''
      return
    }
    const chunk = task.pendingStreamChunk
    if (!force && chunk.length === 0) return
    task.pendingStreamChunk = ''

    const event: MetisTerminalOutputChunkEvent = {
      sessionId: task.sessionId,
      taskId: task.taskId,
      command: task.command,
      cwd: task.cwd,
      chunk,
      outputTail: this.buildStreamOutputTail(task),
      totalBytes: task.totalBytes,
      running: task.status === 'running',
      exitCode: task.exitCode,
      signal: task.signal,
      envStale: task.lastEnvStale,
      ...buildOomMetadataFields(task),
    }
    try {
      this.onOutputChunk(event)
    } catch (err) {
      this.logger?.warn?.(
        `[metis-terminal-service] onOutputChunk listener threw: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }

  private scheduleStreamFlush(task: ManagedTask): void {
    if (!this.onOutputChunk || task.streamTimer !== undefined || task.cleanedUp) return
    task.streamTimer = setTimeout(() => {
      task.streamTimer = undefined
      if (task.status === 'running' && !task.finalizing && !task.cleanedUp) {
        this.emitStreamChunk(task, false)
      }
    }, this.streamThrottleMs)
    task.streamTimer.unref?.()
  }

  private handleChildData(task: ManagedTask, chunk: Buffer, decoder: StringDecoder): void {
    if (chunk.length === 0) return
    this.appendRingBytes(task, chunk)
    this.enqueueLogAppend(task, chunk)

    const text = decoder.write(chunk)
    if (text.length > 0) {
      task.pendingStreamChunk += text
      if (task.pendingStreamChunk.length > this.maxRingBufferBytes) {
        task.pendingStreamChunk = task.pendingStreamChunk.slice(-this.maxRingBufferBytes)
      }
      this.scheduleStreamFlush(task)
    }

    this.notifyWaiters(task)
  }

  private initiateProcessGroupKill(task: ManagedTask, reason: 'killed' | 'timed_out'): void {
    if (task.status !== 'running' || task.finalizing) return
    task.killReason ??= reason
    if (task.killInitiated) return
    task.killInitiated = true

    this.isolator.terminateTree({
      plan: task.spawnPlan,
      child: task.child,
      pid: task.pid,
      signal: 'SIGTERM',
    })

    if (this.platform === 'win32' || task.pid === null) {
      return
    }

    task.sigkillTimer = setTimeout(() => {
      task.sigkillTimer = undefined
      if (task.status === 'running' && !task.finalizing) {
        this.isolator.terminateTree({
          plan: task.spawnPlan,
          child: task.child,
          pid: task.pid,
          signal: 'SIGKILL',
        })
      }
    }, this.killGraceMs)
    task.sigkillTimer.unref?.()
  }

  private waitForTaskExitOrTimeout(task: ManagedTask, waitMs: number): Promise<void> {
    if (waitMs <= 0 || task.status !== 'running') {
      return Promise.resolve()
    }
    return new Promise((resolvePromise) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise()
      }
      const timer = setTimeout(done, waitMs)
      timer.unref?.()
      task.exitPromise.then(done, done)
    })
  }

  private waitForNewOutputOrExit(
    task: ManagedTask,
    waitMs: number,
    targetByteThreshold: number,
  ): Promise<void> {
    if (waitMs <= 0 || task.status !== 'running' || task.totalBytes > targetByteThreshold) {
      return Promise.resolve()
    }
    return new Promise((resolvePromise) => {
      const check = (): boolean =>
        task.status !== 'running' || task.totalBytes > targetByteThreshold
      const timer = setTimeout(() => {
        task.waiters.delete(waiter)
        resolvePromise()
      }, waitMs)
      timer.unref?.()
      const waiter: OutputWaiter = {
        check,
        resolve: resolvePromise,
        timer,
      }
      task.waiters.add(waiter)
    })
  }

  private async readByteRange(
    task: ManagedTask,
    startOffset: number,
    endOffset: number,
  ): Promise<Buffer> {
    const safeStart = Math.max(0, Math.min(startOffset, task.totalBytes))
    const safeEnd = Math.max(safeStart, Math.min(endOffset, task.totalBytes))
    if (safeEnd <= safeStart) return Buffer.alloc(0)

    // Fast path: requested range is fully retained inside the 256 KiB ring buffer.
    if (safeStart >= task.ringStartOffset) {
      return readRangeFromRing(task, safeStart, safeEnd)
    }

    // Slow path: flush pending writes and read historical bytes from the bounded disk log file.
    await this.flushTaskLog(task)
    if (!task.logCreated || task.logErrored || safeStart >= task.logBytesWritten) {
      return readRangeFromRing(task, safeStart, safeEnd)
    }

    const diskEnd = Math.min(safeEnd, task.logBytesWritten)
    const length = diskEnd - safeStart
    if (length <= 0) {
      return readRangeFromRing(task, safeStart, safeEnd)
    }

    try {
      const handle = await open(task.logFilePath, 'r')
      try {
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, safeStart)
        return bytesRead < length ? buffer.subarray(0, bytesRead) : buffer
      } finally {
        await handle.close()
      }
    } catch {
      return readRangeFromRing(task, safeStart, safeEnd)
    }
  }

  /**
   * Spawn a shell command inside an isolated process group, capturing output
   * into the ring buffer + disk log and streaming throttled chunks to `onOutputChunk`.
   */
  async runCommand(input: MetisRunCommandInput): Promise<MetisRunCommandResult> {
    this.assertNotDisposed()
    const sessionId = input.sessionId?.trim()
    const command = input.command
    if (!sessionId || sessionId.includes('\0')) {
      throw new MetisTerminalServiceError('INVALID_INPUT', 'sessionId is required')
    }
    if (typeof command !== 'string' || command.trim().length === 0) {
      throw new MetisTerminalServiceError('INVALID_INPUT', 'command must be a non-empty string')
    }
    if (command.includes('\0')) {
      throw new MetisTerminalServiceError('INVALID_INPUT', 'command must not contain NUL bytes')
    }
    if (typeof input.cwd !== 'string' || input.cwd.includes('\0')) {
      throw new MetisTerminalServiceError('INVALID_INPUT', 'cwd must not contain NUL bytes')
    }
    if (input.shell !== undefined && input.shell.includes('\0')) {
      throw new MetisTerminalServiceError('INVALID_INPUT', 'shell must not contain NUL bytes')
    }

    const expandedCwd = expandHostCwd(input.cwd || '.', this.baseHostEnv) || '.'
    if (expandedCwd.includes('\0')) {
      throw new MetisTerminalServiceError('INVALID_INPUT', 'cwd must not contain NUL bytes')
    }
    const cwd = resolve(expandedCwd)
    const background = input.background === true

    // Synchronously reserve a pending-spawn slot before any async boundary
    // so concurrent runCommand calls respect maxRunningTasksPerSession and
    // cleanupSession()/dispose() during env resolution prevent orphan spawns.
    const activeRunning = this.countRunningTasks(sessionId)
    const pendingSpawns = this.pendingSpawnsBySession.get(sessionId) ?? 0
    if (activeRunning + pendingSpawns >= this.maxRunningTasksPerSession) {
      throw new MetisTerminalServiceError(
        'TOO_MANY_RUNNING_TASKS',
        `Session "${sessionId}" reached maximum of ${this.maxRunningTasksPerSession} concurrent running tasks`,
      )
    }

    const cleanupGen = this.sessionCleanupGeneration.get(sessionId) ?? 0
    this.pendingSpawnsBySession.set(sessionId, pendingSpawns + 1)
    let slotReserved = true
    const releasePendingSlot = (): void => {
      if (!slotReserved) return
      slotReserved = false
      const current = this.pendingSpawnsBySession.get(sessionId) ?? 0
      if (current <= 1) {
        this.pendingSpawnsBySession.delete(sessionId)
      } else {
        this.pendingSpawnsBySession.set(sessionId, current - 1)
      }
    }

    let task: ManagedTask
    let effectiveTimeoutMs: number | undefined

    try {
      let resolvedEnv: NodeJS.ProcessEnv = { ...this.baseHostEnv }
      let resolvedShell: ResolvedUserShell
      let envGeneration = 0
      let warnings: readonly string[] = []

      if (this.envResolver) {
        const projectEnv = await this.envResolver.resolveProjectEnv({
          cwd,
          baseEnv: this.baseHostEnv,
        })
        resolvedEnv = projectEnv.env
        resolvedShell = input.shell
          ? resolveUserShell({
              platform: this.platform,
              env: resolvedEnv,
              shellOverride: input.shell,
            })
          : projectEnv.shell
        envGeneration = projectEnv.watchGeneration
        warnings = projectEnv.warnings
      } else {
        resolvedShell = resolveUserShell({
          platform: this.platform,
          env: resolvedEnv,
          ...(input.shell ? { shellOverride: input.shell } : {}),
        })
      }

      if (this.disposed) {
        throw new MetisTerminalServiceError('DISPOSED', 'MetisTerminalService has been disposed')
      }
      if ((this.sessionCleanupGeneration.get(sessionId) ?? 0) !== cleanupGen) {
        throw new MetisTerminalServiceError(
          'DISPOSED',
          `Session "${sessionId}" was cleaned up before command could start`,
        )
      }

      const childEnv = buildModelSafeEnv(resolvedEnv, resolvedShell, input.env)
      const effectiveCommand =
        resolvedShell.dialect === 'pwsh'
          ? `${PWSH_ENCODING_PREAMBLE}${command}`
          : command
      const spawnExecutable = input.directExec ? input.directExec.executable : resolvedShell.executable
      const argv = input.directExec
        ? [...input.directExec.argv]
        : buildShellExecArgv(resolvedShell, effectiveCommand)

      const taskId = randomUUID()
      const logFilePath = this.resolveSafeLogPath(taskId)
      const spawnPlan = await this.isolator.prepareSpawn({
        taskId,
        executable: spawnExecutable,
        argv,
        cwd,
        childEnv,
      })

      // Synchronous critical section: re-verify disposal/cleanup state, enforce
      // per-session task bounds, spawn, register, and release pending slot without
      // yielding to the event loop.
      if (this.disposed) {
        throw new MetisTerminalServiceError('DISPOSED', 'MetisTerminalService has been disposed')
      }
      if ((this.sessionCleanupGeneration.get(sessionId) ?? 0) !== cleanupGen) {
        throw new MetisTerminalServiceError(
          'DISPOSED',
          `Session "${sessionId}" was cleaned up before command could start`,
        )
      }

      this.evictCompletedTasksIfNeeded(sessionId)

      const startedAt = this.now()
      const child = this.spawnImpl(spawnPlan.executable, [...spawnPlan.argv], {
        cwd: spawnPlan.cwd,
        env: spawnPlan.env,
        detached: spawnPlan.detached,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })

      let resolveExitFn!: () => void
      const exitPromise = new Promise<void>((res) => {
        resolveExitFn = res
      })

      task = {
        taskId,
        sessionId,
        command: truncateEchoCommand(command),
        cwd,
        background,
        startedAt,
        envGeneration,
        warnings,
        logFilePath,
        spawnPlan,
        child,
        pid: child.pid ?? null,
        stdoutDecoder: new StringDecoder('utf8'),
        stderrDecoder: new StringDecoder('utf8'),
        ringChunks: [],
        ringBytes: 0,
        ringStartOffset: 0,
        totalBytes: 0,
        status: 'running',
        exitCode: null,
        signal: null,
        endedAt: null,
        killInitiated: false,
        finalizing: false,
        cleanedUp: false,
        lastEnvStale: false,
        pendingStreamChunk: '',
        logCreated: false,
        logBytesWritten: 0,
        logCapped: false,
        logErrored: false,
        logClosed: false,
        pendingLogWrites: 0,
        logFlushResolvers: [],
        waiters: new Set(),
        exitPromise,
        resolveExit: resolveExitFn,
      }

      this.tasks.set(taskId, task)
      let order = this.sessionTaskOrder.get(sessionId)
      if (!order) {
        order = []
        this.sessionTaskOrder.set(sessionId, order)
      }
      order.push(taskId)
      releasePendingSlot()

      const finalizeTask = async (
        exitCode: number | null,
        signal: NodeJS.Signals | null,
      ): Promise<void> => {
        if (task.finalizing || task.status !== 'running') return
        task.finalizing = true
        const killReasonAtExit = task.killReason

        if (task.timeoutTimer) {
          clearTimeout(task.timeoutTimer)
          task.timeoutTimer = undefined
        }
        if (task.sigkillTimer) {
          clearTimeout(task.sigkillTimer)
          task.sigkillTimer = undefined
        }
        if (task.streamTimer) {
          clearTimeout(task.streamTimer)
          task.streamTimer = undefined
        }

        const trailingStdout = task.stdoutDecoder.end()
        const trailingStderr = task.stderrDecoder.end()
        if (trailingStdout) task.pendingStreamChunk += trailingStdout
        if (trailingStderr) task.pendingStreamChunk += trailingStderr

        let diagnosis: IsolatedTaskTerminationDiagnosis = { oomKilled: false }
        try {
          diagnosis = await this.isolator.diagnoseAndCleanupExit({
            plan: task.spawnPlan,
            exitCode,
            signal,
            killedIntentionally: killReasonAtExit !== undefined,
          })
        } catch (err) {
          this.logger?.warn?.(
            `[metis-terminal-service] diagnoseAndCleanupExit failed for ${task.taskId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
          diagnosis = { oomKilled: false }
        }

        if (diagnosis.oomKilled) {
          task.oomKilled = true
          if (diagnosis.memoryMaxBytes !== undefined) {
            task.memoryMaxBytes = diagnosis.memoryMaxBytes
          }
          if (diagnosis.diagnosticLine) {
            const prefix = taskEndsWithNewline(task) ? '' : '\n'
            const bannerText = `${prefix}${diagnosis.diagnosticLine}\n`
            const bannerBytes = Buffer.from(bannerText, 'utf8')
            this.appendRingBytes(task, bannerBytes)
            this.enqueueLogAppend(task, bannerBytes)
            task.pendingStreamChunk += bannerText
            if (task.pendingStreamChunk.length > this.maxRingBufferBytes) {
              task.pendingStreamChunk = task.pendingStreamChunk.slice(-this.maxRingBufferBytes)
            }
          }
        }

        task.exitCode = exitCode
        task.signal = signal
        task.endedAt = this.now()

        if (killReasonAtExit === 'timed_out') {
          task.status = 'timed_out'
        } else if (killReasonAtExit === 'killed') {
          task.status = 'killed'
        } else if (diagnosis.oomKilled) {
          task.status = 'failed'
        } else if (exitCode === 0) {
          task.status = 'completed'
        } else {
          task.status = 'failed'
        }

        void this.closeTaskLogStream(task)

        // Guaranteed final flush on close/exit unless session cleanup already superseded it.
        if (!task.cleanedUp) {
          this.emitStreamChunk(task, true)
        }
        this.notifyWaiters(task)
        task.resolveExit()
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        this.handleChildData(task, chunk, task.stdoutDecoder)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        this.handleChildData(task, chunk, task.stderrDecoder)
      })
      child.stdin?.on('error', () => {
        // Ignore EPIPE when child exits before consuming stdin.
      })
      child.on('error', (err) => {
        const errBytes = Buffer.from(
          `[metis-terminal] failed to spawn command: ${err.message}\n`,
          'utf8',
        )
        this.handleChildData(task, errBytes, task.stderrDecoder)
        void finalizeTask(null, null)
      })
      child.on('close', (code, signal) => {
        void finalizeTask(code, signal)
      })

      // Timeout configuration: foreground commands always have a timeout;
      // background commands have no auto-timeout unless explicitly requested.
      if (background) {
        if (input.timeoutMs !== undefined) {
          effectiveTimeoutMs = clampInt(input.timeoutMs, 100, MAX_TIMEOUT_MS)
        }
      } else {
        effectiveTimeoutMs = clampInt(
          input.timeoutMs ?? DEFAULT_FOREGROUND_TIMEOUT_MS,
          100,
          MAX_TIMEOUT_MS,
        )
      }

      if (effectiveTimeoutMs !== undefined) {
        task.timeoutTimer = setTimeout(() => {
          task.timeoutTimer = undefined
          this.initiateProcessGroupKill(task, 'timed_out')
        }, effectiveTimeoutMs)
        task.timeoutTimer.unref?.()
      }
    } finally {
      releasePendingSlot()
    }

    const effectiveWaitMs = background
      ? input.waitMs !== undefined
        ? clampInt(input.waitMs, 0, MAX_OUTPUT_WAIT_MS)
        : 0
      : clampInt(
          input.waitMs ?? DEFAULT_WAIT_MS,
          0,
          effectiveTimeoutMs ?? DEFAULT_FOREGROUND_TIMEOUT_MS,
        )

    await this.waitForTaskExitOrTimeout(task, effectiveWaitMs)

    // If the command timed out or entered async exit/OOM finalization right at the
    // `effectiveWaitMs` boundary, wait for finalization to settle so the caller
    // receives the terminal status and complete OOM banner instead of a stale `running`.
    if ((task.killInitiated || task.finalizing) && task.status === 'running') {
      await this.waitForTaskExitOrTimeout(task, Math.max(this.killGraceMs + 500, 2_000))
    }

    const envStale = await this.checkTaskEnvStale(task)
    const totalBytes = task.totalBytes
    const tailStart = Math.max(0, totalBytes - this.maxInlineOutputBytes)
    const tailRaw = await this.readByteRange(task, tailStart, totalBytes)

    return fitBufferToJsonBudget({
      rawBuffer: tailRaw,
      mode: 'tail',
      hasMoreBefore: tailStart > 0,
      hasMoreAfter: task.status === 'running',
      maxJsonBytes: this.maxInlineJsonBytes,
      build: (slice): MetisRunCommandResult => {
        const effectiveEndOffset = totalBytes - slice.trimmedTail
        return {
          taskId: task.taskId,
          status: task.status,
          command: task.command,
          cwd: task.cwd,
          exitCode: task.exitCode,
          signal: task.signal,
          output: slice.text,
          totalBytes,
          truncated: tailStart > 0 || slice.shrunk || slice.usedBytes < totalBytes,
          nextOffset: effectiveEndOffset,
          envStale,
          warnings: task.warnings,
          ...buildOomMetadataFields(task),
        }
      },
    })
  }

  /**
   * Read task output (tail or offset-paged) for a task owned by `sessionId`,
   * enforcing strict `<= 9.0 KiB` inline JSON budget.
   */
  async getTaskOutput(input: MetisTaskOutputInput): Promise<MetisTaskOutputResult> {
    this.assertNotDisposed()
    const task = this.getOwnedTask(input.sessionId, input.taskId)

    const tail = input.tail ?? input.offset === undefined
    const limitBytes = clampInt(
      input.limitBytes ?? this.maxInlineOutputBytes,
      1,
      this.maxInlineOutputBytes,
    )
    const waitMs =
      input.waitMs !== undefined ? clampInt(input.waitMs, 0, MAX_OUTPUT_WAIT_MS) : 0

    if (waitMs > 0 && task.status === 'running') {
      const threshold =
        !tail && input.offset !== undefined
          ? Math.max(0, Math.floor(input.offset))
          : task.totalBytes
      await this.waitForNewOutputOrExit(task, waitMs, threshold)
    }

    const totalBytes = task.totalBytes
    const envStale = await this.checkTaskEnvStale(task)

    if (tail) {
      const startOffset = Math.max(0, totalBytes - limitBytes)
      const rawBuf = await this.readByteRange(task, startOffset, totalBytes)
      return fitBufferToJsonBudget({
        rawBuffer: rawBuf,
        mode: 'tail',
        hasMoreBefore: startOffset > 0,
        hasMoreAfter: task.status === 'running',
        maxJsonBytes: this.maxInlineJsonBytes,
        build: (slice): MetisTaskOutputResult => {
          const effectiveEndOffset = totalBytes - slice.trimmedTail
          const actualOffset = Math.max(0, effectiveEndOffset - slice.usedBytes)
          return {
            taskId: task.taskId,
            status: task.status,
            command: task.command,
            cwd: task.cwd,
            exitCode: task.exitCode,
            signal: task.signal,
            output: slice.text,
            offset: actualOffset,
            nextOffset: effectiveEndOffset,
            totalBytes,
            truncated: actualOffset > 0 || slice.shrunk,
            hasMore: task.status === 'running' || effectiveEndOffset < totalBytes,
            envStale,
            ...buildOomMetadataFields(task),
          }
        },
      })
    }

    const requestedOffset = Math.max(0, Math.min(Math.floor(input.offset ?? 0), totalBytes))
    const endOffset = Math.min(totalBytes, requestedOffset + limitBytes)
    const rawBuf = await this.readByteRange(task, requestedOffset, endOffset)

    return fitBufferToJsonBudget({
      rawBuffer: rawBuf,
      mode: 'head',
      hasMoreBefore: requestedOffset > 0,
      hasMoreAfter: endOffset < totalBytes || task.status === 'running',
      maxJsonBytes: this.maxInlineJsonBytes,
      build: (slice): MetisTaskOutputResult => {
        const actualOffset = requestedOffset + slice.skippedHead
        const nextOffset = requestedOffset + slice.bytesConsumed
        const hasUnread = nextOffset < totalBytes
        return {
          taskId: task.taskId,
          status: task.status,
          command: task.command,
          cwd: task.cwd,
          exitCode: task.exitCode,
          signal: task.signal,
          output: slice.text,
          offset: actualOffset,
          nextOffset,
          totalBytes,
          truncated: hasUnread || slice.shrunk,
          hasMore: hasUnread || task.status === 'running',
          envStale,
          ...buildOomMetadataFields(task),
        }
      },
    })
  }

  /** List tasks belonging exclusively to `sessionId`. */
  async listTasks(input: MetisTaskListInput): Promise<MetisTaskListResult> {
    this.assertNotDisposed()
    const sessionId = input.sessionId?.trim()
    if (!sessionId) {
      throw new MetisTerminalServiceError('INVALID_INPUT', 'sessionId is required')
    }
    const includeCompleted = input.includeCompleted ?? true
    const order = this.sessionTaskOrder.get(sessionId) ?? []

    const selected: ManagedTask[] = []
    for (const id of order) {
      const task = this.tasks.get(id)
      if (!task || task.sessionId !== sessionId) continue
      if (!includeCompleted && task.status !== 'running') continue
      selected.push(task)
    }

    const envStaleFlags = await Promise.all(
      selected.map((task) => this.checkTaskEnvStale(task)),
    )

    const tasks: MetisTaskSummary[] = selected.map((task, idx) => ({
      taskId: task.taskId,
      status: task.status,
      command: task.command,
      cwd: task.cwd,
      pid: task.pid,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      exitCode: task.exitCode,
      signal: task.signal,
      totalBytes: task.totalBytes,
      background: task.background,
      envStale: envStaleFlags[idx] ?? false,
      ...buildOomMetadataFields(task),
    }))

    return { tasks }
  }

  /** Control a running task (`kill` process group or `send_input` to stdin). */
  async controlTask(input: MetisTaskControlInput): Promise<MetisTaskControlResult> {
    this.assertNotDisposed()
    const task = this.getOwnedTask(input.sessionId, input.taskId)

    if (input.action === 'kill') {
      if (task.status === 'running') {
        this.initiateProcessGroupKill(task, 'killed')
        await this.waitForTaskExitOrTimeout(task, Math.max(this.killGraceMs + 500, 2_000))
      }
      return {
        taskId: task.taskId,
        action: 'kill',
        ok: true,
        status: task.status,
        exitCode: task.exitCode,
        signal: task.signal,
      }
    }

    if (input.action === 'send_input') {
      if (typeof input.input !== 'string') {
        throw new MetisTerminalServiceError(
          'INVALID_INPUT',
          'send_input action requires a string "input" field',
        )
      }
      const stdin = task.child.stdin
      if (
        task.status !== 'running' ||
        task.finalizing ||
        !stdin ||
        stdin.destroyed ||
        stdin.writableEnded ||
        !stdin.writable
      ) {
        throw new MetisTerminalServiceError('TASK_NOT_RUNNING', 'Task stdin is closed')
      }
      try {
        await new Promise<void>((resolveWrite, rejectWrite) => {
          let settled = false
          const onError = (err: Error): void => {
            stdin.off('close', onClose)
            if (settled) return
            settled = true
            rejectWrite(err)
          }
          const onClose = (): void => {
            stdin.off('error', onError)
            if (settled) return
            settled = true
            const err = new Error('Task stdin is closed') as NodeJS.ErrnoException
            err.code = 'ERR_STREAM_DESTROYED'
            rejectWrite(err)
          }
          stdin.once('error', onError)
          stdin.once('close', onClose)
          try {
            stdin.write(input.input!, 'utf8', (err) => {
              stdin.off('error', onError)
              stdin.off('close', onClose)
              if (settled) return
              settled = true
              if (err) rejectWrite(err)
              else resolveWrite()
            })
          } catch (syncErr) {
            stdin.off('error', onError)
            stdin.off('close', onClose)
            if (!settled) {
              settled = true
              rejectWrite(syncErr)
            }
          }
        })
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        if (
          code === 'EPIPE' ||
          code === 'EOF' ||
          code === 'ECONNRESET' ||
          code === 'ERR_STREAM_DESTROYED' ||
          code === 'ERR_STREAM_WRITE_AFTER_END' ||
          code === 'ERR_STREAM_PREMATURE_CLOSE' ||
          task.status !== 'running' ||
          stdin.destroyed ||
          stdin.writableEnded ||
          !stdin.writable
        ) {
          throw new MetisTerminalServiceError('TASK_NOT_RUNNING', 'Task stdin is closed')
        }
        throw err
      }
      return {
        taskId: task.taskId,
        action: 'send_input',
        ok: true,
        status: task.status,
        exitCode: task.exitCode,
        signal: task.signal,
      }
    }

    throw new MetisTerminalServiceError(
      'INVALID_INPUT',
      `Unsupported controlTask action: ${String(input.action)}`,
    )
  }

  /** Terminate all tasks for `sessionId`, clear timers, and delete their temp log files. */
  async cleanupSession(sessionId: string): Promise<void> {
    this.sessionCleanupGeneration.set(
      sessionId,
      (this.sessionCleanupGeneration.get(sessionId) ?? 0) + 1,
    )
    const order = this.sessionTaskOrder.get(sessionId)
    if (!order || order.length === 0) {
      this.sessionTaskOrder.delete(sessionId)
      return
    }
    this.sessionTaskOrder.delete(sessionId)

    const sessionTasks: ManagedTask[] = []
    for (const id of order) {
      const task = this.tasks.get(id)
      if (task) {
        this.tasks.delete(id)
        sessionTasks.push(task)
      }
    }

    await Promise.all(
      sessionTasks.map(async (task) => {
        task.cleanedUp = true
        if (task.timeoutTimer) {
          clearTimeout(task.timeoutTimer)
          task.timeoutTimer = undefined
        }
        if (task.streamTimer) {
          clearTimeout(task.streamTimer)
          task.streamTimer = undefined
        }
        for (const waiter of [...task.waiters]) {
          clearTimeout(waiter.timer)
          task.waiters.delete(waiter)
          waiter.resolve()
        }
        if (task.status === 'running') {
          if (!task.finalizing) {
            this.initiateProcessGroupKill(task, 'killed')
          }
          await this.waitForTaskExitOrTimeout(task, Math.max(this.killGraceMs + 500, 2_000))
        }
        if (task.sigkillTimer) {
          clearTimeout(task.sigkillTimer)
          task.sigkillTimer = undefined
        }
        try {
          await this.isolator.cleanupTaskResources(task.spawnPlan)
        } catch {
          // Best-effort scope/resource cleanup.
        }
        await this.removeTaskLogFile(task)
      }),
    )
  }

  /** Reap orphan systemd scope units left behind by a prior crashed server instance. */
  async reapOrphanScopesOnStartup(): Promise<number> {
    if (this.disposed || typeof this.isolator.reapOrphanScopesOnStartup !== 'function') {
      return 0
    }
    try {
      const reaped = await this.isolator.reapOrphanScopesOnStartup()
      if (reaped > 0) {
        console.log(
          `[metis-terminal] reaped ${reaped} orphan metis-term-*.scope unit(s) on startup`,
        )
      }
      return reaped
    } catch {
      return 0
    }
  }

  /** Clean up all sessions, kill all active processes, and remove managed log files. */
  async dispose(): Promise<void> {
    this.disposed = true
    const sessionIds = [
      ...new Set([...this.sessionTaskOrder.keys(), ...this.pendingSpawnsBySession.keys()]),
    ]
    await Promise.all(sessionIds.map((sessionId) => this.cleanupSession(sessionId)))
    this.tasks.clear()
    await this.isolator.dispose()
  }
}
