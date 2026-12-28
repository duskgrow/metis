import type { WorkStreamEventDto, WorkStreamQuery, WorkStreamResponse } from '@metis/protocol'

/** Exponential backoff schedule (ms) for transient Work event feed transport errors. */
export const DEFAULT_WORK_EVENT_FEED_BACKOFF_MS: readonly number[] = [
  500,
  1_000,
  2_000,
  5_000,
  15_000,
]

export const DEFAULT_WORK_EVENT_FEED_WAIT_MS = 25_000
export const DEFAULT_WORK_EVENT_FEED_COALESCE_MS = 150
export const DEFAULT_WORK_EVENT_FEED_MIN_EMPTY_POLL_MS = 250

export type WorkEventFeedTimerHandle = ReturnType<typeof globalThis.setTimeout>

export interface WorkEventFeedTimers {
  readonly setTimeout: (fn: () => void, ms: number) => WorkEventFeedTimerHandle
  readonly clearTimeout: (id: WorkEventFeedTimerHandle) => void
}

export interface WorkEventFeedTransportResult {
  readonly ok: boolean
  readonly supported?: boolean
  readonly code?: string
  readonly error?: string
  readonly data?: WorkStreamResponse
}

export type WorkEventFeedTransport = (
  query: WorkStreamQuery,
  options?: { readonly signal?: AbortSignal },
) => Promise<WorkEventFeedTransportResult>

export interface WorkEventFeedBatchMeta {
  readonly latestStreamSeq: number
  readonly resyncRequired: boolean
}

export interface WorkEventFeedOptions {
  /** Initial cursor sequence number to fetch after (default: `0`). */
  readonly initialAfterSeq?: number
  /** Server-side long-poll wait window in milliseconds (default: `25_000`). */
  readonly waitMs?: number
  /** Leading-window coalescing duration in milliseconds (default: `150`). */
  readonly coalesceMs?: number
  /** Minimum interval (ms) after an instantaneous empty poll to avoid hot-spinning (default: `250`). */
  readonly minEmptyPollIntervalMs?: number
  /** Exponential backoff schedule (ms) indexed by 0-based consecutive error attempt. */
  readonly backoffScheduleMs?: readonly number[]
  readonly projectKey?: string
  readonly limit?: number
  /** Injectable timers for deterministic tests. */
  readonly timers?: WorkEventFeedTimers
  /** Injectable cancellable sleep for deterministic tests. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Injectable clock for deterministic tests. */
  readonly now?: () => number
  readonly onEvents: (
    batch: readonly WorkStreamEventDto[],
    meta: WorkEventFeedBatchMeta,
  ) => void
  readonly onUnsupported?: () => void
  readonly onError?: (error: unknown, attempt: number) => void
}

export interface WorkEventFeedHandle {
  start(): void
  stop(): void
  pause(): void
  resume(options?: { readonly immediate?: boolean }): void
  isRunning(): boolean
  isPaused(): boolean
  isUnsupported(): boolean
  getCursor(): number
  resetCursor(afterSeq?: number): void
  /** Resolves once the currently active background loop settles (immediately if idle). */
  whenIdle(): Promise<void>
}

const DEFAULT_TIMERS: WorkEventFeedTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
}

function unrefTimer(handle: WorkEventFeedTimerHandle): void {
  if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
    ;(handle as { unref?: () => void }).unref?.()
  }
}

function createDefaultSleep(
  timers: WorkEventFeedTimers,
): (ms: number, signal: AbortSignal) => Promise<void> {
  return (ms: number, signal: AbortSignal): Promise<void> => {
    if (signal.aborted || ms <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const onAbort = (): void => {
        timers.clearTimeout(timer)
        resolve()
      }
      const timer = timers.setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      unrefTimer(timer)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}

function isUnsupportedWorkCode(code: string | undefined): boolean {
  return (
    code === 'WORK_UNSUPPORTED' ||
    code === 'UNSUPPORTED' ||
    code === 'UNSUPPORTED_METHOD' ||
    code === 'HTTP_404' ||
    code === 'NOT_FOUND'
  )
}

function isUnsupportedWorkError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const record = err as { readonly status?: unknown; readonly code?: unknown }
  if (record.status === 404) return true
  if (typeof record.code === 'string' && isUnsupportedWorkCode(record.code)) return true
  return false
}

function normalizeCursorValue(value: number | undefined, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback
  }
  return Math.trunc(value)
}

function computeBackoffDelayMs(schedule: readonly number[], attempt: number): number {
  const effective = schedule.length > 0 ? schedule : DEFAULT_WORK_EVENT_FEED_BACKOFF_MS
  const idx = Math.max(
    0,
    Math.min(Math.trunc(Number.isFinite(attempt) ? attempt : 0), effective.length - 1),
  )
  return Math.max(0, effective[idx] ?? 15_000)
}

/**
 * UI-framework-agnostic host-scoped Work event stream state machine shared by Desktop,
 * TUI, and Mobile.
 *
 * Guarantees:
 * - Monotonic `generation` + `AbortController` cancellation: zero stale callbacks after `stop()`/`pause()`.
 * - Unflushed coalesced events rewind cursor on `pause()` so `resume()` never drops events.
 * - Zero retries on `{ supported: false }` / `WORK_UNSUPPORTED` / `UNSUPPORTED_METHOD` / HTTP 404.
 * - Automatic hot-spin throttling (`minEmptyPollIntervalMs`) with `.unref()` timers for sync mocks.
 * - Process-restart seq regression detection (`latestStreamSeq < cursor` triggers resync & re-anchor).
 */
export function createWorkEventFeed(
  transport: WorkEventFeedTransport,
  options: WorkEventFeedOptions,
): WorkEventFeedHandle {
  const timers = options.timers ?? DEFAULT_TIMERS
  const sleep = options.sleep ?? createDefaultSleep(timers)
  const now = options.now ?? (() => Date.now())
  const waitMs = Math.max(0, Math.trunc(options.waitMs ?? DEFAULT_WORK_EVENT_FEED_WAIT_MS))
  const coalesceMs = Math.max(
    0,
    Math.trunc(options.coalesceMs ?? DEFAULT_WORK_EVENT_FEED_COALESCE_MS),
  )
  const minEmptyPollIntervalMs = Math.max(
    0,
    Math.trunc(options.minEmptyPollIntervalMs ?? DEFAULT_WORK_EVENT_FEED_MIN_EMPTY_POLL_MS),
  )
  const backoffScheduleMs =
    options.backoffScheduleMs && options.backoffScheduleMs.length > 0
      ? options.backoffScheduleMs
      : DEFAULT_WORK_EVENT_FEED_BACKOFF_MS
  const projectKey = options.projectKey?.trim() || undefined
  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.trunc(options.limit)
      : undefined

  let cursor = normalizeCursorValue(options.initialAfterSeq, 0)
  let committedCursor = cursor
  let running = false
  let paused = false
  let unsupported = false
  let generation = 0
  let activeController: AbortController | null = null
  let activeLoopPromise: Promise<void> = Promise.resolve()

  let pendingEvents: WorkStreamEventDto[] = []
  let pendingLatestSeq = cursor
  let pendingResync = false
  let flushTimer: WorkEventFeedTimerHandle | null = null

  const clearFlushTimer = (): void => {
    if (flushTimer !== null) {
      timers.clearTimeout(flushTimer)
      flushTimer = null
    }
  }

  const discardPending = (rewindCursor: boolean): void => {
    clearFlushTimer()
    if (rewindCursor && (pendingEvents.length > 0 || pendingResync)) {
      cursor = committedCursor
    }
    pendingEvents = []
    pendingResync = false
    pendingLatestSeq = committedCursor
  }

  const flushPending = (expectedGen: number): void => {
    clearFlushTimer()
    if (expectedGen !== generation || !running || paused) {
      discardPending(paused)
      return
    }
    if (pendingEvents.length === 0 && !pendingResync) return
    const batch = pendingEvents
    const latestSeq = pendingLatestSeq
    const resyncRequired = pendingResync
    pendingEvents = []
    pendingResync = false
    committedCursor = cursor
    options.onEvents(batch, {
      latestStreamSeq: latestSeq,
      resyncRequired,
    })
  }

  const enqueueEvents = (
    expectedGen: number,
    events: readonly WorkStreamEventDto[],
    latestStreamSeq: number,
    resyncRequired: boolean,
  ): void => {
    if (expectedGen !== generation || !running || paused) return
    if (events.length === 0 && !resyncRequired) {
      committedCursor = cursor
      return
    }
    for (const ev of events) {
      pendingEvents.push(ev)
    }
    pendingLatestSeq = resyncRequired
      ? latestStreamSeq
      : Math.max(pendingLatestSeq, latestStreamSeq)
    if (resyncRequired) {
      pendingResync = true
    }
    if (coalesceMs === 0) {
      flushPending(expectedGen)
      return
    }
    if (flushTimer === null) {
      flushTimer = timers.setTimeout(() => {
        flushPending(expectedGen)
      }, coalesceMs)
      unrefTimer(flushTimer)
    }
  }

  const launchLoop = (initialDelayMs = 0): void => {
    generation += 1
    const myGen = generation
    const controller = new AbortController()
    activeController = controller
    const { signal } = controller

    const loopPromise = (async (): Promise<void> => {
      let errorAttempt = 0
      if (initialDelayMs > 0) {
        await sleep(initialDelayMs, signal)
      }

      while (!signal.aborted && myGen === generation && running && !paused) {
        const startedAt = now()
        try {
          const res = await transport(
            {
              afterSeq: cursor,
              waitMs,
              ...(limit !== undefined ? { limit } : {}),
              ...(projectKey !== undefined ? { projectKey } : {}),
            },
            { signal },
          )

          if (signal.aborted || myGen !== generation || !running || paused) break

          if (res.supported === false || (!res.ok && isUnsupportedWorkCode(res.code))) {
            unsupported = true
            running = false
            paused = false
            discardPending(false)
            options.onUnsupported?.()
            break
          }

          if (!res.ok || !res.data) {
            const delayMs = computeBackoffDelayMs(backoffScheduleMs, errorAttempt)
            const err = new Error(
              res.error ?? (res.code ? `Work stream error: ${res.code}` : 'Work stream poll failed'),
            )
            options.onError?.(err, errorAttempt)
            errorAttempt += 1
            if (signal.aborted || myGen !== generation || !running || paused) break
            await sleep(delayMs, signal)
            continue
          }

          errorAttempt = 0

          const { events, latestStreamSeq, resyncRequired: rawResync } = res.data
          const hasLatestSeq =
            typeof latestStreamSeq === 'number' &&
            Number.isFinite(latestStreamSeq) &&
            latestStreamSeq >= 0
          const normalizedLatest = hasLatestSeq ? Math.trunc(latestStreamSeq) : cursor
          const regressed = hasLatestSeq && normalizedLatest < cursor
          const resyncRequired = rawResync === true || regressed

          let maxEventSeq = regressed ? 0 : cursor
          for (const ev of events) {
            if (
              typeof ev.streamSeq === 'number' &&
              Number.isFinite(ev.streamSeq) &&
              ev.streamSeq > maxEventSeq
            ) {
              maxEventSeq = Math.trunc(ev.streamSeq)
            }
          }

          const hitLimit = limit !== undefined && events.length >= limit
          if (resyncRequired) {
            cursor = Math.max(normalizedLatest, maxEventSeq)
          } else if (hitLimit && maxEventSeq > cursor) {
            cursor = maxEventSeq
          } else {
            cursor = Math.max(cursor, normalizedLatest, maxEventSeq)
          }

          if (events.length > 0 || resyncRequired) {
            enqueueEvents(
              myGen,
              events,
              resyncRequired ? Math.max(normalizedLatest, maxEventSeq) : cursor,
              resyncRequired,
            )
            continue
          }

          // Empty heartbeat poll cleanly advances committedCursor.
          if (pendingEvents.length === 0 && !pendingResync) {
            committedCursor = cursor
          }

          const elapsed = Math.max(0, now() - startedAt)
          if (minEmptyPollIntervalMs > 0 && elapsed < minEmptyPollIntervalMs) {
            await sleep(minEmptyPollIntervalMs - elapsed, signal)
          }
        } catch (err) {
          if (signal.aborted || myGen !== generation || !running || paused) break
          if (isUnsupportedWorkError(err)) {
            unsupported = true
            running = false
            paused = false
            discardPending(false)
            options.onUnsupported?.()
            break
          }
          const delayMs = computeBackoffDelayMs(backoffScheduleMs, errorAttempt)
          options.onError?.(err, errorAttempt)
          errorAttempt += 1
          if (signal.aborted || myGen !== generation || !running || paused) break
          await sleep(delayMs, signal)
        }
      }

      if (activeController === controller) {
        activeController = null
      }
    })()

    activeLoopPromise = loopPromise
  }

  return {
    start(): void {
      if (unsupported) return
      if (running && !paused) return
      running = true
      paused = false
      launchLoop(0)
    },

    stop(): void {
      generation += 1
      running = false
      paused = false
      if (activeController) {
        activeController.abort()
        activeController = null
      }
      discardPending(false)
    },

    pause(): void {
      if (!running || paused) return
      generation += 1
      paused = true
      if (activeController) {
        activeController.abort()
        activeController = null
      }
      discardPending(true)
    },

    resume(resumeOptions?: { readonly immediate?: boolean }): void {
      if (unsupported || !running || !paused) return
      paused = false
      const delayMs = resumeOptions?.immediate === false ? minEmptyPollIntervalMs : 0
      launchLoop(delayMs)
    },

    isRunning(): boolean {
      return running && !paused
    },

    isPaused(): boolean {
      return running && paused
    },

    isUnsupported(): boolean {
      return unsupported
    },

    getCursor(): number {
      return cursor
    },

    resetCursor(afterSeq = 0): void {
      const next = normalizeCursorValue(afterSeq, 0)
      cursor = next
      committedCursor = next
      pendingLatestSeq = next
    },

    whenIdle(): Promise<void> {
      return activeLoopPromise
    },
  }
}
