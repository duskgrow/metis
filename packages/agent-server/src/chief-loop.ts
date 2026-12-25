import type { WorkKernel, RouterBatchItem } from '@metis/work-core'
import type {
  ChiefAppendCardInput,
  ChiefProactiveWakeupInput,
} from './chief-service.ts'
import type {
  DelegationChildLifecycleEvent,
} from './metis-delegation-service.ts'

export const DEFAULT_CHIEF_CHILD_COALESCE_MS = 2_500
export const DEFAULT_CHIEF_BATCH_COALESCE_MS = 15_000
export const DEFAULT_CHIEF_HYGIENE_INTERVAL_MS = 30 * 60 * 1_000
export const DEFAULT_CHIEF_MAX_PROACTIVE_TURNS_PER_10M = 3
export const DEFAULT_CHIEF_RATE_WINDOW_MS = 10 * 60 * 1_000
export const DEFAULT_CHIEF_REVIEW_BACKPRESSURE_LIMIT = 8
export const CHIEF_L3_MAX_DELAY_MS = 300

export type ChiefRouterBatchItemLike = Pick<
  RouterBatchItem,
  'source' | 'channelId' | 'threadKey' | 'actor' | 'text' | 'eventSeq' | 'receivedAt'
> & {
  readonly fromRunId?: string
  readonly fromWorkId?: string | null
  readonly reason?: string
  readonly payload?: Readonly<Record<string, unknown>>
}

export interface ChiefL3AlertInput {
  readonly kind: 'approval_required' | 'question' | 'conflict' | 'andon'
  readonly title: string
  readonly detail?: string
  readonly workId?: string | null
  readonly childSessionId?: string | null
  readonly dedupeKey?: string
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly wake?: boolean
}

export interface ChiefLoopServiceLike {
  ownsParentSession?(sessionId: string): boolean
  hasCardDedupeKey?(dedupeKey: string): boolean
  appendCardMessage(input: ChiefAppendCardInput): unknown
  upsertDelegationCard(input: {
    readonly childSessionId: string
    readonly roleId: string
    readonly roleName?: string
    readonly title?: string
    readonly cwd?: string
    readonly status: string
    readonly turnEpoch?: number
    readonly summary?: string
    readonly error?: string
  }): unknown
  enqueuePiggybackNote(note: string): void
  triggerProactiveWakeup(input: ChiefProactiveWakeupInput): Promise<{
    readonly triggered: boolean
    readonly turnId?: string
  }>
  notifyAttentionChanged(update?: { readonly delta?: number; readonly count?: number }): void
}

export interface ChiefLoopDelegationLike {
  onChildLifecycleEvent(listener: (event: DelegationChildLifecycleEvent) => void): () => void
  pauseParentAutoWakeup?(
    parentSessionId: string,
    reason?: 'user_cancelled' | 'max_consecutive_wakeups',
  ): void
}

export interface ChiefLoopWorkServiceLike {
  getKernelIfOpen(): WorkKernel | null
  onRouterBatchItem?(listener: (item: ChiefRouterBatchItemLike) => void): () => void
}

export interface MetisChiefLoopOptions {
  readonly chiefService: ChiefLoopServiceLike
  readonly delegationService?: ChiefLoopDelegationLike
  readonly workService?: ChiefLoopWorkServiceLike
  readonly childCoalesceMs?: number
  readonly batchCoalesceMs?: number
  readonly hygieneIntervalMs?: number
  readonly maxProactiveTurnsPer10m?: number
  readonly rateWindowMs?: number
  readonly reviewBackpressureLimit?: number
  /** Default `true` for standalone usage; set `false` when `MetisDelegationService` directly wakes Chief backing sessions. */
  readonly wakeOnChildCompletion?: boolean
  /** Default `'observe'` (summarize & recommend only). Auto-dispatch runs only when work `autonomy === 'auto'` and backpressure < limit. */
  readonly defaultAutonomy?: 'observe' | 'auto'
  readonly onAutoDispatchCandidate?: (candidate: {
    readonly workId: string
    readonly title: string
  }) => Promise<void> | void
  readonly now?: () => number
  readonly setTimeout?: (fn: () => void, ms: number) => unknown
  readonly clearTimeout?: (handle: unknown) => void
  readonly setInterval?: (fn: () => void, ms: number) => unknown
  readonly clearInterval?: (handle: unknown) => void
}

function unrefTimerHandle(handle: unknown): void {
  if (
    handle &&
    typeof handle === 'object' &&
    typeof (handle as { unref?: () => void }).unref === 'function'
  ) {
    ;(handle as { unref: () => void }).unref()
  }
}

/**
 * Proactive attention-firewall loop for Metis Chief (L0–L3):
 * - L0 (intermediate progress/spawn/tool steps): 0-Token live delegation card update only.
 * - L1 (minor events / throttled overflow): piggyback queue attached to the next human turn.
 * - L2 (child completions, review-ready, router/handback batches): coalesced window wakeup
 *   (observe mode by default; never auto-dispatches unless work `autonomy === 'auto'` and
 *   review backpressure `< 8`).
 * - L3 (approval required, question, conflict, andon): immediate inline card + attention bump.
 * - Sliding-window rate limit: `maxProactiveTurnsPer10m = 3` (excess non-L3 degrades to L1).
 * - Optional periodic 0-Token hygiene check (only when Work SQLite is already open).
 */
export class MetisChiefLoop {
  private readonly chiefService: ChiefLoopServiceLike
  private readonly delegationService?: ChiefLoopDelegationLike
  private readonly workService?: ChiefLoopWorkServiceLike
  private readonly childCoalesceMs: number
  private readonly batchCoalesceMs: number
  private readonly hygieneIntervalMs: number
  private readonly maxProactiveTurnsPer10m: number
  private readonly rateWindowMs: number
  private readonly reviewBackpressureLimit: number
  private readonly wakeOnChildCompletion: boolean
  private readonly defaultAutonomy: 'observe' | 'auto'
  private readonly onAutoDispatchCandidate?: (candidate: {
    readonly workId: string
    readonly title: string
  }) => Promise<void> | void
  private readonly now: () => number
  private readonly scheduleTimeout: (fn: () => void, ms: number) => unknown
  private readonly cancelTimeout: (handle: unknown) => void
  private readonly scheduleInterval: (fn: () => void, ms: number) => unknown
  private readonly cancelInterval: (handle: unknown) => void

  private readonly detachDelegation?: () => void
  private readonly detachRouterBatch?: () => void
  private hygieneTimer?: unknown
  private childFlushTimer?: unknown
  private batchFlushTimer?: unknown

  private readonly pendingChildSummaries = new Map<string, DelegationChildLifecycleEvent>()
  private readonly pendingBatchItems: ChiefRouterBatchItemLike[] = []
  private readonly openL3AlertKeysByChild = new Map<string, Set<string>>()
  private readonly proactiveTurnTimestamps: number[] = []
  private disposed = false

  constructor(options: MetisChiefLoopOptions) {
    this.chiefService = options.chiefService
    this.delegationService = options.delegationService
    this.workService = options.workService
    this.childCoalesceMs =
      typeof options.childCoalesceMs === 'number' &&
      Number.isFinite(options.childCoalesceMs) &&
      options.childCoalesceMs >= 0
        ? Math.floor(options.childCoalesceMs)
        : DEFAULT_CHIEF_CHILD_COALESCE_MS
    this.batchCoalesceMs =
      typeof options.batchCoalesceMs === 'number' &&
      Number.isFinite(options.batchCoalesceMs) &&
      options.batchCoalesceMs >= 0
        ? Math.floor(options.batchCoalesceMs)
        : DEFAULT_CHIEF_BATCH_COALESCE_MS
    this.hygieneIntervalMs =
      typeof options.hygieneIntervalMs === 'number' &&
      Number.isFinite(options.hygieneIntervalMs) &&
      options.hygieneIntervalMs >= 0
        ? Math.floor(options.hygieneIntervalMs)
        : DEFAULT_CHIEF_HYGIENE_INTERVAL_MS
    this.maxProactiveTurnsPer10m =
      typeof options.maxProactiveTurnsPer10m === 'number' &&
      Number.isInteger(options.maxProactiveTurnsPer10m) &&
      options.maxProactiveTurnsPer10m >= 0
        ? options.maxProactiveTurnsPer10m
        : DEFAULT_CHIEF_MAX_PROACTIVE_TURNS_PER_10M
    this.rateWindowMs =
      typeof options.rateWindowMs === 'number' &&
      Number.isFinite(options.rateWindowMs) &&
      options.rateWindowMs > 0
        ? Math.floor(options.rateWindowMs)
        : DEFAULT_CHIEF_RATE_WINDOW_MS
    this.reviewBackpressureLimit =
      typeof options.reviewBackpressureLimit === 'number' &&
      Number.isInteger(options.reviewBackpressureLimit) &&
      options.reviewBackpressureLimit >= 1
        ? options.reviewBackpressureLimit
        : DEFAULT_CHIEF_REVIEW_BACKPRESSURE_LIMIT
    this.wakeOnChildCompletion = options.wakeOnChildCompletion ?? true
    this.defaultAutonomy = options.defaultAutonomy ?? 'observe'
    this.onAutoDispatchCandidate = options.onAutoDispatchCandidate
    this.now = options.now ?? (() => Date.now())
    this.scheduleTimeout =
      options.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms))
    this.cancelTimeout =
      options.clearTimeout ??
      ((handle: unknown) => {
        globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)
      })
    this.scheduleInterval =
      options.setInterval ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms))
    this.cancelInterval =
      options.clearInterval ??
      ((handle: unknown) => {
        globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>)
      })

    if (this.delegationService) {
      this.detachDelegation = this.delegationService.onChildLifecycleEvent((event) => {
        this.handleDelegationEvent(event)
      })
    }
    if (this.workService?.onRouterBatchItem) {
      this.detachRouterBatch = this.workService.onRouterBatchItem((item) => {
        this.enqueueRouterBatchItem(item)
      })
    }
    if (this.hygieneIntervalMs > 0 && this.workService) {
      const handle = this.scheduleInterval(() => {
        void this.runHygieneCheck()
      }, this.hygieneIntervalMs)
      unrefTimerHandle(handle)
      this.hygieneTimer = handle
    }
  }

  private pruneRateWindow(ts: number): void {
    const cutoff = ts - this.rateWindowMs
    while (this.proactiveTurnTimestamps.length > 0 && this.proactiveTurnTimestamps[0]! <= cutoff) {
      this.proactiveTurnTimestamps.shift()
    }
  }

  private canFireProactiveTurn(): boolean {
    const nowTs = this.now()
    this.pruneRateWindow(nowTs)
    return this.proactiveTurnTimestamps.length < this.maxProactiveTurnsPer10m
  }

  private recordProactiveTurn(): void {
    const nowTs = this.now()
    this.pruneRateWindow(nowTs)
    this.proactiveTurnTimestamps.push(nowTs)
  }

  /**
   * Handle a delegated child lifecycle event across L0 (progress), L2 (completion/error),
   * and L3 (waiting_permission / waiting_question).
   */
  handleDelegationEvent(event: DelegationChildLifecycleEvent): void {
    if (this.disposed) return
    if (
      typeof this.chiefService.ownsParentSession === 'function' &&
      !this.chiefService.ownsParentSession(event.parentSessionId)
    ) {
      return
    }

    // L0: always update the live delegation card (0-Token).
    this.chiefService.upsertDelegationCard({
      childSessionId: event.childSessionId,
      roleId: event.roleId,
      roleName: event.roleName,
      title: event.title,
      cwd: event.cwd,
      status: event.status,
      turnEpoch: event.turnEpoch,
      summary: event.summary,
      error: event.error,
    })

    // L3: approval or question required -> immediate inline approval card + attention bump.
    if (event.kind === 'waiting_permission' || event.kind === 'waiting_question') {
      const label = event.title ?? event.roleName ?? event.roleId
      const isPermission = event.kind === 'waiting_permission'
      const dedupeKey = `child:${event.kind}:${event.childSessionId}:${event.turnEpoch}`
      const bumped = this.emitL3AlertWithStatus({
        kind: isPermission ? 'approval_required' : 'question',
        title: isPermission
          ? `等待权限确认：${label}`
          : `等待你的回复：${label}`,
        detail: event.error ?? event.summary,
        childSessionId: event.childSessionId,
        dedupeKey,
        metadata: {
          roleId: event.roleId,
          childSessionId: event.childSessionId,
          turnEpoch: event.turnEpoch,
        },
        wake: false,
      })
      if (bumped) {
        let keys = this.openL3AlertKeysByChild.get(event.childSessionId)
        if (!keys) {
          keys = new Set<string>()
          this.openL3AlertKeysByChild.set(event.childSessionId, keys)
        }
        keys.add(dedupeKey)
      }
      return
    }

    // Clear previously opened L3 attention alerts when the child resumes or finishes.
    if (
      event.status === 'running' ||
      event.status === 'completed' ||
      event.status === 'error' ||
      event.status === 'idle' ||
      event.kind === 'completed' ||
      event.kind === 'error'
    ) {
      const openKeys = this.openL3AlertKeysByChild.get(event.childSessionId)
      if (openKeys && openKeys.size > 0) {
        const count = openKeys.size
        this.openL3AlertKeysByChild.delete(event.childSessionId)
        this.chiefService.notifyAttentionChanged({ delta: -count })
      }
    }

    // L2: child completed or errored -> coalesced wakeup (or L1 piggyback if throttled).
    if (event.kind === 'completed' || event.kind === 'error') {
      if (!this.wakeOnChildCompletion) {
        if (!this.canFireProactiveTurn()) {
          this.delegationService?.pauseParentAutoWakeup?.(
            event.parentSessionId,
            'max_consecutive_wakeups',
          )
          this.chiefService.enqueuePiggybackNote(
            `子任务 ${event.title ?? event.roleId} ${event.kind === 'error' ? '异常' : '已完成'}（已节流并入下次对话）`,
          )
        } else {
          this.recordProactiveTurn()
        }
        return
      }
      this.pendingChildSummaries.set(`${event.childSessionId}:${event.turnEpoch}`, event)
      if (this.childFlushTimer === undefined) {
        const handle = this.scheduleTimeout(() => {
          this.childFlushTimer = undefined
          void this.flushPendingChildCompletions().catch(() => {})
        }, this.childCoalesceMs)
        unrefTimerHandle(handle)
        this.childFlushTimer = handle
      }
    }
  }

  /** Enqueue an L1 minor note for piggyback delivery on the next human turn. */
  enqueueMinorEvent(note: string): void {
    if (this.disposed) return
    this.chiefService.enqueuePiggybackNote(note)
  }

  /** Enqueue a WorkDispatcher `handback` / `inbound` router batch item for L2 coalesced wakeup. */
  enqueueRouterBatchItem(item: ChiefRouterBatchItemLike): void {
    if (this.disposed) return
    this.pendingBatchItems.push(item)
    if (this.batchFlushTimer === undefined) {
      const handle = this.scheduleTimeout(() => {
        this.batchFlushTimer = undefined
        void this.flushPendingRouterBatch().catch(() => {})
      }, this.batchCoalesceMs)
      unrefTimerHandle(handle)
      this.batchFlushTimer = handle
    }
  }

  /** Emit an L3 attention event immediately (`<= 300ms`, zero coalesce delay). */
  emitL3Alert(input: ChiefL3AlertInput): void {
    this.emitL3AlertWithStatus(input)
  }

  private emitL3AlertWithStatus(input: ChiefL3AlertInput): boolean {
    if (this.disposed) return false
    const alreadyExists = input.dedupeKey
      ? Boolean(this.chiefService.hasCardDedupeKey?.(input.dedupeKey))
      : false
    const cardKind =
      input.kind === 'approval_required' || input.kind === 'question'
        ? 'approval_card'
        : 'work_card'
    const contentMd = input.detail
      ? `${input.title}\n${input.detail}`
      : input.title
    this.chiefService.appendCardMessage({
      kind: cardKind,
      role: 'system',
      contentMd,
      meta: {
        level: 'L3',
        alertKind: input.kind,
        ...(input.workId ? { workId: input.workId } : {}),
        ...(input.childSessionId ? { childSessionId: input.childSessionId } : {}),
        ...(input.metadata ?? {}),
      },
      dedupeKey: input.dedupeKey,
    })
    if (!alreadyExists) {
      this.chiefService.notifyAttentionChanged({ delta: 1 })
    }

    if (input.wake) {
      const wirePrompt = [
        '[L3_ATTENTION_REQUIRED]',
        `kind: ${input.kind}`,
        `title: ${input.title}`,
        ...(input.detail ? [`detail: ${input.detail}`] : []),
        ...(input.workId ? [`workId: ${input.workId}`] : []),
        ...(input.childSessionId ? [`childSessionId: ${input.childSessionId}`] : []),
      ].join('\n')
      void this.chiefService
        .triggerProactiveWakeup({
          reason: `l3:${input.kind}`,
          wirePrompt,
          metadata: { level: 'L3', alertKind: input.kind },
        })
        .then((res) => {
          if (res.triggered) {
            this.recordProactiveTurn()
          } else {
            this.chiefService.enqueuePiggybackNote(`待关注：${input.title}`)
          }
        })
        .catch(() => {
          this.chiefService.enqueuePiggybackNote(`待关注：${input.title}`)
        })
    }
    return !alreadyExists
  }

  async flushPendingChildCompletions(): Promise<{
    readonly triggered: boolean
    readonly throttled: boolean
    readonly count: number
  }> {
    if (this.childFlushTimer !== undefined) {
      this.cancelTimeout(this.childFlushTimer)
      this.childFlushTimer = undefined
    }
    if (this.disposed || this.pendingChildSummaries.size === 0) {
      return { triggered: false, throttled: false, count: 0 }
    }
    const items = [...this.pendingChildSummaries.values()]
    this.pendingChildSummaries.clear()

    const summaryLines = items.map((item) => {
      const label = item.title ?? item.roleName ?? item.roleId
      const suffix = item.error ?? item.summary
      return `- [${item.kind}] ${label} (${item.childSessionId})${suffix ? `: ${suffix}` : ''}`
    })

    if (!this.canFireProactiveTurn()) {
      for (const line of summaryLines) {
        this.chiefService.enqueuePiggybackNote(`子任务结果 ${line}`)
      }
      return { triggered: false, throttled: true, count: items.length }
    }

    let res: { readonly triggered: boolean; readonly turnId?: string }
    try {
      res = await this.chiefService.triggerProactiveWakeup({
        reason: 'child_batch_completed',
        wirePrompt: [
          '[L2_CHILD_COMPLETIONS]',
          `mode: ${this.defaultAutonomy}`,
          ...summaryLines,
          '请简明汇总结论与下一步建议；默认仅观察与推荐，未经明确指令不要擅自派发新任务。',
        ].join('\n'),
        metadata: { level: 'L2', count: items.length },
      })
    } catch {
      for (const line of summaryLines) {
        this.chiefService.enqueuePiggybackNote(`子任务结果 ${line}`)
      }
      return { triggered: false, throttled: false, count: items.length }
    }
    if (!res.triggered) {
      for (const line of summaryLines) {
        this.chiefService.enqueuePiggybackNote(`子任务结果 ${line}`)
      }
      return { triggered: false, throttled: false, count: items.length }
    }
    this.recordProactiveTurn()
    return { triggered: true, throttled: false, count: items.length }
  }

  async flushPendingRouterBatch(): Promise<{
    readonly triggered: boolean
    readonly throttled: boolean
    readonly count: number
  }> {
    if (this.batchFlushTimer !== undefined) {
      this.cancelTimeout(this.batchFlushTimer)
      this.batchFlushTimer = undefined
    }
    if (this.disposed || this.pendingBatchItems.length === 0) {
      return { triggered: false, throttled: false, count: 0 }
    }
    const items = this.pendingBatchItems.splice(0, this.pendingBatchItems.length)
    const lines = items.map((item) => {
      const workRef = item.fromWorkId ? ` work=${item.fromWorkId}` : ''
      return `- [${item.source}]${workRef} ${item.actor}: ${item.text}`
    })

    // Evaluate optional auto-dispatch only for explicit `autonomy === 'auto'` works with review headroom.
    const kernel = this.workService?.getKernelIfOpen()
    let pendingReviews = 0
    if (kernel) {
      try {
        const bp = kernel.isReviewBackpressured()
        pendingReviews = bp.pendingReviews
        if (this.onAutoDispatchCandidate && pendingReviews < this.reviewBackpressureLimit) {
          for (const item of items) {
            if (!item.fromWorkId) continue
            const work = kernel.getWork(item.fromWorkId as Parameters<WorkKernel['getWork']>[0])
            if (work && work.autonomy === 'auto' && work.status === 'ready') {
              await this.onAutoDispatchCandidate({ workId: work.id, title: work.title })
            }
          }
        }
      } catch {
        // Never allow backpressure lookup failures to disrupt batch reporting.
      }
    }

    if (!this.canFireProactiveTurn()) {
      for (const line of lines) {
        this.chiefService.enqueuePiggybackNote(`回传 ${line}`)
      }
      return { triggered: false, throttled: true, count: items.length }
    }

    let res: { readonly triggered: boolean; readonly turnId?: string }
    try {
      res = await this.chiefService.triggerProactiveWakeup({
        reason: 'router_batch',
        wirePrompt: [
          '[L2_ROUTER_BATCH]',
          `mode: ${this.defaultAutonomy}`,
          `review_pending: ${pendingReviews}/${this.reviewBackpressureLimit}`,
          ...lines,
          '请简明归纳这批回传并给出建议；默认观察模式，除非对应 Work 为 auto 且待审积压 < 8，不要自动派发。',
        ].join('\n'),
        metadata: { level: 'L2', count: items.length },
      })
    } catch {
      for (const line of lines) {
        this.chiefService.enqueuePiggybackNote(`回传 ${line}`)
      }
      return { triggered: false, throttled: false, count: items.length }
    }
    if (!res.triggered) {
      for (const line of lines) {
        this.chiefService.enqueuePiggybackNote(`回传 ${line}`)
      }
      return { triggered: false, throttled: false, count: items.length }
    }
    this.recordProactiveTurn()
    return { triggered: true, throttled: false, count: items.length }
  }

  /** Periodic 0-Token hygiene check; strictly no-ops when Work SQLite is not open. */
  async runHygieneCheck(): Promise<boolean> {
    if (this.disposed || !this.workService) return false
    const kernel = this.workService.getKernelIfOpen()
    if (!kernel) return false
    try {
      const report = await kernel.runHygiene({ actor: 'chief:hygiene' })
      const changedCount =
        report.composted.length +
        report.cadences.reawakenedWorks.length +
        report.anchors.staleWorkIds.length
      if (changedCount > 0) {
        this.chiefService.enqueuePiggybackNote(
          `周期整理：归堆 ${report.composted.length}，重唤 ${report.cadences.reawakenedWorks.length}，待核查 ${report.anchors.staleWorkIds.length}`,
        )
        return true
      }
      return false
    } catch {
      return false
    }
  }

  getRateWindowCount(): number {
    this.pruneRateWindow(this.now())
    return this.proactiveTurnTimestamps.length
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.detachDelegation?.()
    this.detachRouterBatch?.()
    if (this.hygieneTimer !== undefined) {
      this.cancelInterval(this.hygieneTimer)
      this.hygieneTimer = undefined
    }
    if (this.childFlushTimer !== undefined) {
      this.cancelTimeout(this.childFlushTimer)
      this.childFlushTimer = undefined
    }
    if (this.batchFlushTimer !== undefined) {
      this.cancelTimeout(this.batchFlushTimer)
      this.batchFlushTimer = undefined
    }
    this.pendingChildSummaries.clear()
    this.pendingBatchItems.length = 0
    this.openL3AlertKeysByChild.clear()
  }
}
