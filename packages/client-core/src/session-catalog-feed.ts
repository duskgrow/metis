import type {
  HostSessionsListQuery,
  HostSessionsListResponse,
  HostSessionSummary,
} from '@metis/protocol'
import type { WorkEventFeedTimerHandle, WorkEventFeedTimers } from './work-event-feed.js'

/** Exponential backoff schedule (ms) for transient session catalog feed errors. */
export const DEFAULT_SESSION_CATALOG_FEED_BACKOFF_MS: readonly number[] = [
  500,
  1_000,
  2_000,
  5_000,
  15_000,
]

export const DEFAULT_SESSION_CATALOG_FEED_WAIT_MS = 25_000
export const DEFAULT_SESSION_CATALOG_FEED_MIN_EMPTY_POLL_MS = 500

export type SessionCatalogFeedTimers = WorkEventFeedTimers

export interface SessionCatalogFeedTransportResult {
  readonly ok: boolean
  readonly supported?: boolean
  readonly code?: string
  readonly error?: string
  readonly data?: HostSessionsListResponse
}

export type SessionCatalogFeedTransport = (
  query: HostSessionsListQuery,
  options?: { readonly signal?: AbortSignal },
) => Promise<SessionCatalogFeedTransportResult>

export interface SessionCatalogSnapshot {
  readonly sessions: readonly HostSessionSummary[]
  readonly catalogSeq: number
}

export interface SessionCatalogFeedOptions {
  /** Mandatory initial non-negative integer cursor seeded from Tier-1 hydration. */
  readonly initialCatalogSeq: number
  readonly includeSidecar?: boolean
  /** Server-side long-poll wait window in milliseconds (default: `25_000`). */
  readonly waitMs?: number
  /** Minimum interval (ms) after an instantaneous unchanged poll to avoid hot-spinning (default: `500`). */
  readonly minEmptyPollIntervalMs?: number
  /** Exponential backoff schedule (ms) indexed by 0-based consecutive error attempt. */
  readonly backoffScheduleMs?: readonly number[]
  /** Injectable timers for deterministic tests. */
  readonly timers?: SessionCatalogFeedTimers
  /** Injectable cancellable sleep for deterministic tests. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Injectable clock for deterministic tests. */
  readonly now?: () => number
  readonly onCatalogChanged: (snapshot: SessionCatalogSnapshot) => void
  readonly onUnsupported?: () => void
  readonly onError?: (error: unknown, attempt: number) => void
}

export interface SessionCatalogFeedHandle {
  start(): void
  stop(): void
  pause(): void
  resume(options?: { readonly immediate?: boolean }): void
  isRunning(): boolean
  isPaused(): boolean
  isUnsupported(): boolean
  getCursor(): number
  setCursor(catalogSeq: number): void
  whenIdle(): Promise<void>
}

const DEFAULT_TIMERS: SessionCatalogFeedTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
}

function unrefTimer(handle: WorkEventFeedTimerHandle): void {
  if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
    ;(handle as { unref?: () => void }).unref?.()
  }
}

function createDefaultSleep(
  timers: SessionCatalogFeedTimers,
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

function isUnsupportedCatalogCode(code: string | undefined): boolean {
  return (
    code === 'UNSUPPORTED' ||
    code === 'UNSUPPORTED_METHOD' ||
    code === 'HTTP_404' ||
    code === 'NOT_FOUND'
  )
}

function isUnsupportedCatalogError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const record = err as { readonly status?: unknown; readonly code?: unknown }
  if (record.status === 404) return true
  if (typeof record.code === 'string' && isUnsupportedCatalogCode(record.code)) return true
  return false
}

function computeBackoffDelayMs(schedule: readonly number[], attempt: number): number {
  const effective = schedule.length > 0 ? schedule : DEFAULT_SESSION_CATALOG_FEED_BACKOFF_MS
  const idx = Math.max(
    0,
    Math.min(Math.trunc(Number.isFinite(attempt) ? attempt : 0), effective.length - 1),
  )
  return Math.max(0, effective[idx] ?? 15_000)
}

function parseNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return undefined
  return value
}

/**
 * UI-framework-agnostic host-scoped low-frequency session catalog feed shared by
 * Desktop, TUI, and Mobile.
 *
 * Semantics:
 * - Starts from `initialCatalogSeq` (no duplicate boot fetch).
 * - Triggers `onCatalogChanged` whenever `response.catalogSeq !== cursor`, including
 *   when `response.catalogSeq < cursor` (server process restart re-anchoring).
 * - Immediately stops with ZERO retries when a legacy host omits `catalogSeq` or reports
 *   `supported: false`.
 * - Throttles instantaneous unchanged responses (`minEmptyPollIntervalMs`) with `.unref()` timers.
 */
export function createSessionCatalogFeed(
  transport: SessionCatalogFeedTransport,
  options: SessionCatalogFeedOptions,
): SessionCatalogFeedHandle {
  const initialSeq = parseNonNegativeInt(options.initialCatalogSeq)
  if (initialSeq === undefined) {
    throw new Error(
      `metis-client: createSessionCatalogFeed initialCatalogSeq must be a non-negative integer (got ${String(options.initialCatalogSeq)})`,
    )
  }

  const timers = options.timers ?? DEFAULT_TIMERS
  const sleep = options.sleep ?? createDefaultSleep(timers)
  const now = options.now ?? (() => Date.now())
  const waitMs = Math.max(0, Math.trunc(options.waitMs ?? DEFAULT_SESSION_CATALOG_FEED_WAIT_MS))
  const minEmptyPollIntervalMs = Math.max(
    0,
    Math.trunc(
      options.minEmptyPollIntervalMs ?? DEFAULT_SESSION_CATALOG_FEED_MIN_EMPTY_POLL_MS,
    ),
  )
  const backoffScheduleMs =
    options.backoffScheduleMs && options.backoffScheduleMs.length > 0
      ? options.backoffScheduleMs
      : DEFAULT_SESSION_CATALOG_FEED_BACKOFF_MS
  const includeSidecar = options.includeSidecar === true

  let cursor = initialSeq
  let running = false
  let paused = false
  let unsupported = false
  let generation = 0
  let activeController: AbortController | null = null
  let activeLoopPromise: Promise<void> = Promise.resolve()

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
              ...(includeSidecar ? { includeSidecar: true } : {}),
              afterCatalogSeq: cursor,
              waitMs,
            },
            { signal },
          )

          if (signal.aborted || myGen !== generation || !running || paused) break

          if (res.supported === false || (!res.ok && isUnsupportedCatalogCode(res.code))) {
            unsupported = true
            running = false
            paused = false
            options.onUnsupported?.()
            break
          }

          if (!res.ok || !res.data) {
            const delayMs = computeBackoffDelayMs(backoffScheduleMs, errorAttempt)
            const err = new Error(
              res.error ??
                (res.code
                  ? `Session catalog error: ${res.code}`
                  : 'Session catalog poll failed'),
            )
            options.onError?.(err, errorAttempt)
            errorAttempt += 1
            if (signal.aborted || myGen !== generation || !running || paused) break
            await sleep(delayMs, signal)
            continue
          }

          const nextSeq = parseNonNegativeInt(res.data.catalogSeq)
          if (nextSeq === undefined) {
            // Legacy host or mock without catalogSeq support -> stop immediately with 0 retries.
            unsupported = true
            running = false
            paused = false
            options.onUnsupported?.()
            break
          }

          errorAttempt = 0

          if (res.data.changed !== false && nextSeq !== cursor) {
            cursor = nextSeq
            options.onCatalogChanged({
              sessions: res.data.sessions,
              catalogSeq: nextSeq,
            })
            if (signal.aborted || myGen !== generation || !running || paused) break
            continue
          }

          // Unchanged heartbeat timeout (catalogSeq === cursor) -> hot-spin guard.
          const elapsed = Math.max(0, now() - startedAt)
          if (minEmptyPollIntervalMs > 0 && elapsed < minEmptyPollIntervalMs) {
            await sleep(minEmptyPollIntervalMs - elapsed, signal)
          }
        } catch (err) {
          if (signal.aborted || myGen !== generation || !running || paused) break
          if (isUnsupportedCatalogError(err)) {
            unsupported = true
            running = false
            paused = false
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
    },

    pause(): void {
      if (!running || paused) return
      generation += 1
      paused = true
      if (activeController) {
        activeController.abort()
        activeController = null
      }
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

    setCursor(catalogSeq: number): void {
      const parsed = parseNonNegativeInt(catalogSeq)
      if (parsed === undefined) {
        throw new Error(
          `metis-client: sessionCatalogFeed setCursor requires a non-negative integer (got ${String(catalogSeq)})`,
        )
      }
      cursor = parsed
    },

    whenIdle(): Promise<void> {
      return activeLoopPromise
    },
  }
}
