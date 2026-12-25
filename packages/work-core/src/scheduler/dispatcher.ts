import type { WorkKernel } from '../kernel.ts'
import {
  type CompiledBootContext,
  type ExecutorEvent,
  type ExecutorMessage,
  type ExecutorPort,
  type ExecutorRunHandle,
  type ExecutorStartRequest,
  type InboundSignal,
  READ_ONLY_MCP_VERBS,
} from '../ports/index.ts'
import {
  type ArtifactId,
  type AutonomyLevel,
  type ModelTier,
  type OutboxItem,
  type ReviewBackpressureStatus,
  type Run,
  type RunId,
  type RunKind,
  type RunStatus,
  type SubscriptionMode,
  type WorkId,
  WorkKernelError,
} from '../types.ts'
import {
  BOOT_CONTEXT_POLICIES,
  compileBootContext,
  type PendingRunInputRecord,
  readPendingRunInputsFromRepo,
  rotateRunIfNeeded,
  type RotateRunOptions,
  type RotateRunResult,
} from './context.ts'

export type SlotPriority = 'background' | 'human'
export type SlotPoolKind = 'background' | 'human'

export interface WorkDispatcherOptions {
  readonly kernel: WorkKernel
  readonly executors?: ReadonlyArray<ExecutorPort> | ReadonlyMap<string, ExecutorPort>
  readonly defaultExecutorId?: string
  readonly routerExecutorId?: string
  readonly maxWorkers?: number
  readonly humanPrioritySlots?: number
  readonly maxRouterBatchSize?: number
  readonly defaultAutonomy?: AutonomyLevel
  readonly cleanQaWatermarkThreshold?: number
  readonly outboxMaxAttempts?: number
  readonly outboxBaseBackoffMs?: number
  readonly outboxMaxBackoffMs?: number
  readonly outboxLeaseMs?: number
}

export interface RouterBatchItem {
  readonly source: 'inbound' | 'handback'
  readonly channelId: string
  readonly threadKey: string | null
  readonly actor: string
  readonly text: string
  readonly eventSeq: number
  readonly receivedAt: string
  readonly fromRunId?: RunId
  readonly fromWorkId?: WorkId | null
  readonly reason?: string
  readonly payload?: Readonly<Record<string, unknown>>
}

export interface DispatchRunOptions {
  readonly kind?: RunKind
  readonly executorId?: string
  readonly modelTier?: ModelTier
  readonly priority?: SlotPriority
  readonly channelId?: string
  readonly threadKey?: string
  readonly subscriptionMode?: SubscriptionMode
  readonly focusProjectKey?: string
  readonly recentDialogue?: readonly string[]
  readonly rotatedFromRunId?: RunId | null
  readonly latestExecuteRunId?: RunId | null
  readonly question?: string
  readonly initialInput?: string
  readonly initialInputFrom?: 'human' | 'kernel' | 'channel'
  readonly initialInputActor?: string
  readonly markWorkActive?: boolean
  readonly mcpStdioArgs?: readonly string[]
}

export type DispatchRunResult =
  | {
      readonly dispatched: true
      readonly run: Run
      readonly handle: ExecutorRunHandle
      readonly bootContext: CompiledBootContext
      readonly slotPool: SlotPoolKind
      readonly modelTier: ModelTier
      readonly initialInputEventSeq?: number
    }
  | {
      readonly dispatched: false
      readonly reason:
        | 'review_backpressure'
        | 'worker_slots_saturated'
        | 'human_slot_saturated'
        | 'no_ready_work'
      readonly backpressure?: ReviewBackpressureStatus
    }

export interface RouteInboundOptions {
  readonly autonomy?: AutonomyLevel
  readonly flush?: boolean
  readonly executorId?: string
  readonly askExecutorId?: string
  readonly priority?: SlotPriority
}

export interface RouteInboundResult {
  readonly route:
    | 'subscription_direct'
    | 'qa_clean_run'
    | 'dropped_off'
    | 'observed'
    | 'router_queued'
    | 'router_triage'
  readonly workId?: WorkId
  readonly runId?: RunId
  readonly eventSeq: number
  readonly routerInvoked: boolean
  readonly queuedForRouter: boolean
  readonly queueLength: number
  readonly batchSize?: number
  readonly proposal?: Readonly<Record<string, unknown>>
  readonly dispatchBlockedReason?: string
}

export interface HandbackInput {
  readonly reason: string
  readonly payload?: Readonly<Record<string, unknown>>
  readonly channelId?: string
  readonly threadKey?: string
  readonly actor?: string
  readonly flush?: boolean
}

export interface HandbackResult {
  readonly runId: RunId
  readonly workId: WorkId | null
  readonly deactivatedSubscriptions: number
  readonly eventSeq: number
  readonly queueLength: number
  readonly flushedRunId?: RunId
}

export interface AskWorkOptions {
  readonly executorId?: string
  readonly modelTier?: ModelTier
  readonly actor?: string
  readonly channelId?: string
  readonly threadKey?: string
  readonly mcpStdioArgs?: readonly string[]
}

export type AskWorkResult =
  | {
      readonly dispatched: true
      readonly run: Run
      readonly handle: ExecutorRunHandle
      readonly bootContext: CompiledBootContext
      readonly slotPool: SlotPoolKind
      readonly latestExecuteRunId: RunId | null
      readonly isolationReason: 'execute_ended' | 'execute_watermark_dirty' | 'clean_ask_isolation'
      readonly inputEventSeq: number
    }
  | {
      readonly dispatched: false
      readonly reason: 'human_slot_saturated'
    }

export interface FlushRouterBatchResult {
  readonly dispatched: boolean
  readonly reason?: 'empty_queue' | 'worker_slots_saturated' | 'human_slot_saturated'
  readonly batchSize: number
  readonly remaining: number
  readonly run?: Run
  readonly handle?: ExecutorRunHandle
  readonly bootContext?: CompiledBootContext
  readonly slotPool?: SlotPoolKind
  readonly items: readonly RouterBatchItem[]
}

export interface ConcurrencyPoolStatus {
  readonly maxWorkers: number
  readonly humanPrioritySlots: number
  readonly activeBackground: number
  readonly activeHuman: number
  readonly availableBackground: number
  readonly availableHuman: number
}

export interface DeliverInputOptions {
  readonly from: 'human' | 'kernel' | 'channel'
  readonly text: string
  readonly actor?: string
  readonly priority?: 'normal' | 'interrupt'
  readonly attachmentIds?: readonly ArtifactId[]
  readonly channelId?: string | null
  readonly threadKey?: string | null
  readonly persistOnly?: boolean
}

export interface DeliverInputResult {
  readonly run: Run
  readonly inputSeq: number
  readonly eventSeq: number
  readonly deliveredToExecutor: boolean
}

export interface OutboxDispatchOptions {
  readonly target?: string
  readonly limit?: number
  readonly maxAttempts?: number
  readonly baseBackoffMs?: number
  readonly maxBackoffMs?: number
  readonly leaseMs?: number
}

export type DispatchOutboxOptions = OutboxDispatchOptions

export interface OutboxDispatchResult {
  readonly processed: number
  readonly delivered: readonly OutboxItem[]
  readonly retried: readonly OutboxItem[]
  readonly deadLettered: readonly OutboxItem[]
}

export type OutboxHandler = (item: OutboxItem) => Promise<void> | void

interface ActiveRunEntry {
  readonly runId: RunId
  readonly kind: RunKind
  readonly priority: SlotPriority
  readonly slotPool: SlotPoolKind
  readonly executor: ExecutorPort
  handle: ExecutorRunHandle | null
  settled: boolean
  stopRequestedReason?: 'completed' | 'rotate' | 'park' | 'abort'
  stopInvoked?: boolean
  terminalCleanupReason?: 'completed' | 'abort'
}

function isTerminalRunStatus(status: RunStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'rotated'
  )
}

export class WorkDispatcher {
  readonly kernel: WorkKernel
  readonly maxWorkers: number
  readonly humanPrioritySlots: number
  readonly maxRouterBatchSize: number
  readonly defaultAutonomy: AutonomyLevel
  readonly cleanQaWatermarkThreshold: number
  readonly outboxMaxAttempts: number
  readonly outboxBaseBackoffMs: number
  readonly outboxMaxBackoffMs: number
  readonly outboxLeaseMs: number

  private readonly executors = new Map<string, ExecutorPort>()
  private defaultExecutorId: string | undefined
  private routerExecutorId: string | undefined
  private readonly backgroundSlots = new Map<RunId, ActiveRunEntry>()
  private readonly humanSlots = new Map<RunId, ActiveRunEntry>()
  private readonly activeRuns = new Map<RunId, ActiveRunEntry>()
  private readonly routerBatchQueue: RouterBatchItem[] = []

  constructor(opts: WorkDispatcherOptions) {
    this.kernel = opts.kernel
    this.maxWorkers = Math.max(1, Math.trunc(opts.maxWorkers ?? 3))
    this.humanPrioritySlots = Math.max(1, Math.trunc(opts.humanPrioritySlots ?? 1))
    this.maxRouterBatchSize = Math.max(1, Math.trunc(opts.maxRouterBatchSize ?? 20))
    this.defaultAutonomy = opts.defaultAutonomy ?? 'observe'
    this.cleanQaWatermarkThreshold = opts.cleanQaWatermarkThreshold ?? 0.5
    this.outboxMaxAttempts = Math.max(1, Math.trunc(opts.outboxMaxAttempts ?? 5))
    this.outboxBaseBackoffMs = Math.max(1, Math.trunc(opts.outboxBaseBackoffMs ?? 1_000))
    this.outboxMaxBackoffMs = Math.max(
      this.outboxBaseBackoffMs,
      Math.trunc(opts.outboxMaxBackoffMs ?? 60_000),
    )
    this.outboxLeaseMs = Math.max(1, Math.trunc(opts.outboxLeaseMs ?? 60_000))
    this.defaultExecutorId = opts.defaultExecutorId
    this.routerExecutorId = opts.routerExecutorId

    if (opts.executors) {
      if (Array.isArray(opts.executors)) {
        for (const executor of opts.executors) {
          this.registerExecutor(executor)
        }
      } else {
        for (const [, executor] of opts.executors as ReadonlyMap<string, ExecutorPort>) {
          this.registerExecutor(executor)
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // Executor Registration & Concurrency Pool
  // --------------------------------------------------------------------------

  registerExecutor(executor: ExecutorPort): void {
    this.executors.set(executor.id, executor)
    if (!this.defaultExecutorId) {
      this.defaultExecutorId = executor.id
    }
  }

  getExecutor(executorId?: string): ExecutorPort {
    const targetId = executorId ?? this.defaultExecutorId
    if (!targetId) {
      throw new WorkKernelError('ERR_EXECUTOR_NOT_FOUND', 'No executor registered on WorkDispatcher')
    }
    const found = this.executors.get(targetId)
    if (!found) {
      throw new WorkKernelError(
        'ERR_EXECUTOR_NOT_FOUND',
        `Executor '${targetId}' is not registered`,
        { executorId: targetId },
      )
    }
    return found
  }

  getPoolStatus(): ConcurrencyPoolStatus {
    return {
      maxWorkers: this.maxWorkers,
      humanPrioritySlots: this.humanPrioritySlots,
      activeBackground: this.backgroundSlots.size,
      activeHuman: this.humanSlots.size,
      availableBackground: Math.max(0, this.maxWorkers - this.backgroundSlots.size),
      availableHuman: Math.max(0, this.humanPrioritySlots - this.humanSlots.size),
    }
  }

  getRouterBatchQueue(): readonly RouterBatchItem[] {
    return [...this.routerBatchQueue]
  }

  drainRouterBatchQueue(): RouterBatchItem[] {
    if (this.routerBatchQueue.length === 0) return []
    return this.routerBatchQueue.splice(0, this.routerBatchQueue.length)
  }

  private selectAvailableSlotPool(priority: SlotPriority): SlotPoolKind | null {
    if (priority === 'human') {
      // Strictly reserved +1 human-priority pool guarantees human asks never starve;
      // can also spill into idle background slots if multiple human runs run concurrently.
      if (this.humanSlots.size < this.humanPrioritySlots) return 'human'
      if (this.backgroundSlots.size < this.maxWorkers) return 'background'
      return null
    }
    // Background workers NEVER acquire the reserved human-priority slot!
    if (this.backgroundSlots.size < this.maxWorkers) return 'background'
    return null
  }

  private reserveSlot(entry: ActiveRunEntry): void {
    this.activeRuns.set(entry.runId, entry)
    if (entry.slotPool === 'human') {
      this.humanSlots.set(entry.runId, entry)
    } else {
      this.backgroundSlots.set(entry.runId, entry)
    }
  }

  private releaseSlot(runId: RunId): void {
    const entry = this.activeRuns.get(runId)
    if (!entry) return
    entry.settled = true
    this.activeRuns.delete(runId)
    this.backgroundSlots.delete(runId)
    this.humanSlots.delete(runId)
  }

  // --------------------------------------------------------------------------
  // Core Run Dispatch (with Review Backpressure + Mechanical Role Enforcement)
  // --------------------------------------------------------------------------

  async dispatchWork(workId: WorkId | null, opts: DispatchRunOptions = {}): Promise<DispatchRunResult> {
    const kind: RunKind = opts.kind ?? (workId === null ? 'router' : 'execute')
    const policy = BOOT_CONTEXT_POLICIES[kind]
    const priority: SlotPriority = opts.priority ?? (kind === 'ask' ? 'human' : 'background')

    // 1. Review Backpressure Valve: blocks background review-generating `execute` runs,
    //    while STILL permitting `ask`, `audit`, `hygiene`, and `router` runs!
    if (kind === 'execute') {
      const bp = this.kernel.isReviewBackpressured()
      if (bp.backpressured) {
        return {
          dispatched: false,
          reason: 'review_backpressure',
          backpressure: bp,
        }
      }
    }

    // 2. Validate Work existence & workspace path before leasing a slot
    let workspacePath: string | null = null
    if (workId !== null) {
      const work = this.kernel.repo.requireWork(workId)
      if (work.workspaceMountId) {
        const mount = this.kernel.repo.getMount(work.workspaceMountId)
        if (mount && mount.driver !== 'null') {
          workspacePath = mount.rootPath
        }
      }
    }

    // 3. Acquire slot from N+1 pool
    const slotPool = this.selectAvailableSlotPool(priority)
    if (!slotPool) {
      return {
        dispatched: false,
        reason: priority === 'human' ? 'human_slot_saturated' : 'worker_slots_saturated',
      }
    }

    const executorId =
      opts.executorId ?? (kind === 'router' ? this.routerExecutorId : undefined)
    const executor = this.getExecutor(executorId)
    const modelTier: ModelTier = opts.modelTier ?? policy.defaultModelTier

    // 4. Compile strictly byte-capped, role-enforced Boot Context from SQLite state
    const bootContext = compileBootContext(this.kernel.repo, {
      role: kind,
      workId,
      focusProjectKey: opts.focusProjectKey,
      recentDialogue: opts.recentDialogue,
      rotatedFromRunId: opts.rotatedFromRunId,
      latestExecuteRunId: opts.latestExecuteRunId,
      question: opts.question,
      attentionPolicy: this.kernel.attentionPolicy,
    })

    // Double-lock mechanical enforcement on ExecutorStartRequest
    const allowWorkspaceWrite =
      kind === 'execute' ? bootContext.allowWorkspaceWrite && workspacePath !== null : false
    const allowedMcpVerbs =
      kind === 'ask' || kind === 'audit' || kind === 'hygiene'
        ? [...READ_ONLY_MCP_VERBS]
        : [...bootContext.allowedMcpVerbs]

    // 5. Create Run record, optional initial input, & optional subscription atomically
    //    Start in 'queued' until executor.start() succeeds so uncommitted starts never leave ghost 'running' runs.
    const { run, initialInputEventSeq } = this.kernel.store.transaction(() => {
      let created = this.kernel.startRun({
        workId,
        kind,
        executorId: executor.id,
        status: 'queued',
        summary: opts.rotatedFromRunId ? `Rotated from ${opts.rotatedFromRunId}` : '',
      })

      let inputEventSeq: number | undefined
      if (opts.initialInput !== undefined) {
        created = this.kernel.repo.incrementRunInputsDelivered(created.id, 1)
        const from = opts.initialInputFrom ?? 'human'
        const evt = this.kernel.repo.appendEvent({
          workId: created.workId,
          runId: created.id,
          actor: opts.initialInputActor ?? from,
          type: 'run.input_delivered',
          payload: {
            inputSeq: created.inputsDelivered,
            from,
            text: opts.initialInput,
            priority: 'normal',
            attachmentIds: [],
            channelId: opts.channelId ?? null,
            threadKey: opts.threadKey ?? null,
          },
        })
        inputEventSeq = evt.seq
      }

      if (kind === 'execute' && workId !== null && opts.markWorkActive !== false) {
        const currentWork = this.kernel.repo.requireWork(workId)
        if (currentWork.status === 'ready') {
          this.kernel.repo.updateWork(workId, { status: 'active' })
          this.kernel.repo.appendEvent({
            workId,
            runId: created.id,
            actor: 'kernel:dispatcher',
            type: 'work.status_changed',
            payload: { from: 'ready', to: 'active', reason: 'dispatched' },
          })
        }
      }

      if (opts.channelId && opts.threadKey && workId !== null) {
        this.kernel.repo.upsertSubscription({
          channelId: opts.channelId,
          threadKey: opts.threadKey,
          workId,
          runId: created.id,
          mode: opts.subscriptionMode ?? (kind === 'ask' ? 'ask_only' : 'direct'),
          active: true,
        })
      }

      return { run: created, initialInputEventSeq: inputEventSeq }
    })

    const entry: ActiveRunEntry = {
      runId: run.id,
      kind,
      priority,
      slotPool,
      executor,
      handle: null,
      settled: false,
    }
    this.reserveSlot(entry)

    const startReq: ExecutorStartRequest = {
      runId: run.id,
      workId,
      role: bootContext.role,
      modelTier,
      bootContext,
      allowedMcpVerbs,
      allowWorkspaceWrite,
      workspacePath: allowWorkspaceWrite ? workspacePath : null,
      mcpStdioArgs: opts.mcpStdioArgs,
      ...(opts.initialInput !== undefined ? { initialInput: opts.initialInput } : {}),
      maxContextWatermark: bootContext.rotateAtWatermark,
      onEvent: (event) => this.handleExecutorEvent(event),
    }

    let handle: ExecutorRunHandle
    try {
      handle = await executor.start(startReq)
    } catch (error) {
      this.releaseSlot(run.id)
      const message = error instanceof Error ? error.message : String(error)
      this.kernel.store.transaction(() => {
        const current = this.kernel.repo.getRun(run.id)
        if (current && !isTerminalRunStatus(current.status)) {
          this.kernel.repo.updateRun(run.id, {
            status: 'failed',
            summary: message,
            endedAt: this.kernel.clock.nowIso(),
          })
          this.kernel.repo.appendEvent({
            workId,
            runId: run.id,
            actor: `executor:${executor.id}`,
            type: 'run.failed',
            payload: { errorCode: 'ERR_EXECUTOR_FAILED', message, retryable: true },
          })
        }
      })
      throw error
    }

    if (entry.stopRequestedReason !== undefined) {
      const stopReason = entry.stopRequestedReason
      this.releaseSlot(run.id)
      if (!entry.stopInvoked) {
        entry.stopInvoked = true
        await executor.stop(handle, stopReason).catch(() => {})
      }
    } else if (entry.terminalCleanupReason !== undefined) {
      const cleanupReason = entry.terminalCleanupReason
      this.releaseSlot(run.id)
      if (!entry.stopInvoked) {
        entry.stopInvoked = true
        await executor.stop(handle, cleanupReason).catch(() => {})
      }
    } else if (!entry.settled) {
      entry.handle = handle
      const afterStart = this.kernel.repo.requireRun(run.id)
      if (afterStart.status === 'queued') {
        this.kernel.repo.updateRun(run.id, { status: 'running' })
      }
    }

    const latestRun = this.kernel.repo.requireRun(run.id)
    return {
      dispatched: true,
      run: latestRun,
      handle,
      bootContext,
      slotPool,
      modelTier,
      ...(initialInputEventSeq !== undefined ? { initialInputEventSeq } : {}),
    }
  }

  async dispatchNextReady(
    opts: {
      readonly projectKey?: string
      readonly focusProjectKey?: string
      readonly executorId?: string
      readonly modelTier?: ModelTier
    } = {},
  ): Promise<DispatchRunResult> {
    const bp = this.kernel.isReviewBackpressured()
    if (bp.backpressured) {
      return {
        dispatched: false,
        reason: 'review_backpressure',
        backpressure: bp,
      }
    }

    const frontier = this.kernel.getReadyFrontier({
      projectKey: opts.projectKey,
      focusProjectKey: opts.focusProjectKey,
      limit: 1,
    })
    const top = frontier[0]
    if (!top) {
      return { dispatched: false, reason: 'no_ready_work' }
    }

    return this.dispatchWork(top.work.id, {
      kind: 'execute',
      executorId: opts.executorId,
      modelTier: opts.modelTier,
      focusProjectKey: opts.focusProjectKey,
      priority: 'background',
    })
  }

  private async handleExecutorEvent(event: ExecutorEvent): Promise<void> {
    const run = this.kernel.repo.getRun(event.runId)
    if (!run) return

    switch (event.type) {
      case 'input_ack': {
        this.ackRunInputsRead(event.runId, event.seq)
        break
      }
      case 'watermark': {
        const clamped = Number.isFinite(event.ratio) ? Math.min(1, Math.max(0, event.ratio)) : 0
        this.kernel.repo.updateRun(event.runId, { contextWatermark: clamped })
        this.kernel.repo.appendEvent({
          workId: run.workId,
          runId: event.runId,
          actor: `executor:${run.executorId}`,
          type: 'run.watermark',
          payload: {
            ratio: clamped,
            tokensUsed: event.tokensUsed ?? null,
            tokensLimit: event.tokensLimit ?? null,
          },
        })
        break
      }
      case 'handoff_requested': {
        this.kernel.repo.appendEvent({
          workId: run.workId,
          runId: event.runId,
          actor: `executor:${run.executorId}`,
          type: 'run.handoff_requested',
          payload: {
            reason: event.reason,
            draftSummary: event.draftSummary,
          },
        })
        break
      }
      case 'completed': {
        this.kernel.store.transaction(() => {
          const current = this.kernel.repo.getRun(event.runId)
          if (current && !isTerminalRunStatus(current.status)) {
            this.kernel.repo.updateRun(event.runId, {
              status: 'completed',
              summary: event.summary,
              endedAt: this.kernel.clock.nowIso(),
            })
            this.kernel.repo.appendEvent({
              workId: current.workId,
              runId: event.runId,
              actor: `executor:${current.executorId}`,
              type: 'run.completed',
              payload: { summary: event.summary },
            })
          }
        })
        this.scheduleTerminalStopAndRelease(event.runId, 'completed')
        break
      }
      case 'failed': {
        this.kernel.store.transaction(() => {
          const current = this.kernel.repo.getRun(event.runId)
          if (current && !isTerminalRunStatus(current.status)) {
            this.kernel.repo.updateRun(event.runId, {
              status: 'failed',
              summary: event.message,
              endedAt: this.kernel.clock.nowIso(),
            })
            this.kernel.repo.appendEvent({
              workId: current.workId,
              runId: event.runId,
              actor: `executor:${current.executorId}`,
              type: 'run.failed',
              payload: {
                errorCode: event.errorCode,
                message: event.message,
                retryable: event.retryable,
              },
            })
          }
        })
        this.scheduleTerminalStopAndRelease(event.runId, 'abort')
        break
      }
      case 'output':
      case 'tool_call':
      case 'started':
        break
    }
  }

  private scheduleTerminalStopAndRelease(
    runId: RunId,
    stopReason: 'completed' | 'abort',
  ): void {
    const activeEntry = this.activeRuns.get(runId)
    const shouldCleanup =
      activeEntry !== undefined && !activeEntry.settled && !activeEntry.stopInvoked
    const handle = activeEntry?.handle ?? null
    if (activeEntry && shouldCleanup && handle === null) {
      activeEntry.terminalCleanupReason = stopReason
    }
    this.releaseSlot(runId)
    if (activeEntry && shouldCleanup && handle !== null) {
      activeEntry.stopInvoked = true
      // Defer cleanup onto a microtask so event-pumping drivers (e.g. MetisHostExecutorDriver)
      // finish returning from onEvent() before stop() awaits pump teardown (zero deadlock).
      void Promise.resolve()
        .then(() => activeEntry.executor.stop(handle, stopReason))
        .catch(() => {})
    }
  }

  async stopRun(
    runId: RunId,
    reason: 'completed' | 'rotate' | 'park' | 'abort' = 'abort',
  ): Promise<Run> {
    const entry = this.activeRuns.get(runId)
    let stopError: unknown
    let hasStopError = false

    if (entry) {
      entry.stopRequestedReason = reason
      entry.settled = true
    }

    try {
      if (entry && entry.handle && !entry.stopInvoked) {
        entry.stopInvoked = true
        await entry.executor.stop(entry.handle, reason)
      }
    } catch (error) {
      stopError = error
      hasStopError = true
    } finally {
      this.releaseSlot(runId)
      const current = this.kernel.repo.getRun(runId)
      if (current && !isTerminalRunStatus(current.status)) {
        const nextStatus: RunStatus =
          reason === 'park'
            ? 'parked'
            : reason === 'rotate'
              ? 'rotated'
              : reason === 'completed'
                ? 'completed'
                : 'cancelled'
        this.kernel.repo.updateRun(runId, {
          status: nextStatus,
          endedAt: nextStatus === 'parked' ? null : this.kernel.clock.nowIso(),
        })
      }
    }

    if (hasStopError) {
      throw stopError
    }

    return this.kernel.repo.requireRun(runId)
  }

  // --------------------------------------------------------------------------
  // Crash-Safe Input Delivery & Read Acknowledgement
  // --------------------------------------------------------------------------

  async deliverInputToRun(runId: RunId, opts: DeliverInputOptions): Promise<DeliverInputResult> {
    const persisted = this.kernel.store.transaction(() => {
      const updatedRun = this.kernel.repo.incrementRunInputsDelivered(runId, 1)
      const inputSeq = updatedRun.inputsDelivered
      const event = this.kernel.repo.appendEvent({
        workId: updatedRun.workId,
        runId,
        actor: opts.actor ?? opts.from,
        type: 'run.input_delivered',
        payload: {
          inputSeq,
          from: opts.from,
          text: opts.text,
          priority: opts.priority ?? 'normal',
          attachmentIds: opts.attachmentIds ?? [],
          channelId: opts.channelId ?? null,
          threadKey: opts.threadKey ?? null,
        },
      })
      return { run: updatedRun, inputSeq, eventSeq: event.seq }
    })

    let deliveredToExecutor = false
    if (!opts.persistOnly) {
      const entry = this.activeRuns.get(runId)
      if (entry && entry.handle && !entry.settled) {
        const msg: ExecutorMessage = {
          seq: persisted.inputSeq,
          from: opts.from,
          text: opts.text,
          priority: opts.priority ?? 'normal',
          attachmentIds: opts.attachmentIds,
        }
        await entry.executor.deliver(entry.handle, msg)
        deliveredToExecutor = true
      }
    }

    return {
      run: this.kernel.repo.requireRun(runId),
      inputSeq: persisted.inputSeq,
      eventSeq: persisted.eventSeq,
      deliveredToExecutor,
    }
  }

  ackRunInputsRead(runId: RunId, count: number): Run {
    return this.kernel.repo.ackRunInputsRead(runId, count)
  }

  getPendingRunInputs(runId: RunId): PendingRunInputRecord[] {
    return readPendingRunInputsFromRepo(this.kernel.repo, runId)
  }

  // --------------------------------------------------------------------------
  // Clean Read-Only Q&A Run (`askWork`)
  // --------------------------------------------------------------------------

  async askWork(
    workId: WorkId,
    question: string,
    opts: AskWorkOptions = {},
  ): Promise<AskWorkResult> {
    this.kernel.repo.requireWork(workId)

    const latestExecute = this.kernel.repo.listRuns({ workId, kind: 'execute', limit: 1 })[0] ?? null
    const isolationReason: 'execute_ended' | 'execute_watermark_dirty' | 'clean_ask_isolation' =
      !latestExecute || isTerminalRunStatus(latestExecute.status)
        ? 'execute_ended'
        : latestExecute.contextWatermark > this.cleanQaWatermarkThreshold
          ? 'execute_watermark_dirty'
          : 'clean_ask_isolation'

    // ALWAYS spawns a fresh clean `ask` Run in the human-priority +1 slot;
    // Passes the question via `initialInput` in start() so turn 1 carries bootContext + question
    // atomically without a two-turn premature turn_complete race!
    const dispatched = await this.dispatchWork(workId, {
      kind: 'ask',
      priority: 'human',
      executorId: opts.executorId,
      modelTier: opts.modelTier ?? 'standard',
      latestExecuteRunId: latestExecute?.id ?? null,
      question,
      initialInput: question,
      initialInputFrom: 'human',
      initialInputActor: opts.actor ?? 'human',
      channelId: opts.channelId,
      threadKey: opts.threadKey,
      subscriptionMode: 'ask_only',
      mcpStdioArgs: opts.mcpStdioArgs,
    })

    if (!dispatched.dispatched) {
      return { dispatched: false, reason: 'human_slot_saturated' }
    }

    return {
      dispatched: true,
      run: dispatched.run,
      handle: dispatched.handle,
      bootContext: dispatched.bootContext,
      slotPool: dispatched.slotPool,
      latestExecuteRunId: latestExecute?.id ?? null,
      isolationReason,
      inputEventSeq: dispatched.initialInputEventSeq ?? 0,
    }
  }

  // --------------------------------------------------------------------------
  // Direct Thread Subscription Bypass, 0-Token Gate & Router Batch Queue
  // --------------------------------------------------------------------------

  async routeInboundEvent(
    signal: InboundSignal,
    opts: RouteInboundOptions = {},
  ): Promise<RouteInboundResult> {
    // 1. O(1) Direct Thread Subscription Lookup
    if (signal.threadKey) {
      const sub = this.kernel.repo.getSubscriptionByThread(signal.channelId, signal.threadKey)
      if (sub && sub.active) {
        const boundRun = sub.runId ? this.kernel.repo.getRun(sub.runId) : null
        const liveEntry = sub.runId ? this.activeRuns.get(sub.runId) : undefined

        const canDeliverDirectly =
          boundRun !== null &&
          liveEntry !== undefined &&
          liveEntry.handle !== null &&
          (boundRun.status === 'running' || boundRun.status === 'parked') &&
          (sub.mode === 'ask_only'
            ? boundRun.kind === 'ask' &&
              boundRun.contextWatermark < BOOT_CONTEXT_POLICIES.ask.rotateAtWatermark
            : boundRun.kind !== 'execute' ||
              boundRun.contextWatermark <= this.cleanQaWatermarkThreshold)

        if (canDeliverDirectly && boundRun) {
          const delivered = await this.deliverInputToRun(boundRun.id, {
            from: signal.actor === 'human' ? 'human' : 'channel',
            actor: signal.actor,
            text: signal.text,
            channelId: signal.channelId,
            threadKey: signal.threadKey,
          })
          return {
            route: 'subscription_direct',
            workId: sub.workId,
            runId: boundRun.id,
            eventSeq: delivered.eventSeq,
            routerInvoked: false,
            queuedForRouter: false,
            queueLength: this.routerBatchQueue.length,
          }
        }

        // If an active `ask` run bound to this thread is dirty (>= rotateAtWatermark),
        // stop it FIRST to free its reserved +1 human slot before spawning its clean replacement!
        if (
          boundRun !== null &&
          boundRun.kind === 'ask' &&
          liveEntry !== undefined &&
          boundRun.contextWatermark >= BOOT_CONTEXT_POLICIES.ask.rotateAtWatermark
        ) {
          try {
            await this.stopRun(boundRun.id, 'rotate')
          } catch {
            // stopRun()'s finally block guarantees slot release even if executor.stop() throws
          }
        }

        // Bound execution run has ended, exceeded watermark > 0.50, or subscription is ask_only:
        // Spawn a fresh clean read-only `ask` Run directly without touching Router!
        const askRes = await this.askWork(sub.workId, signal.text, {
          executorId: opts.askExecutorId ?? opts.executorId,
          actor: signal.actor,
          channelId: signal.channelId,
          threadKey: signal.threadKey,
        })
        if (askRes.dispatched) {
          return {
            route: 'qa_clean_run',
            workId: sub.workId,
            runId: askRes.run.id,
            eventSeq: askRes.inputEventSeq,
            routerInvoked: false,
            queuedForRouter: false,
            queueLength: this.routerBatchQueue.length,
          }
        }
        const evt = this.kernel.repo.appendEvent({
          workId: sub.workId,
          actor: signal.actor,
          type: 'inbound.deferred_slot_full',
          payload: {
            channelId: signal.channelId,
            threadKey: signal.threadKey,
            reason: askRes.reason,
          },
        })
        return {
          route: 'observed',
          workId: sub.workId,
          eventSeq: evt.seq,
          routerInvoked: false,
          queuedForRouter: false,
          queueLength: this.routerBatchQueue.length,
          dispatchBlockedReason: askRes.reason,
        }
      }
    }

    // 2. Unbound inbound -> 0-token deterministic Autonomy Gate (off / observe / auto)
    const autonomy = opts.autonomy ?? this.defaultAutonomy
    const receivedEvent = this.kernel.repo.appendEvent({
      workId: null,
      actor: signal.actor,
      type: 'inbound.received',
      payload: {
        channelId: signal.channelId,
        threadKey: signal.threadKey ?? null,
        text: signal.text,
        projectKeyHint: signal.projectKeyHint ?? null,
        externalId: signal.externalId ?? null,
        autonomy,
      },
    })

    if (autonomy === 'off') {
      this.kernel.repo.appendEvent({
        workId: null,
        actor: 'kernel:gate',
        type: 'inbound.dropped_off',
        payload: {
          sourceEventSeq: receivedEvent.seq,
          channelId: signal.channelId,
          threadKey: signal.threadKey ?? null,
        },
      })
      return {
        route: 'dropped_off',
        eventSeq: receivedEvent.seq,
        routerInvoked: false,
        queuedForRouter: false,
        queueLength: this.routerBatchQueue.length,
      }
    }

    if (autonomy === 'observe') {
      const proposal: Readonly<Record<string, unknown>> = {
        action: 'propose_router_triage',
        channelId: signal.channelId,
        threadKey: signal.threadKey ?? null,
        actor: signal.actor,
        summary: signal.text.slice(0, 120),
        projectKeyHint: signal.projectKeyHint ?? null,
      }
      this.kernel.repo.appendEvent({
        workId: null,
        actor: 'kernel:gate',
        type: 'inbound.observed',
        payload: {
          sourceEventSeq: receivedEvent.seq,
          proposal,
        },
      })
      return {
        route: 'observed',
        eventSeq: receivedEvent.seq,
        routerInvoked: false,
        queuedForRouter: false,
        queueLength: this.routerBatchQueue.length,
        proposal,
      }
    }

    // autonomy === 'auto': enqueue into bounded Router batch queue (maxBatchSize = 20)
    this.routerBatchQueue.push({
      source: 'inbound',
      channelId: signal.channelId,
      threadKey: signal.threadKey ?? null,
      actor: signal.actor,
      text: signal.text,
      eventSeq: receivedEvent.seq,
      receivedAt: signal.receivedAt,
    })

    if (opts.flush) {
      const flushed = await this.flushRouterBatch({
        executorId: opts.executorId,
        priority: opts.priority,
      })
      if (flushed.dispatched && flushed.run) {
        return {
          route: 'router_triage',
          runId: flushed.run.id,
          eventSeq: receivedEvent.seq,
          routerInvoked: true,
          queuedForRouter: true,
          queueLength: flushed.remaining,
          batchSize: flushed.batchSize,
        }
      }
      return {
        route: 'router_queued',
        eventSeq: receivedEvent.seq,
        routerInvoked: false,
        queuedForRouter: true,
        queueLength: this.routerBatchQueue.length,
        dispatchBlockedReason: flushed.reason,
      }
    }

    return {
      route: 'router_queued',
      eventSeq: receivedEvent.seq,
      routerInvoked: false,
      queuedForRouter: true,
      queueLength: this.routerBatchQueue.length,
    }
  }

  async flushRouterBatch(
    opts: {
      readonly executorId?: string
      readonly priority?: SlotPriority
      readonly focusProjectKey?: string
    } = {},
  ): Promise<FlushRouterBatchResult> {
    if (this.routerBatchQueue.length === 0) {
      return {
        dispatched: false,
        reason: 'empty_queue',
        batchSize: 0,
        remaining: 0,
        items: [],
      }
    }

    const batchSize = Math.min(this.maxRouterBatchSize, this.routerBatchQueue.length)
    const batchItems = this.routerBatchQueue.slice(0, batchSize)

    const dispatched = await this.dispatchWork(null, {
      kind: 'router',
      modelTier: 'cheap_fast',
      executorId: opts.executorId ?? this.routerExecutorId,
      priority: opts.priority ?? 'background',
      focusProjectKey: opts.focusProjectKey,
      recentDialogue: batchItems.map((item) => `[${item.source}] ${item.actor}: ${item.text}`),
    })

    if (!dispatched.dispatched) {
      return {
        dispatched: false,
        reason:
          dispatched.reason === 'human_slot_saturated'
            ? 'human_slot_saturated'
            : 'worker_slots_saturated',
        batchSize: 0,
        remaining: this.routerBatchQueue.length,
        items: [],
      }
    }

    // Consume batch items only AFTER router dispatch succeeded
    this.routerBatchQueue.splice(0, batchSize)

    const batchPayloadText = JSON.stringify({
      batchSize: batchItems.length,
      items: batchItems,
    })

    await this.deliverInputToRun(dispatched.run.id, {
      from: 'kernel',
      actor: 'kernel:router_batch',
      text: batchPayloadText,
    })

    return {
      dispatched: true,
      batchSize: batchItems.length,
      remaining: this.routerBatchQueue.length,
      run: this.kernel.repo.requireRun(dispatched.run.id),
      handle: dispatched.handle,
      bootContext: dispatched.bootContext,
      slotPool: dispatched.slotPool,
      items: batchItems,
    }
  }

  // --------------------------------------------------------------------------
  // Worker -> Router Handback
  // --------------------------------------------------------------------------

  async handback(runId: RunId, input: HandbackInput): Promise<HandbackResult> {
    const run = this.kernel.repo.requireRun(runId)
    const actor = input.actor ?? `run:${runId}`

    const { deactivatedSubscriptions, event } = this.kernel.store.transaction(() => {
      let deactivated = this.kernel.repo.deactivateSubscriptionsByRun(runId)
      if (input.channelId && input.threadKey) {
        if (this.kernel.repo.deactivateSubscription(input.channelId, input.threadKey)) {
          deactivated += 1
        }
      }
      const evt = this.kernel.repo.appendEvent({
        workId: run.workId,
        runId,
        actor,
        type: 'run.handback',
        payload: {
          runId,
          workId: run.workId,
          reason: input.reason,
          payload: input.payload ?? {},
          channelId: input.channelId ?? null,
          threadKey: input.threadKey ?? null,
          deactivatedSubscriptions: deactivated,
        },
      })
      return { deactivatedSubscriptions: deactivated, event: evt }
    })

    this.routerBatchQueue.push({
      source: 'handback',
      channelId: input.channelId ?? 'internal:handback',
      threadKey: input.threadKey ?? null,
      actor,
      text: input.reason,
      eventSeq: event.seq,
      receivedAt: this.kernel.clock.nowIso(),
      fromRunId: runId,
      fromWorkId: run.workId,
      reason: input.reason,
      payload: input.payload,
    })

    let flushedRunId: RunId | undefined
    if (input.flush) {
      const flushed = await this.flushRouterBatch()
      if (flushed.dispatched && flushed.run) {
        flushedRunId = flushed.run.id
      }
    }

    return {
      runId,
      workId: run.workId,
      deactivatedSubscriptions,
      eventSeq: event.seq,
      queueLength: this.routerBatchQueue.length,
      flushedRunId,
    }
  }

  // --------------------------------------------------------------------------
  // Watermark Rotation (stop old handle, flush ledger, boot fresh clean Run)
  // --------------------------------------------------------------------------

  async rotateRun(
    runId: RunId,
    opts: RotateRunOptions & { readonly startNewRun?: boolean } = {},
  ): Promise<RotateRunResult & { readonly startedHandle?: ExecutorRunHandle }> {
    const existingEntry = this.activeRuns.get(runId)
    const result = rotateRunIfNeeded(this.kernel, runId, {
      ...opts,
      // Always persist newRun as 'queued' first when starting via dispatcher so uncommitted starts never leave ghost 'running' runs.
      initialStatus: opts.startNewRun ? 'queued' : (opts.initialStatus ?? 'queued'),
    })

    if (!result.rotated) {
      return result
    }

    if (existingEntry) {
      existingEntry.stopRequestedReason = 'rotate'
      existingEntry.settled = true
      try {
        if (existingEntry.handle && !existingEntry.stopInvoked) {
          existingEntry.stopInvoked = true
          await existingEntry.executor.stop(existingEntry.handle, 'rotate')
        }
      } finally {
        this.releaseSlot(runId)
      }
    }

    if (opts.startNewRun && result.newRun && result.bootContext) {
      const newRun = result.newRun
      const markNewRunFailed = (errorCode: string, message: string, actor: string): void => {
        this.kernel.store.transaction(() => {
          const current = this.kernel.repo.getRun(newRun.id)
          if (current && !isTerminalRunStatus(current.status)) {
            this.kernel.repo.updateRun(newRun.id, {
              status: 'failed',
              summary: message,
              endedAt: this.kernel.clock.nowIso(),
            })
            this.kernel.repo.appendEvent({
              workId: newRun.workId,
              runId: newRun.id,
              actor,
              type: 'run.failed',
              payload: { errorCode, message, retryable: true },
            })
          }
        })
      }

      const priority: SlotPriority =
        existingEntry?.priority ?? (newRun.kind === 'ask' ? 'human' : 'background')
      const slotPool = this.selectAvailableSlotPool(priority)
      if (!slotPool) {
        const err = new WorkKernelError(
          'ERR_SLOT_EXHAUSTED',
          `No concurrency slot available to start rotated run ${newRun.id}`,
        )
        markNewRunFailed('ERR_SLOT_EXHAUSTED', err.message, 'kernel:dispatcher')
        throw err
      }

      let executor: ExecutorPort
      try {
        executor = this.getExecutor(newRun.executorId)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const errorCode = error instanceof WorkKernelError ? error.code : 'ERR_EXECUTOR_NOT_FOUND'
        markNewRunFailed(errorCode, message, 'kernel:dispatcher')
        throw error
      }

      const entry: ActiveRunEntry = {
        runId: newRun.id,
        kind: newRun.kind,
        priority,
        slotPool,
        executor,
        handle: null,
        settled: false,
      }
      this.reserveSlot(entry)

      let workspacePath: string | null = null
      if (newRun.workId) {
        const w = this.kernel.repo.getWork(newRun.workId)
        if (w?.workspaceMountId) {
          const m = this.kernel.repo.getMount(w.workspaceMountId)
          if (m && m.driver !== 'null') workspacePath = m.rootPath
        }
      }

      let handle: ExecutorRunHandle
      try {
        handle = await executor.start({
          runId: newRun.id,
          workId: newRun.workId,
          role: result.bootContext.role,
          modelTier: BOOT_CONTEXT_POLICIES[newRun.kind].defaultModelTier,
          bootContext: result.bootContext,
          allowedMcpVerbs: result.bootContext.allowedMcpVerbs,
          allowWorkspaceWrite: result.bootContext.allowWorkspaceWrite,
          workspacePath: result.bootContext.allowWorkspaceWrite ? workspacePath : null,
          maxContextWatermark: result.bootContext.rotateAtWatermark,
          onEvent: (event) => this.handleExecutorEvent(event),
        })
      } catch (error) {
        this.releaseSlot(newRun.id)
        const message = error instanceof Error ? error.message : String(error)
        markNewRunFailed('ERR_EXECUTOR_FAILED', message, `executor:${executor.id}`)
        throw error
      }

      if (entry.stopRequestedReason !== undefined) {
        const stopReason = entry.stopRequestedReason
        this.releaseSlot(newRun.id)
        if (!entry.stopInvoked) {
          entry.stopInvoked = true
          await executor.stop(handle, stopReason).catch(() => {})
        }
        return {
          ...result,
          newRun: this.kernel.repo.requireRun(newRun.id),
          startedHandle: handle,
        }
      }

      if (entry.terminalCleanupReason !== undefined) {
        const cleanupReason = entry.terminalCleanupReason
        this.releaseSlot(newRun.id)
        if (!entry.stopInvoked) {
          entry.stopInvoked = true
          await executor.stop(handle, cleanupReason).catch(() => {})
        }
        return {
          ...result,
          newRun: this.kernel.repo.requireRun(newRun.id),
          startedHandle: handle,
        }
      }

      if (!entry.settled) {
        entry.handle = handle
        const afterStart = this.kernel.repo.requireRun(newRun.id)
        if (afterStart.status === 'queued') {
          this.kernel.repo.updateRun(newRun.id, { status: 'running' })
        }
      }

      // Replay already-persisted pendingUnreadInputs directly via executor.deliver()
      // WITHOUT double-incrementing inputs_delivered!
      if (!entry.settled && entry.handle) {
        for (const unread of result.pendingUnreadInputs) {
          if (entry.settled) break
          const msg: ExecutorMessage = {
            seq: unread.inputSeq,
            from: unread.from,
            text: unread.text,
            priority: unread.priority,
            attachmentIds: unread.attachmentIds,
          }
          await executor.deliver(handle, msg)
        }
      }

      return {
        ...result,
        newRun: this.kernel.repo.requireRun(newRun.id),
        startedHandle: handle,
      }
    }

    return result
  }

  // --------------------------------------------------------------------------
  // Transactional Outbox Dispatcher (Idempotent + Exponential Backoff + DLQ)
  // --------------------------------------------------------------------------

  async dispatchOutbox(
    handler: OutboxHandler,
    opts: OutboxDispatchOptions = {},
  ): Promise<OutboxDispatchResult> {
    const maxAttempts = Math.max(1, Math.trunc(opts.maxAttempts ?? this.outboxMaxAttempts))
    const baseBackoffMs = Math.max(1, Math.trunc(opts.baseBackoffMs ?? this.outboxBaseBackoffMs))
    const maxBackoffMs = Math.max(
      baseBackoffMs,
      Math.trunc(opts.maxBackoffMs ?? this.outboxMaxBackoffMs),
    )
    const leaseMs = Math.max(1, Math.trunc(opts.leaseMs ?? this.outboxLeaseMs))

    const nowIso = this.kernel.clock.nowIso()
    const leaseUntilIso = new Date(this.kernel.clock.nowMs() + leaseMs).toISOString()
    const dueItems = this.kernel.repo.listDueOutbox(nowIso, {
      target: opts.target,
      limit: opts.limit ?? 50,
    })

    const delivered: OutboxItem[] = []
    const retried: OutboxItem[] = []
    const deadLettered: OutboxItem[] = []

    for (const candidate of dueItems) {
      const claimed = this.kernel.repo.claimOutboxItem(candidate.id, nowIso, leaseUntilIso)
      if (!claimed) continue

      try {
        await handler(claimed)
        const doneItem = this.kernel.repo.markOutboxStatus(claimed.id, 'delivered', claimed.nextRetryAt, {
          incrementAttempts: true,
        })
        delivered.push(doneItem)
      } catch (error) {
        const nextAttempts = claimed.attempts + 1
        const errMessage = error instanceof Error ? error.message : String(error)

        if (nextAttempts >= maxAttempts) {
          const deadItem = this.kernel.store.transaction(() => {
            const updated = this.kernel.repo.markOutboxStatus(claimed.id, 'dead', claimed.nextRetryAt, {
              incrementAttempts: true,
            })
            this.kernel.repo.appendEvent({
              workId: null,
              actor: 'kernel:outbox',
              type: 'outbox.dead_lettered',
              payload: {
                outboxId: updated.id,
                eventSeq: updated.eventSeq,
                target: updated.target,
                attempts: updated.attempts,
                error: errMessage,
              },
            })
            return updated
          })
          deadLettered.push(deadItem)
        } else {
          const delayMs = Math.min(maxBackoffMs, baseBackoffMs * Math.pow(2, nextAttempts - 1))
          const nextRetryAt = new Date(this.kernel.clock.nowMs() + delayMs).toISOString()
          const retriedItem = this.kernel.repo.markOutboxStatus(claimed.id, 'pending', nextRetryAt, {
            incrementAttempts: true,
          })
          retried.push(retriedItem)
        }
      }
    }

    return {
      processed: delivered.length + retried.length + deadLettered.length,
      delivered,
      retried,
      deadLettered,
    }
  }
}

export function createWorkDispatcher(opts: WorkDispatcherOptions): WorkDispatcher {
  return new WorkDispatcher(opts)
}
