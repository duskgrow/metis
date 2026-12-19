import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import type { AcpTerminalAuthLaunchSpec } from '@metis/acp-runtime'
import type {
  HostAuthTerminalResponse,
  HostAuthTerminalSnapshot,
  HostAuthTerminalState,
  HostEngineAuthStatus,
} from '@metis/protocol'

export const DEFAULT_AUTH_TERMINAL_MAX_OUTPUT_BYTES = 64 * 1024
export const DEFAULT_AUTH_TERMINAL_MAX_DURATION_MS = 5 * 60 * 1000
export const DEFAULT_AUTH_TERMINAL_MAX_CONCURRENT_SESSIONS = 4
export const DEFAULT_AUTH_TERMINAL_SIGKILL_GRACE_MS = 2_000
export const MAX_AUTH_TERMINAL_INPUT_CHARS = 4096
const MAX_RETAINED_ENDED_SESSIONS = 32

export type AuthTerminalErrorCode =
  | 'BAD_REQUEST'
  | 'AUTH_TERMINAL_NOT_FOUND'
  | 'AUTH_TERMINAL_NOT_RUNNING'
  | 'AUTH_TERMINAL_LIMIT'
  | 'AUTH_TERMINAL_LAUNCH_FAILED'

export class AuthTerminalError extends Error {
  readonly status: number
  readonly code: AuthTerminalErrorCode

  constructor(status: number, code: AuthTerminalErrorCode, message: string) {
    super(message)
    this.name = 'AuthTerminalError'
    this.status = status
    this.code = code
  }
}

export interface AuthTerminalProcess {
  readonly stdin: Writable | null
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  kill(signal?: NodeJS.Signals | number): boolean | void
  on(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
  on(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
}

export interface AuthTerminalSpawnRequest {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
}

export type AuthTerminalSpawnFn = (req: AuthTerminalSpawnRequest) => AuthTerminalProcess

export type AuthTerminalTimerHandle = ReturnType<typeof setTimeout>
export type AuthTerminalSetTimeoutFn = (
  callback: () => void,
  delayMs: number,
) => AuthTerminalTimerHandle
export type AuthTerminalClearTimeoutFn = (handle: AuthTerminalTimerHandle) => void

export interface AuthTerminalManagerOptions {
  readonly spawnProcess?: AuthTerminalSpawnFn
  readonly now?: () => number
  readonly setTimeoutFn?: AuthTerminalSetTimeoutFn
  readonly clearTimeoutFn?: AuthTerminalClearTimeoutFn
  readonly idGenerator?: () => string
  readonly maxOutputBytes?: number
  readonly maxDurationMs?: number
  readonly maxConcurrentSessions?: number
  readonly sigkillGraceMs?: number
}

export interface StartAuthTerminalOptions {
  readonly cwd?: string
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly onLoginSuccess?: (engineId: string) => Promise<HostEngineAuthStatus | undefined>
}

interface OutputChunk {
  readonly seq: number
  readonly text: string
  readonly bytes: number
}

interface ManagedAuthTerminalSession {
  readonly loginSessionId: string
  readonly engineId: string
  readonly methodId: string
  readonly child: AuthTerminalProcess
  readonly startedAtMs: number
  updatedAtMs: number
  state: HostAuthTerminalState
  exitCode?: number | null
  errorMessage?: string
  readonly chunks: OutputChunk[]
  totalBytes: number
  outputSeq: number
  /** Highest seq whose data was evicted or front-trimmed from the retained buffer. */
  droppedUpToSeq: number
  truncated: boolean
  finalized: boolean
  durationTimer?: AuthTerminalTimerHandle
  sigkillTimer?: AuthTerminalTimerHandle
  readonly onLoginSuccess?: (engineId: string) => Promise<HostEngineAuthStatus | undefined>
  loginSuccessPromise?: Promise<HostEngineAuthStatus | undefined>
  refreshedAuthStatus?: HostEngineAuthStatus
}

function defaultSpawnProcess(req: AuthTerminalSpawnRequest): AuthTerminalProcess {
  return spawn(req.command, [...req.args], {
    ...(req.cwd ? { cwd: req.cwd } : {}),
    ...(req.env ? { env: req.env } : {}),
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  })
}

function sanitizeTerminalChunk(raw: string): string {
  // Strip NUL bytes while preserving URLs, device codes, newlines, and terminal formatting cleanly.
  return raw.includes('\u0000') ? raw.replace(/\u0000/g, '') : raw
}

function trimFrontToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  let start = buf.byteLength - maxBytes
  // Advance past UTF-8 continuation bytes (10xxxxxx) so slicing lands on a valid code point start.
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1
  }
  return buf.subarray(start).toString('utf8')
}

function maybeUnrefTimer(handle: AuthTerminalTimerHandle | undefined): void {
  if (handle && typeof handle === 'object' && 'unref' in handle && typeof handle.unref === 'function') {
    handle.unref()
  }
}

/**
 * Host-side manager for interactive `AuthMethodTerminal` child processes.
 *
 * Works identically on local and remote hosts with zero DSH session dependency:
 * - Spawns validated `AcpTerminalAuthLaunchSpec` commands directly (`shell: false`).
 * - Buffers merged stdout/stderr with monotonic `outputSeq` and a bounded UTF-8 byte cap.
 * - Supports incremental `afterSeq` polling (falling back cleanly to the retained buffer
 *   if evicted past `afterSeq`), stdin writes (never logged), timeout auto-cancel,
 *   explicit cancellation (`SIGTERM` -> fallback `SIGKILL`), and `onLoginSuccess` refresh hooks.
 */
export class AuthTerminalManager {
  private readonly spawnProcess: AuthTerminalSpawnFn
  private readonly now: () => number
  private readonly setTimeoutFn: AuthTerminalSetTimeoutFn
  private readonly clearTimeoutFn: AuthTerminalClearTimeoutFn
  private readonly idGenerator: () => string
  private readonly maxOutputBytes: number
  private readonly maxDurationMs: number
  private readonly maxConcurrentSessions: number
  private readonly sigkillGraceMs: number
  private readonly sessions = new Map<string, ManagedAuthTerminalSession>()
  private disposed = false

  constructor(options: AuthTerminalManagerOptions = {}) {
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess
    this.now = options.now ?? (() => Date.now())
    this.setTimeoutFn = options.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms))
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle))
    this.idGenerator = options.idGenerator ?? (() => `auth-term-${randomUUID()}`)
    this.maxOutputBytes = Math.max(
      64,
      Math.floor(options.maxOutputBytes ?? DEFAULT_AUTH_TERMINAL_MAX_OUTPUT_BYTES),
    )
    this.maxDurationMs = Math.max(
      100,
      Math.floor(options.maxDurationMs ?? DEFAULT_AUTH_TERMINAL_MAX_DURATION_MS),
    )
    this.maxConcurrentSessions = Math.max(
      1,
      Math.floor(options.maxConcurrentSessions ?? DEFAULT_AUTH_TERMINAL_MAX_CONCURRENT_SESSIONS),
    )
    this.sigkillGraceMs = Math.max(
      50,
      Math.floor(options.sigkillGraceMs ?? DEFAULT_AUTH_TERMINAL_SIGKILL_GRACE_MS),
    )
  }

  hasSession(loginSessionId: string): boolean {
    return this.sessions.has(loginSessionId)
  }

  get activeSessionCount(): number {
    let count = 0
    for (const session of this.sessions.values()) {
      if (session.state === 'running') count += 1
    }
    return count
  }

  /**
   * Launch a controlled terminal auth process for `engineId`.
   * If an earlier login session is still running for the same `engineId`, it is
   * cancelled cleanly before launching the replacement session.
   */
  start(
    engineId: string,
    spec: AcpTerminalAuthLaunchSpec,
    options: StartAuthTerminalOptions = {},
  ): HostAuthTerminalSnapshot {
    if (this.disposed) {
      throw new AuthTerminalError(409, 'AUTH_TERMINAL_NOT_RUNNING', 'Auth terminal manager is disposed')
    }
    const normalizedEngineId = engineId.trim()
    if (!normalizedEngineId) {
      throw new AuthTerminalError(400, 'BAD_REQUEST', 'Missing engineId')
    }

    // Cancel any existing running login session for the same engine cleanly before replacing it.
    for (const existing of this.sessions.values()) {
      if (existing.engineId === normalizedEngineId && existing.state === 'running') {
        this.terminateSession(existing, 'cancelled', 'Replaced by a newer login session')
      }
    }

    if (this.activeSessionCount >= this.maxConcurrentSessions) {
      throw new AuthTerminalError(
        409,
        'AUTH_TERMINAL_LIMIT',
        `Too many concurrent auth terminal sessions (limit: ${this.maxConcurrentSessions})`,
      )
    }

    const mergedEnv: NodeJS.ProcessEnv = {
      ...(options.baseEnv ?? process.env),
      ...spec.env,
    }

    let child: AuthTerminalProcess
    try {
      child = this.spawnProcess({
        command: spec.command,
        args: [...spec.args],
        ...(options.cwd ? { cwd: options.cwd } : {}),
        env: mergedEnv,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new AuthTerminalError(
        500,
        'AUTH_TERMINAL_LAUNCH_FAILED',
        `Failed to launch auth terminal command: ${msg}`,
      )
    }

    const startedAtMs = this.now()
    const loginSessionId = this.idGenerator()
    const session: ManagedAuthTerminalSession = {
      loginSessionId,
      engineId: normalizedEngineId,
      methodId: spec.methodId,
      child,
      startedAtMs,
      updatedAtMs: startedAtMs,
      state: 'running',
      chunks: [],
      totalBytes: 0,
      outputSeq: 0,
      droppedUpToSeq: 0,
      truncated: false,
      finalized: false,
      onLoginSuccess: options.onLoginSuccess,
    }

    this.sessions.set(loginSessionId, session)
    this.pruneEndedSessions()

    const onStreamData = (chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      this.appendOutput(session, text)
    }
    child.stdout?.on('data', onStreamData)
    child.stderr?.on('data', onStreamData)

    const onProcessExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      this.handleProcessExit(session, code, signal)
    }
    child.on('exit', onProcessExit)
    child.on('close', onProcessExit)
    child.on('error', (err: Error) => {
      this.handleProcessError(session, err)
    })

    session.durationTimer = this.setTimeoutFn(() => {
      if (session.state === 'running') {
        this.terminateSession(session, 'cancelled', 'Authentication terminal timed out')
      }
    }, this.maxDurationMs)
    maybeUnrefTimer(session.durationTimer)

    return this.buildSnapshot(session, undefined)
  }

  /**
   * Poll terminal output and lifecycle state.
   *
   * Output delta contract:
   * - When `afterSeq` is omitted (`undefined`), returns the full retained output buffer.
   * - When `afterSeq` is provided:
   *   - If `afterSeq >= outputSeq`: returns incremental delta `output: ''`.
   *   - If `afterSeq < droppedUpToSeq` (buffer front-trimmed past `afterSeq`): falls back
   *     cleanly to returning the full retained buffer with `truncated: true`.
   *   - Otherwise: returns only chunks with `seq > afterSeq`.
   *
   * When the child exited with `exitCode === 0`, awaits the `onLoginSuccess` refresh hook
   * (once) and attaches the refreshed `authStatus` to the response.
   */
  async poll(loginSessionId: string, afterSeq?: number): Promise<HostAuthTerminalResponse> {
    const session = this.sessions.get(loginSessionId)
    if (!session) {
      throw new AuthTerminalError(
        404,
        'AUTH_TERMINAL_NOT_FOUND',
        `Unknown auth terminal session: ${loginSessionId}`,
      )
    }

    if (session.loginSuccessPromise) {
      try {
        const refreshed = await session.loginSuccessPromise
        if (refreshed) {
          session.refreshedAuthStatus = refreshed
        }
      } catch {
        // Never fail terminal polling if post-login refresh encounters a transient error.
      } finally {
        session.loginSuccessPromise = undefined
      }
    }

    const terminalSession = this.buildSnapshot(session, afterSeq)
    return {
      terminalSession,
      ...(session.refreshedAuthStatus ? { authStatus: session.refreshedAuthStatus } : {}),
    }
  }

  /**
   * Write interactive input to a running terminal auth child's stdin.
   * Rejects empty or oversized (> 4096 chars) inputs and never logs stdin content.
   */
  write(loginSessionId: string, input: string): HostAuthTerminalResponse {
    const session = this.sessions.get(loginSessionId)
    if (!session) {
      throw new AuthTerminalError(
        404,
        'AUTH_TERMINAL_NOT_FOUND',
        `Unknown auth terminal session: ${loginSessionId}`,
      )
    }
    if (typeof input !== 'string' || input.length === 0 || input.length > MAX_AUTH_TERMINAL_INPUT_CHARS) {
      throw new AuthTerminalError(
        400,
        'BAD_REQUEST',
        `Invalid terminal input: must be 1..${MAX_AUTH_TERMINAL_INPUT_CHARS} characters`,
      )
    }
    if (session.state !== 'running' || !session.child.stdin || session.child.stdin.destroyed) {
      throw new AuthTerminalError(
        409,
        'AUTH_TERMINAL_NOT_RUNNING',
        `Auth terminal session "${loginSessionId}" is not running (state: ${session.state})`,
      )
    }

    try {
      session.child.stdin.write(input)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new AuthTerminalError(
        409,
        'AUTH_TERMINAL_NOT_RUNNING',
        `Failed to write to auth terminal stdin: ${msg}`,
      )
    }
    session.updatedAtMs = this.now()
    return {
      terminalSession: this.buildSnapshot(session, session.outputSeq),
      ...(session.refreshedAuthStatus ? { authStatus: session.refreshedAuthStatus } : {}),
    }
  }

  /** Cancel a running auth terminal session (`SIGTERM` with short fallback `SIGKILL`). */
  cancel(loginSessionId: string): HostAuthTerminalResponse {
    const session = this.sessions.get(loginSessionId)
    if (!session) {
      throw new AuthTerminalError(
        404,
        'AUTH_TERMINAL_NOT_FOUND',
        `Unknown auth terminal session: ${loginSessionId}`,
      )
    }
    if (session.state === 'running') {
      this.terminateSession(session, 'cancelled')
    }
    return {
      terminalSession: this.buildSnapshot(session, undefined),
      ...(session.refreshedAuthStatus ? { authStatus: session.refreshedAuthStatus } : {}),
    }
  }

  /** Cancel any running auth terminal sessions belonging to `engineId`. */
  cancelForEngine(engineId: string): void {
    const normalized = engineId.trim()
    for (const session of this.sessions.values()) {
      if (session.engineId === normalized && session.state === 'running') {
        this.terminateSession(session, 'cancelled')
      }
    }
  }

  /** Terminate all running login processes and clear all timers. */
  dispose(): void {
    this.disposed = true
    for (const session of this.sessions.values()) {
      this.clearTimers(session)
      if (session.state === 'running') {
        session.state = 'cancelled'
        session.finalized = true
        session.updatedAtMs = this.now()
        try {
          session.child.kill('SIGTERM')
        } catch {
          // Ignore already exited child.
        }
        try {
          session.child.kill('SIGKILL')
        } catch {
          // Ignore already exited child.
        }
      }
    }
    this.sessions.clear()
  }

  private appendOutput(session: ManagedAuthTerminalSession, raw: string): void {
    const cleaned = sanitizeTerminalChunk(raw)
    if (cleaned.length === 0) return

    session.outputSeq += 1
    const seq = session.outputSeq
    const chunkBytes = Buffer.byteLength(cleaned, 'utf8')

    if (chunkBytes > this.maxOutputBytes) {
      // Single chunk exceeds full cap: drop all earlier chunks and keep trailing UTF-8 tail.
      session.chunks.length = 0
      const trimmed = trimFrontToUtf8Bytes(cleaned, this.maxOutputBytes)
      const trimmedBytes = Buffer.byteLength(trimmed, 'utf8')
      if (trimmed.length > 0) {
        session.chunks.push({ seq, text: trimmed, bytes: trimmedBytes })
      }
      session.totalBytes = trimmedBytes
      session.truncated = true
      session.droppedUpToSeq = seq
      session.updatedAtMs = this.now()
      return
    }

    session.chunks.push({ seq, text: cleaned, bytes: chunkBytes })
    session.totalBytes += chunkBytes

    while (session.totalBytes > this.maxOutputBytes && session.chunks.length > 1) {
      const evicted = session.chunks.shift()!
      session.totalBytes -= evicted.bytes
      session.truncated = true
      session.droppedUpToSeq = Math.max(session.droppedUpToSeq, evicted.seq)
    }

    if (session.totalBytes > this.maxOutputBytes && session.chunks.length === 1) {
      const only = session.chunks[0]!
      const trimmed = trimFrontToUtf8Bytes(only.text, this.maxOutputBytes)
      const trimmedBytes = Buffer.byteLength(trimmed, 'utf8')
      session.chunks[0] = { seq: only.seq, text: trimmed, bytes: trimmedBytes }
      session.totalBytes = trimmedBytes
      session.truncated = true
      session.droppedUpToSeq = Math.max(session.droppedUpToSeq, only.seq)
    }

    session.updatedAtMs = this.now()
  }

  private handleProcessExit(
    session: ManagedAuthTerminalSession,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    this.clearTimers(session)
    if (session.finalized) {
      if (session.exitCode === undefined && code !== undefined) {
        session.exitCode = code
      }
      return
    }
    session.finalized = true
    session.exitCode = code
    session.updatedAtMs = this.now()

    if (code === 0) {
      session.state = 'exited'
      if (session.onLoginSuccess) {
        session.loginSuccessPromise = Promise.resolve()
          .then(() => session.onLoginSuccess!(session.engineId))
          .then((status) => {
            if (status) {
              session.refreshedAuthStatus = status
            }
            return status
          })
          .catch(() => undefined)
      }
    } else if (signal === 'SIGTERM' || signal === 'SIGKILL') {
      session.state = 'cancelled'
      if (!session.errorMessage) {
        session.errorMessage = `Process terminated by ${signal}`
      }
    } else {
      session.state = 'exited'
    }
  }

  private handleProcessError(session: ManagedAuthTerminalSession, err: Error): void {
    this.clearTimers(session)
    if (session.finalized) return
    session.finalized = true
    session.state = 'failed'
    session.errorMessage = err.message || 'Auth terminal process failed'
    session.updatedAtMs = this.now()
  }

  private terminateSession(
    session: ManagedAuthTerminalSession,
    nextState: 'cancelled' | 'failed',
    errorMessage?: string,
  ): void {
    this.clearTimers(session)
    session.finalized = true
    session.state = nextState
    if (errorMessage) {
      session.errorMessage = errorMessage
    }
    session.updatedAtMs = this.now()

    try {
      session.child.kill('SIGTERM')
    } catch {
      // Ignore already exited child.
    }

    session.sigkillTimer = this.setTimeoutFn(() => {
      session.sigkillTimer = undefined
      try {
        session.child.kill('SIGKILL')
      } catch {
        // Ignore already exited child.
      }
    }, this.sigkillGraceMs)
    maybeUnrefTimer(session.sigkillTimer)
  }

  private clearTimers(session: ManagedAuthTerminalSession): void {
    if (session.durationTimer !== undefined) {
      this.clearTimeoutFn(session.durationTimer)
      session.durationTimer = undefined
    }
    if (session.sigkillTimer !== undefined) {
      this.clearTimeoutFn(session.sigkillTimer)
      session.sigkillTimer = undefined
    }
  }

  private pruneEndedSessions(): void {
    const ended: ManagedAuthTerminalSession[] = []
    for (const session of this.sessions.values()) {
      if (session.state !== 'running') ended.push(session)
    }
    if (ended.length <= MAX_RETAINED_ENDED_SESSIONS) return
    ended.sort((a, b) => a.updatedAtMs - b.updatedAtMs)
    const toDrop = ended.length - MAX_RETAINED_ENDED_SESSIONS
    for (let i = 0; i < toDrop; i += 1) {
      const target = ended[i]
      if (target) {
        this.clearTimers(target)
        this.sessions.delete(target.loginSessionId)
      }
    }
  }

  private buildSnapshot(
    session: ManagedAuthTerminalSession,
    afterSeq: number | undefined,
  ): HostAuthTerminalSnapshot {
    let output: string
    let truncated = false

    if (afterSeq === undefined) {
      output = session.chunks.map((c) => c.text).join('')
      truncated = session.truncated
    } else {
      const normalizedAfter = Math.max(0, Math.floor(afterSeq))
      if (normalizedAfter >= session.outputSeq) {
        output = ''
      } else if (normalizedAfter < session.droppedUpToSeq) {
        // Buffer was front-trimmed past afterSeq: fall back cleanly to sending the retained buffer.
        output = session.chunks.map((c) => c.text).join('')
        truncated = true
      } else {
        // Contiguous incremental delta: keep truncated=false so clients append instead of resetting.
        output = session.chunks
          .filter((c) => c.seq > normalizedAfter)
          .map((c) => c.text)
          .join('')
      }
    }

    return {
      loginSessionId: session.loginSessionId,
      engineId: session.engineId,
      methodId: session.methodId,
      state: session.state,
      output,
      outputSeq: session.outputSeq,
      ...(truncated ? { truncated: true } : {}),
      ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
      ...(session.errorMessage ? { errorMessage: session.errorMessage } : {}),
      startedAtMs: session.startedAtMs,
      updatedAtMs: session.updatedAtMs,
    }
  }
}
