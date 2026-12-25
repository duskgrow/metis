import type {
  SidecarEventDto,
  SidecarEventsResponse,
  SidecarMessageDto,
  WorkId,
  WorkRecordDto,
  WorkRunId,
  WorkStreamEventDto,
  WorkStreamEventKind,
  WorkStreamResponse,
} from '@metis/protocol'

export const DEFAULT_WORK_EVENT_BUS_CAPACITY = 512
export const DEFAULT_SIDECAR_COALESCE_MS = 50
export const DEFAULT_SIDECAR_HUB_CAPACITY = 1024
export const MAX_STREAM_WAIT_MS = 30_000
export const MAX_STREAM_EVENTS_LIMIT = 200

export interface WorkHostEventBusOptions {
  readonly capacity?: number
  readonly nowIso?: () => string
}

export interface PublishWorkStreamEventInput {
  readonly kind: WorkStreamEventKind
  readonly ts?: string
  readonly workId?: WorkId | null
  readonly runId?: WorkRunId | null
  readonly sessionId?: string | null
  readonly projectKey?: string | null
  readonly work?: WorkRecordDto
  readonly payload?: Readonly<Record<string, unknown>>
}

export interface WaitWorkStreamEventsOptions {
  readonly afterSeq?: number
  readonly waitMs?: number
  readonly limit?: number
  readonly projectKey?: string
  readonly signal?: AbortSignal
}

interface PendingWaiter {
  readonly resolve: () => void
  readonly timer?: ReturnType<typeof setTimeout>
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
}

function clampLimit(limit: number | undefined, fallback = 100): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
    return fallback
  }
  return Math.min(Math.trunc(limit), MAX_STREAM_EVENTS_LIMIT)
}

function clampWaitMs(waitMs: number | undefined): number {
  if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs <= 0) {
    return 0
  }
  return Math.min(Math.trunc(waitMs), MAX_STREAM_WAIT_MS)
}

/**
 * Bounded 512-slot ring-buffer event bus dedicated strictly to low-frequency
 * Work OS ledger and decision events (`GET /api/metis/work/stream`).
 *
 * Isolation invariant: NEVER carries high-frequency Sidecar Ask token deltas
 * (those live exclusively in `SidecarStreamHub`).
 */
export class WorkHostEventBus {
  readonly capacity: number
  private readonly nowIso: () => string
  private readonly buffer: WorkStreamEventDto[] = []
  private readonly listeners = new Set<(event: WorkStreamEventDto) => void>()
  private readonly waiters = new Set<PendingWaiter>()
  private nextSeq = 1
  private disposed = false

  constructor(options: WorkHostEventBusOptions = {}) {
    const cap =
      typeof options.capacity === 'number' &&
      Number.isInteger(options.capacity) &&
      options.capacity > 0
        ? options.capacity
        : DEFAULT_WORK_EVENT_BUS_CAPACITY
    this.capacity = cap
    this.nowIso = options.nowIso ?? (() => new Date().toISOString())
  }

  getLatestSeq(): number {
    return this.nextSeq - 1
  }

  getBufferedCount(): number {
    return this.buffer.length
  }

  publish(input: PublishWorkStreamEventInput): WorkStreamEventDto {
    const event: WorkStreamEventDto = {
      streamSeq: this.nextSeq,
      kind: input.kind,
      ts: input.ts ?? this.nowIso(),
      ...(input.workId !== undefined ? { workId: input.workId } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
      ...(input.work !== undefined ? { work: input.work } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
    }
    this.nextSeq += 1

    this.buffer.push(event)
    if (this.buffer.length > this.capacity) {
      this.buffer.splice(0, this.buffer.length - this.capacity)
    }

    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber errors from host event publication.
      }
    }

    this.wakeWaiters()
    return event
  }

  subscribe(listener: (event: WorkStreamEventDto) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  querySince(opts: {
    readonly afterSeq?: number
    readonly limit?: number
    readonly projectKey?: string
  } = {}): WorkStreamResponse {
    const latestStreamSeq = this.getLatestSeq()
    const rawAfter =
      typeof opts.afterSeq === 'number' && Number.isFinite(opts.afterSeq) && opts.afterSeq >= 0
        ? Math.trunc(opts.afterSeq)
        : 0
    const limit = clampLimit(opts.limit, 100)
    const projectFilter = opts.projectKey?.trim() || undefined

    const earliestSeq = this.buffer.length > 0 ? this.buffer[0]!.streamSeq : latestStreamSeq + 1
    const resyncRequired = rawAfter > 0 && this.buffer.length > 0 && rawAfter < earliestSeq - 1

    if (resyncRequired) {
      const resyncEvent: WorkStreamEventDto = {
        streamSeq: latestStreamSeq,
        kind: 'resync_required',
        ts: this.nowIso(),
        payload: { afterSeq: rawAfter, earliestAvailableSeq: earliestSeq },
      }
      return {
        ok: true,
        events: [resyncEvent],
        latestStreamSeq,
        resyncRequired: true,
      }
    }

    const filtered: WorkStreamEventDto[] = []
    for (const entry of this.buffer) {
      if (entry.streamSeq <= rawAfter) continue
      if (projectFilter && entry.projectKey && entry.projectKey !== projectFilter) continue
      filtered.push(entry)
      if (filtered.length >= limit) break
    }

    return {
      ok: true,
      events: filtered,
      latestStreamSeq,
      ...(resyncRequired ? { resyncRequired: true } : {}),
    }
  }

  async waitForEvents(opts: WaitWorkStreamEventsOptions = {}): Promise<WorkStreamResponse> {
    const immediate = this.querySince(opts)
    const waitMs = clampWaitMs(opts.waitMs)
    if (
      this.disposed ||
      waitMs <= 0 ||
      immediate.events.length > 0 ||
      immediate.resyncRequired === true ||
      opts.signal?.aborted
    ) {
      return immediate
    }

    await new Promise<void>((resolvePromise) => {
      const onWake = (): void => {
        cleanup()
        resolvePromise()
      }
      const timer = setTimeout(onWake, waitMs)
      timer.unref?.()
      const waiter: PendingWaiter = {
        resolve: onWake,
        timer,
        signal: opts.signal,
        onAbort: onWake,
      }
      const cleanup = (): void => {
        this.waiters.delete(waiter)
        clearTimeout(timer)
        if (opts.signal) {
          opts.signal.removeEventListener('abort', onWake)
        }
      }
      this.waiters.add(waiter)
      if (opts.signal) {
        opts.signal.addEventListener('abort', onWake, { once: true })
      }
    })

    return this.querySince(opts)
  }

  private wakeWaiters(): void {
    if (this.waiters.size === 0) return
    const snapshot = [...this.waiters]
    for (const waiter of snapshot) {
      waiter.resolve()
    }
  }

  dispose(): void {
    this.disposed = true
    this.wakeWaiters()
    this.listeners.clear()
  }
}

// ---------------------------------------------------------------------------
// Isolated SidecarStreamHub (`>= 50 ms` chunk coalescing, zero WBus bleed)
// ---------------------------------------------------------------------------

export interface SidecarStreamHubOptions {
  readonly coalesceMs?: number
  readonly capacity?: number
  readonly nowIso?: () => string
}

export interface SidecarActiveTurn {
  readonly threadId: string
  readonly turnId: string
  readonly messageId: string
  readonly controller: AbortController
}

interface PendingDeltaBucket {
  readonly threadId: string
  readonly turnId: string
  readonly messageId?: string
  delta: string
  timer: ReturnType<typeof setTimeout>
}

export interface WaitSidecarEventsOptions {
  readonly threadId?: string
  readonly turnId?: string
  readonly afterSeq?: number
  readonly waitMs?: number
  readonly signal?: AbortSignal
}

/**
 * Isolated streaming hub for `Sidecar Ask` (`GET /api/metis/work/sidecar/events`).
 *
 * Coalesces consecutive `delta` chunks over `>= 50 ms` per `(threadId, turnId)`
 * and maintains per-thread `AbortController` state for `POST /sidecar/cancel`.
 * Completely decoupled from `WorkHostEventBus` so high-volume token streams can
 * never evict ledger/decision events.
 */
export class SidecarStreamHub {
  readonly coalesceMs: number
  readonly capacity: number
  private readonly nowIso: () => string
  private readonly buffer: SidecarEventDto[] = []
  private readonly pendingDeltas = new Map<string, PendingDeltaBucket>()
  private readonly activeTurns = new Map<string, SidecarActiveTurn>()
  private readonly listeners = new Set<(event: SidecarEventDto) => void>()
  private readonly waiters = new Set<PendingWaiter>()
  private nextSeq = 1
  private disposed = false

  constructor(options: SidecarStreamHubOptions = {}) {
    const rawCoalesce =
      typeof options.coalesceMs === 'number' && Number.isFinite(options.coalesceMs)
        ? Math.trunc(options.coalesceMs)
        : DEFAULT_SIDECAR_COALESCE_MS
    this.coalesceMs = Math.max(DEFAULT_SIDECAR_COALESCE_MS, rawCoalesce)
    this.capacity =
      typeof options.capacity === 'number' &&
      Number.isInteger(options.capacity) &&
      options.capacity > 0
        ? options.capacity
        : DEFAULT_SIDECAR_HUB_CAPACITY
    this.nowIso = options.nowIso ?? (() => new Date().toISOString())
  }

  getLatestSeq(): number {
    return this.nextSeq - 1
  }

  getActiveTurnId(threadId: string): string | null {
    return this.activeTurns.get(threadId)?.turnId ?? null
  }

  startTurn(threadId: string, turnId: string, messageId: string): SidecarActiveTurn {
    // Supersede any existing in-flight turn on the same thread cleanly.
    const existing = this.activeTurns.get(threadId)
    if (existing) {
      this.flushDelta(existing.threadId, existing.turnId)
      existing.controller.abort('superseded')
      this.appendEvent({
        kind: 'cancelled',
        threadId: existing.threadId,
        turnId: existing.turnId,
        messageId: existing.messageId,
      })
    }
    const turn: SidecarActiveTurn = {
      threadId,
      turnId,
      messageId,
      controller: new AbortController(),
    }
    this.activeTurns.set(threadId, turn)
    return turn
  }

  cancelTurn(threadId: string, turnId?: string): boolean {
    const active = this.activeTurns.get(threadId)
    if (!active) return false
    if (turnId && active.turnId !== turnId) return false
    this.flushDelta(active.threadId, active.turnId)
    this.activeTurns.delete(threadId)
    active.controller.abort('user_cancelled')
    this.appendEvent({
      kind: 'cancelled',
      threadId: active.threadId,
      turnId: active.turnId,
      messageId: active.messageId,
    })
    return true
  }

  pushDelta(input: {
    readonly threadId: string
    readonly turnId: string
    readonly messageId?: string
    readonly delta: string
  }): void {
    if (this.disposed || input.delta.length === 0) return
    const key = `${input.threadId}::${input.turnId}`
    const existing = this.pendingDeltas.get(key)
    if (existing) {
      existing.delta += input.delta
      return
    }
    const timer = setTimeout(() => {
      this.flushDelta(input.threadId, input.turnId)
    }, this.coalesceMs)
    timer.unref?.()
    this.pendingDeltas.set(key, {
      threadId: input.threadId,
      turnId: input.turnId,
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      delta: input.delta,
      timer,
    })
  }

  flushDelta(threadId: string, turnId: string): SidecarEventDto | undefined {
    const key = `${threadId}::${turnId}`
    const bucket = this.pendingDeltas.get(key)
    if (!bucket) return undefined
    clearTimeout(bucket.timer)
    this.pendingDeltas.delete(key)
    if (bucket.delta.length === 0) return undefined
    return this.appendEvent({
      kind: 'delta',
      threadId: bucket.threadId,
      turnId: bucket.turnId,
      ...(bucket.messageId !== undefined ? { messageId: bucket.messageId } : {}),
      delta: bucket.delta,
    })
  }

  emitCompleted(input: {
    readonly threadId: string
    readonly turnId: string
    readonly messageId?: string
    readonly contentMd?: string
    readonly message?: SidecarMessageDto
    readonly modelLabel?: string
  }): SidecarEventDto {
    this.flushDelta(input.threadId, input.turnId)
    const active = this.activeTurns.get(input.threadId)
    if (active && active.turnId === input.turnId) {
      this.activeTurns.delete(input.threadId)
    }
    return this.appendEvent({
      kind: 'completed',
      threadId: input.threadId,
      turnId: input.turnId,
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      ...(input.contentMd !== undefined ? { contentMd: input.contentMd } : {}),
      ...(input.message !== undefined ? { message: input.message } : {}),
      ...(input.modelLabel !== undefined ? { modelLabel: input.modelLabel } : {}),
    })
  }

  emitError(input: {
    readonly threadId: string
    readonly turnId: string
    readonly messageId?: string
    readonly error: string
    readonly errorCode?: string
  }): SidecarEventDto {
    this.flushDelta(input.threadId, input.turnId)
    const active = this.activeTurns.get(input.threadId)
    if (active && active.turnId === input.turnId) {
      this.activeTurns.delete(input.threadId)
    }
    return this.appendEvent({
      kind: 'error',
      threadId: input.threadId,
      turnId: input.turnId,
      ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
      error: input.error,
      ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
    })
  }

  subscribe(listener: (event: SidecarEventDto) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  querySince(opts: {
    readonly threadId?: string
    readonly turnId?: string
    readonly afterSeq?: number
  } = {}): SidecarEventsResponse {
    const rawAfter =
      typeof opts.afterSeq === 'number' && Number.isFinite(opts.afterSeq) && opts.afterSeq >= 0
        ? Math.trunc(opts.afterSeq)
        : 0
    const threadId = opts.threadId?.trim() || undefined
    const turnId = opts.turnId?.trim() || undefined

    const events: SidecarEventDto[] = []
    for (const entry of this.buffer) {
      if (entry.seq <= rawAfter) continue
      if (threadId && entry.threadId !== threadId) continue
      if (turnId && entry.turnId !== turnId) continue
      events.push(entry)
    }

    return {
      ok: true,
      events,
      latestSeq: this.getLatestSeq(),
      ...(threadId ? { activeTurnId: this.getActiveTurnId(threadId) } : {}),
    }
  }

  async waitForEvents(opts: WaitSidecarEventsOptions = {}): Promise<SidecarEventsResponse> {
    const immediate = this.querySince(opts)
    const waitMs = clampWaitMs(opts.waitMs)
    if (this.disposed || waitMs <= 0 || immediate.events.length > 0 || opts.signal?.aborted) {
      return immediate
    }

    await new Promise<void>((resolvePromise) => {
      const onWake = (): void => {
        cleanup()
        resolvePromise()
      }
      const timer = setTimeout(onWake, waitMs)
      timer.unref?.()
      const waiter: PendingWaiter = {
        resolve: onWake,
        timer,
        signal: opts.signal,
        onAbort: onWake,
      }
      const cleanup = (): void => {
        this.waiters.delete(waiter)
        clearTimeout(timer)
        if (opts.signal) {
          opts.signal.removeEventListener('abort', onWake)
        }
      }
      this.waiters.add(waiter)
      if (opts.signal) {
        opts.signal.addEventListener('abort', onWake, { once: true })
      }
    })

    return this.querySince(opts)
  }

  private appendEvent(
    eventWithoutSeq: Omit<SidecarEventDto, 'seq' | 'ts'> & { readonly ts?: string },
  ): SidecarEventDto {
    const event: SidecarEventDto = {
      ...eventWithoutSeq,
      seq: this.nextSeq,
      ts: eventWithoutSeq.ts ?? this.nowIso(),
    }
    this.nextSeq += 1
    this.buffer.push(event)
    if (this.buffer.length > this.capacity) {
      this.buffer.splice(0, this.buffer.length - this.capacity)
    }
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Isolate listener failures.
      }
    }
    if (this.waiters.size > 0) {
      const snapshot = [...this.waiters]
      for (const waiter of snapshot) {
        waiter.resolve()
      }
    }
    return event
  }

  dispose(): void {
    this.disposed = true
    for (const bucket of this.pendingDeltas.values()) {
      clearTimeout(bucket.timer)
    }
    this.pendingDeltas.clear()
    for (const turn of this.activeTurns.values()) {
      turn.controller.abort('hub_disposed')
    }
    this.activeTurns.clear()
    for (const waiter of [...this.waiters]) {
      waiter.resolve()
    }
    this.listeners.clear()
  }
}
