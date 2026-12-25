import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { resolveMetisChiefRootDir } from '@metis/dsh-adapter'
import {
  CHIEF_METIS_ROLE_ID,
  type ChiefCancelRequest,
  type ChiefCancelResponse,
  type ChiefConfigRequest,
  type ChiefConfigResponse,
  type ChiefDelegationSummaryDto,
  type ChiefEventDto,
  type ChiefEventKind,
  type ChiefEventsQuery,
  type ChiefEventsResponse,
  type ChiefLiveTurnDto,
  type ChiefMemoryDecision,
  type ChiefMemoryGetResponse,
  type ChiefMemoryOpenThread,
  type ChiefMemorySnapshot,
  type ChiefMemoryUpdateRequest,
  type ChiefMemoryUpdateResponse,
  type ChiefMessageDto,
  type ChiefMessageKind,
  type ChiefMessageRole,
  type ChiefRolloverDto,
  type ChiefRolloverReason,
  type ChiefRolloverResponse,
  type ChiefSendRequest,
  type ChiefSendResponse,
  type ChiefStateResponse,
  type ChiefThreadDto,
  type ChiefTimelineQuery,
  type ChiefTimelineResponse,
  type ChiefViewportHint,
  type HostCreateSessionRequest,
  type HostCreateSessionResponse,
  type HostEnginesListResponse,
  type HostQueuedMessageItem,
  type HostSessionCancelRequest,
  type HostSessionCancelResponse,
  type HostSessionConfigRequest,
  type HostSessionConfigResponse,
  type HostSessionEventsQuery,
  type HostSessionEventsResponse,
  type HostSessionMutationResponse,
  type HostSessionPromptRequest,
  type HostSessionPromptResponse,
  type HostSessionSummary,
  type MetisSessionEvent,
} from '@metis/protocol'
import {
  DEFAULT_CHIEF_THREAD_ID,
  normalizeChiefMemorySnapshot,
  type ChiefMessageId,
  type ChiefMessageRecord,
  type ChiefRolloverRecord,
  type ChiefThreadRecord,
  type WorkKernel,
} from '@metis/work-core'
import {
  compileChiefBootContext,
  compileChiefLiveStatePrefix,
  hashWorkspaceCatalog,
  truncateUtf8Bytes,
  type ChiefRecentTurn,
  type ChiefWorkDeltaEvent,
  type ChiefWorkspaceSummary,
} from './chief-context.ts'
import type { HostPromptInternalOptions } from './host-runtime.ts'
import {
  isActiveDelegationSnapshotStatus,
  type DelegationChildSnapshot,
  type ReconciledPersistedChildResult,
} from './metis-delegation-service.ts'
import type { MetisRoleRegistry } from './roles.ts'
import type { SessionEventBus } from './session-event-bus.ts'

export const CHIEF_SOFT_ROLLOVER_WATERMARK = 0.72
export const CHIEF_HARD_ROLLOVER_WATERMARK = 0.85
export const CHIEF_MAX_EVENTS_RING = 512
export const CHIEF_MAX_EVENTS_WAIT_MS = 25_000
export const CHIEF_DEFAULT_SUMMARY_TIMEOUT_MS = 8_000
export const CHIEF_MIGRATION_BACKFILL_LIMIT = 40
export const CHIEF_MAX_PIGGYBACK_NOTES = 16
export const CHIEF_MAX_IDEMPOTENCY_CACHE = 256

const FORBIDDEN_CHIEF_ROOT_ENTRIES = ['.git', 'AGENTS.md', '.agents', '.envrc'] as const
const ROLLING_OVER_NOTICE = '正在无感衔接上下文…'
const ROLLED_OVER_MARKER = '已衔接上下文'

export type ChiefServiceStatus = 'idle' | 'running' | 'rolling_over' | 'error'

export class ChiefServiceError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Readonly<Record<string, unknown>>

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.name = 'ChiefServiceError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export interface ChiefHostRuntimeLike {
  listEngines?(): Promise<HostEnginesListResponse>
  createSession(req: HostCreateSessionRequest): Promise<HostCreateSessionResponse>
  sendPrompt(
    req: HostSessionPromptRequest,
    signal?: AbortSignal,
    extraInternalOpts?: HostPromptInternalOptions,
  ): Promise<HostSessionPromptResponse>
  cancelSession(req: HostSessionCancelRequest): Promise<HostSessionCancelResponse>
  setSessionConfig(req: HostSessionConfigRequest): Promise<HostSessionConfigResponse>
  reparentChildren?(fromParentSessionId: string, toParentSessionId: string): number | Promise<number>
  archiveSession(req: { readonly sessionId: string }): Promise<HostSessionMutationResponse>
  getSessionSummary(sessionId: string): Promise<HostSessionSummary | null>
  getSessionEvents(query: HostSessionEventsQuery): Promise<HostSessionEventsResponse>
}

export interface ChiefWorkServiceLike {
  getKernel(): WorkKernel
  getKernelIfOpen(): WorkKernel | null
}

export interface ChiefDelegationServiceLike {
  listChildrenForParent(
    parentSessionId: string,
    opts?: { readonly includeCompleted?: boolean },
  ): readonly DelegationChildSnapshot[]
  reparentActiveChildren(fromParentSessionId: string, toParentSessionId: string): number
  reconcilePersistedChildrenForParent?(
    parentSessionId: string,
    options?: {
      readonly turnEpochByChildId?: ReadonlyMap<string, number>
    },
  ): Promise<readonly ReconciledPersistedChildResult[]>
  cancelChild?(parentSessionId: string, childSessionId: string): Promise<boolean>
  pauseParentAutoWakeup?(
    parentSessionId: string,
    reason?: 'user_cancelled',
  ): void
}

export interface ChiefSessionPolicyRegistryLike {
  reparentChildren(fromParentSessionId: string, toParentSessionId: string): number
}

export interface ChiefMemorySummaryInput {
  readonly thread: ChiefThreadRecord
  readonly reason: ChiefRolloverReason
  readonly recentMessages: readonly ChiefMessageRecord[]
  readonly activeDelegations: readonly ChiefDelegationSummaryDto[]
  readonly signal: AbortSignal
}

export type ChiefMemorySummarizer = (
  input: ChiefMemorySummaryInput,
) => Promise<Partial<ChiefMemorySnapshot> | null>

export interface MetisChiefServiceOptions {
  readonly metisHome: string
  readonly hostRuntime: ChiefHostRuntimeLike
  readonly workService: ChiefWorkServiceLike
  readonly delegationService?: ChiefDelegationServiceLike
  readonly sessionPolicyRegistry?: ChiefSessionPolicyRegistryLike
  readonly roleRegistry?: Pick<MetisRoleRegistry, 'getRole'>
  readonly eventBus?: SessionEventBus
  readonly listRegisteredWorkspaces?: () => readonly (string | ChiefWorkspaceSummary)[]
  readonly summarizeMemory?: ChiefMemorySummarizer
  readonly summaryTimeoutMs?: number
  readonly softRolloverWatermark?: number
  readonly hardRolloverWatermark?: number
  readonly maxEventsRing?: number
  readonly now?: () => number
  readonly idGen?: () => string
  readonly setTimeout?: (fn: () => void, ms: number) => unknown
  readonly clearTimeout?: (handle: unknown) => void
  readonly threadId?: string
  readonly warn?: (message: string) => void
}

export interface ChiefAppendCardInput {
  readonly kind: Extract<
    ChiefMessageKind,
    'work_card' | 'delegation_card' | 'approval_card' | 'system_notice' | 'phase_divider'
  >
  readonly role?: ChiefMessageRole
  readonly contentMd: string
  readonly blocks?: readonly unknown[]
  readonly meta?: Readonly<Record<string, unknown>>
  readonly turnId?: string | null
  readonly dedupeKey?: string
}

export interface ChiefProactiveWakeupInput {
  readonly reason: string
  readonly wirePrompt: string
  readonly triggerText?: string
  readonly noticeText?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

interface PendingRolloverTarget {
  readonly provider?: string
  readonly engine?: string
  readonly model?: string
  readonly effort?: string
}

interface ActiveTurnState {
  readonly turnId: string
  readonly backingSessionId: string
  readonly startedAt: string
  contentMd: string
  thinking: string
  lastEventSeq: number
  isProactive: boolean
  completed: boolean
}

interface EventWaiter {
  readonly afterSeq: number
  readonly resolve: () => void
  timer?: unknown
  cleanupAbort?: () => void
}

function optTrimmedStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function clampWatermark(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= 1) return 1
  return value
}

function normalizeEngineFamily(raw: string | null | undefined): string {
  const trimmed = optTrimmedStr(raw)?.toLowerCase()
  if (!trimmed) return ''
  return trimmed.startsWith('acp:') ? trimmed : 'dsh'
}

function isSessionNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { readonly status?: unknown; readonly code?: unknown; readonly message?: unknown }
  if (rec.code === 'SESSION_NOT_FOUND' || rec.code === 'ERR_NOT_FOUND') return true
  if (rec.status === 404) return true
  const msg = typeof rec.message === 'string' ? rec.message : ''
  return /SESSION_NOT_FOUND|未找到.*会话|session not found/i.test(msg)
}

function toThreadDto(record: ChiefThreadRecord): ChiefThreadDto {
  return {
    id: record.id,
    activeSessionId: record.activeSessionId,
    activeEngine: record.activeEngine,
    activeProvider: record.activeProvider,
    activeModel: record.activeModel,
    activeEffort: record.activeEffort,
    memorySnapshot: record.memorySnapshot,
    memoryUpdatedAt: record.memoryUpdatedAt,
    memoryCoveredSeq: record.memoryCoveredSeq,
    contextWatermark: record.contextWatermark,
    rolloverCount: record.rolloverCount,
    lastWorkEventSeq: record.lastWorkEventSeq,
    lastWsCatalogHash: record.lastWsCatalogHash,
    revision: record.revision,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function toMessageDto(record: ChiefMessageRecord): ChiefMessageDto {
  return {
    seq: record.seq,
    id: record.id,
    threadId: record.threadId,
    kind: record.kind,
    role: record.role,
    backingSessionId: record.backingSessionId,
    backingEventSeq: record.backingEventSeq,
    turnId: record.turnId,
    contentMd: record.contentMd,
    blocks: record.blocks,
    meta: record.meta,
    createdAt: record.createdAt,
  }
}

function toRolloverDto(record: ChiefRolloverRecord): ChiefRolloverDto {
  return {
    id: record.id,
    threadId: record.threadId,
    fromSessionId: record.fromSessionId,
    toSessionId: record.toSessionId,
    fromEngine: record.fromEngine,
    toEngine: record.toEngine,
    fromModel: record.fromModel,
    toModel: record.toModel,
    reason: record.reason,
    watermarkAtRollover: record.watermarkAtRollover,
    summaryArtifactId: record.summaryArtifactId,
    memorySnapshot: record.memorySnapshot,
    tailMessageSeq: record.tailMessageSeq,
    createdAt: record.createdAt,
  }
}

const TERMINAL_DELEGATION_CARD_STATUSES = new Set([
  'completed',
  'error',
  'failed',
  'cancelled',
])

function formatDelegationStatusText(status: string): string {
  switch (status) {
    case 'running':
      return '执行中'
    case 'completed':
      return '已完成'
    case 'waiting_permission':
      return '等待权限确认'
    case 'waiting_question':
      return '等待回复'
    case 'cancelled':
      return '已停止'
    case 'error':
    case 'failed':
      return '异常'
    default:
      return status
  }
}

function toDelegationSummaryDto(snapshot: DelegationChildSnapshot): ChiefDelegationSummaryDto {
  return {
    childSessionId: snapshot.childSessionId,
    roleId: snapshot.roleId,
    ...(snapshot.roleName ? { roleName: snapshot.roleName } : {}),
    ...(snapshot.title ? { title: snapshot.title } : {}),
    ...(snapshot.cwd ? { cwd: snapshot.cwd, workspace: basename(snapshot.cwd) } : {}),
    ...(snapshot.workId ? { workId: snapshot.workId } : {}),
    status: snapshot.status,
    ...(snapshot.startedAtMs !== undefined ? { startedAtMs: snapshot.startedAtMs } : {}),
    ...(snapshot.lastActivityMs !== undefined ? { lastActivityMs: snapshot.lastActivityMs } : {}),
    ...(snapshot.summary ? { summary: snapshot.summary } : {}),
  }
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
 * Control-plane service managing the per-host singleton Metis Chief thread (`id = 'main'`),
 * backed by replaceable engine sessions inside the workspace-neutral `$METIS_HOME/work/chief`
 * directory.
 *
 * Hard invariants:
 * - Lazy initialization: construction does NOT open SQLite or create `$METIS_HOME/work/chief`.
 * - Workspace neutrality: never accepts caller-supplied `cwd` or `workspaceId`.
 * - Single-flight rollover with 0-Token deterministic memory fallback and child reparenting
 *   BEFORE archiving the old backing session.
 * - Clean human bubbles: `<METIS_CHIEF_LIVE_STATE>` and `<FOREGROUND_VIEWPORT_HINT>` are
 *   injected solely via `wirePrefixText`.
 */
export class MetisChiefService {
  readonly threadId: string
  readonly metisHome: string
  readonly chiefRootDir: string

  private readonly hostRuntime: ChiefHostRuntimeLike
  private readonly workService: ChiefWorkServiceLike
  private readonly delegationService?: ChiefDelegationServiceLike
  private readonly sessionPolicyRegistry?: ChiefSessionPolicyRegistryLike
  private readonly roleRegistry?: Pick<MetisRoleRegistry, 'getRole'>
  private readonly eventBus?: SessionEventBus
  private readonly listRegisteredWorkspaces?: () => readonly (string | ChiefWorkspaceSummary)[]
  private readonly summarizeMemory?: ChiefMemorySummarizer
  private readonly summaryTimeoutMs: number
  private readonly softRolloverWatermark: number
  private readonly hardRolloverWatermark: number
  private readonly maxEventsRing: number
  private readonly now: () => number
  private readonly idGen: () => string
  private readonly scheduleTimeout: (fn: () => void, ms: number) => unknown
  private readonly cancelTimeout: (handle: unknown) => void
  private readonly warn: (message: string) => void

  private status: ChiefServiceStatus = 'idle'
  private liveTurn: ChiefLiveTurnDto | null = null
  private activeTurn: ActiveTurnState | null = null
  private pendingAttentionCount = 0
  private pendingRolloverReason: ChiefRolloverReason | null = null
  private pendingRolloverTarget: PendingRolloverTarget | undefined
  private rolloverInFlight: Promise<ChiefRolloverResponse> | null = null
  private bootInFlight: Promise<{ thread: ChiefThreadRecord; rolledOver: boolean }> | null = null
  private migrationChecked = false
  private startupReconciled = false
  private migrationInFlight: Promise<void> | null = null
  private disposed = false

  private subscribedSessionId: string | null = null
  private detachEventBus?: () => void
  private readonly lastCursorBySessionId = new Map<string, number>()
  private readonly activeAttentionKeys = new Set<string>()
  private pumpInFlight = false
  private pumpDirty = false
  private turnCounter = 0

  private nextEventSeq = 1
  private readonly eventRing: ChiefEventDto[] = []
  private readonly eventWaiters = new Set<EventWaiter>()
  private readonly piggybackQueue: string[] = []
  private queuedMessages: readonly HostQueuedMessageItem[] = []
  private pendingQueuedHumanTurns: Array<{
    readonly turnId: string
    readonly backingSessionId: string
    readonly queueItemId?: string
  }> = []
  private readonly idempotencyCache = new Map<string, { readonly message: ChiefMessageDto; readonly turnId: string }>()
  private readonly delegationCardMessageIds = new Map<string, ChiefMessageId>()
  private readonly delegationCardStatusByKey = new Map<string, string>()
  private readonly delegationCardWorkIdByKey = new Map<string, string>()
  private readonly cardDedupeMessageIds = new Map<string, ChiefMessageId>()

  constructor(options: MetisChiefServiceOptions) {
    this.metisHome = options.metisHome
    this.chiefRootDir = resolveMetisChiefRootDir(options.metisHome)
    this.threadId = optTrimmedStr(options.threadId) ?? DEFAULT_CHIEF_THREAD_ID
    this.hostRuntime = options.hostRuntime
    this.workService = options.workService
    this.delegationService = options.delegationService
    this.sessionPolicyRegistry = options.sessionPolicyRegistry
    this.roleRegistry = options.roleRegistry
    this.eventBus = options.eventBus
    this.listRegisteredWorkspaces = options.listRegisteredWorkspaces
    this.summarizeMemory = options.summarizeMemory
    this.summaryTimeoutMs =
      typeof options.summaryTimeoutMs === 'number' &&
      Number.isFinite(options.summaryTimeoutMs) &&
      options.summaryTimeoutMs >= 10
        ? Math.floor(options.summaryTimeoutMs)
        : CHIEF_DEFAULT_SUMMARY_TIMEOUT_MS
    this.softRolloverWatermark =
      typeof options.softRolloverWatermark === 'number' &&
      Number.isFinite(options.softRolloverWatermark)
        ? clampWatermark(options.softRolloverWatermark)
        : CHIEF_SOFT_ROLLOVER_WATERMARK
    this.hardRolloverWatermark =
      typeof options.hardRolloverWatermark === 'number' &&
      Number.isFinite(options.hardRolloverWatermark)
        ? clampWatermark(options.hardRolloverWatermark)
        : CHIEF_HARD_ROLLOVER_WATERMARK
    this.maxEventsRing =
      typeof options.maxEventsRing === 'number' &&
      Number.isInteger(options.maxEventsRing) &&
      options.maxEventsRing >= 16
        ? options.maxEventsRing
        : CHIEF_MAX_EVENTS_RING
    this.now = options.now ?? (() => Date.now())
    this.idGen =
      options.idGen ??
      (() => {
        this.turnCounter += 1
        return `cturn_${this.now()}_${this.turnCounter}`
      })
    this.scheduleTimeout =
      options.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms))
    this.cancelTimeout =
      options.clearTimeout ??
      ((handle: unknown) => {
        globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)
      })
    this.warn = options.warn ?? ((msg: string) => console.warn(msg))
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString()
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new ChiefServiceError(503, 'SERVICE_DISPOSED', 'Metis Chief 服务已停止')
    }
  }

  /** Lazily create `$METIS_HOME/work/chief` with `0o700` and warn if repository markers exist. */
  private ensureChiefRootDir(): string {
    const existed = existsSync(this.chiefRootDir)
    mkdirSync(this.chiefRootDir, { recursive: true, mode: 0o700 })
    if (!existed && process.platform !== 'win32') {
      try {
        chmodSync(this.chiefRootDir, 0o700)
      } catch {
        // Best-effort hardening.
      }
    }
    for (const marker of FORBIDDEN_CHIEF_ROOT_ENTRIES) {
      const markerPath = join(this.chiefRootDir, marker)
      if (existsSync(markerPath)) {
        this.warn(
          `[metis-chief] Neutral chief root contains unexpected entry "${marker}" at ${markerPath}; chief must stay workspace-neutral.`,
        )
      }
    }
    return this.chiefRootDir
  }

  private getKernel(): WorkKernel {
    this.assertNotDisposed()
    return this.workService.getKernel()
  }

  private getWorkspaces(): ChiefWorkspaceSummary[] {
    if (!this.listRegisteredWorkspaces) return []
    try {
      const raw = this.listRegisteredWorkspaces()
      const seen = new Set<string>()
      const out: ChiefWorkspaceSummary[] = []
      for (const item of raw) {
        if (typeof item === 'string') {
          const path = item.trim()
          if (!path || seen.has(path)) continue
          seen.add(path)
          out.push({ path, label: basename(path) || path })
        } else if (item && typeof item.path === 'string') {
          const path = item.path.trim()
          if (!path || seen.has(path)) continue
          seen.add(path)
          out.push({
            path,
            ...(item.label?.trim() ? { label: item.label.trim() } : { label: basename(path) || path }),
            ...(item.branch?.trim() ? { branch: item.branch.trim() } : {}),
          })
        }
      }
      return out
    } catch {
      return []
    }
  }

  private collectLatestWorkEventSeq(kernel: WorkKernel): number {
    try {
      const latest = kernel.listEvents({ order: 'desc', limit: 1 })
      return latest[0]?.seq ?? 0
    } catch {
      return 0
    }
  }

  private collectWorkDeltaEvents(kernel: WorkKernel, afterSeq: number): ChiefWorkDeltaEvent[] {
    try {
      const events = kernel.listEvents({ afterSeq, order: 'asc', limit: 12 })
      return events.map((evt) => {
        const payloadTitle =
          typeof evt.payload.title === 'string'
            ? evt.payload.title
            : typeof evt.payload.reason === 'string'
              ? evt.payload.reason
              : undefined
        return {
          seq: evt.seq,
          type: evt.type,
          workId: evt.workId,
          ...(payloadTitle ? { summary: payloadTitle } : {}),
        }
      })
    } catch {
      return []
    }
  }

  private compileBootContextForThread(
    kernel: WorkKernel,
    memory: ChiefMemorySnapshot,
    recentTurns?: readonly ChiefRecentTurn[],
  ): {
    readonly bootContext: string
    readonly latestWorkEventSeq: number
    readonly wsCatalogHash: string
  } {
    const workspaces = this.getWorkspaces()
    const wsCatalogHash = hashWorkspaceCatalog(workspaces)
    const latestWorkEventSeq = this.collectLatestWorkEventSeq(kernel)
    let workCounts: Readonly<Record<string, number>> | undefined
    let backpressure:
      | { readonly backpressured: boolean; readonly pendingReviews: number; readonly maxPendingReviews: number }
      | undefined
    let topWorks: Array<{
      readonly id: string
      readonly title: string
      readonly status: string
      readonly projectKey: string | null
      readonly autonomy: string
      readonly priorityScore: number
    }> = []

    try {
      const digest = kernel.buildDigest({ topReadyLimit: 8 })
      workCounts = digest.counts
      backpressure = digest.backpressure
      const openWorks = kernel.listWorks({
        statuses: ['blocked', 'review', 'active', 'ready', 'shaping'],
        limit: 16,
      })
      topWorks = openWorks.map((w) => ({
        id: w.id,
        title: w.title,
        status: w.status,
        projectKey: w.projectKey,
        autonomy: w.autonomy,
        priorityScore: w.priorityScore,
      }))
    } catch {
      // Degrade cleanly if digest query fails.
    }

    const tailTurns =
      recentTurns ??
      kernel
        .listChiefMessages({ threadId: this.threadId, limit: 12 })
        .messages.filter((m) => m.kind === 'user' || m.kind === 'assistant')
        .slice(-6)
        .map((m) => ({ role: m.role, content: m.contentMd }))

    const bootContext = compileChiefBootContext({
      workspaces,
      workCounts,
      backpressure,
      topWorks,
      memory,
      recentTurns: tailTurns,
    })

    return { bootContext, latestWorkEventSeq, wsCatalogHash }
  }

  private emitEvent(kind: ChiefEventKind, patch: Omit<ChiefEventDto, 'eventSeq' | 'kind' | 'timestamp'> = {}): ChiefEventDto {
    const event: ChiefEventDto = {
      eventSeq: this.nextEventSeq,
      kind,
      timestamp: this.nowIso(),
      ...patch,
    }
    this.nextEventSeq += 1
    this.eventRing.push(event)
    while (this.eventRing.length > this.maxEventsRing) {
      this.eventRing.shift()
    }
    for (const waiter of [...this.eventWaiters]) {
      if (event.eventSeq > waiter.afterSeq) {
        this.wakeWaiter(waiter)
      }
    }
    return event
  }

  private wakeWaiter(waiter: EventWaiter): void {
    if (!this.eventWaiters.delete(waiter)) return
    if (waiter.timer !== undefined) {
      this.cancelTimeout(waiter.timer)
      waiter.timer = undefined
    }
    waiter.cleanupAbort?.()
    waiter.resolve()
  }

  private setStatus(next: ChiefServiceStatus, thread?: ChiefThreadRecord): void {
    if (this.status === next && !thread) return
    this.status = next
    this.emitEvent('state_changed', {
      status: this.status,
      pendingAttentionCount: this.pendingAttentionCount,
      queuedMessages: [...this.queuedMessages],
      ...(thread ? { thread: toThreadDto(thread) } : {}),
    })
  }

  private attachSessionSubscription(sessionId: string): void {
    if (this.subscribedSessionId === sessionId) return
    this.detachEventBus?.()
    this.detachEventBus = undefined
    this.subscribedSessionId = sessionId
    if (this.eventBus) {
      this.detachEventBus = this.eventBus.subscribe((sid) => {
        if (sid === this.subscribedSessionId) {
          void this.syncBackingEvents()
        }
      })
    }
  }

  private computeSeededCursor(
    kernel: WorkKernel,
    sessionId: string,
    summaryLastSeq?: number,
  ): number {
    const maxFromLedger =
      typeof kernel.getMaxChiefBackingEventSeq === 'function'
        ? kernel.getMaxChiefBackingEventSeq(sessionId, this.threadId)
        : 0
    const safeSummarySeq =
      typeof summaryLastSeq === 'number' && Number.isFinite(summaryLastSeq) && summaryLastSeq > 0
        ? Math.trunc(summaryLastSeq)
        : 0
    return Math.max(maxFromLedger, safeSummarySeq)
  }

  private seedBackingSessionCursor(sessionId: string, minSeq: number): void {
    const prev = this.lastCursorBySessionId.get(sessionId) ?? 0
    this.lastCursorBySessionId.set(sessionId, Math.max(prev, minSeq))
  }

  /**
   * Startup self-healing pass (idempotent, runs once per process):
   * 1. Pre-warms `delegationCardMessageIds` / status cache from persisted `chief_messages`.
   * 2. Reconciles persisted children via `delegationService.reconcilePersistedChildrenForParent`
   *    so live warm children stay active while crashed/cold `delegation_card` entries settle.
   * 3. Converges orphaned `status = 'running'` `delegation:*` Runs to `'cancelled'`.
   */
  private async reconcileStartupDelegationsAndRuns(
    kernel: WorkKernel,
    activeSessionId: string | null,
  ): Promise<void> {
    if (this.startupReconciled || this.disposed) return
    this.startupReconciled = true

    const recentMessages = kernel.listChiefMessages({
      threadId: this.threadId,
      limit: 200,
    }).messages

    const staleCardCandidates: Array<{
      readonly msg: ChiefMessageRecord
      readonly childSessionId: string
      readonly turnEpoch: number
      readonly key: string
    }> = []

    const maxTurnEpochByChildId = new Map<string, number>()

    for (const msg of recentMessages) {
      if (msg.kind !== 'delegation_card') continue
      const childSessionId = optTrimmedStr(msg.meta.childSessionId)
      if (!childSessionId) continue
      const turnEpoch =
        typeof msg.meta.turnEpoch === 'number' && Number.isFinite(msg.meta.turnEpoch)
          ? Math.trunc(msg.meta.turnEpoch)
          : 0
      if (turnEpoch >= 1) {
        const prevMax = maxTurnEpochByChildId.get(childSessionId) ?? 0
        if (turnEpoch > prevMax) {
          maxTurnEpochByChildId.set(childSessionId, turnEpoch)
        }
      }
      const key = `${childSessionId}:${turnEpoch}`
      this.delegationCardMessageIds.set(key, msg.id)
      const cardStatus = optTrimmedStr(msg.meta.status)
      if (cardStatus) {
        this.delegationCardStatusByKey.set(key, cardStatus)
      }
      const cardWorkId = optTrimmedStr(msg.meta.workId)
      if (cardWorkId) {
        this.delegationCardWorkIdByKey.set(key, cardWorkId)
      }
      if (cardStatus && isActiveDelegationSnapshotStatus(cardStatus)) {
        staleCardCandidates.push({ msg, childSessionId, turnEpoch, key })
      }
    }

    const reconciledList =
      activeSessionId && this.delegationService?.reconcilePersistedChildrenForParent
        ? await this.delegationService
            .reconcilePersistedChildrenForParent(activeSessionId, {
              turnEpochByChildId: maxTurnEpochByChildId,
            })
            .catch(() => [] as readonly ReconciledPersistedChildResult[])
        : []
    const reconciledById = new Map<string, ReconciledPersistedChildResult>()
    for (const item of reconciledList) {
      reconciledById.set(item.childSessionId, item)
    }

    const summaryCache = new Map<string, HostSessionSummary | null>()
    const inspectSummaryOnce = async (childSid: string): Promise<HostSessionSummary | null> => {
      if (summaryCache.has(childSid)) {
        return summaryCache.get(childSid) ?? null
      }
      const summary = await this.hostRuntime.getSessionSummary(childSid).catch(() => null)
      summaryCache.set(childSid, summary)
      return summary
    }

    for (const candidate of staleCardCandidates) {
      if (this.disposed) return
      const rec = reconciledById.get(candidate.childSessionId)
      if (rec?.status === 'rehydrated_active') {
        continue
      }
      let settledStatus: 'completed' | 'error' | 'cancelled' | null = null
      if (rec) {
        settledStatus = rec.status
      } else {
        const summary = await inspectSummaryOnce(candidate.childSessionId)
        if (
          summary &&
          !summary.archived &&
          (summary.state === 'running' ||
            summary.state === 'approval' ||
            summary.state === 'question')
        ) {
          continue
        }
        settledStatus =
          summary?.state === 'error'
            ? 'error'
            : summary && !summary.archived && summary.state === 'idle' && (summary.lastSeq ?? 0) > 0
              ? 'completed'
              : 'cancelled'
      }
      if (!settledStatus) continue

      const label =
        optTrimmedStr(candidate.msg.meta.title) ??
        optTrimmedStr(candidate.msg.meta.roleName) ??
        optTrimmedStr(candidate.msg.meta.roleId) ??
        candidate.childSessionId
      const ws =
        optTrimmedStr(candidate.msg.meta.workspace) ??
        (optTrimmedStr(candidate.msg.meta.cwd)
          ? basename(optTrimmedStr(candidate.msg.meta.cwd)!)
          : undefined)
      const detail =
        optTrimmedStr(candidate.msg.meta.error) ?? optTrimmedStr(candidate.msg.meta.summary)
      const nextContentMd = `${label}${ws ? ` · ${ws}` : ''} — ${formatDelegationStatusText(settledStatus)}${detail ? `\n${truncateUtf8Bytes(detail, 240)}` : ''}`
      try {
        kernel.updateChiefMessage(candidate.msg.id, {
          contentMd: nextContentMd,
          meta: {
            ...candidate.msg.meta,
            status: settledStatus,
          },
        })
        this.delegationCardStatusByKey.set(candidate.key, settledStatus)
      } catch {
        // Best-effort startup card reconciliation.
      }
    }

    // Converge zombie delegation runs left in `running` state across host restarts,
    // aligning terminal Run status (`completed` / `failed` / `cancelled`) with child state.
    const runningRuns = kernel.listRuns({ statuses: ['running'], limit: 200 })
    for (const run of runningRuns) {
      if (this.disposed) return
      if (!run.executorId.startsWith('delegation:')) continue
      const parts = run.executorId.split(':')
      const childSid = parts.slice(2).join(':').trim()
      let targetRunStatus: 'completed' | 'failed' | 'cancelled' = 'cancelled'
      let targetSummary = 'Interrupted by host restart'
      if (childSid) {
        const rec = reconciledById.get(childSid)
        if (rec?.status === 'rehydrated_active') {
          continue
        }
        if (rec) {
          if (rec.status === 'completed') {
            targetRunStatus = 'completed'
            targetSummary = 'Completed before host restart'
          } else if (rec.status === 'error') {
            targetRunStatus = 'failed'
            targetSummary = 'Failed before host restart'
          }
        } else {
          const summary = await inspectSummaryOnce(childSid)
          if (
            summary &&
            !summary.archived &&
            (summary.state === 'running' ||
              summary.state === 'approval' ||
              summary.state === 'question')
          ) {
            continue
          }
          if (summary?.state === 'error') {
            targetRunStatus = 'failed'
            targetSummary = 'Failed before host restart'
          } else if (
            summary &&
            !summary.archived &&
            summary.state === 'idle' &&
            (summary.lastSeq ?? 0) > 0
          ) {
            targetRunStatus = 'completed'
            targetSummary = 'Completed before host restart'
          }
        }
      }
      try {
        kernel.updateRun(run.id, {
          status: targetRunStatus,
          summary: truncateUtf8Bytes(targetSummary, 500),
        })
      } catch {
        // Best-effort startup run cleanup.
      }
    }
  }

  /** Idempotent single-flight v1 coordinator -> v2 Chief timeline backfill and restart cursor seeding. */
  private async ensureMigratedFromV1(): Promise<ChiefThreadRecord> {
    const kernel = this.getKernel()
    const thread = kernel.getOrCreateChiefThread(this.threadId)
    const activeSessionId = thread.activeSessionId
    if (activeSessionId) {
      this.attachSessionSubscription(activeSessionId)
    }
    if (this.migrationChecked) {
      return thread
    }
    if (this.migrationInFlight) {
      await this.migrationInFlight
      return kernel.getOrCreateChiefThread(this.threadId)
    }
    if (!activeSessionId) {
      await this.reconcileStartupDelegationsAndRuns(kernel, null)
      this.migrationChecked = true
      return thread
    }

    const run = (async (): Promise<void> => {
      await this.reconcileStartupDelegationsAndRuns(kernel, activeSessionId)
      const existingMessages = kernel.listChiefMessages({ threadId: this.threadId, limit: 1 })
      let summaryReadOk = true
      const summary = await this.hostRuntime
        .getSessionSummary(activeSessionId)
        .catch(() => {
          summaryReadOk = false
          return null
        })
      const outsideNeutralRoot =
        summary?.cwd !== undefined &&
        summary.cwd.trim().length > 0 &&
        summary.cwd.trim() !== this.chiefRootDir

      if (existingMessages.latestSeq === 0) {
        try {
          const history = await this.hostRuntime.getSessionEvents({
            sessionId: activeSessionId,
            sinceSeq: 0,
            limit: 200,
          })
          const turns = history.events
            .filter(
              (evt): evt is Extract<MetisSessionEvent, { kind: 'user_message' | 'assistant_message' }> =>
                (evt.kind === 'user_message' || evt.kind === 'assistant_message') &&
                evt.text.trim().length > 0 &&
                (evt.kind !== 'user_message' || !evt.isChunk),
            )
            .slice(-CHIEF_MIGRATION_BACKFILL_LIMIT)

          for (const evt of turns) {
            const isUser = evt.kind === 'user_message'
            kernel.appendChiefMessage({
              threadId: this.threadId,
              kind: isUser ? 'user' : 'assistant',
              role: isUser ? 'user' : 'assistant',
              backingSessionId: activeSessionId,
              backingEventSeq: evt.seq,
              contentMd: evt.text,
              meta: { migratedFromV1: true },
              createdAt: typeof evt.timestampMs === 'number'
                ? new Date(evt.timestampMs).toISOString()
                : this.nowIso(),
            })
          }
          const lastTurnSeq = turns.length > 0 ? turns[turns.length - 1]!.seq : 0
          const seeded = Math.max(
            this.computeSeededCursor(kernel, activeSessionId, summary?.lastSeq),
            history.lastSeq,
            lastTurnSeq,
          )
          this.seedBackingSessionCursor(activeSessionId, seeded)
          if (turns.length > 0 || outsideNeutralRoot || thread.memorySnapshot.legacyCoordinatorRefs) {
            this.pendingRolloverReason = 'initial'
          }
          if (summaryReadOk) {
            this.migrationChecked = true
          }
        } catch {
          // Best-effort backfill; seed cursor and keep migrationChecked=false so failures can retry.
          const seeded = this.computeSeededCursor(kernel, activeSessionId, summary?.lastSeq)
          this.seedBackingSessionCursor(activeSessionId, seeded)
          if (outsideNeutralRoot) {
            this.pendingRolloverReason = 'initial'
          }
        }
      } else {
        const seeded = this.computeSeededCursor(kernel, activeSessionId, summary?.lastSeq)
        this.seedBackingSessionCursor(activeSessionId, seeded)
        if (outsideNeutralRoot) {
          this.pendingRolloverReason = 'initial'
        }
        if (summaryReadOk) {
          this.migrationChecked = true
        }
      }
    })().finally(() => {
      this.migrationInFlight = null
    })

    this.migrationInFlight = run
    await run
    return kernel.getOrCreateChiefThread(this.threadId)
  }

  private async resolveTargetConfig(
    thread: ChiefThreadRecord,
    override?: PendingRolloverTarget,
  ): Promise<{
    readonly provider?: string
    readonly engine?: string
    readonly model?: string
    readonly effort?: string
  }> {
    const roleRuntime = this.roleRegistry?.getRole(CHIEF_METIS_ROLE_ID)?.runtime
    let provider =
      optTrimmedStr(override?.provider) ??
      optTrimmedStr(thread.activeProvider) ??
      optTrimmedStr(thread.activeEngine) ??
      optTrimmedStr(roleRuntime?.engineAffinity)
    const model =
      optTrimmedStr(override?.model) ??
      optTrimmedStr(thread.activeModel) ??
      optTrimmedStr(roleRuntime?.preferredModel)
    const effort =
      optTrimmedStr(override?.effort) ??
      optTrimmedStr(thread.activeEffort) ??
      optTrimmedStr(roleRuntime?.effort)

    if (!provider && typeof this.hostRuntime.listEngines === 'function') {
      try {
        const listed = await this.hostRuntime.listEngines()
        const available = listed.engines.filter((e) => e.available)
        const preferred =
          available.find((e) => e.engineId === 'dsh') ??
          available.find((e) => e.protocol === 'acp') ??
          available[0]
        if (preferred) {
          provider =
            preferred.protocol === 'acp' && !preferred.engineId.startsWith('acp:')
              ? `acp:${preferred.engineId}`
              : preferred.engineId
        }
      } catch {
        // Allow hostRuntime.createSession to pick its default engine.
      }
    }

    const engine = optTrimmedStr(override?.engine) ?? provider
    return {
      ...(provider ? { provider } : {}),
      ...(engine ? { engine } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    }
  }

  private async createFreshBackingSession(
    kernel: WorkKernel,
    memory: ChiefMemorySnapshot,
    target: {
      readonly provider?: string
      readonly engine?: string
      readonly model?: string
      readonly effort?: string
    },
    recentTurns?: readonly ChiefRecentTurn[],
  ): Promise<{
    readonly sessionId: string
    readonly engine: string | null
    readonly provider: string | null
    readonly model: string | null
    readonly effort: string | null
    readonly latestWorkEventSeq: number
    readonly wsCatalogHash: string
  }> {
    const cwd = this.ensureChiefRootDir()
    const { bootContext, latestWorkEventSeq, wsCatalogHash } = this.compileBootContextForThread(
      kernel,
      memory,
      recentTurns,
    )

    const createReq: HostCreateSessionRequest = {
      origin: 'chief',
      roleId: CHIEF_METIS_ROLE_ID,
      cwd,
      title: 'Metis',
      ...(target.provider ? { provider: target.provider } : {}),
      ...(target.model ? { model: target.model } : {}),
      ...(target.effort ? { reasoningEffort: target.effort } : {}),
      systemPromptAppend: bootContext,
    }

    const created = await this.hostRuntime.createSession(createReq)
    const sessionId = optTrimmedStr(created.sessionId) ?? optTrimmedStr(created.session?.sessionId)
    if (!sessionId) {
      throw new ChiefServiceError(503, 'EXECUTOR_UNAVAILABLE', '未能创建 Metis 主控会话')
    }

    const resolvedEngine =
      optTrimmedStr(created.session?.engineId) ??
      optTrimmedStr(created.session?.provider) ??
      target.engine ??
      target.provider ??
      null
    const resolvedProvider =
      optTrimmedStr(created.session?.provider) ??
      target.provider ??
      resolvedEngine
    const resolvedModel = optTrimmedStr(created.session?.model) ?? target.model ?? null
    const resolvedEffort = optTrimmedStr(created.session?.effort) ?? target.effort ?? null

    this.lastCursorBySessionId.set(sessionId, created.session?.lastSeq ?? 0)
    this.attachSessionSubscription(sessionId)

    return {
      sessionId,
      engine: resolvedEngine,
      provider: resolvedProvider,
      model: resolvedModel,
      effort: resolvedEffort,
      latestWorkEventSeq,
      wsCatalogHash,
    }
  }

  private async ensureBackingSessionReady(): Promise<{
    thread: ChiefThreadRecord
    rolledOver: boolean
  }> {
    if (this.bootInFlight) {
      return this.bootInFlight
    }
    const promise = this.performEnsureBackingSessionReady().finally(() => {
      this.bootInFlight = null
    })
    this.bootInFlight = promise
    return promise
  }

  private async performEnsureBackingSessionReady(): Promise<{
    thread: ChiefThreadRecord
    rolledOver: boolean
  }> {
    if (this.rolloverInFlight) {
      await this.rolloverInFlight
    }
    const kernel = this.getKernel()
    let thread = await this.ensureMigratedFromV1()

    if (!thread.activeSessionId) {
      const target = await this.resolveTargetConfig(thread)
      const created = await this.createFreshBackingSession(kernel, thread.memorySnapshot, target)
      thread = kernel.updateChiefThread(this.threadId, {
        activeSessionId: created.sessionId,
        activeEngine: created.engine,
        activeProvider: created.provider,
        activeModel: created.model,
        activeEffort: created.effort,
        lastWorkEventSeq: created.latestWorkEventSeq,
        lastWsCatalogHash: created.wsCatalogHash,
        contextWatermark: 0,
      })
      this.emitEvent('state_changed', {
        thread: toThreadDto(thread),
        status: this.status,
        pendingAttentionCount: this.pendingAttentionCount,
      })
      return { thread, rolledOver: false }
    }

    if (this.pendingRolloverReason) {
      const reason = this.pendingRolloverReason
      const target = this.pendingRolloverTarget
      const rolled = await this.rollover(reason, target ? { target } : undefined)
      return {
        thread: kernel.getOrCreateChiefThread(this.threadId),
        rolledOver: Boolean(rolled.rollover.toSessionId),
      }
    }

    if (thread.contextWatermark >= this.hardRolloverWatermark) {
      await this.rollover('watermark')
      return {
        thread: kernel.getOrCreateChiefThread(this.threadId),
        rolledOver: true,
      }
    }

    return { thread, rolledOver: false }
  }

  private buildDeterministicMemorySnapshot(
    existing: ChiefMemorySnapshot,
    recentMessages: readonly ChiefMessageRecord[],
    activeDelegations: readonly ChiefDelegationSummaryDto[],
    kernel: WorkKernel,
  ): ChiefMemorySnapshot {
    const openThreads: ChiefMemoryOpenThread[] = []
    const seenKeys = new Set<string>()

    for (const del of activeDelegations) {
      if (del.status === 'completed' || del.status === 'idle') continue
      const key = `child:${del.childSessionId}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      openThreads.push({
        topic: truncateUtf8Bytes(del.title ?? `${del.roleId} task`, 80),
        childSessionId: del.childSessionId,
        ...(del.workspace ? { workspace: del.workspace } : {}),
        status: del.status,
      })
    }

    try {
      const openWorks = kernel.listWorks({
        statuses: ['blocked', 'review', 'active'],
        limit: 8,
      })
      for (const work of openWorks) {
        if (openThreads.length >= 12) break
        const key = `work:${work.id}`
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
        openThreads.push({
          topic: truncateUtf8Bytes(work.title, 80),
          workId: work.id,
          ...(work.projectKey ? { workspace: work.projectKey } : {}),
          status: work.status,
        })
      }
    } catch {
      // Preserve existing threads if Work query fails.
    }

    if (openThreads.length === 0 && existing.openThreads.length > 0) {
      openThreads.push(...existing.openThreads)
    }

    const digestParts: string[] = []
    for (const msg of recentMessages.slice(-6)) {
      if (msg.kind !== 'user' && msg.kind !== 'assistant') continue
      const tag = msg.role === 'user' ? 'U' : 'A'
      const text = msg.contentMd.replace(/\s+/g, ' ').trim()
      if (!text) continue
      digestParts.push(`${tag}: ${truncateUtf8Bytes(text, 120)}`)
    }

    const recentRolloverDigest =
      digestParts.length > 0
        ? truncateUtf8Bytes(digestParts.join(' | '), 850)
        : existing.recentRolloverDigest

    return normalizeChiefMemorySnapshot({
      schemaVersion: 1,
      userPreferences: existing.userPreferences,
      activeDecisions: existing.activeDecisions,
      openThreads,
      recentRolloverDigest,
      ...(existing.legacyCoordinatorRefs
        ? { legacyCoordinatorRefs: existing.legacyCoordinatorRefs }
        : {}),
    })
  }

  private async buildRolloverMemory(
    kernel: WorkKernel,
    thread: ChiefThreadRecord,
    reason: ChiefRolloverReason,
    recentMessages: readonly ChiefMessageRecord[],
    activeDelegations: readonly ChiefDelegationSummaryDto[],
  ): Promise<{ readonly snapshot: ChiefMemorySnapshot; readonly usedFallback: boolean }> {
    const fallback = this.buildDeterministicMemorySnapshot(
      thread.memorySnapshot,
      recentMessages,
      activeDelegations,
      kernel,
    )
    if (!this.summarizeMemory) {
      return { snapshot: fallback, usedFallback: true }
    }

    const ac = new AbortController()
    let timeoutHandle: unknown
    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        timeoutHandle = this.scheduleTimeout(() => {
          ac.abort()
          resolve(null)
        }, this.summaryTimeoutMs)
        unrefTimerHandle(timeoutHandle)
      })
      const summary = await Promise.race([
        this.summarizeMemory({
          thread,
          reason,
          recentMessages,
          activeDelegations,
          signal: ac.signal,
        }).catch(() => null),
        timeoutPromise,
      ])
      if (!summary) {
        return { snapshot: fallback, usedFallback: true }
      }
      const merged = normalizeChiefMemorySnapshot({
        schemaVersion: 1,
        userPreferences: summary.userPreferences ?? fallback.userPreferences,
        activeDecisions: summary.activeDecisions ?? fallback.activeDecisions,
        openThreads: summary.openThreads ?? fallback.openThreads,
        recentRolloverDigest: summary.recentRolloverDigest ?? fallback.recentRolloverDigest,
        ...(thread.memorySnapshot.legacyCoordinatorRefs
          ? { legacyCoordinatorRefs: thread.memorySnapshot.legacyCoordinatorRefs }
          : {}),
      })
      return { snapshot: merged, usedFallback: false }
    } catch {
      return { snapshot: fallback, usedFallback: true }
    } finally {
      if (timeoutHandle !== undefined) {
        this.cancelTimeout(timeoutHandle)
      }
    }
  }

  /** Non-opening ownership check so foreign coding sessions never open SQLite or pollute Chief. */
  ownsParentSession(sessionId: string): boolean {
    const target = optTrimmedStr(sessionId)
    if (!target) return false
    if (this.subscribedSessionId === target) return true
    const kernel = this.workService.getKernelIfOpen()
    const activeSessionId = kernel?.getChiefThread(this.threadId)?.activeSessionId
    return activeSessionId === target
  }

  getActiveDelegations(): ChiefDelegationSummaryDto[] {
    if (!this.delegationService) return []
    const kernel = this.workService.getKernelIfOpen()
    const activeSessionId = kernel?.getChiefThread(this.threadId)?.activeSessionId
    if (!activeSessionId) return []
    return this.delegationService
      .listChildrenForParent(activeSessionId, { includeCompleted: false })
      .filter((snap) => !snap.completed && isActiveDelegationSnapshotStatus(snap.status))
      .map(toDelegationSummaryDto)
  }

  isBusy(): boolean {
    return this.status === 'running' || this.status === 'rolling_over' || this.rolloverInFlight !== null
  }

  async getState(): Promise<ChiefStateResponse> {
    const thread = await this.ensureMigratedFromV1()
    const kernel = this.getKernel()
    const msgMeta = kernel.listChiefMessages({ threadId: this.threadId, limit: 1 })
    const rollovers = kernel.listChiefRollovers({ threadId: this.threadId, limit: 10 })
    return {
      ok: true,
      supported: true,
      thread: toThreadDto(thread),
      status: this.status,
      activeDelegations: this.getActiveDelegations(),
      pendingAttentionCount: this.pendingAttentionCount,
      latestSeq: msgMeta.latestSeq,
      queuedMessages: [...this.queuedMessages],
      recentRollovers: rollovers.map(toRolloverDto),
    }
  }

  async getTimeline(query: ChiefTimelineQuery = {}): Promise<ChiefTimelineResponse> {
    await this.ensureMigratedFromV1()
    const kernel = this.getKernel()
    const rawLimit = query.limit ?? 50
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 50
    const result = kernel.listChiefMessages({
      threadId: this.threadId,
      ...(query.beforeSeq !== undefined ? { beforeSeq: query.beforeSeq } : {}),
      ...(query.afterSeq !== undefined ? { afterSeq: query.afterSeq } : {}),
      limit,
    })
    return {
      ok: true,
      threadId: this.threadId,
      messages: result.messages.map(toMessageDto),
      hasMoreBefore: result.hasMoreBefore,
      latestSeq: result.latestSeq,
      liveTurn: this.liveTurn,
      status: this.status,
    }
  }

  async send(req: ChiefSendRequest): Promise<ChiefSendResponse> {
    this.assertNotDisposed()
    const text = typeof req.text === 'string' ? req.text : ''
    const hasContent =
      text.trim().length > 0 ||
      Boolean(req.contentParts && req.contentParts.length > 0) ||
      Boolean(req.attachments && req.attachments.length > 0) ||
      Boolean(req.resourceLinks && req.resourceLinks.length > 0)
    if (!hasContent) {
      throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', '消息内容不能为空')
    }

    const idempotencyKey = optTrimmedStr(req.idempotencyKey)
    const kernel = this.getKernel()
    if (idempotencyKey) {
      const cached = this.idempotencyCache.get(idempotencyKey)
      if (cached) {
        return { ok: true, message: cached.message, turnId: cached.turnId }
      }
      const recent = kernel.listChiefMessages({ threadId: this.threadId, limit: 50 })
      const hit = recent.messages.find(
        (m) =>
          m.kind === 'user' &&
          m.meta.idempotencyKey === idempotencyKey &&
          m.meta.sendFailed !== true,
      )
      if (hit) {
        const dto = toMessageDto(hit)
        const existingTurnId = hit.turnId ?? hit.id
        this.rememberIdempotency(idempotencyKey, dto, existingTurnId)
        return { ok: true, message: dto, turnId: existingTurnId }
      }
    }

    const userMsgMetaBase: Record<string, unknown> = {
      ...(req.viewportHint ? { viewportHint: req.viewportHint } : {}),
    }
    const turnId = this.idGen()
    const userMsgRecord = kernel.appendChiefMessage({
      threadId: this.threadId,
      kind: 'user',
      role: 'user',
      turnId,
      contentMd: text,
      meta: userMsgMetaBase,
      createdAt: this.nowIso(),
    })
    const userMsgDto = toMessageDto(userMsgRecord)
    this.emitEvent('message_appended', { message: userMsgDto })

    // If a rollover is in flight, wait for it cleanly before sending.
    if (this.rolloverInFlight) {
      await this.rolloverInFlight
    }
    if (this.activeTurn) {
      await this.syncBackingEvents()
    }

    let thread: ChiefThreadRecord
    let rolledOver: boolean
    try {
      const ready = await this.ensureBackingSessionReady()
      thread = ready.thread
      rolledOver = ready.rolledOver
    } catch (err) {
      kernel.updateChiefMessage(userMsgRecord.id, {
        meta: { ...userMsgMetaBase, sendFailed: true },
      })
      throw err
    }
    let backingSessionId = thread.activeSessionId!

    // Record user message's backing session reference once known.
    kernel.updateChiefMessage(userMsgRecord.id, { backingSessionId })

    const drainedPiggyback = this.piggybackQueue.splice(0, this.piggybackQueue.length)
    const buildPrefix = (currentThread: ChiefThreadRecord): {
      readonly wirePrefixText: string | null
      readonly latestWorkEventSeq: number
      readonly currentWsCatalogHash: string
    } => {
      const workspaces = this.getWorkspaces()
      const currentWsCatalogHash = hashWorkspaceCatalog(workspaces)
      const latestWorkEventSeq = this.collectLatestWorkEventSeq(kernel)
      const deltaEvents =
        latestWorkEventSeq > currentThread.lastWorkEventSeq
          ? this.collectWorkDeltaEvents(kernel, currentThread.lastWorkEventSeq)
          : []
      const wirePrefixText = compileChiefLiveStatePrefix({
        latestWorkEventSeq,
        lastWorkEventSeq: currentThread.lastWorkEventSeq,
        currentWsCatalogHash,
        lastWsCatalogHash: currentThread.lastWsCatalogHash,
        workspaces,
        deltaEvents,
        piggybackNotes: drainedPiggyback,
        viewportHint: req.viewportHint,
      })
      return { wirePrefixText, latestWorkEventSeq, currentWsCatalogHash }
    }

    let prefix = buildPrefix(thread)
    const sendToSession = async (
      sessionId: string,
      wirePrefixText: string | null,
      effectiveMode: ChiefSendRequest['mode'],
    ): Promise<HostSessionPromptResponse> => {
      const promptReq: HostSessionPromptRequest = {
        sessionId,
        text,
        ...(req.contentParts ? { contentParts: req.contentParts } : {}),
        ...(req.attachments ? { attachments: req.attachments } : {}),
        ...(req.resourceLinks ? { resourceLinks: req.resourceLinks } : {}),
        ...(effectiveMode ? { mode: effectiveMode } : {}),
        requestId: turnId,
      }
      return this.hostRuntime.sendPrompt(
        promptReq,
        undefined,
        wirePrefixText ? { wirePrefixText, promptOrigin: 'user' } : undefined,
      )
    }

    const startedAt = this.nowIso()
    let startedActiveTurn = false
    const beginActiveTurn = (sessionId: string): void => {
      startedActiveTurn = true
      this.activeTurn = {
        turnId,
        backingSessionId: sessionId,
        startedAt,
        contentMd: '',
        thinking: '',
        lastEventSeq: this.lastCursorBySessionId.get(sessionId) ?? 0,
        isProactive: false,
        completed: false,
      }
      this.liveTurn = {
        turnId,
        status: 'running',
        contentMd: '',
        blocks: [],
        startedAt,
        updatedAt: startedAt,
      }
      this.setStatus('running', thread)
      this.emitEvent('live_turn_delta', { liveTurn: this.liveTurn })
    }

    const clearFailedActiveTurn = (targetThread: ChiefThreadRecord): void => {
      // Only clear live state and mark status='error' when this send created the active turn;
      // never clobber an already-running turn on a concurrent/queued send failure.
      if (!startedActiveTurn || this.activeTurn?.turnId !== turnId) {
        return
      }
      this.activeTurn = null
      this.liveTurn = null
      this.emitEvent('live_turn_cleared', { liveTurn: null })
      this.setStatus('error', targetThread)
    }

    const hadActiveTurn =
      this.activeTurn !== null && this.activeTurn.backingSessionId === backingSessionId
    const effectiveMode = req.mode ?? (hadActiveTurn ? 'queue' : undefined)
    if (!hadActiveTurn) {
      beginActiveTurn(backingSessionId)
    }

    let promptRes: HostSessionPromptResponse
    try {
      promptRes = await sendToSession(backingSessionId, prefix.wirePrefixText, effectiveMode)
    } catch (err) {
      if (isSessionNotFoundError(err)) {
        // Crash/eviction self-healing: rollover once to a fresh backing session and retry.
        await this.rollover('recovery')
        rolledOver = true
        thread = kernel.getOrCreateChiefThread(this.threadId)
        backingSessionId = thread.activeSessionId!
        prefix = buildPrefix(thread)
        beginActiveTurn(backingSessionId)
        try {
          promptRes = await sendToSession(backingSessionId, prefix.wirePrefixText, req.mode)
        } catch (retryErr) {
          this.restorePiggybackNotes(drainedPiggyback)
          clearFailedActiveTurn(thread)
          kernel.updateChiefMessage(userMsgRecord.id, {
            backingSessionId,
            meta: { ...userMsgMetaBase, sendFailed: true },
          })
          throw retryErr
        }
      } else {
        this.restorePiggybackNotes(drainedPiggyback)
        clearFailedActiveTurn(thread)
        kernel.updateChiefMessage(userMsgRecord.id, {
          backingSessionId,
          meta: { ...userMsgMetaBase, sendFailed: true },
        })
        throw err
      }
    }

    const committedMeta: Record<string, unknown> = {
      ...userMsgMetaBase,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(promptRes.queueItemId ? { queueItemId: promptRes.queueItemId } : {}),
    }
    const committedUserMsg = kernel.updateChiefMessage(userMsgRecord.id, {
      backingSessionId,
      meta: committedMeta,
    })
    const committedUserDto = toMessageDto(committedUserMsg)
    if (idempotencyKey) {
      this.rememberIdempotency(idempotencyKey, committedUserDto, turnId)
    }

    thread = kernel.updateChiefThread(this.threadId, {
      lastWorkEventSeq: prefix.latestWorkEventSeq,
      lastWsCatalogHash: prefix.currentWsCatalogHash,
    })

    const wasQueued =
      !rolledOver &&
      (promptRes.queued === true ||
        (promptRes.queued === undefined && hadActiveTurn && effectiveMode !== 'steer'))
    if (wasQueued) {
      this.pendingQueuedHumanTurns.push({
        turnId,
        backingSessionId,
        ...(promptRes.queueItemId ? { queueItemId: promptRes.queueItemId } : {}),
      })
    } else if (!startedActiveTurn && this.activeTurn === null) {
      beginActiveTurn(backingSessionId)
    }

    await this.syncBackingEvents()

    return {
      ok: true,
      message: committedUserDto,
      turnId,
      ...(rolledOver ? { rolledOver: true } : {}),
      ...(wasQueued ? { queued: true } : {}),
      ...(promptRes.queueItemId ? { queueItemId: promptRes.queueItemId } : {}),
    }
  }

  async updateConfig(req: ChiefConfigRequest): Promise<ChiefConfigResponse> {
    this.assertNotDisposed()
    const kernel = this.getKernel()
    let thread = await this.ensureMigratedFromV1()

    const requestedProvider = optTrimmedStr(req.provider)
    const requestedModel = optTrimmedStr(req.model)
    const requestedEffort = optTrimmedStr(req.effort)
    const currentEngine = thread.activeEngine ?? thread.activeProvider ?? ''
    const nextProvider = requestedProvider ?? currentEngine
    const crossEngine =
      requestedProvider !== undefined &&
      thread.activeSessionId !== null &&
      normalizeEngineFamily(requestedProvider) !== normalizeEngineFamily(currentEngine)

    if (!crossEngine && thread.activeSessionId) {
      try {
        await this.hostRuntime.setSessionConfig({
          sessionId: thread.activeSessionId,
          ...(requestedProvider ? { provider: requestedProvider } : {}),
          ...(requestedModel ? { model: requestedModel } : {}),
          ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
        })
        thread = kernel.updateChiefThread(this.threadId, {
          ...(requestedProvider
            ? {
                activeProvider: requestedProvider,
                activeEngine: normalizeEngineFamily(requestedProvider),
              }
            : {}),
          ...(requestedModel ? { activeModel: requestedModel } : {}),
          ...(requestedEffort ? { activeEffort: requestedEffort } : {}),
        })
        this.emitEvent('state_changed', {
          thread: toThreadDto(thread),
          status: this.status,
          pendingAttentionCount: this.pendingAttentionCount,
        })
        return {
          ok: true,
          thread: toThreadDto(thread),
          rolledOver: false,
          pendingRollover: false,
        }
      } catch (err) {
        // If engine refused an in-place change due to provider mismatch, fall through to rollover.
        const msg = err instanceof Error ? err.message : String(err)
        if (!/cross[- ]?engine|provider|unsupported/i.test(msg)) {
          throw err
        }
      }
    }

    const target: PendingRolloverTarget = {
      ...(nextProvider ? { provider: nextProvider, engine: nextProvider } : {}),
      ...(requestedModel !== undefined ? { model: requestedModel } : {}),
      ...(requestedEffort !== undefined ? { effort: requestedEffort } : {}),
    }

    // No backing session yet: persist target config immediately without rollover.
    if (!thread.activeSessionId) {
      thread = kernel.updateChiefThread(this.threadId, {
        ...(nextProvider
          ? { activeProvider: nextProvider, activeEngine: normalizeEngineFamily(nextProvider) }
          : {}),
        ...(requestedModel !== undefined ? { activeModel: requestedModel } : {}),
        ...(requestedEffort !== undefined ? { activeEffort: requestedEffort } : {}),
      })
      this.emitEvent('state_changed', {
        thread: toThreadDto(thread),
        status: this.status,
        pendingAttentionCount: this.pendingAttentionCount,
      })
      return {
        ok: true,
        thread: toThreadDto(thread),
        rolledOver: false,
        pendingRollover: false,
      }
    }

    if (this.status === 'idle' && !this.activeTurn && !this.rolloverInFlight) {
      const rolled = await this.rollover('engine_switch', { target })
      return {
        ok: true,
        thread: rolled.thread,
        rolledOver: true,
        pendingRollover: false,
      }
    }

    // Defer updating activeEngine/activeProvider in SQLite until rollover actually completes.
    this.pendingRolloverReason = 'engine_switch'
    this.pendingRolloverTarget = target
    this.emitEvent('state_changed', {
      thread: toThreadDto(thread),
      status: this.status,
      pendingAttentionCount: this.pendingAttentionCount,
    })
    return {
      ok: true,
      thread: toThreadDto(thread),
      rolledOver: false,
      pendingRollover: true,
    }
  }

  async cancel(req: ChiefCancelRequest = {}): Promise<ChiefCancelResponse> {
    this.assertNotDisposed()
    const kernel = this.getKernel()
    const thread = kernel.getOrCreateChiefThread(this.threadId)
    const childSessionId = optTrimmedStr(req.childSessionId)
    if (childSessionId) {
      const activeSessionId = thread.activeSessionId
      if (!activeSessionId) {
        throw new ChiefServiceError(403, 'FORBIDDEN', '该子任务不属于当前 Metis 主控会话')
      }
      if (this.delegationService) {
        const owned = this.delegationService
          .listChildrenForParent(activeSessionId, { includeCompleted: true })
          .some((child) => child.childSessionId === childSessionId)
        if (!owned) {
          throw new ChiefServiceError(403, 'FORBIDDEN', '该子任务不属于当前 Metis 主控会话')
        }
        if (typeof this.delegationService.cancelChild === 'function') {
          await this.delegationService.cancelChild(activeSessionId, childSessionId)
        } else {
          await this.hostRuntime.cancelSession({ sessionId: childSessionId })
        }
      } else {
        const summary = await this.hostRuntime.getSessionSummary(childSessionId).catch(() => null)
        if (!summary || summary.parentSessionId !== activeSessionId) {
          throw new ChiefServiceError(403, 'FORBIDDEN', '该子任务不属于当前 Metis 主控会话')
        }
        await this.hostRuntime.cancelSession({ sessionId: childSessionId })
      }
      this.emitEvent('delegation_updated', {
        activeDelegations: this.getActiveDelegations(),
      })
      return {
        ok: true,
        cancelled: true,
        target: 'child',
        sessionId: childSessionId,
      }
    }

    const sessionId = thread.activeSessionId
    if (!sessionId) {
      return { ok: true, cancelled: false, target: 'chief' }
    }

    this.delegationService?.pauseParentAutoWakeup?.(sessionId, 'user_cancelled')
    await this.hostRuntime.cancelSession({ sessionId })
    if (this.activeTurn && this.activeTurn.backingSessionId === sessionId) {
      if (this.activeTurn.contentMd.trim().length > 0) {
        const committed = kernel.appendChiefMessage({
          threadId: this.threadId,
          kind: 'assistant',
          role: 'assistant',
          backingSessionId: sessionId,
          backingEventSeq: this.activeTurn.lastEventSeq || null,
          turnId: this.activeTurn.turnId,
          contentMd: this.activeTurn.contentMd,
          meta: { cancelled: true },
          dedupeByTurn: true,
          createdAt: this.nowIso(),
        })
        this.emitEvent('message_appended', { message: toMessageDto(committed) })
      }
      this.activeTurn = null
    }
    this.liveTurn = null
    this.queuedMessages = []
    this.pendingQueuedHumanTurns = []
    this.emitEvent('live_turn_cleared', { liveTurn: null })
    this.status = 'idle'
    this.emitEvent('state_changed', {
      thread: toThreadDto(thread),
      status: 'idle',
      pendingAttentionCount: this.pendingAttentionCount,
      queuedMessages: [],
    })
    return {
      ok: true,
      cancelled: true,
      target: 'chief',
      sessionId,
    }
  }

  async rollover(
    reason: ChiefRolloverReason = 'manual',
    opts?: { readonly target?: PendingRolloverTarget },
  ): Promise<ChiefRolloverResponse> {
    this.assertNotDisposed()
    if (this.rolloverInFlight) {
      return this.rolloverInFlight
    }
    const promise = this.performRollover(reason, opts?.target).finally(() => {
      this.rolloverInFlight = null
    })
    this.rolloverInFlight = promise
    return promise
  }

  private async performRollover(
    reason: ChiefRolloverReason,
    targetOverride?: PendingRolloverTarget,
  ): Promise<ChiefRolloverResponse> {
    const kernel = this.getKernel()
    const current = kernel.getOrCreateChiefThread(this.threadId)
    const fromSessionId = current.activeSessionId
    const fromEngine = current.activeEngine
    const fromModel = current.activeModel
    const watermarkAtRollover = current.contextWatermark

    // Settle any in-flight turn on the old backing session cleanly before detaching eventBus.
    if (this.activeTurn && fromSessionId && this.activeTurn.backingSessionId === fromSessionId) {
      await this.syncBackingEvents()
      const runningTurn = this.activeTurn
      if (runningTurn && runningTurn.backingSessionId === fromSessionId) {
        if (runningTurn.contentMd.trim().length > 0) {
          const settled = kernel.appendChiefMessage({
            threadId: this.threadId,
            kind: 'assistant',
            role: 'assistant',
            backingSessionId: fromSessionId,
            backingEventSeq: runningTurn.lastEventSeq || null,
            turnId: runningTurn.turnId,
            contentMd: runningTurn.contentMd,
            meta: {
              ...(runningTurn.thinking ? { thinking: runningTurn.thinking } : {}),
              ...(runningTurn.isProactive ? { proactive: true } : {}),
              settledByRollover: true,
            },
            dedupeByTurn: true,
            createdAt: this.nowIso(),
          })
          this.emitEvent('message_appended', { message: toMessageDto(settled) })
        }
        this.activeTurn = null
      }
    }

    this.setStatus('rolling_over', current)
    this.liveTurn = {
      turnId: `rollover_${this.now()}`,
      status: 'rolling_over',
      contentMd: ROLLING_OVER_NOTICE,
      blocks: [],
      startedAt: this.nowIso(),
      updatedAt: this.nowIso(),
    }
    this.emitEvent('rollover_started', {
      status: 'rolling_over',
      thread: toThreadDto(current),
      liveTurn: this.liveTurn,
    })

    const recentMessages = kernel
      .listChiefMessages({ threadId: this.threadId, limit: 12 })
      .messages
    const activeDelegations = fromSessionId
      ? (this.delegationService?.listChildrenForParent(fromSessionId, { includeCompleted: false }) ?? []).map(
          toDelegationSummaryDto,
        )
      : []

    try {
      const { snapshot: memorySnapshot, usedFallback } = await this.buildRolloverMemory(
        kernel,
        current,
        reason,
        recentMessages,
        activeDelegations,
      )

      const tailTurns: ChiefRecentTurn[] = recentMessages
        .filter((m) => m.kind === 'user' || m.kind === 'assistant')
        .slice(-6)
        .map((m) => ({ role: m.role, content: m.contentMd }))

      const target = await this.resolveTargetConfig(current, targetOverride ?? this.pendingRolloverTarget)
      const created = await this.createFreshBackingSession(kernel, memorySnapshot, target, tailTurns)

      // Critical ordering invariant: reparent in-flight delegated children BEFORE archiving old session.
      if (fromSessionId && fromSessionId !== created.sessionId) {
        await this.hostRuntime.reparentChildren?.(fromSessionId, created.sessionId)
        this.delegationService?.reparentActiveChildren(fromSessionId, created.sessionId)
        this.sessionPolicyRegistry?.reparentChildren(fromSessionId, created.sessionId)
      }

      const tailMessageSeq = recentMessages[recentMessages.length - 1]?.seq ?? 0
      const recorded = kernel.recordChiefRollover({
        threadId: this.threadId,
        fromSessionId,
        toSessionId: created.sessionId,
        fromEngine,
        toEngine: created.engine,
        fromModel,
        toModel: created.model,
        activeProvider: created.provider,
        activeEffort: created.effort,
        reason,
        watermarkAtRollover,
        summaryArtifactId: null,
        memorySnapshot,
        memoryCoveredSeq: tailMessageSeq,
        tailMessageSeq,
        actor: 'chief',
      })

      const updatedThread = kernel.updateChiefThread(this.threadId, {
        lastWorkEventSeq: created.latestWorkEventSeq,
        lastWsCatalogHash: created.wsCatalogHash,
      })

      const markerRecord = kernel.appendChiefMessage({
        threadId: this.threadId,
        kind: 'rollover_marker',
        role: 'system',
        backingSessionId: created.sessionId,
        contentMd: ROLLED_OVER_MARKER,
        meta: {
          reason,
          fromSessionId,
          toSessionId: created.sessionId,
          fromEngine,
          toEngine: created.engine,
          usedFallbackSummary: usedFallback,
          watermarkAtRollover,
        },
        createdAt: this.nowIso(),
      })

      this.pendingRolloverReason = null
      this.pendingRolloverTarget = undefined
      this.activeTurn = null
      this.liveTurn = null
      this.queuedMessages = []
      this.pendingQueuedHumanTurns = []
      this.emitEvent('live_turn_cleared', { liveTurn: null })
      this.emitEvent('message_appended', { message: toMessageDto(markerRecord) })

      const rolloverDto = toRolloverDto(recorded.rollover)
      const threadDto = toThreadDto(updatedThread)
      this.status = 'idle'
      this.emitEvent('rollover_completed', {
        rollover: rolloverDto,
        thread: threadDto,
        status: 'idle',
      })
      this.emitEvent('state_changed', {
        thread: threadDto,
        status: 'idle',
        pendingAttentionCount: this.pendingAttentionCount,
        activeDelegations: this.getActiveDelegations(),
        queuedMessages: [],
      })

      // Archive the old backing session asynchronously after reparenting & persistence succeed.
      if (fromSessionId && fromSessionId !== created.sessionId) {
        void this.hostRuntime.archiveSession({ sessionId: fromSessionId }).catch(() => {})
      }

      return {
        ok: true,
        rollover: rolloverDto,
        thread: threadDto,
      }
    } catch (err) {
      this.liveTurn = null
      this.emitEvent('live_turn_cleared', { liveTurn: null })
      this.setStatus('error', current)
      throw err
    }
  }

  async getMemory(): Promise<ChiefMemoryGetResponse> {
    const thread = await this.ensureMigratedFromV1()
    return {
      ok: true,
      memorySnapshot: thread.memorySnapshot,
      memoryUpdatedAt: thread.memoryUpdatedAt,
      memoryCoveredSeq: thread.memoryCoveredSeq,
    }
  }

  async updateMemory(req: ChiefMemoryUpdateRequest): Promise<ChiefMemoryUpdateResponse> {
    this.assertNotDisposed()
    const kernel = this.getKernel()
    const current = kernel.getOrCreateChiefThread(this.threadId)
    const before = current.memorySnapshot
    const beforeBytes = Buffer.byteLength(JSON.stringify(before), 'utf8')
    let nextDraft: ChiefMemorySnapshot

    switch (req.action) {
      case 'replace': {
        if (!req.snapshot || typeof req.snapshot !== 'object' || Array.isArray(req.snapshot)) {
          throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', 'replace 需要提供 snapshot 对象')
        }
        nextDraft = normalizeChiefMemorySnapshot(req.snapshot)
        break
      }
      case 'add_preference': {
        const pref = optTrimmedStr(req.preference)
        if (!pref) {
          throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', 'preference 不能为空')
        }
        nextDraft = normalizeChiefMemorySnapshot({
          ...before,
          userPreferences: [...before.userPreferences, pref],
        })
        break
      }
      case 'remove_preference': {
        const idx = req.index
        if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= before.userPreferences.length) {
          throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', '无效的 preference index')
        }
        nextDraft = normalizeChiefMemorySnapshot({
          ...before,
          userPreferences: before.userPreferences.filter((_, i) => i !== idx),
        })
        break
      }
      case 'remove_decision': {
        const idx = req.index
        if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= before.activeDecisions.length) {
          throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', '无效的 decision index')
        }
        const activeDecisions: ChiefMemoryDecision[] = before.activeDecisions.filter((_, i) => i !== idx)
        nextDraft = normalizeChiefMemorySnapshot({
          ...before,
          activeDecisions,
        })
        break
      }
      case 'remove_thread': {
        const idx = req.index
        if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= before.openThreads.length) {
          throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', '无效的 openThread index')
        }
        const openThreads: ChiefMemoryOpenThread[] = before.openThreads.filter((_, i) => i !== idx)
        nextDraft = normalizeChiefMemorySnapshot({
          ...before,
          openThreads,
        })
        break
      }
      case 'clear_digest': {
        nextDraft = normalizeChiefMemorySnapshot({
          ...before,
          recentRolloverDigest: '',
        })
        break
      }
      default:
        throw new ChiefServiceError(400, 'ERR_INVALID_INPUT', `不支持的 memory action: ${String(req.action)}`)
    }

    const updatedAt = this.nowIso()
    const updated = kernel.updateChiefThread(this.threadId, {
      memorySnapshot: nextDraft,
      memoryUpdatedAt: updatedAt,
    })
    const afterBytes = Buffer.byteLength(JSON.stringify(updated.memorySnapshot), 'utf8')
    kernel.appendEvent({
      workId: null,
      runId: null,
      actor: 'human',
      type: 'chief.memory_updated',
      payload: {
        threadId: this.threadId,
        action: req.action,
        beforeBytes,
        afterBytes,
      },
    })
    this.emitEvent('state_changed', {
      thread: toThreadDto(updated),
      status: this.status,
      pendingAttentionCount: this.pendingAttentionCount,
    })
    return {
      ok: true,
      memorySnapshot: updated.memorySnapshot,
      memoryUpdatedAt: updated.memoryUpdatedAt ?? updatedAt,
    }
  }

  async getEvents(
    query: ChiefEventsQuery = {},
    signal?: AbortSignal,
  ): Promise<ChiefEventsResponse> {
    this.assertNotDisposed()
    const afterSeq =
      typeof query.afterSeq === 'number' && Number.isFinite(query.afterSeq) && query.afterSeq >= 0
        ? Math.trunc(query.afterSeq)
        : 0
    const rawWaitMs =
      typeof query.waitMs === 'number' && Number.isFinite(query.waitMs)
        ? Math.trunc(query.waitMs)
        : 0
    const waitMs = Math.min(CHIEF_MAX_EVENTS_WAIT_MS, Math.max(0, rawWaitMs))

    const snapshot = (): ChiefEventsResponse => {
      const events = this.eventRing.filter((evt) => evt.eventSeq > afterSeq)
      const latestEventSeq = this.nextEventSeq - 1
      const openKernel = this.workService.getKernelIfOpen()
      const latestMessageSeq = openKernel
        ? openKernel.listChiefMessages({ threadId: this.threadId, limit: 1 }).latestSeq
        : 0
      return {
        ok: true,
        events,
        latestEventSeq,
        latestMessageSeq,
        status: this.status,
      }
    }

    const immediate = snapshot()
    if (immediate.events.length > 0 || waitMs === 0 || signal?.aborted || this.disposed) {
      return immediate
    }

    await new Promise<void>((resolve) => {
      const waiter: EventWaiter = { afterSeq, resolve }
      this.eventWaiters.add(waiter)
      if (signal) {
        const onAbort = (): void => this.wakeWaiter(waiter)
        signal.addEventListener('abort', onAbort, { once: true })
        waiter.cleanupAbort = () => signal.removeEventListener('abort', onAbort)
      }
      const handle = this.scheduleTimeout(() => {
        this.wakeWaiter(waiter)
      }, waitMs)
      unrefTimerHandle(handle)
      waiter.timer = handle
    })

    return snapshot()
  }

  /** Pull newly emitted events from the active backing session and update `liveTurn`/watermark/timeline. */
  async syncBackingEvents(): Promise<void> {
    if (this.disposed) return
    if (this.migrationInFlight) {
      await this.migrationInFlight
      if (this.disposed) return
    }
    if (this.pumpInFlight) {
      this.pumpDirty = true
      return
    }
    this.pumpInFlight = true
    try {
      while (!this.disposed) {
        this.pumpDirty = false
        const kernel = this.workService.getKernelIfOpen()
        if (!kernel) break
        const thread = kernel.getChiefThread(this.threadId)
        const sessionId = thread?.activeSessionId
        if (!sessionId) break

        let sinceSeq = this.lastCursorBySessionId.get(sessionId)
        if (sinceSeq === undefined) {
          const summary = await this.hostRuntime.getSessionSummary(sessionId).catch(() => null)
          if (this.disposed) break
          const latestActive = kernel.getChiefThread(this.threadId)?.activeSessionId
          if (latestActive !== sessionId) {
            this.pumpDirty = true
            continue
          }
          sinceSeq = this.lastCursorBySessionId.get(sessionId)
          if (sinceSeq === undefined) {
            sinceSeq = this.computeSeededCursor(kernel, sessionId, summary?.lastSeq)
            this.lastCursorBySessionId.set(sessionId, sinceSeq)
          }
        }
        let res: HostSessionEventsResponse
        try {
          res = await this.hostRuntime.getSessionEvents({
            sessionId,
            sinceSeq,
            limit: 100,
          })
        } catch {
          break
        }
        if (this.disposed) break

        let updatedWatermark = thread.contextWatermark
        let watermarkChanged = false
        if (
          res.usage?.contextUsedTokens !== undefined &&
          res.usage?.contextWindowTokens !== undefined &&
          res.usage.contextWindowTokens > 0
        ) {
          updatedWatermark = clampWatermark(res.usage.contextUsedTokens / res.usage.contextWindowTokens)
          watermarkChanged = true
        }

        const incomingQueued = res.queuedMessages ?? res.session?.queuedMessages
        if (incomingQueued !== undefined && this.updateQueuedMessages(incomingQueued)) {
          this.emitEvent('state_changed', {
            status: this.status,
            pendingAttentionCount: this.pendingAttentionCount,
            queuedMessages: [...this.queuedMessages],
          })
        }

        let liveDirty = false
        let settledAnyTurn = false
        let lastSettledError: string | undefined

        const commitTurn = (
          turn: ActiveTurnState | null,
          eventSeq: number | null,
          turnError: string | undefined,
        ): void => {
          if (turn && turn.backingSessionId === sessionId) {
            if (turn.contentMd.trim().length > 0 || turnError) {
              const committed = kernel.appendChiefMessage({
                threadId: this.threadId,
                kind: turnError && !turn.contentMd.trim() ? 'system_notice' : 'assistant',
                role: turnError && !turn.contentMd.trim() ? 'system' : 'assistant',
                backingSessionId: sessionId,
                backingEventSeq: eventSeq ?? turn.lastEventSeq,
                turnId: turn.turnId,
                contentMd:
                  turn.contentMd.trim().length > 0 ? turn.contentMd : `执行出现异常：${turnError}`,
                meta: {
                  ...(turn.thinking ? { thinking: turn.thinking } : {}),
                  ...(turn.isProactive ? { proactive: true } : {}),
                  ...(turnError ? { error: turnError } : {}),
                },
                dedupeByTurn: true,
                createdAt: this.nowIso(),
              })
              this.emitEvent('message_appended', { message: toMessageDto(committed) })
            }
          }
          this.activeTurn = null
          this.liveTurn = null
          this.emitEvent('live_turn_cleared', { liveTurn: null })
          liveDirty = false
          settledAnyTurn = true
          lastSettledError = turnError
        }

        for (const evt of res.events) {
          if (evt.seq <= sinceSeq) continue

          if (evt.kind === 'usage') {
            if (
              typeof evt.contextUsedTokens === 'number' &&
              typeof evt.contextWindowTokens === 'number' &&
              evt.contextWindowTokens > 0
            ) {
              updatedWatermark = clampWatermark(evt.contextUsedTokens / evt.contextWindowTokens)
              watermarkChanged = true
            }
          } else if (evt.kind === 'thinking_delta') {
            const turn = this.ensureActiveTurnForStream(sessionId, evt.seq)
            turn.thinking += evt.text
            turn.lastEventSeq = Math.max(turn.lastEventSeq, evt.seq)
            liveDirty = true
          } else if (evt.kind === 'assistant_delta') {
            const turn = this.ensureActiveTurnForStream(sessionId, evt.seq)
            turn.contentMd += evt.text
            turn.lastEventSeq = Math.max(turn.lastEventSeq, evt.seq)
            liveDirty = true
          } else if (evt.kind === 'assistant_message') {
            const turn = this.ensureActiveTurnForStream(sessionId, evt.seq)
            if (evt.text.length > 0) {
              turn.contentMd = evt.text
            }
            if (evt.thinking) {
              turn.thinking = evt.thinking
            }
            turn.lastEventSeq = Math.max(turn.lastEventSeq, evt.seq)
            liveDirty = true
          } else if (evt.kind === 'turn_complete') {
            const turn = this.activeTurn
            if (turn && turn.backingSessionId === sessionId) {
              turn.lastEventSeq = Math.max(turn.lastEventSeq, evt.seq)
              turn.completed = true
            }
            commitTurn(turn, evt.seq, evt.error)
          } else if (evt.kind === 'permission_request') {
            const dedupeKey = `perm:${sessionId}:${evt.requestId}`
            const { inserted } = this.appendCardMessageInternal({
              kind: 'approval_card',
              role: 'system',
              contentMd: evt.title ?? `请求权限：${evt.toolName ?? 'tool'}`,
              meta: {
                requestId: evt.requestId,
                backingSessionId: sessionId,
                toolName: evt.toolName,
                command: evt.command,
                risk: evt.risk,
                level: 'L3',
              },
              dedupeKey,
            })
            if (inserted) {
              this.markAttentionOpen(dedupeKey)
            }
            if (this.liveTurn) {
              this.liveTurn = { ...this.liveTurn, status: 'awaiting_approval', updatedAt: this.nowIso() }
              liveDirty = true
            }
            this.emitEvent('state_changed', {
              status: this.status,
              pendingAttentionCount: this.pendingAttentionCount,
            })
          } else if (evt.kind === 'permission_resolved') {
            if (this.markAttentionResolved(`perm:${sessionId}:${evt.requestId}`)) {
              this.emitEvent('state_changed', {
                status: this.status,
                pendingAttentionCount: this.pendingAttentionCount,
              })
            }
          } else if (evt.kind === 'question_request') {
            const dedupeKey = `question:${sessionId}:${evt.requestId}`
            const { inserted } = this.appendCardMessageInternal({
              kind: 'approval_card',
              role: 'system',
              contentMd: evt.prompt ?? evt.message ?? evt.title ?? '需要你的确认',
              meta: {
                requestId: evt.requestId,
                questionId: evt.requestId,
                backingSessionId: sessionId,
                mode: evt.mode,
                ...(Array.isArray(evt.options) && evt.options.length > 0
                  ? { options: evt.options }
                  : {}),
                ...(typeof evt.multiSelect === 'boolean' ? { multiSelect: evt.multiSelect } : {}),
                level: 'L3',
              },
              dedupeKey,
            })
            if (inserted) {
              this.markAttentionOpen(dedupeKey)
            }
            this.emitEvent('state_changed', {
              status: this.status,
              pendingAttentionCount: this.pendingAttentionCount,
            })
          } else if (evt.kind === 'question_resolved') {
            if (this.markAttentionResolved(`question:${sessionId}:${evt.requestId}`)) {
              this.emitEvent('state_changed', {
                status: this.status,
                pendingAttentionCount: this.pendingAttentionCount,
              })
            }
          }
        }

        const nextCursor = Math.max(sinceSeq, res.lastSeq)
        this.lastCursorBySessionId.set(sessionId, nextCursor)

        let latestThread = thread
        if (watermarkChanged && updatedWatermark !== thread.contextWatermark) {
          latestThread = kernel.updateChiefThread(this.threadId, {
            contextWatermark: updatedWatermark,
          })
        }

        if (res.state === 'idle' && this.activeTurn?.backingSessionId === sessionId) {
          if (this.activeTurn.contentMd) {
            commitTurn(this.activeTurn, this.activeTurn.lastEventSeq, undefined)
          } else if (this.queuedMessages.length === 0) {
            this.activeTurn = null
            this.liveTurn = null
            settledAnyTurn = true
            this.emitEvent('live_turn_cleared', { liveTurn: null })
          }
        }

        const stillActiveOnBacking =
          this.activeTurn !== null ||
          res.state === 'running' ||
          this.queuedMessages.length > 0

        const shouldConvergeIdle =
          !stillActiveOnBacking &&
          (settledAnyTurn ||
            (this.status === 'running' &&
              res.state === 'idle' &&
              this.rolloverInFlight === null))

        if (shouldConvergeIdle) {
          if (this.queuedMessages.length === 0) {
            this.pendingQueuedHumanTurns = []
          }
          this.setStatus(lastSettledError ? 'error' : 'idle', latestThread)

          // Soft rollover trigger after turn settles cleanly.
          if (!lastSettledError) {
            if (this.pendingRolloverReason) {
              const reason = this.pendingRolloverReason
              const target = this.pendingRolloverTarget
              void this.rollover(reason, target ? { target } : undefined).catch(() => {})
            } else if (latestThread.contextWatermark >= this.softRolloverWatermark) {
              void this.rollover('watermark').catch(() => {})
            }
          }
        } else if (liveDirty && this.activeTurn) {
          this.liveTurn = {
            turnId: this.activeTurn.turnId,
            status: this.liveTurn?.status === 'awaiting_approval' ? 'awaiting_approval' : 'running',
            contentMd: this.activeTurn.contentMd,
            ...(this.activeTurn.thinking ? { thinking: this.activeTurn.thinking } : {}),
            blocks: [],
            startedAt: this.activeTurn.startedAt,
            updatedAt: this.nowIso(),
          }
          this.emitEvent('live_turn_delta', { liveTurn: this.liveTurn })
        }

        if (!this.pumpDirty && !res.hasMore) break
      }
    } finally {
      this.pumpInFlight = false
      this.pumpDirty = false
    }
  }

  private updateQueuedMessages(next: readonly HostQueuedMessageItem[]): boolean {
    if (
      next.length === this.queuedMessages.length &&
      next.every((item, idx) => {
        const cur = this.queuedMessages[idx]
        return (
          cur !== undefined &&
          cur.id === item.id &&
          cur.queue === item.queue &&
          cur.text === item.text
        )
      })
    ) {
      return false
    }
    this.queuedMessages = next.map((item) => ({ ...item }))
    return true
  }

  private ensureActiveTurnForStream(sessionId: string, seq: number): ActiveTurnState {
    if (this.activeTurn && this.activeTurn.backingSessionId === sessionId) {
      return this.activeTurn
    }
    const pendingIdx = this.pendingQueuedHumanTurns.findIndex(
      (entry) =>
        entry.backingSessionId === sessionId &&
        (!entry.queueItemId ||
          !this.queuedMessages.some((queued) => queued.id === entry.queueItemId)),
    )
    const matchedQueuedHuman =
      pendingIdx !== -1 ? this.pendingQueuedHumanTurns.splice(pendingIdx, 1)[0] : undefined
    const turnId = matchedQueuedHuman?.turnId ?? this.idGen()
    const startedAt = this.nowIso()
    this.activeTurn = {
      turnId,
      backingSessionId: sessionId,
      startedAt,
      contentMd: '',
      thinking: '',
      lastEventSeq: seq,
      isProactive: matchedQueuedHuman === undefined,
      completed: false,
    }
    this.liveTurn = {
      turnId,
      status: 'running',
      contentMd: '',
      blocks: [],
      startedAt,
      updatedAt: startedAt,
    }
    this.status = 'running'
    return this.activeTurn
  }

  // ---------------------------------------------------------------------------
  // Public Hooks for MetisChiefLoop
  // ---------------------------------------------------------------------------

  private findPersistedCardByDedupeKey(
    kernel: WorkKernel,
    dedupeKey: string,
  ): ChiefMessageRecord | undefined {
    const recent = kernel.listChiefMessages({ threadId: this.threadId, limit: 200 })
    for (let i = recent.messages.length - 1; i >= 0; i -= 1) {
      const m = recent.messages[i]!
      if (m.meta.dedupeKey === dedupeKey) return m
    }
    return undefined
  }

  private markAttentionOpen(key?: string): boolean {
    if (key) {
      if (this.activeAttentionKeys.has(key)) return false
      this.activeAttentionKeys.add(key)
    }
    this.pendingAttentionCount += 1
    return true
  }

  private markAttentionResolved(key: string): boolean {
    if (!this.activeAttentionKeys.delete(key)) return false
    this.pendingAttentionCount = Math.max(0, this.pendingAttentionCount - 1)
    return true
  }

  hasCardDedupeKey(dedupeKey: string): boolean {
    if (this.cardDedupeMessageIds.has(dedupeKey)) return true
    const openKernel = this.workService.getKernelIfOpen()
    if (!openKernel) return false
    const found = this.findPersistedCardByDedupeKey(openKernel, dedupeKey)
    if (found) {
      this.cardDedupeMessageIds.set(dedupeKey, found.id)
      return true
    }
    return false
  }

  private appendCardMessageInternal(
    input: ChiefAppendCardInput,
  ): { readonly dto: ChiefMessageDto; readonly inserted: boolean } {
    this.assertNotDisposed()
    const kernel = this.getKernel()
    const thread = kernel.getOrCreateChiefThread(this.threadId)

    if (input.dedupeKey) {
      let existingId = this.cardDedupeMessageIds.get(input.dedupeKey)
      if (!existingId) {
        const persisted = this.findPersistedCardByDedupeKey(kernel, input.dedupeKey)
        if (persisted) {
          existingId = persisted.id
          this.cardDedupeMessageIds.set(input.dedupeKey, existingId)
        }
      }
      if (existingId) {
        const updated = kernel.updateChiefMessage(existingId, {
          contentMd: input.contentMd,
          ...(input.blocks !== undefined ? { blocks: input.blocks } : {}),
          ...(input.meta !== undefined
            ? { meta: { ...input.meta, dedupeKey: input.dedupeKey } }
            : {}),
        })
        const dto = toMessageDto(updated)
        this.emitEvent('message_updated', { message: dto })
        return { dto, inserted: false }
      }
    }

    const record = kernel.appendChiefMessage({
      threadId: this.threadId,
      kind: input.kind,
      role: input.role ?? 'system',
      backingSessionId: thread.activeSessionId,
      turnId: input.turnId ?? null,
      contentMd: input.contentMd,
      blocks: input.blocks ?? [],
      meta: {
        ...(input.meta ?? {}),
        ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
      },
      createdAt: this.nowIso(),
    })
    if (input.dedupeKey) {
      this.cardDedupeMessageIds.set(input.dedupeKey, record.id)
    }
    const dto = toMessageDto(record)
    this.emitEvent('message_appended', { message: dto })
    return { dto, inserted: true }
  }

  appendCardMessage(input: ChiefAppendCardInput): ChiefMessageDto {
    return this.appendCardMessageInternal(input).dto
  }

  /** L0 0-Token update for a delegated child card in the timeline. */
  upsertDelegationCard(input: {
    readonly childSessionId: string
    readonly roleId: string
    readonly roleName?: string
    readonly title?: string
    readonly cwd?: string
    readonly workId?: string
    readonly status: string
    readonly turnEpoch?: number
    readonly summary?: string
    readonly error?: string
  }): ChiefMessageDto {
    this.assertNotDisposed()
    const kernel = this.getKernel()
    const key = `${input.childSessionId}:${input.turnEpoch ?? 0}`
    const existingId = this.delegationCardMessageIds.get(key)
    const prevStatus = this.delegationCardStatusByKey.get(key)
    if (
      existingId &&
      prevStatus &&
      TERMINAL_DELEGATION_CARD_STATUSES.has(prevStatus) &&
      input.status === 'idle'
    ) {
      const existingRecord = kernel
        .listChiefMessages({ threadId: this.threadId, limit: 200 })
        .messages.find((m) => m.id === existingId)
      if (existingRecord) {
        return toMessageDto(existingRecord)
      }
    }

    const effectiveWorkId = optTrimmedStr(input.workId) ?? this.delegationCardWorkIdByKey.get(key)
    const label = input.title ?? input.roleName ?? input.roleId
    const ws = input.cwd ? basename(input.cwd) : undefined
    const statusText = formatDelegationStatusText(input.status)
    const detail = input.error ?? input.summary
    const contentMd = `${label}${ws ? ` · ${ws}` : ''} — ${statusText}${detail ? `\n${truncateUtf8Bytes(detail, 240)}` : ''}`
    const meta: Record<string, unknown> = {
      childSessionId: input.childSessionId,
      roleId: input.roleId,
      ...(input.roleName ? { roleName: input.roleName } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(ws ? { workspace: ws } : {}),
      ...(effectiveWorkId ? { workId: effectiveWorkId } : {}),
      status: input.status,
      turnEpoch: input.turnEpoch ?? 0,
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.error ? { error: input.error } : {}),
      level: 'L0',
    }

    let dto: ChiefMessageDto
    if (existingId) {
      const updated = kernel.updateChiefMessage(existingId, { contentMd, meta })
      this.delegationCardStatusByKey.set(key, input.status)
      if (effectiveWorkId) this.delegationCardWorkIdByKey.set(key, effectiveWorkId)
      dto = toMessageDto(updated)
      this.emitEvent('message_updated', { message: dto })
    } else {
      const created = kernel.appendChiefMessage({
        threadId: this.threadId,
        kind: 'delegation_card',
        role: 'system',
        backingSessionId: kernel.getChiefThread(this.threadId)?.activeSessionId ?? null,
        contentMd,
        meta,
        createdAt: this.nowIso(),
      })
      this.delegationCardMessageIds.set(key, created.id)
      this.delegationCardStatusByKey.set(key, input.status)
      if (effectiveWorkId) this.delegationCardWorkIdByKey.set(key, effectiveWorkId)
      dto = toMessageDto(created)
      this.emitEvent('message_appended', { message: dto })
    }
    this.emitEvent('delegation_updated', {
      activeDelegations: this.getActiveDelegations(),
    })
    return dto
  }

  enqueuePiggybackNote(note: string): void {
    const clean = note.replace(/\s+/g, ' ').trim()
    if (!clean) return
    if (this.piggybackQueue.includes(clean)) return
    this.piggybackQueue.push(truncateUtf8Bytes(clean, 200))
    while (this.piggybackQueue.length > CHIEF_MAX_PIGGYBACK_NOTES) {
      this.piggybackQueue.shift()
    }
  }

  getPendingPiggybackNotes(): readonly string[] {
    return [...this.piggybackQueue]
  }

  private restorePiggybackNotes(notes: readonly string[]): void {
    for (let i = notes.length - 1; i >= 0; i -= 1) {
      const n = notes[i]!
      if (!this.piggybackQueue.includes(n)) {
        this.piggybackQueue.unshift(n)
      }
    }
    while (this.piggybackQueue.length > CHIEF_MAX_PIGGYBACK_NOTES) {
      this.piggybackQueue.pop()
    }
  }

  async triggerProactiveWakeup(input: ChiefProactiveWakeupInput): Promise<{
    readonly triggered: boolean
    readonly turnId?: string
  }> {
    if (this.disposed || this.isBusy() || this.activeTurn !== null) {
      return { triggered: false }
    }
    const { thread } = await this.ensureBackingSessionReady()
    if (this.disposed || this.isBusy() || this.activeTurn !== null) {
      return { triggered: false }
    }
    const sessionId = thread.activeSessionId
    if (!sessionId) return { triggered: false }

    if (input.noticeText?.trim()) {
      this.appendCardMessage({
        kind: 'system_notice',
        role: 'system',
        contentMd: input.noticeText.trim(),
        meta: { reason: input.reason, ...(input.metadata ?? {}) },
      })
    }

    const turnId = this.idGen()
    const startedAt = this.nowIso()
    this.activeTurn = {
      turnId,
      backingSessionId: sessionId,
      startedAt,
      contentMd: '',
      thinking: '',
      lastEventSeq: this.lastCursorBySessionId.get(sessionId) ?? 0,
      isProactive: true,
      completed: false,
    }
    this.liveTurn = {
      turnId,
      status: 'running',
      contentMd: '',
      blocks: [],
      startedAt,
      updatedAt: startedAt,
    }
    this.setStatus('running', thread)

    try {
      await this.hostRuntime.sendPrompt(
        {
          sessionId,
          text:
            input.triggerText?.trim() ||
            '请基于上述态势更新简明总结进展，并仅在需要我决策时提问。',
          requestId: turnId,
        },
        undefined,
        {
          promptOrigin: 'delegation_wakeup',
          wirePrefixText: input.wirePrompt,
          ...(input.noticeText ? { wakeupDisplayText: input.noticeText } : {}),
        },
      )
    } catch (err) {
      this.activeTurn = null
      this.liveTurn = null
      this.emitEvent('live_turn_cleared', { liveTurn: null })
      this.setStatus('error', thread)
      throw err
    }

    await this.syncBackingEvents()
    return { triggered: true, turnId }
  }

  notifyAttentionChanged(update?: { readonly delta?: number; readonly count?: number }): void {
    if (typeof update?.count === 'number' && Number.isFinite(update.count)) {
      this.pendingAttentionCount = Math.max(0, Math.trunc(update.count))
    } else if (typeof update?.delta === 'number' && Number.isFinite(update.delta)) {
      this.pendingAttentionCount = Math.max(0, this.pendingAttentionCount + Math.trunc(update.delta))
    } else {
      this.pendingAttentionCount += 1
    }
    this.emitEvent('state_changed', {
      status: this.status,
      pendingAttentionCount: this.pendingAttentionCount,
    })
  }

  private rememberIdempotency(key: string, message: ChiefMessageDto, turnId: string): void {
    if (this.idempotencyCache.has(key)) {
      this.idempotencyCache.delete(key)
    }
    this.idempotencyCache.set(key, { message, turnId })
    while (this.idempotencyCache.size > CHIEF_MAX_IDEMPOTENCY_CACHE) {
      const oldest = this.idempotencyCache.keys().next().value
      if (oldest === undefined) break
      this.idempotencyCache.delete(oldest)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.detachEventBus?.()
    this.detachEventBus = undefined
    this.subscribedSessionId = null
    for (const waiter of [...this.eventWaiters]) {
      this.wakeWaiter(waiter)
    }
  }
}
