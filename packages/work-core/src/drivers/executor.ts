import { type ChildProcess, spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { buildCardForWork, buildGlassBoxCard } from '../attention/cards.ts'
import type { WorkRepo } from '../ledger/repo.ts'
import type {
  ExecutorEvent,
  ExecutorMessage,
  ExecutorPort,
  ExecutorRunHandle,
  ExecutorStartRequest,
} from '../ports/index.ts'
import {
  type CardId,
  type Clock,
  createSystemClock,
  type GlassBoxCard,
  type ModelTier,
  type OutboxItem,
  type RunId,
  WorkKernelError,
} from '../types.ts'

// ============================================================================
// 1. MockExecutorDriver (Deterministic In-Memory Test Reference Driver)
// ============================================================================

export interface MockExecutorDriverOptions {
  readonly id?: string
  readonly clock?: Clock
  readonly isHuman?: boolean
  readonly supportsStreaming?: boolean
  readonly supportsMcp?: boolean
  readonly supportedTiers?: readonly ModelTier[]
  readonly autoAckInputs?: boolean
  readonly onStart?: (req: ExecutorStartRequest, handle: ExecutorRunHandle) => void | Promise<void>
  readonly onDeliver?: (handle: ExecutorRunHandle, msg: ExecutorMessage) => void | Promise<void>
  readonly onStop?: (
    handle: ExecutorRunHandle,
    reason: 'completed' | 'rotate' | 'park' | 'abort',
  ) => void | Promise<void>
}

interface MockRunRecord {
  readonly req: ExecutorStartRequest
  readonly handle: ExecutorRunHandle
  stopped: boolean
  stopReason?: 'completed' | 'rotate' | 'park' | 'abort'
}

export class MockExecutorDriver implements ExecutorPort {
  readonly id: string
  readonly capabilities: ExecutorPort['capabilities']
  readonly startedRequests: ExecutorStartRequest[] = []
  readonly deliveredMessages: Array<{
    readonly handle: ExecutorRunHandle
    readonly msg: ExecutorMessage
  }> = []
  readonly stoppedRuns: Array<{
    readonly handle: ExecutorRunHandle
    readonly reason: 'completed' | 'rotate' | 'park' | 'abort'
  }> = []

  private readonly clock: Clock
  private readonly autoAckInputs: boolean
  private readonly onStartHook: MockExecutorDriverOptions['onStart']
  private readonly onDeliverHook: MockExecutorDriverOptions['onDeliver']
  private readonly onStopHook: MockExecutorDriverOptions['onStop']
  private readonly runs = new Map<RunId, MockRunRecord>()
  private seq = 0

  constructor(opts: MockExecutorDriverOptions = {}) {
    this.id = opts.id ?? 'mock'
    this.clock = opts.clock ?? createSystemClock()
    this.autoAckInputs = opts.autoAckInputs ?? false
    this.onStartHook = opts.onStart
    this.onDeliverHook = opts.onDeliver
    this.onStopHook = opts.onStop
    this.capabilities = {
      isHuman: opts.isHuman ?? false,
      supportsStreaming: opts.supportsStreaming ?? true,
      supportsMcp: opts.supportsMcp ?? true,
      supportedTiers: opts.supportedTiers ?? ['cheap_fast', 'standard', 'strong_reasoning'],
    }
  }

  async start(req: ExecutorStartRequest): Promise<ExecutorRunHandle> {
    this.seq += 1
    const handle: ExecutorRunHandle = {
      runId: req.runId,
      executorId: this.id,
      nativeHandle: `mock:${this.id}:${this.seq}`,
    }
    this.startedRequests.push(req)
    this.runs.set(req.runId, { req, handle, stopped: false })
    await req.onEvent({ type: 'started', runId: req.runId, ts: this.clock.nowIso() })
    if (this.autoAckInputs && req.initialInput !== undefined) {
      await req.onEvent({
        type: 'input_ack',
        runId: req.runId,
        seq: 1,
        ts: this.clock.nowIso(),
      })
    }
    if (this.onStartHook) {
      await this.onStartHook(req, handle)
    }
    return handle
  }

  async deliver(handle: ExecutorRunHandle, msg: ExecutorMessage): Promise<void> {
    const rec = this.runs.get(handle.runId)
    if (!rec || rec.stopped) {
      throw new WorkKernelError(
        'ERR_EXECUTOR_FAILED',
        `MockExecutorDriver(${this.id}) cannot deliver to inactive run ${handle.runId}`,
      )
    }
    this.deliveredMessages.push({ handle, msg })
    if (this.autoAckInputs) {
      await rec.req.onEvent({
        type: 'input_ack',
        runId: handle.runId,
        seq: msg.seq,
        ts: this.clock.nowIso(),
      })
    }
    if (this.onDeliverHook) {
      await this.onDeliverHook(handle, msg)
    }
  }

  async stop(
    handle: ExecutorRunHandle,
    reason: 'completed' | 'rotate' | 'park' | 'abort',
  ): Promise<void> {
    const rec = this.runs.get(handle.runId)
    if (rec && !rec.stopped) {
      rec.stopped = true
      rec.stopReason = reason
    }
    this.stoppedRuns.push({ handle, reason })
    if (this.onStopHook) {
      await this.onStopHook(handle, reason)
    }
  }

  async emitEvent(runId: RunId, event: ExecutorEvent): Promise<void> {
    const rec = this.runs.get(runId)
    if (!rec) {
      throw new WorkKernelError('ERR_NOT_FOUND', `No mock run tracked for ${runId}`)
    }
    await rec.req.onEvent(event)
  }

  async emitWatermark(runId: RunId, ratio: number, tokensUsed?: number, tokensLimit?: number): Promise<void> {
    await this.emitEvent(runId, {
      type: 'watermark',
      runId,
      ratio,
      tokensUsed,
      tokensLimit,
      ts: this.clock.nowIso(),
    })
  }

  async emitInputAck(runId: RunId, seq: number): Promise<void> {
    await this.emitEvent(runId, {
      type: 'input_ack',
      runId,
      seq,
      ts: this.clock.nowIso(),
    })
  }

  async emitCompleted(runId: RunId, summary: string): Promise<void> {
    const rec = this.runs.get(runId)
    if (rec) rec.stopped = true
    await this.emitEvent(runId, {
      type: 'completed',
      runId,
      summary,
      ts: this.clock.nowIso(),
    })
  }

  async emitFailed(
    runId: RunId,
    errorCode: string,
    message: string,
    retryable = false,
  ): Promise<void> {
    const rec = this.runs.get(runId)
    if (rec) rec.stopped = true
    await this.emitEvent(runId, {
      type: 'failed',
      runId,
      errorCode,
      message,
      retryable,
      ts: this.clock.nowIso(),
    })
  }

  getStartRequest(runId: RunId): ExecutorStartRequest | undefined {
    return this.runs.get(runId)?.req
  }

  getDeliveredForRun(runId: RunId): readonly ExecutorMessage[] {
    return this.deliveredMessages.filter((d) => d.handle.runId === runId).map((d) => d.msg)
  }

  isActive(runId: RunId): boolean {
    const rec = this.runs.get(runId)
    return rec !== undefined && !rec.stopped
  }
}

// ============================================================================
// 2. ShellExecutorDriver (Zero Shell Injection + 5s Auto-Detach + Bounded I/O)
// ============================================================================

export interface ShellCommandSpec {
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

export interface ShellExecutorDriverOptions {
  readonly id?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly resolveCommand?: (req: ExecutorStartRequest) => ShellCommandSpec
  readonly detachAfterMs?: number
  readonly maxOutputBytes?: number
  readonly killGraceMs?: number
  readonly maxTracked?: number
  readonly clock?: Clock
  readonly spawnFn?: typeof spawn
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  readonly clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

export interface ShellExecutionState {
  readonly runId: RunId
  readonly pid: number | undefined
  readonly detached: boolean
  readonly running: boolean
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
}

interface BoundedCapture {
  readonly chunks: Buffer[]
  bytes: number
  truncated: boolean
}

function trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
  const len = buf.byteLength
  if (len === 0) return buf

  let i = len - 1
  let contCount = 0
  while (i >= 0 && contCount < 4 && (buf[i]! & 0xc0) === 0x80) {
    i -= 1
    contCount += 1
  }

  if (i < 0 || contCount > 3) return buf

  const lead = buf[i]!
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

  const actualLen = len - i
  if (actualLen < expectedLen) {
    return buf.subarray(0, i)
  }
  return buf
}

function appendBounded(cap: BoundedCapture, chunk: Buffer, maxBytes: number): void {
  if (cap.truncated || cap.bytes >= maxBytes) {
    cap.truncated = true
    return
  }
  const remaining = maxBytes - cap.bytes
  if (chunk.byteLength <= remaining) {
    cap.chunks.push(chunk)
    cap.bytes += chunk.byteLength
  } else {
    const combined = Buffer.concat(
      [...cap.chunks, chunk.subarray(0, remaining)],
      cap.bytes + remaining,
    )
    const safeBuf = trimIncompleteTrailingUtf8(combined)
    cap.chunks.length = 0
    if (safeBuf.byteLength > 0) {
      cap.chunks.push(safeBuf)
    }
    cap.bytes = safeBuf.byteLength
    cap.truncated = true
  }
}

function decodeBoundedCapture(cap: BoundedCapture): string {
  if (cap.chunks.length === 0) return ''
  const buf = cap.chunks.length === 1 ? cap.chunks[0]! : Buffer.concat(cap.chunks, cap.bytes)
  return (cap.truncated ? trimIncompleteTrailingUtf8(buf) : buf).toString('utf8')
}

function validateShellSpec(spec: ShellCommandSpec): {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string | undefined
  readonly env: NodeJS.ProcessEnv | undefined
} {
  if (typeof spec.command !== 'string' || spec.command.trim().length === 0) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      'ShellExecutorDriver requires a non-empty command string',
    )
  }
  if (spec.command.includes('\0')) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      'ShellExecutorDriver rejects NUL bytes in command',
    )
  }

  const args = spec.args ?? []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new WorkKernelError(
        'ERR_INVALID_INPUT',
        `ShellExecutorDriver rejects invalid or NUL-containing arg at index ${i}`,
      )
    }
  }

  let cwd = spec.cwd
  if (cwd !== undefined) {
    if (typeof cwd !== 'string' || cwd.length === 0 || cwd.includes('\0')) {
      throw new WorkKernelError('ERR_WORKSPACE_INVALID', `Invalid shell cwd: "${String(cwd)}"`)
    }
    let st
    try {
      st = statSync(cwd)
    } catch {
      throw new WorkKernelError(
        'ERR_WORKSPACE_INVALID',
        `ShellExecutorDriver cwd does not exist: "${cwd}"`,
      )
    }
    if (!st.isDirectory()) {
      throw new WorkKernelError(
        'ERR_WORKSPACE_INVALID',
        `ShellExecutorDriver cwd is not a directory: "${cwd}"`,
      )
    }
  }

  const env = spec.env ? ({ ...process.env, ...spec.env } as NodeJS.ProcessEnv) : undefined
  return { command: spec.command, args, cwd, env }
}

interface TrackedShellProcess {
  readonly runId: RunId
  readonly child: ChildProcess
  readonly req: ExecutorStartRequest
  readonly stdout: BoundedCapture
  readonly stderr: BoundedCapture
  readonly donePromise: Promise<void>
  detached: boolean
  running: boolean
  stoppedByCaller: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
}

export class ShellExecutorDriver implements ExecutorPort {
  readonly id: string
  readonly capabilities: ExecutorPort['capabilities']
  private readonly defaultCommand: string | undefined
  private readonly defaultArgs: readonly string[] | undefined
  private readonly defaultCwd: string | undefined
  private readonly defaultEnv: Readonly<Record<string, string | undefined>> | undefined
  private readonly resolveCommandFn: ShellExecutorDriverOptions['resolveCommand']
  private readonly detachAfterMs: number
  private readonly maxOutputBytes: number
  private readonly killGraceMs: number
  private readonly maxTracked: number
  private readonly clock: Clock
  private readonly spawnFn: typeof spawn
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void
  private readonly tracked = new Map<RunId, TrackedShellProcess>()

  constructor(opts: ShellExecutorDriverOptions = {}) {
    this.id = opts.id ?? 'shell'
    this.defaultCommand = opts.command
    this.defaultArgs = opts.args
    this.defaultCwd = opts.cwd
    this.defaultEnv = opts.env
    this.resolveCommandFn = opts.resolveCommand
    this.detachAfterMs = opts.detachAfterMs ?? 5_000
    this.maxOutputBytes = opts.maxOutputBytes ?? 65_536
    this.killGraceMs = opts.killGraceMs ?? 1_500
    this.maxTracked = Math.max(1, Math.trunc(opts.maxTracked ?? 128))
    this.clock = opts.clock ?? createSystemClock()
    this.spawnFn = opts.spawnFn ?? spawn
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t))
    this.capabilities = {
      isHuman: false,
      supportsStreaming: true,
      supportsMcp: false,
      supportedTiers: ['cheap_fast', 'standard'],
    }
  }

  private evictCompletedIfNeeded(): void {
    if (this.tracked.size <= this.maxTracked) return
    for (const [trackedRunId, entry] of this.tracked) {
      if (this.tracked.size <= this.maxTracked) break
      if (!entry.running) {
        this.tracked.delete(trackedRunId)
      }
    }
  }

  getTrackedCount(): number {
    return this.tracked.size
  }

  private resolveSpec(req: ExecutorStartRequest): ShellCommandSpec {
    if (this.resolveCommandFn) {
      return this.resolveCommandFn(req)
    }
    return {
      command: this.defaultCommand ?? '',
      args: this.defaultArgs ?? [],
      cwd: this.defaultCwd ?? (req.workspacePath ?? undefined),
      env: this.defaultEnv,
    }
  }

  async start(req: ExecutorStartRequest): Promise<ExecutorRunHandle> {
    const validated = validateShellSpec(this.resolveSpec(req))

    // STRICTLY shell: false — zero shell injection surface!
    const child = this.spawnFn(validated.command, [...validated.args], {
      cwd: validated.cwd,
      env: validated.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const stdout: BoundedCapture = { chunks: [], bytes: 0, truncated: false }
    const stderr: BoundedCapture = { chunks: [], bytes: 0, truncated: false }

    let resolveDone!: () => void
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve
    })

    const state: TrackedShellProcess = {
      runId: req.runId,
      child,
      req,
      stdout,
      stderr,
      donePromise,
      detached: false,
      running: true,
      stoppedByCaller: false,
      exitCode: null,
      signal: null,
    }
    this.tracked.set(req.runId, state)
    this.evictCompletedIfNeeded()

    child.stdin?.on('error', () => {
      // Prevent unhandled EPIPE if child exits before stdin write finishes
    })
    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      appendBounded(stdout, buf, this.maxOutputBytes)
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      appendBounded(stderr, buf, this.maxOutputBytes)
    })

    const emitSafe = (event: ExecutorEvent): void => {
      try {
        void Promise.resolve(req.onEvent(event)).catch(() => {
          // Swallow downstream event sink errors so child lifecycle never crashes
        })
      } catch {
        // Ignore synchronous sink errors
      }
    }

    emitSafe({ type: 'started', runId: req.runId, ts: this.clock.nowIso() })

    let settled = false
    const finalize = (
      code: number | null,
      signal: NodeJS.Signals | null,
      spawnError?: Error,
    ): void => {
      if (settled) return
      settled = true
      state.running = false
      state.exitCode = code
      state.signal = signal
      this.evictCompletedIfNeeded()
      resolveDone()

      if (state.stoppedByCaller) return

      const outStr = decodeBoundedCapture(stdout)
      const errStr = decodeBoundedCapture(stderr)
      if (outStr.length > 0 || errStr.length > 0) {
        emitSafe({
          type: 'output',
          runId: req.runId,
          text: outStr || errStr,
          structured: {
            stdout: outStr,
            stderr: errStr,
            stdoutTruncated: stdout.truncated,
            stderrTruncated: stderr.truncated,
          },
          ts: this.clock.nowIso(),
        })
      }

      if (spawnError) {
        emitSafe({
          type: 'failed',
          runId: req.runId,
          errorCode: 'ERR_EXECUTOR_FAILED',
          message: spawnError.message,
          retryable: false,
          ts: this.clock.nowIso(),
        })
        return
      }

      if (code === 0) {
        emitSafe({
          type: 'completed',
          runId: req.runId,
          summary: outStr.trim().slice(0, 240) || `Command '${validated.command}' exited with 0`,
          ts: this.clock.nowIso(),
        })
      } else {
        emitSafe({
          type: 'failed',
          runId: req.runId,
          errorCode: 'ERR_EXECUTOR_FAILED',
          message:
            errStr.trim().slice(0, 240) ||
            `Command '${validated.command}' exited with code=${String(code)} signal=${String(signal)}`,
          retryable: false,
          ts: this.clock.nowIso(),
        })
      }
    }

    child.once('error', (error) => {
      finalize(null, null, error)
    })
    child.once('close', (code, signal) => {
      finalize(code, signal)
    })

    // 5-second foreground-to-background auto-detach race (injectable for instant unit tests)
    await new Promise<void>((resolve) => {
      if (!state.running) {
        resolve()
        return
      }

      let resolved = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const finishWait = (): void => {
        if (resolved) return
        resolved = true
        if (timer !== undefined) {
          this.clearTimer(timer)
          timer = undefined
        }
        resolve()
      }

      void donePromise.then(finishWait)

      timer = this.setTimer(() => {
        if (state.running && !resolved) {
          state.detached = true
          emitSafe({
            type: 'output',
            runId: req.runId,
            text: `Process detached to background after ${this.detachAfterMs}ms (pid=${String(child.pid ?? 'unknown')})`,
            structured: { detached: true, pid: child.pid ?? null, detachAfterMs: this.detachAfterMs },
            ts: this.clock.nowIso(),
          })
          finishWait()
        }
      }, this.detachAfterMs)
      if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
        ;(timer as { unref: () => void }).unref()
      }
    })

    return {
      runId: req.runId,
      executorId: this.id,
      nativeHandle: `shell:${String(child.pid ?? 'nopid')}:${state.detached ? 'detached' : 'fg'}`,
    }
  }

  async deliver(handle: ExecutorRunHandle, msg: ExecutorMessage): Promise<void> {
    const state = this.tracked.get(handle.runId)
    if (!state || !state.running || !state.child.stdin || state.child.stdin.destroyed) {
      throw new WorkKernelError(
        'ERR_EXECUTOR_FAILED',
        `ShellExecutorDriver(${this.id}) cannot deliver stdin to inactive run ${handle.runId}`,
      )
    }
    await new Promise<void>((resolve, reject) => {
      state.child.stdin!.write(`${msg.text}\n`, 'utf8', (err) => {
        if (err) reject(err)
        else resolve()
      })
    })
    await state.req.onEvent({
      type: 'input_ack',
      runId: handle.runId,
      seq: msg.seq,
      ts: this.clock.nowIso(),
    })
  }

  async stop(
    handle: ExecutorRunHandle,
    _reason: 'completed' | 'rotate' | 'park' | 'abort',
  ): Promise<void> {
    const state = this.tracked.get(handle.runId)
    if (!state) return
    state.stoppedByCaller = true

    if (!state.running) return

    try {
      state.child.stdin?.end()
    } catch {
      // Ignore stdin close error
    }

    try {
      state.child.kill('SIGTERM')
    } catch {
      // Process may already have exited
    }

    await new Promise<void>((resolve) => {
      if (!state.running) {
        resolve()
        return
      }
      let resolved = false
      let killTimer: ReturnType<typeof setTimeout> | undefined
      let hardTimeout: ReturnType<typeof setTimeout> | undefined

      const cleanup = (): void => {
        if (resolved) return
        resolved = true
        if (killTimer !== undefined) this.clearTimer(killTimer)
        if (hardTimeout !== undefined) this.clearTimer(hardTimeout)
        resolve()
      }

      void state.donePromise.then(cleanup)

      killTimer = this.setTimer(() => {
        if (state.running) {
          try {
            state.child.kill('SIGKILL')
          } catch {
            // Already gone
          }
          try {
            state.child.stdout?.destroy()
          } catch {
            // Ignore pipe destroy error
          }
          try {
            state.child.stderr?.destroy()
          } catch {
            // Ignore pipe destroy error
          }
        }
      }, this.killGraceMs)
      if (killTimer && typeof (killTimer as { unref?: () => void }).unref === 'function') {
        ;(killTimer as { unref: () => void }).unref()
      }

      hardTimeout = this.setTimer(() => {
        if (state.running) {
          try {
            state.child.kill('SIGKILL')
          } catch {
            // Already gone
          }
          try {
            state.child.stdin?.destroy()
          } catch {
            // Ignore pipe destroy error
          }
          try {
            state.child.stdout?.destroy()
          } catch {
            // Ignore pipe destroy error
          }
          try {
            state.child.stderr?.destroy()
          } catch {
            // Ignore pipe destroy error
          }
          state.running = false
          this.evictCompletedIfNeeded()
        }
        cleanup()
      }, this.killGraceMs + 500)
      if (hardTimeout && typeof (hardTimeout as { unref?: () => void }).unref === 'function') {
        ;(hardTimeout as { unref: () => void }).unref()
      }
    })
  }

  getExecutionState(runId: RunId): ShellExecutionState | undefined {
    const state = this.tracked.get(runId)
    if (!state) return undefined
    return {
      runId: state.runId,
      pid: state.child.pid,
      detached: state.detached,
      running: state.running,
      exitCode: state.exitCode,
      signal: state.signal,
      stdout: decodeBoundedCapture(state.stdout),
      stderr: decodeBoundedCapture(state.stderr),
      stdoutTruncated: state.stdout.truncated,
      stderrTruncated: state.stderr.truncated,
    }
  }
}

// ============================================================================
// 3. HumanExecutorDriver (Graceful Park + GlassBoxCard Outbox + Resume)
// ============================================================================

export interface HumanExecutorDriverOptions {
  readonly id?: string
  readonly repo: WorkRepo
  readonly outboxTarget?: string
  readonly clock?: Clock
}

interface ParkedHumanRun {
  readonly req: ExecutorStartRequest
  readonly handle: ExecutorRunHandle
  readonly card: GlassBoxCard
  readonly outboxItem: OutboxItem
}

export class HumanExecutorDriver implements ExecutorPort {
  readonly id: string
  readonly capabilities: ExecutorPort['capabilities']
  private readonly repo: WorkRepo
  private readonly outboxTarget: string
  private readonly clock: Clock
  private readonly parked = new Map<RunId, ParkedHumanRun>()

  constructor(opts: HumanExecutorDriverOptions) {
    this.id = opts.id ?? 'human'
    this.repo = opts.repo
    this.outboxTarget = opts.outboxTarget ?? 'channel:human'
    this.clock = opts.clock ?? opts.repo.store.clock
    this.capabilities = {
      isHuman: true,
      supportsStreaming: false,
      supportsMcp: false,
      supportedTiers: ['strong_reasoning'],
    }
  }

  async start(req: ExecutorStartRequest): Promise<ExecutorRunHandle> {
    const handle: ExecutorRunHandle = {
      runId: req.runId,
      executorId: this.id,
      nativeHandle: `human:${req.runId}`,
    }

    const { card, outboxItem } = this.repo.store.transaction(() => {
      this.repo.updateRun(req.runId, {
        status: 'parked',
        summary: 'Parked awaiting human input',
      })

      const builtCard = req.workId
        ? buildCardForWork(this.repo, req.workId, { kind: 'decision' })
        : buildGlassBoxCard({
            cardId: this.repo.idGen.next('crd') as CardId,
            workId: 'wrk_unassigned' as GlassBoxCard['workId'],
            kind: 'decision',
            createdAt: this.clock.nowIso(),
            badge: 'HUMAN · ACTION',
            title: `Human input needed (${req.runId})`,
            deltaLine: req.bootContext.systemBrief.slice(0, 80),
            risk: 'medium',
            reversible: true,
            confidence: 0.5,
          })

      const event = this.repo.appendEvent({
        workId: req.workId,
        runId: req.runId,
        actor: `executor:${this.id}`,
        type: 'run.parked_for_human',
        payload: {
          runId: req.runId,
          cardId: builtCard.cardId,
          target: this.outboxTarget,
        },
      })

      const enqueued = this.repo.enqueueOutbox({
        eventSeq: event.seq,
        target: this.outboxTarget,
        payload: {
          kind: 'glass_box_card',
          runId: req.runId,
          card: builtCard,
        },
      })

      return { card: builtCard, outboxItem: enqueued }
    })

    this.parked.set(req.runId, { req, handle, card, outboxItem })
    await req.onEvent({ type: 'started', runId: req.runId, ts: this.clock.nowIso() })
    return handle
  }

  async deliver(handle: ExecutorRunHandle, msg: ExecutorMessage): Promise<void> {
    const entry = this.parked.get(handle.runId)
    if (!entry) {
      throw new WorkKernelError(
        'ERR_EXECUTOR_FAILED',
        `HumanExecutorDriver(${this.id}) has no parked run for ${handle.runId}`,
      )
    }

    this.repo.store.transaction(() => {
      this.repo.appendEvent({
        workId: entry.req.workId,
        runId: handle.runId,
        actor: msg.from,
        type: 'run.human_response',
        payload: {
          seq: msg.seq,
          text: msg.text,
          cardId: entry.card.cardId,
        },
      })
      this.repo.updateRun(handle.runId, {
        status: 'completed',
        summary: msg.text,
        endedAt: this.clock.nowIso(),
      })
    })

    this.parked.delete(handle.runId)
    const nowIso = this.clock.nowIso()
    await entry.req.onEvent({ type: 'input_ack', runId: handle.runId, seq: msg.seq, ts: nowIso })
    await entry.req.onEvent({ type: 'output', runId: handle.runId, text: msg.text, ts: nowIso })
    await entry.req.onEvent({ type: 'completed', runId: handle.runId, summary: msg.text, ts: nowIso })
  }

  async stop(
    handle: ExecutorRunHandle,
    reason: 'completed' | 'rotate' | 'park' | 'abort',
  ): Promise<void> {
    this.parked.delete(handle.runId)
    const run = this.repo.getRun(handle.runId)
    if (!run) return
    if (
      run.status === 'completed' ||
      run.status === 'failed' ||
      run.status === 'cancelled' ||
      run.status === 'rotated'
    ) {
      return
    }
    const nextStatus =
      reason === 'park'
        ? 'parked'
        : reason === 'rotate'
          ? 'rotated'
          : reason === 'completed'
            ? 'completed'
            : 'cancelled'
    this.repo.updateRun(handle.runId, {
      status: nextStatus,
      summary: `Stopped (${reason})`,
    })
  }

  getParkedRun(runId: RunId): { readonly card: GlassBoxCard; readonly outboxItem: OutboxItem } | undefined {
    const entry = this.parked.get(runId)
    if (!entry) return undefined
    return { card: entry.card, outboxItem: entry.outboxItem }
  }
}
