import { createHash } from 'node:crypto'

export const MAX_SESSION_EVENTS_WAIT_MS = 25_000
export const DEFAULT_SESSION_EVENT_COALESCE_MS = 40

export interface SessionMetaVersionInput {
  readonly state?: string
  readonly archived?: boolean
  readonly model?: string
  readonly effort?: string
  readonly permissionMode?: string
  readonly title?: string
  readonly configOptions?: ReadonlyArray<{
    readonly id: string
    readonly currentValue?: string | boolean
    readonly defaultValue?: string | boolean
    readonly name?: string
    readonly category?: string
    readonly type?: string
    readonly options?: ReadonlyArray<{ readonly value: string; readonly name?: string }>
  }>
  readonly availableCommands?: ReadonlyArray<{
    readonly name: string
    readonly description?: string
    readonly inputHint?: string
    readonly input?: { readonly hint?: string }
    readonly source?: string
    readonly executionKind?: string
  }>
  readonly plan?: {
    readonly planId?: string
    readonly title?: string
    readonly updatedAtMs?: number
    readonly entries?: ReadonlyArray<{
      readonly id?: string
      readonly content: string
      readonly status?: string
      readonly priority?: string
    }>
  } | null
  readonly pendingQuestions?: ReadonlyArray<{
    readonly requestId: string
    readonly mode?: string
    readonly title?: string
    readonly url?: string
    readonly awaitingExternal?: boolean
  }>
  readonly turnTelemetry?: {
    readonly tokPerSec?: number
    readonly ttftMs?: number
    readonly llmMs?: number
    readonly toolMs?: number
    readonly totalMs?: number
    readonly thinkingMs?: number
    readonly outputTokens?: number
  }
  readonly quotaRevision?: number
  readonly quotaSourceKey?: string
  readonly quotaStatus?: string
  readonly quotaFetchedAt?: number
  readonly quotaCapturedAtMs?: number
  readonly engineTierId?: string
  readonly engineQuotaCooldownUntilMs?: number
  readonly engineQuotaCapturedAtMs?: number
  readonly subagentChildren?: ReadonlyArray<{
    readonly id: string
    readonly mode?: string
    readonly label?: string
    readonly name?: string
    readonly state?: string
  }>
  readonly subagentLabel?: string
  readonly subagentName?: string
  readonly subagentCanCancel?: boolean
  readonly pendingPermissionIds?: readonly string[]
  readonly provider?: string
  readonly queuedCount?: number
  readonly queuedMessageIds?: readonly string[]
  readonly latestCursorId?: string
  readonly historyRevision?: number
  readonly artifacts?: ReadonlyArray<{
    readonly id: string
    readonly revision: string
  }>
}

/**
 * Compute a lightweight deterministic 16-hex-char fingerprint over session
 * metadata so long-poll callers passing `includeMeta=0&metaVersion=<ver>` only
 * re-receive bulky static metadata when any covered field changes.
 */
export function computeSessionMetaVersion(input: SessionMetaVersionInput): string {
  const canonicalPlan =
    input.plan === null
      ? null
      : input.plan === undefined
        ? ''
        : [
            input.plan.planId ?? '',
            input.plan.title ?? '',
            input.plan.updatedAtMs ?? 0,
            (input.plan.entries ?? []).map((entry) => [
              entry.id ?? '',
              entry.content,
              entry.status ?? '',
              entry.priority ?? '',
            ]),
          ]
  const canonicalPendingQuestions = (input.pendingQuestions ?? [])
    .map((q) => [
      q.requestId,
      q.mode ?? '',
      q.title ?? '',
      q.url ?? '',
      q.awaitingExternal === undefined ? '' : q.awaitingExternal ? 1 : 0,
    ])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const canonicalTurnTelemetry = input.turnTelemetry
    ? [
        input.turnTelemetry.tokPerSec ?? '',
        input.turnTelemetry.ttftMs ?? '',
        input.turnTelemetry.llmMs ?? '',
        input.turnTelemetry.toolMs ?? '',
        input.turnTelemetry.totalMs ?? '',
        input.turnTelemetry.thinkingMs ?? '',
        input.turnTelemetry.outputTokens ?? '',
      ]
    : ''
  const canonical = [
    input.state ?? '',
    input.archived ? 1 : 0,
    input.model ?? '',
    input.effort ?? '',
    input.permissionMode ?? '',
    input.title ?? '',
    (input.configOptions ?? []).map((opt) => [
      opt.id,
      opt.currentValue ?? '',
      opt.defaultValue ?? '',
      opt.name ?? '',
      opt.category ?? '',
      opt.type ?? '',
      (opt.options ?? []).map((c) => [c.value, c.name ?? '']),
    ]),
    (input.availableCommands ?? []).map((cmd) => [
      cmd.name,
      cmd.description ?? '',
      cmd.inputHint ?? cmd.input?.hint ?? '',
      cmd.source ?? '',
      cmd.executionKind ?? '',
    ]),
    canonicalPlan,
    canonicalPendingQuestions,
    canonicalTurnTelemetry,
    input.quotaRevision ?? 0,
    input.quotaSourceKey ?? '',
    input.quotaStatus ?? '',
    input.quotaFetchedAt ?? 0,
    input.quotaCapturedAtMs ?? 0,
    input.engineTierId ?? '',
    input.engineQuotaCooldownUntilMs ?? 0,
    input.engineQuotaCapturedAtMs ?? 0,
    (input.subagentChildren ?? []).map((child) => [
      child.id,
      child.mode ?? '',
      child.label ?? '',
      child.name ?? '',
      child.state ?? '',
    ]),
    input.subagentLabel ?? '',
    input.subagentName ?? '',
    input.subagentCanCancel === undefined ? '' : input.subagentCanCancel ? 1 : 0,
    input.pendingPermissionIds ? [...input.pendingPermissionIds].sort() : [],
    input.provider ?? '',
    input.queuedCount ?? 0,
    input.queuedMessageIds ?? [],
    input.latestCursorId ?? '',
    input.historyRevision ?? 0,
    (input.artifacts ?? []).map((art) => `${art.id}@${art.revision}`).sort(),
  ]
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16)
}

export type SessionEventWaitResult = 'notified' | 'timeout' | 'aborted'

export interface SessionEventBusTimerHandle {
  unref?: () => void
}

export interface SessionEventBusOptions {
  /** Default micro-batch coalesce window in ms before waking waiters (default: `40`). */
  readonly defaultCoalesceMs?: number
  /** Injectable timer scheduler for deterministic unit testing. */
  readonly setTimeout?: (fn: () => void, ms: number) => unknown
  /** Injectable timer canceller paired with `setTimeout`. */
  readonly clearTimeout?: (handle: unknown) => void
}

export interface WaitForSessionChangeOptions {
  /** Maximum wait window in ms (values `<= 0` resolve `'timeout'` immediately). */
  readonly waitMs: number
  /** Optional per-waiter coalesce window in ms (defaults to bus `defaultCoalesceMs`). */
  readonly coalesceMs?: number
  /** Optional abort signal to wake immediately with `'aborted'` on disconnect/cancellation. */
  readonly signal?: AbortSignal
}

interface WaiterEntry {
  readonly coalesceMs: number
  readonly settle: (result: SessionEventWaitResult) => void
}

/** Clamp a requested long-poll wait window to `[0, MAX_SESSION_EVENTS_WAIT_MS]`. */
export function clampSessionEventsWaitMs(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 0
  }
  return Math.min(MAX_SESSION_EVENTS_WAIT_MS, Math.floor(raw))
}

function normalizeCoalesceMs(raw: number | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return fallback
  }
  return Math.floor(raw)
}

function unrefTimer(handle: unknown): void {
  if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
    const fn = (handle as SessionEventBusTimerHandle).unref
    if (typeof fn === 'function') fn.call(handle)
  }
}

/**
 * Shared in-process pub/sub wakeup bus for session event long-polling.
 *
 * Rapid bursts of notifications (e.g. streaming token deltas) are micro-batched
 * over a short coalesce window (`coalesceMs`, default 40ms) starting at the
 * first notification so waiters wake once with a compact delta batch instead of
 * one HTTP round-trip per token.
 */
export class SessionEventBus {
  private readonly defaultCoalesceMs: number
  private readonly scheduleTimeout: (fn: () => void, ms: number) => unknown
  private readonly cancelTimeout: (handle: unknown) => void
  private readonly waiters = new Map<string, Set<WaiterEntry>>()
  private readonly coalesceTimers = new Map<string, unknown>()
  private readonly listeners = new Set<(sessionId: string) => void>()
  private disposed = false

  constructor(options: SessionEventBusOptions = {}) {
    this.defaultCoalesceMs = normalizeCoalesceMs(
      options.defaultCoalesceMs,
      DEFAULT_SESSION_EVENT_COALESCE_MS,
    )
    this.scheduleTimeout =
      options.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms))
    this.cancelTimeout =
      options.clearTimeout ??
      ((handle: unknown) => {
        globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)
      })
  }

  /**
   * Subscribe to raw `notify(sessionId)` signals without coalescing delay.
   * Listener exceptions are isolated so long-poll waiters are never affected.
   */
  subscribe(listener: (sessionId: string) => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    let removed = false
    return () => {
      if (removed) return
      removed = true
      this.listeners.delete(listener)
    }
  }

  /** Signal that `sessionId` has new events or metadata changes. */
  notify(sessionId: string): void {
    if (this.disposed) return
    const key = sessionId.trim()
    if (!key) return
    if (this.listeners.size > 0) {
      for (const listener of [...this.listeners]) {
        try {
          listener(key)
        } catch {
          // Isolate listener failures from long-poll waiters and other subscribers.
        }
      }
    }
    const set = this.waiters.get(key)
    if (!set || set.size === 0) return

    let effectiveCoalesceMs = this.defaultCoalesceMs
    for (const entry of set) {
      if (entry.coalesceMs < effectiveCoalesceMs) {
        effectiveCoalesceMs = entry.coalesceMs
      }
    }

    if (effectiveCoalesceMs <= 0) {
      this.flushSession(key, 'notified')
      return
    }

    // First notification starts the short coalesce window; subsequent bursts
    // within the same window piggyback on the scheduled flush without starvation.
    if (this.coalesceTimers.has(key)) {
      return
    }

    const timer = this.scheduleTimeout(() => {
      this.coalesceTimers.delete(key)
      this.flushSession(key, 'notified')
    }, effectiveCoalesceMs)
    unrefTimer(timer)
    this.coalesceTimers.set(key, timer)
  }

  /** Wait for a change notification on `sessionId`, up to `waitMs`, or until `signal` aborts. */
  waitForChange(
    sessionId: string,
    opts: WaitForSessionChangeOptions,
  ): Promise<SessionEventWaitResult> {
    if (this.disposed || opts.signal?.aborted) {
      return Promise.resolve('aborted')
    }
    const key = sessionId.trim()
    const waitMs =
      typeof opts.waitMs === 'number' && Number.isFinite(opts.waitMs)
        ? Math.floor(opts.waitMs)
        : 0
    if (!key || waitMs <= 0) {
      return Promise.resolve('timeout')
    }
    const coalesceMs = normalizeCoalesceMs(opts.coalesceMs, this.defaultCoalesceMs)

    return new Promise<SessionEventWaitResult>((resolve) => {
      let settled = false
      let waitTimer: unknown = null
      let entry!: WaiterEntry

      const cleanup = (): void => {
        if (waitTimer !== null) {
          const t = waitTimer
          waitTimer = null
          this.cancelTimeout(t)
        }
        if (opts.signal && onAbort) {
          opts.signal.removeEventListener('abort', onAbort)
        }
        const set = this.waiters.get(key)
        if (set) {
          set.delete(entry)
          if (set.size === 0) {
            this.waiters.delete(key)
            this.clearCoalesceTimer(key)
          }
        }
      }

      const settle = (result: SessionEventWaitResult): void => {
        if (settled) return
        settled = true
        try {
          cleanup()
        } finally {
          resolve(result)
        }
      }

      const onAbort = opts.signal ? (): void => settle('aborted') : undefined
      entry = { coalesceMs, settle }

      let set = this.waiters.get(key)
      if (!set) {
        set = new Set<WaiterEntry>()
        this.waiters.set(key, set)
      }
      set.add(entry)

      if (opts.signal && onAbort) {
        opts.signal.addEventListener('abort', onAbort, { once: true })
        if (opts.signal.aborted) {
          settle('aborted')
          return
        }
      }

      waitTimer = this.scheduleTimeout(() => {
        waitTimer = null
        settle('timeout')
      }, waitMs)
      unrefTimer(waitTimer)
    })
  }

  /** Number of currently pending waiters (optionally scoped to one `sessionId`). */
  pendingWaiterCount(sessionId?: string): number {
    if (sessionId !== undefined) {
      return this.waiters.get(sessionId.trim())?.size ?? 0
    }
    let total = 0
    for (const set of this.waiters.values()) {
      total += set.size
    }
    return total
  }

  /** Number of active micro-batch coalesce timers. */
  pendingCoalesceTimerCount(): number {
    return this.coalesceTimers.size
  }

  /** Abort all active waiters and clear all internal timers, listeners, and maps. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.listeners.clear()

    for (const timer of this.coalesceTimers.values()) {
      this.cancelTimeout(timer)
    }
    this.coalesceTimers.clear()

    const allWaiters: WaiterEntry[] = []
    for (const set of this.waiters.values()) {
      for (const entry of set) {
        allWaiters.push(entry)
      }
    }
    this.waiters.clear()

    for (const entry of allWaiters) {
      entry.settle('aborted')
    }
  }

  private clearCoalesceTimer(key: string): void {
    const timer = this.coalesceTimers.get(key)
    if (timer !== undefined) {
      this.coalesceTimers.delete(key)
      this.cancelTimeout(timer)
    }
  }

  private flushSession(key: string, result: SessionEventWaitResult): void {
    this.clearCoalesceTimer(key)
    const set = this.waiters.get(key)
    if (!set || set.size === 0) return
    const entries = [...set]
    this.waiters.delete(key)
    for (const entry of entries) {
      entry.settle(result)
    }
  }
}
