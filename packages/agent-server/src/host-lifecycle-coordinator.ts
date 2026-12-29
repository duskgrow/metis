import type { HostDrainResponse } from '@metis/protocol'

export const DEFAULT_HOST_DRAIN_TIMEOUT_MS = 25_000
export const MIN_HOST_DRAIN_TIMEOUT_MS = 1_000
export const MAX_HOST_DRAIN_TIMEOUT_MS = 300_000
export const DEFAULT_HOST_DISPOSE_GRACE_MS = 10_000

export type HostDrainState = HostDrainResponse['state']

export interface HostDrainStateChangeEvent {
  readonly draining: boolean
  readonly startedAt?: string
}

export interface HostDrainExecutionCounts {
  readonly activeSessions: number
  readonly activeIntegrations: number
}

export interface HostLifecycleCoordinatorOptions {
  readonly defaultDrainTimeoutMs?: number
  readonly disposeGraceMs?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  readonly onDrainStateChanged?: (state: HostDrainStateChangeEvent) => void
  readonly pauseAutopilotForDrain: () => void
  readonly pauseIntegrationQueueNewEnqueues: () => void
  readonly countActiveExecutionUnits: () => Promise<HostDrainExecutionCounts>
  readonly waitForIntegrationIdle: (timeoutMs: number) => Promise<boolean>
  readonly subscribeActivityChange: (listener: () => void) => () => void
  /** Optional check for any unsettled running Work runs remaining before dispose (Invariant I5). */
  readonly hasUnsettledWorkRuns?: () => boolean
  readonly parkActiveRunsForDrain: (reason: string) => Promise<number>
  readonly disposeAllServicesAsync: () => Promise<void>
  readonly onExitAfterDrain?: () => void
  readonly logger?: {
    readonly warn?: (message: string) => void
  }
}

export interface DrainAndParkOptions {
  readonly timeoutMs?: number
  readonly reason?: string
  readonly exitAfterDrain?: boolean
}

/**
 * Parse `METIS_DRAIN_TIMEOUT_MS` (or HTTP `timeoutMs`) and clamp to [1_000, 300_000].
 */
export function parseHostDrainTimeoutMs(
  raw: string | number | undefined,
  fallback: number = DEFAULT_HOST_DRAIN_TIMEOUT_MS,
): number {
  const numeric =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim().length > 0
        ? Number(raw.trim())
        : Number.NaN
  if (!Number.isFinite(numeric)) {
    return fallback
  }
  return Math.max(MIN_HOST_DRAIN_TIMEOUT_MS, Math.min(MAX_HOST_DRAIN_TIMEOUT_MS, Math.trunc(numeric)))
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms))
    timer.unref?.()
  })
}

export class HostLifecycleCoordinator {
  private readonly options: HostLifecycleCoordinatorOptions
  private readonly defaultDrainTimeoutMs: number
  private readonly disposeGraceMs: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly drainStateListeners = new Set<(state: HostDrainStateChangeEvent) => void>()

  private state: HostDrainState = 'idle'
  private startedAt?: string
  private lastActiveSessions = 0
  private lastActiveIntegrations = 0
  private parkedRuns = 0
  private drainPromise?: Promise<HostDrainResponse>
  private disposePromise?: Promise<void>
  private exitAfterDrainHandler?: () => void
  private exitScheduled = false

  constructor(options: HostLifecycleCoordinatorOptions) {
    this.options = options
    this.defaultDrainTimeoutMs =
      options.defaultDrainTimeoutMs !== undefined &&
      Number.isFinite(options.defaultDrainTimeoutMs) &&
      options.defaultDrainTimeoutMs > 0
        ? Math.max(1, Math.min(MAX_HOST_DRAIN_TIMEOUT_MS, Math.trunc(options.defaultDrainTimeoutMs)))
        : DEFAULT_HOST_DRAIN_TIMEOUT_MS
    this.disposeGraceMs =
      options.disposeGraceMs !== undefined &&
      Number.isFinite(options.disposeGraceMs) &&
      options.disposeGraceMs >= 0
        ? Math.trunc(options.disposeGraceMs)
        : DEFAULT_HOST_DISPOSE_GRACE_MS
    this.now = options.now ?? (() => Date.now())
    this.sleep = options.sleep ?? defaultSleep
    this.exitAfterDrainHandler = options.onExitAfterDrain
  }

  isDraining(): boolean {
    return this.state !== 'idle'
  }

  getDrainStartedAt(): string | undefined {
    return this.startedAt
  }

  getStatus(): HostDrainResponse {
    return {
      ok: true,
      state: this.state,
      activeSessions: this.lastActiveSessions,
      activeIntegrations: this.lastActiveIntegrations,
      parkedRuns: this.parkedRuns,
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
    }
  }

  async getLiveStatus(): Promise<HostDrainResponse> {
    if (this.state === 'idle' || this.state === 'draining') {
      try {
        const counts = await this.options.countActiveExecutionUnits()
        this.lastActiveSessions = Math.max(0, counts.activeSessions)
        this.lastActiveIntegrations = Math.max(0, counts.activeIntegrations)
      } catch {
        // Keep last observed counts if counting fails during teardown.
      }
    }
    return this.getStatus()
  }

  createDrainingRejectionResponse(): Response {
    return new Response(
      JSON.stringify({
        ok: false,
        code: 'SERVER_DRAINING',
        error: 'Server is draining for restart; retry shortly',
      }),
      {
        status: 503,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'retry-after': '5',
        },
      },
    )
  }

  assertNotDrainingForIntake(): Response | null {
    return this.isDraining() ? this.createDrainingRejectionResponse() : null
  }

  subscribeDrainStateChange(listener: (state: HostDrainStateChangeEvent) => void): () => void {
    this.drainStateListeners.add(listener)
    return () => {
      this.drainStateListeners.delete(listener)
    }
  }

  setExitAfterDrainHandler(handler: (() => void) | undefined): void {
    this.exitAfterDrainHandler = handler
  }

  private notifyDrainStateChanged(): void {
    const event: HostDrainStateChangeEvent = {
      draining: this.isDraining(),
      ...(this.startedAt ? { startedAt: this.startedAt } : {}),
    }
    try {
      this.options.onDrainStateChanged?.(event)
    } catch {
      // Listener errors must never block shutdown.
    }
    for (const listener of [...this.drainStateListeners]) {
      try {
        listener(event)
      } catch {
        // Listener errors must never block shutdown.
      }
    }
  }

  private scheduleExitAfterDrainIfRequested(exitAfterDrain?: boolean): void {
    if (!exitAfterDrain || this.exitScheduled || !this.exitAfterDrainHandler) {
      return
    }
    this.exitScheduled = true
    const handler = this.exitAfterDrainHandler
    const timer = setTimeout(() => {
      try {
        handler()
      } catch {
        // Best-effort exit trigger.
      }
    }, 25)
    timer.unref?.()
  }

  private async disposeAllServicesBounded(): Promise<void> {
    if (!this.disposePromise) {
      this.disposePromise = Promise.resolve()
        .then(() => this.options.disposeAllServicesAsync())
        .catch((error: unknown) => {
          this.options.logger?.warn?.(
            `[metis-lifecycle] disposeAllServicesAsync failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        })
    }

    if (this.disposeGraceMs <= 0) {
      await this.disposePromise
      return
    }

    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const gracePromise = new Promise<void>((resolve) => {
      if (this.options.sleep) {
        void this.sleep(this.disposeGraceMs).then(resolve)
        return
      }
      graceTimer = setTimeout(resolve, this.disposeGraceMs)
      graceTimer.unref?.()
    })

    try {
      await Promise.race([this.disposePromise, gracePromise])
    } finally {
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer)
      }
    }
  }

  private async waitForNaturalDrain(timeoutMs: number): Promise<boolean> {
    const initial = await this.safeCountActive()
    if (initial.activeSessions === 0 && initial.activeIntegrations === 0) {
      return true
    }

    if (timeoutMs <= 0) {
      return false
    }

    const deadlineMs = this.now() + timeoutMs

    return await new Promise<boolean>((resolve) => {
      let settled = false
      let checkInFlight = false
      let recheckQueued = false
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined
      let pollTimer: ReturnType<typeof setInterval> | undefined
      let unsubscribe: (() => void) | undefined

      const finish = (naturallyDrained: boolean): void => {
        if (settled) return
        settled = true
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
        if (pollTimer !== undefined) clearInterval(pollTimer)
        try {
          unsubscribe?.()
        } catch {
          // Ignore unsubscribe errors.
        }
        resolve(naturallyDrained)
      }

      const runCheck = (): void => {
        if (settled) return
        if (checkInFlight) {
          recheckQueued = true
          return
        }
        checkInFlight = true
        void this.safeCountActive()
          .then((counts) => {
            if (settled) return
            if (counts.activeSessions === 0 && counts.activeIntegrations === 0) {
              finish(true)
              return
            }
            if (this.now() >= deadlineMs) {
              finish(false)
            }
          })
          .finally(() => {
            checkInFlight = false
            if (!settled && recheckQueued) {
              recheckQueued = false
              runCheck()
            }
          })
      }

      try {
        unsubscribe = this.options.subscribeActivityChange(runCheck)
      } catch {
        unsubscribe = undefined
      }

      void Promise.resolve()
        .then(() => this.options.waitForIntegrationIdle(timeoutMs))
        .then(
          () => runCheck(),
          () => runCheck(),
        )

      if (this.options.sleep) {
        void this.sleep(timeoutMs).then(() => finish(false))
      } else {
        deadlineTimer = setTimeout(() => finish(false), timeoutMs)
        deadlineTimer.unref?.()
      }

      const pollIntervalMs = Math.min(250, Math.max(15, Math.floor(timeoutMs / 4)))
      pollTimer = setInterval(runCheck, pollIntervalMs)
      pollTimer.unref?.()

      // Re-check immediately after subscribing to close any race between initial count and subscribe.
      runCheck()
    })
  }

  private async safeCountActive(): Promise<HostDrainExecutionCounts> {
    try {
      const counts = await this.options.countActiveExecutionUnits()
      const normalized: HostDrainExecutionCounts = {
        activeSessions: Math.max(0, counts.activeSessions),
        activeIntegrations: Math.max(0, counts.activeIntegrations),
      }
      this.lastActiveSessions = normalized.activeSessions
      this.lastActiveIntegrations = normalized.activeIntegrations
      return normalized
    } catch {
      return {
        activeSessions: this.lastActiveSessions,
        activeIntegrations: this.lastActiveIntegrations,
      }
    }
  }

  async drainAndPark(opts?: DrainAndParkOptions): Promise<HostDrainResponse> {
    if (this.drainPromise) {
      const result = await this.drainPromise
      this.scheduleExitAfterDrainIfRequested(opts?.exitAfterDrain)
      return result
    }

    const effectiveTimeoutMs =
      opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 0
        ? Math.min(MAX_HOST_DRAIN_TIMEOUT_MS, Math.trunc(opts.timeoutMs))
        : this.defaultDrainTimeoutMs

    this.drainPromise = (async (): Promise<HostDrainResponse> => {
      // Phase 1: Freeze new intake & wait for short turns + in-flight Git integrations to finish.
      this.state = 'draining'
      this.startedAt = new Date(this.now()).toISOString()
      this.notifyDrainStateChanged()

      try {
        this.options.pauseAutopilotForDrain()
      } catch (error) {
        this.options.logger?.warn?.(
          `[metis-lifecycle] pauseAutopilotForDrain failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
      try {
        this.options.pauseIntegrationQueueNewEnqueues()
      } catch (error) {
        this.options.logger?.warn?.(
          `[metis-lifecycle] pauseIntegrationQueueNewEnqueues failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }

      const naturallyDrained = await this.waitForNaturalDrain(effectiveTimeoutMs)

      // Phase 2: Park any long-running or still-unsettled Work runs cleanly BEFORE dispose() runs (Invariant I5).
      const postWaitCounts = naturallyDrained
        ? { activeSessions: 0, activeIntegrations: 0 }
        : await this.safeCountActive()
      let hasUnsettledRuns = false
      try {
        hasUnsettledRuns = this.options.hasUnsettledWorkRuns?.() === true
      } catch {
        hasUnsettledRuns = false
      }

      if (
        (!naturallyDrained &&
          (postWaitCounts.activeSessions > 0 || postWaitCounts.activeIntegrations > 0)) ||
        hasUnsettledRuns
      ) {
        try {
          this.parkedRuns = Math.max(
            0,
            await this.options.parkActiveRunsForDrain('host_draining_parked'),
          )
        } catch (error) {
          this.options.logger?.warn?.(
            `[metis-lifecycle] parkActiveRunsForDrain failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
        this.state = this.parkedRuns > 0 || !naturallyDrained ? 'parked' : 'drained'
      } else {
        this.parkedRuns = 0
        this.state = 'drained'
      }

      // Phase 3: Bounded async disposal across all host services.
      await this.disposeAllServicesBounded()
      if (this.state === 'drained') {
        this.lastActiveSessions = 0
        this.lastActiveIntegrations = 0
      }

      return this.getStatus()
    })()

    const result = await this.drainPromise
    this.scheduleExitAfterDrainIfRequested(opts?.exitAfterDrain)
    return result
  }
}
