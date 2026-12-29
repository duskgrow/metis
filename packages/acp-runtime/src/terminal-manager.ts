import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { JsonRpcError } from './jsonrpc.ts'
import type { AcpTerminalExitStatus } from './types.ts'

export const DEFAULT_ACP_TERMINAL_OUTPUT_BYTE_LIMIT = 256 * 1024
export const MAX_ACP_TERMINAL_OUTPUT_BYTE_LIMIT = 256 * 1024
export const MIN_ACP_TERMINAL_OUTPUT_BYTE_LIMIT = 64
export const DEFAULT_ACP_TERMINAL_MAX_CONCURRENT = 16
export const DEFAULT_ACP_TERMINAL_OUTPUT_THROTTLE_MS = 50
export const DEFAULT_ACP_TERMINAL_SIGKILL_GRACE_MS = 2_000
const MAX_RETAINED_EXITED_TERMINALS = 64
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const FORBIDDEN_ENV_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

export interface AcpTerminalProcess {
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

export interface AcpTerminalSpawnRequest {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
}

export type AcpTerminalSpawnFn = (req: AcpTerminalSpawnRequest) => AcpTerminalProcess

export interface AcpTerminalEnvResolveContext {
  readonly sessionId?: string
  readonly cwd?: string
  readonly command: string
  readonly args: readonly string[]
  readonly baseEnv: NodeJS.ProcessEnv
}

export type AcpTerminalResolveEnvFn = (
  context: AcpTerminalEnvResolveContext,
) => Promise<NodeJS.ProcessEnv | undefined> | NodeJS.ProcessEnv | undefined

export type AcpTerminalTimerHandle = ReturnType<typeof setTimeout>
export type AcpTerminalSetTimeoutFn = (
  callback: () => void,
  delayMs: number,
) => AcpTerminalTimerHandle
export type AcpTerminalClearTimeoutFn = (handle: AcpTerminalTimerHandle) => void

export interface AcpTerminalOutputUpdate {
  readonly sessionId?: string
  readonly terminalId: string
  readonly output: string
  readonly truncated: boolean
  readonly exitStatus?: AcpTerminalExitStatus
}

export interface AcpTerminalCreateResult {
  readonly terminalId: string
}

export interface AcpTerminalOutputResult {
  readonly output: string
  readonly truncated: boolean
  readonly exitStatus?: AcpTerminalExitStatus
}

export interface AcpTerminalWaitForExitResult {
  readonly exitCode?: number | null
  readonly signal?: string | null
}

export interface AcpTerminalManagerOptions {
  readonly spawnProcess?: AcpTerminalSpawnFn
  readonly now?: () => number
  readonly setTimeoutFn?: AcpTerminalSetTimeoutFn
  readonly clearTimeoutFn?: AcpTerminalClearTimeoutFn
  readonly idGenerator?: () => string
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly resolveTerminalEnv?: AcpTerminalResolveEnvFn
  readonly maxConcurrentTerminals?: number
  readonly maxOutputByteLimit?: number
  readonly outputThrottleMs?: number
  readonly sigkillGraceMs?: number
  readonly onTerminalOutput?: (update: AcpTerminalOutputUpdate) => void
}

interface ParsedTerminalCreateRequest {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string
  readonly sessionId?: string
  readonly byteLimit: number
  readonly extraEnv: Record<string, string>
}

interface OutputChunk {
  text: string
  bytes: number
}

interface ExitWaiter {
  readonly resolve: (status: AcpTerminalWaitForExitResult) => void
  readonly reject: (err: Error) => void
}

interface ManagedTerminalEntry {
  readonly terminalId: string
  readonly sessionId?: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string
  readonly child: AcpTerminalProcess
  readonly byteLimit: number
  readonly stdoutDecoder: StringDecoder
  readonly stderrDecoder: StringDecoder
  readonly chunks: OutputChunk[]
  totalBytes: number
  truncated: boolean
  exited: boolean
  released: boolean
  stdoutEnded: boolean
  stderrEnded: boolean
  pendingExitStatus?: AcpTerminalExitStatus
  exitStatus?: AcpTerminalExitStatus
  exitedAtMs?: number
  lastEmitAtMs?: number
  dirty: boolean
  throttleTimer?: AcpTerminalTimerHandle
  sigkillTimer?: AcpTerminalTimerHandle
  readonly exitWaiters: ExitWaiter[]
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function defaultSpawnProcess(req: AcpTerminalSpawnRequest): AcpTerminalProcess {
  return spawn(req.command, [...req.args], {
    ...(req.cwd ? { cwd: req.cwd } : {}),
    ...(req.env ? { env: req.env } : {}),
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  })
}

function maybeUnrefTimer(handle: AcpTerminalTimerHandle | undefined): void {
  if (
    handle &&
    typeof handle === 'object' &&
    'unref' in handle &&
    typeof handle.unref === 'function'
  ) {
    handle.unref()
  }
}

function sanitizeTerminalChunk(raw: string): string {
  // Preserve ANSI SGR color codes and newlines; strip NUL bytes only.
  return raw.includes('\u0000') ? raw.replace(/\u0000/g, '') : raw
}

function trimFrontToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  let start = buf.byteLength - maxBytes
  // Advance past UTF-8 continuation bytes (10xxxxxx) so slicing lands on a valid code point boundary.
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1
  }
  return buf.subarray(start).toString('utf8')
}

function parseTerminalEnv(rawEnv: unknown): Record<string, string> {
  const out = Object.create(null) as Record<string, string>
  if (Array.isArray(rawEnv)) {
    for (const item of rawEnv) {
      if (!isRec(item)) continue
      const name = typeof item.name === 'string' ? item.name : undefined
      const value = typeof item.value === 'string' ? item.value : undefined
      if (!name || value === undefined) continue
      if (FORBIDDEN_ENV_KEYS.has(name) || !VALID_ENV_KEY_RE.test(name) || value.includes('\u0000')) {
        continue
      }
      out[name] = value
    }
  } else if (isRec(rawEnv)) {
    for (const [name, value] of Object.entries(rawEnv)) {
      if (typeof value !== 'string') continue
      if (FORBIDDEN_ENV_KEYS.has(name) || !VALID_ENV_KEY_RE.test(name) || value.includes('\u0000')) {
        continue
      }
      out[name] = value
    }
  }
  return { ...out }
}

function normalizeExitStatus(
  code: number | null,
  signal: NodeJS.Signals | null,
): AcpTerminalExitStatus {
  return {
    exitCode: typeof code === 'number' && Number.isFinite(code) ? code : null,
    signal: typeof signal === 'string' && signal.length > 0 ? signal : null,
  }
}

/**
 * Isolated per-connection manager for ACP native `terminal/*` client requests
 * (`terminal/create`, `terminal/output`, `terminal/wait_for_exit`, `terminal/kill`,
 * `terminal/release`).
 *
 * Guarantees:
 * - Validates command & args (`shell: false`, no NUL bytes).
 * - Enforces bounded concurrency (`maxConcurrentTerminals`, default 16).
 * - Preserves the latest UTF-8 tail in a bounded ring buffer (capped at 256 KB)
 *   with full ANSI SGR color sequences intact.
 * - Emits throttled (~50ms) `onTerminalOutput` updates for live streaming.
 * - Terminates and cleans up all child processes & timers on `dispose()`.
 */
export class AcpTerminalManager {
  private readonly spawnProcess: AcpTerminalSpawnFn
  private readonly now: () => number
  private readonly setTimeoutFn: AcpTerminalSetTimeoutFn
  private readonly clearTimeoutFn: AcpTerminalClearTimeoutFn
  private readonly idGenerator: () => string
  private readonly baseEnv?: NodeJS.ProcessEnv
  private readonly resolveTerminalEnv?: AcpTerminalResolveEnvFn
  private readonly maxConcurrentTerminals: number
  private readonly maxOutputByteLimit: number
  private readonly outputThrottleMs: number
  private readonly sigkillGraceMs: number
  private readonly onTerminalOutput?: (update: AcpTerminalOutputUpdate) => void

  private readonly terminals = new Map<string, ManagedTerminalEntry>()
  private readonly releasingTerminals = new Set<ManagedTerminalEntry>()
  private pendingCreates = 0
  private disposed = false

  constructor(options: AcpTerminalManagerOptions = {}) {
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess
    this.now = options.now ?? (() => Date.now())
    this.setTimeoutFn = options.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms))
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle))
    this.idGenerator = options.idGenerator ?? (() => `acp-term-${randomUUID()}`)
    this.baseEnv = options.baseEnv
    this.resolveTerminalEnv = options.resolveTerminalEnv
    this.maxConcurrentTerminals = Math.max(
      1,
      Math.floor(options.maxConcurrentTerminals ?? DEFAULT_ACP_TERMINAL_MAX_CONCURRENT),
    )
    this.maxOutputByteLimit = Math.max(
      MIN_ACP_TERMINAL_OUTPUT_BYTE_LIMIT,
      Math.min(
        MAX_ACP_TERMINAL_OUTPUT_BYTE_LIMIT,
        Math.floor(options.maxOutputByteLimit ?? DEFAULT_ACP_TERMINAL_OUTPUT_BYTE_LIMIT),
      ),
    )
    this.outputThrottleMs = Math.max(
      0,
      Math.floor(options.outputThrottleMs ?? DEFAULT_ACP_TERMINAL_OUTPUT_THROTTLE_MS),
    )
    this.sigkillGraceMs = Math.max(
      50,
      Math.floor(options.sigkillGraceMs ?? DEFAULT_ACP_TERMINAL_SIGKILL_GRACE_MS),
    )
    this.onTerminalOutput = options.onTerminalOutput
  }

  get activeCount(): number {
    let running = 0
    for (const entry of this.terminals.values()) {
      if (!entry.exited && !entry.released) running += 1
    }
    return running
  }

  get totalCount(): number {
    return this.terminals.size
  }

  hasTerminal(terminalId: string): boolean {
    return this.terminals.has(terminalId)
  }

  /** Handle ACP `terminal/create` synchronously (preserving backward-compatible sync API). */
  create(params: unknown): AcpTerminalCreateResult {
    const parsed = this.parseCreateRequest(params)
    if (this.activeCount + this.pendingCreates >= this.maxConcurrentTerminals) {
      throw new JsonRpcError(
        -32000,
        `Too many concurrent ACP terminals (limit: ${this.maxConcurrentTerminals})`,
      )
    }
    const defaultBaseEnv: NodeJS.ProcessEnv = { ...(this.baseEnv ?? process.env) }
    return this.spawnManagedTerminal(parsed, defaultBaseEnv)
  }

  /**
   * Handle ACP `terminal/create` asynchronously, allowing `resolveTerminalEnv`
   * (e.g. host-side `ProjectEnvResolver`) to enrich command-level environment
   * variables per `cwd` without mutating the external ACP engine host process.
   */
  async createAsync(params: unknown): Promise<AcpTerminalCreateResult> {
    const parsed = this.parseCreateRequest(params)
    if (this.activeCount + this.pendingCreates >= this.maxConcurrentTerminals) {
      throw new JsonRpcError(
        -32000,
        `Too many concurrent ACP terminals (limit: ${this.maxConcurrentTerminals})`,
      )
    }
    this.pendingCreates += 1
    try {
      const defaultBaseEnv: NodeJS.ProcessEnv = { ...(this.baseEnv ?? process.env) }
      delete defaultBaseEnv.DIRENV_DIFF
      let effectiveBaseEnv = defaultBaseEnv
      if (this.resolveTerminalEnv) {
        try {
          const resolved = await this.resolveTerminalEnv({
            ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
            ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
            command: parsed.command,
            args: parsed.args,
            baseEnv: defaultBaseEnv,
          })
          if (resolved) {
            effectiveBaseEnv = resolved
          }
        } catch {
          // Best-effort command-level env resolution: never block terminal creation.
        }
      }
      if (this.disposed) {
        throw new JsonRpcError(-32099, 'ACP terminal manager is disposed')
      }
      return this.spawnManagedTerminal(parsed, effectiveBaseEnv)
    } finally {
      this.pendingCreates = Math.max(0, this.pendingCreates - 1)
    }
  }

  private parseCreateRequest(params: unknown): ParsedTerminalCreateRequest {
    if (this.disposed) {
      throw new JsonRpcError(-32099, 'ACP terminal manager is disposed')
    }
    if (!isRec(params)) {
      throw new JsonRpcError(-32602, 'terminal/create requires an object params payload')
    }

    const rawCommand = params.command
    if (
      typeof rawCommand !== 'string' ||
      rawCommand.includes('\u0000') ||
      rawCommand.includes('\r') ||
      rawCommand.includes('\n')
    ) {
      throw new JsonRpcError(-32602, 'terminal/create requires a valid non-empty command string')
    }
    const command = rawCommand.trim()
    if (command.length === 0) {
      throw new JsonRpcError(-32602, 'terminal/create requires a non-empty command')
    }

    const args: string[] = []
    if (params.args !== undefined) {
      if (!Array.isArray(params.args)) {
        throw new JsonRpcError(-32602, 'terminal/create args must be an array of strings')
      }
      for (const item of params.args) {
        if (typeof item !== 'string' || item.includes('\u0000')) {
          throw new JsonRpcError(-32602, 'terminal/create args must contain valid strings')
        }
        args.push(item)
      }
    }

    let cwd: string | undefined
    if (params.cwd !== undefined && params.cwd !== null) {
      if (typeof params.cwd !== 'string' || params.cwd.includes('\u0000')) {
        throw new JsonRpcError(-32602, 'terminal/create cwd must be a valid string')
      }
      const trimmedCwd = params.cwd.trim()
      if (trimmedCwd.length > 0) cwd = trimmedCwd
    }

    const sessionId =
      typeof params.sessionId === 'string' && params.sessionId.trim().length > 0
        ? params.sessionId.trim()
        : undefined

    let byteLimit = this.maxOutputByteLimit
    if (params.outputByteLimit !== undefined && params.outputByteLimit !== null) {
      if (
        typeof params.outputByteLimit !== 'number' ||
        !Number.isFinite(params.outputByteLimit) ||
        params.outputByteLimit <= 0
      ) {
        throw new JsonRpcError(
          -32602,
          'terminal/create outputByteLimit must be a positive finite number',
        )
      }
      byteLimit = Math.max(
        MIN_ACP_TERMINAL_OUTPUT_BYTE_LIMIT,
        Math.min(this.maxOutputByteLimit, Math.floor(params.outputByteLimit)),
      )
    }

    const extraEnv = parseTerminalEnv(params.env)
    return {
      command,
      args,
      ...(cwd ? { cwd } : {}),
      ...(sessionId ? { sessionId } : {}),
      byteLimit,
      extraEnv,
    }
  }

  private spawnManagedTerminal(
    parsed: ParsedTerminalCreateRequest,
    resolvedBaseEnv: NodeJS.ProcessEnv,
  ): AcpTerminalCreateResult {
    if (this.disposed) {
      throw new JsonRpcError(-32099, 'ACP terminal manager is disposed')
    }
    const { command, args, cwd, sessionId, byteLimit, extraEnv } = parsed
    const mergedEnv: NodeJS.ProcessEnv = {
      ...resolvedBaseEnv,
      ...extraEnv,
    }
    delete mergedEnv.DIRENV_DIFF

    let child: AcpTerminalProcess
    try {
      child = this.spawnProcess({
        command,
        args,
        ...(cwd ? { cwd } : {}),
        env: mergedEnv,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new JsonRpcError(-32000, `Failed to spawn terminal command "${command}": ${msg}`)
    }

    const terminalId = this.idGenerator()
    const entry: ManagedTerminalEntry = {
      terminalId,
      ...(sessionId ? { sessionId } : {}),
      command,
      args,
      ...(cwd ? { cwd } : {}),
      child,
      byteLimit,
      stdoutDecoder: new StringDecoder('utf8'),
      stderrDecoder: new StringDecoder('utf8'),
      chunks: [],
      totalBytes: 0,
      truncated: false,
      exited: false,
      released: false,
      stdoutEnded: child.stdout === null,
      stderrEnded: child.stderr === null,
      dirty: false,
      exitWaiters: [],
    }

    this.terminals.set(terminalId, entry)
    this.pruneExitedTerminals()

    const attachStream = (
      stream: Readable | null,
      decoder: StringDecoder,
      markEnded: () => void,
    ): void => {
      if (!stream) return
      stream.on('data', (chunk: Buffer | string) => {
        if (entry.released || this.disposed) return
        const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
        if (text.length > 0) this.appendOutput(entry, text)
      })
      stream.on('end', () => {
        if (!entry.released && !this.disposed) {
          const tail = decoder.end()
          if (tail.length > 0) this.appendOutput(entry, tail)
        }
        markEnded()
        this.maybeFinalizeAfterExit(entry)
      })
      stream.on('error', () => {
        markEnded()
        this.maybeFinalizeAfterExit(entry)
      })
    }

    attachStream(child.stdout, entry.stdoutDecoder, () => {
      entry.stdoutEnded = true
    })
    attachStream(child.stderr, entry.stderrDecoder, () => {
      entry.stderrEnded = true
    })

    child.on('exit', (code, signal) => {
      this.clearSigkillTimer(entry)
      this.releasingTerminals.delete(entry)
      entry.pendingExitStatus = normalizeExitStatus(code, signal)
      this.maybeFinalizeAfterExit(entry)
    })

    child.on('close', (code, signal) => {
      this.clearSigkillTimer(entry)
      this.releasingTerminals.delete(entry)
      entry.stdoutEnded = true
      entry.stderrEnded = true
      const status = entry.pendingExitStatus ?? normalizeExitStatus(code, signal)
      this.finalizeEntry(entry, status)
    })

    child.on('error', (err) => {
      this.clearSigkillTimer(entry)
      this.releasingTerminals.delete(entry)
      if (entry.released || entry.exited) return
      const message = err instanceof Error ? err.message : String(err)
      if (entry.totalBytes === 0 && message.trim().length > 0) {
        this.appendOutput(entry, `${message}\n`, true)
      }
      entry.stdoutEnded = true
      entry.stderrEnded = true
      this.finalizeEntry(entry, { exitCode: -1, signal: null })
    })

    return { terminalId }
  }

  /** Handle ACP `terminal/output`. */
  output(params: unknown): AcpTerminalOutputResult {
    const entry = this.requireEntry(params, 'terminal/output')
    return {
      output: this.readOutput(entry),
      truncated: entry.truncated,
      ...(entry.exitStatus !== undefined ? { exitStatus: entry.exitStatus } : {}),
    }
  }

  /** Handle ACP `terminal/wait_for_exit`. */
  waitForExit(params: unknown): Promise<AcpTerminalWaitForExitResult> {
    const entry = this.requireEntry(params, 'terminal/wait_for_exit')
    if (entry.exited && entry.exitStatus) {
      return Promise.resolve({ ...entry.exitStatus })
    }
    return new Promise<AcpTerminalWaitForExitResult>((resolve, reject) => {
      entry.exitWaiters.push({ resolve, reject })
    })
  }

  /** Handle ACP `terminal/kill`. */
  kill(params: unknown): Record<string, never> {
    const entry = this.requireEntry(params, 'terminal/kill')
    if (!entry.exited && !entry.released) {
      this.sendKillWithGrace(entry)
    }
    return {}
  }

  /** Handle ACP `terminal/release`. */
  release(params: unknown): Record<string, never> {
    const entry = this.requireEntry(params, 'terminal/release')
    entry.released = true
    this.clearThrottleTimer(entry)
    this.terminals.delete(entry.terminalId)

    if (!entry.exited) {
      this.releasingTerminals.add(entry)
      this.sendKillWithGrace(entry)
      const fallbackStatus: AcpTerminalExitStatus = entry.pendingExitStatus ?? {
        exitCode: null,
        signal: 'SIGTERM',
      }
      entry.exitStatus = fallbackStatus
      entry.exited = true
      entry.exitedAtMs = this.now()
      this.resolveExitWaiters(entry, fallbackStatus)
    } else {
      this.clearSigkillTimer(entry)
      this.releasingTerminals.delete(entry)
    }
    return {}
  }

  /** Kill all active child processes, clear all timers, and reject pending waiters. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const disposeErr = new JsonRpcError(-32099, 'ACP terminal manager disposed')

    for (const entry of this.terminals.values()) {
      entry.released = true
      this.clearThrottleTimer(entry)
      this.clearSigkillTimer(entry)
      if (!entry.exited) {
        entry.exited = true
        entry.exitedAtMs = this.now()
        try {
          entry.child.kill('SIGTERM')
        } catch {
          // Ignore already-exited child.
        }
        try {
          entry.child.kill('SIGKILL')
        } catch {
          // Ignore already-exited child.
        }
      }
      while (entry.exitWaiters.length > 0) {
        const waiter = entry.exitWaiters.shift()!
        waiter.reject(disposeErr)
      }
    }
    this.terminals.clear()

    for (const entry of this.releasingTerminals) {
      this.clearThrottleTimer(entry)
      this.clearSigkillTimer(entry)
      try {
        entry.child.kill('SIGKILL')
      } catch {
        // Ignore already-exited child.
      }
    }
    this.releasingTerminals.clear()
  }

  private requireEntry(params: unknown, method: string): ManagedTerminalEntry {
    if (this.disposed) {
      throw new JsonRpcError(-32099, 'ACP terminal manager is disposed')
    }
    if (!isRec(params) || typeof params.terminalId !== 'string' || !params.terminalId.trim()) {
      throw new JsonRpcError(-32602, `${method} requires a non-empty terminalId`)
    }
    const terminalId = params.terminalId.trim()
    const entry = this.terminals.get(terminalId)
    if (!entry) {
      throw new JsonRpcError(-32002, `Unknown ACP terminalId: ${terminalId}`)
    }
    const reqSessionId =
      typeof params.sessionId === 'string' && params.sessionId.trim().length > 0
        ? params.sessionId.trim()
        : undefined
    if (entry.sessionId && reqSessionId && entry.sessionId !== reqSessionId) {
      throw new JsonRpcError(-32002, `ACP terminalId "${terminalId}" does not belong to session`)
    }
    return entry
  }

  private appendOutput(entry: ManagedTerminalEntry, rawText: string, suppressEmit = false): void {
    if (rawText.length === 0) return
    const text = sanitizeTerminalChunk(rawText)
    if (text.length === 0) return
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes === 0) return

    if (bytes >= entry.byteLimit) {
      const trimmed = trimFrontToUtf8Bytes(text, entry.byteLimit)
      entry.chunks.length = 0
      if (trimmed.length > 0) {
        const trimmedBytes = Buffer.byteLength(trimmed, 'utf8')
        entry.chunks.push({ text: trimmed, bytes: trimmedBytes })
        entry.totalBytes = trimmedBytes
      } else {
        entry.totalBytes = 0
      }
      if (bytes > entry.byteLimit) {
        entry.truncated = true
      }
    } else {
      entry.chunks.push({ text, bytes })
      entry.totalBytes += bytes

      while (entry.totalBytes > entry.byteLimit && entry.chunks.length > 0) {
        entry.truncated = true
        const excess = entry.totalBytes - entry.byteLimit
        const head = entry.chunks[0]!
        if (head.bytes <= excess) {
          entry.chunks.shift()
          entry.totalBytes -= head.bytes
        } else {
          const keepBytes = head.bytes - excess
          const trimmed = trimFrontToUtf8Bytes(head.text, keepBytes)
          if (trimmed.length === 0) {
            entry.chunks.shift()
            entry.totalBytes -= head.bytes
          } else {
            const newBytes = Buffer.byteLength(trimmed, 'utf8')
            entry.totalBytes -= head.bytes - newBytes
            head.text = trimmed
            head.bytes = newBytes
          }
        }
      }
    }

    if (!suppressEmit) {
      this.scheduleOutputEmit(entry)
    }
  }

  private readOutput(entry: ManagedTerminalEntry): string {
    if (entry.chunks.length === 0) return ''
    if (entry.chunks.length === 1) return entry.chunks[0]!.text
    return entry.chunks.map((c) => c.text).join('')
  }

  private scheduleOutputEmit(entry: ManagedTerminalEntry): void {
    if (!this.onTerminalOutput || entry.released || this.disposed) return
    if (this.outputThrottleMs <= 0) {
      this.emitOutputNow(entry)
      return
    }
    const nowMs = this.now()
    if (
      entry.lastEmitAtMs === undefined ||
      nowMs - entry.lastEmitAtMs >= this.outputThrottleMs
    ) {
      this.clearThrottleTimer(entry)
      this.emitOutputNow(entry)
      return
    }
    entry.dirty = true
    if (entry.throttleTimer !== undefined) return
    const waitMs = Math.max(1, this.outputThrottleMs - (nowMs - entry.lastEmitAtMs))
    entry.throttleTimer = this.setTimeoutFn(() => {
      entry.throttleTimer = undefined
      if (!entry.dirty || entry.released || this.disposed) return
      this.emitOutputNow(entry)
    }, waitMs)
    maybeUnrefTimer(entry.throttleTimer)
  }

  private emitOutputNow(entry: ManagedTerminalEntry): void {
    if (!this.onTerminalOutput || entry.released || this.disposed) return
    entry.dirty = false
    entry.lastEmitAtMs = this.now()
    const update: AcpTerminalOutputUpdate = {
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      terminalId: entry.terminalId,
      output: this.readOutput(entry),
      truncated: entry.truncated,
      ...(entry.exitStatus !== undefined ? { exitStatus: entry.exitStatus } : {}),
    }
    try {
      this.onTerminalOutput(update)
    } catch {
      // Never allow subscriber errors to disrupt terminal management.
    }
  }

  private maybeFinalizeAfterExit(entry: ManagedTerminalEntry): void {
    if (entry.exited || !entry.pendingExitStatus) return
    if (entry.stdoutEnded && entry.stderrEnded) {
      this.finalizeEntry(entry, entry.pendingExitStatus)
    }
  }

  private finalizeEntry(entry: ManagedTerminalEntry, status: AcpTerminalExitStatus): void {
    if (entry.exited) return
    entry.exited = true
    entry.exitStatus = status
    entry.exitedAtMs = this.now()
    this.clearThrottleTimer(entry)
    this.clearSigkillTimer(entry)
    this.resolveExitWaiters(entry, status)
    if (!entry.released && !this.disposed) {
      this.emitOutputNow(entry)
      this.pruneExitedTerminals()
    }
  }

  private resolveExitWaiters(entry: ManagedTerminalEntry, status: AcpTerminalExitStatus): void {
    while (entry.exitWaiters.length > 0) {
      const waiter = entry.exitWaiters.shift()!
      waiter.resolve({ ...status })
    }
  }

  private sendKillWithGrace(entry: ManagedTerminalEntry): void {
    try {
      entry.child.kill('SIGTERM')
    } catch {
      // Ignore already-exited child.
    }
    if (entry.sigkillTimer !== undefined) return
    entry.sigkillTimer = this.setTimeoutFn(() => {
      entry.sigkillTimer = undefined
      this.releasingTerminals.delete(entry)
      if (entry.exited && !entry.released) return
      try {
        entry.child.kill('SIGKILL')
      } catch {
        // Ignore already-exited child.
      }
    }, this.sigkillGraceMs)
    maybeUnrefTimer(entry.sigkillTimer)
  }

  private clearThrottleTimer(entry: ManagedTerminalEntry): void {
    if (entry.throttleTimer !== undefined) {
      this.clearTimeoutFn(entry.throttleTimer)
      entry.throttleTimer = undefined
    }
  }

  private clearSigkillTimer(entry: ManagedTerminalEntry): void {
    if (entry.sigkillTimer !== undefined) {
      this.clearTimeoutFn(entry.sigkillTimer)
      entry.sigkillTimer = undefined
    }
  }

  private pruneExitedTerminals(): void {
    const exitedEntries: ManagedTerminalEntry[] = []
    for (const entry of this.terminals.values()) {
      if (entry.exited) exitedEntries.push(entry)
    }
    if (exitedEntries.length <= MAX_RETAINED_EXITED_TERMINALS) return
    exitedEntries.sort((a, b) => (a.exitedAtMs ?? 0) - (b.exitedAtMs ?? 0))
    const toRemove = exitedEntries.length - MAX_RETAINED_EXITED_TERMINALS
    for (let i = 0; i < toRemove; i += 1) {
      const victim = exitedEntries[i]!
      this.clearThrottleTimer(victim)
      this.clearSigkillTimer(victim)
      this.terminals.delete(victim.terminalId)
    }
  }
}
